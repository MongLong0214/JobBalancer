import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { macMeter } from "./mac.js";
import { policyFor } from "./policy.js";

function checkout(scored) {
  const git = (...args) => execFileSync("git", args, {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  }).trim();
  if (scored && git("status", "--porcelain", "--untracked-files=normal")) {
    throw new Error("Scored batches require a clean checkout");
  }
  return git("rev-parse", "HEAD");
}

function validShare(share) {
  if (share === "none") return true;
  if (typeof share?.argument === "string" && Object.keys(share).length === 1)
    return share.argument.includes("{cores}") && !share.argument.includes("\0");
  return typeof share?.environment === "string" && Object.keys(share).length === 1 &&
    !["JOBBALANCER_STATE_DIR", "BENCH_BUILD_DIR"].includes(share.environment) &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(share.environment);
}

function validate({ jobs, scored = true }) {
  if (!Array.isArray(jobs) || !jobs.length || typeof scored !== "boolean")
    throw new Error("Expected a nonempty jobs array and optional boolean scored");
  const ids = new Set();
  const label = value => typeof value === "string" && /^[\w-]+$/.test(value);
  for (const job of jobs) {
    if (!label(job?.id) || ids.has(job.id) || !label(job.kind) ||
        !Number.isSafeInteger(job.arrivalMs) || job.arrivalMs < 0 ||
        !Array.isArray(job.argv) || !job.argv[0] ||
        !job.argv.every(arg => typeof arg === "string" && !arg.includes("\0")) ||
        !validShare(job.share) || (job.expectedPeakBytes !== undefined &&
          (!Number.isSafeInteger(job.expectedPeakBytes) || job.expectedPeakBytes < 0)))
      throw new Error("Invalid job or duplicate id at index " + ids.size);
    ids.add(job.id);
  }
}

function command(job, cores, state, cwd) {
  const argv = [...job.argv];
  const env = { ...process.env, JOBBALANCER_STATE_DIR: state, BENCH_BUILD_DIR: cwd };
  if (job.share.argument) argv.push(job.share.argument.replaceAll("{cores}", String(cores)));
  if (job.share.environment) env[job.share.environment] = String(cores);
  return { argv, cwd, env };
}

async function schedule(jobs, meter, decide, state, builds, memoryLimitBytes) {
  const machine = { cores: availableParallelism(), memoryBytes: totalmem() };
  const pending = [...jobs].sort((a, b) => a.arrivalMs - b.arrivalMs);
  const waiting = [];
  const active = new Map();
  const results = [];
  const initialSwap = meter.swapBytes();
  const start = performance.now();
  const elapsed = () => performance.now() - start;

  function launch(job, cores) {
    const started = elapsed();
    const result = { id: job.id, kind: job.kind, cores, waitMs: started - job.arrivalMs };
    results.push(result);
    const cmd = command(job, cores, state, builds.get(job.id));
    const done = Promise.resolve().then(() => meter.execute(cmd, memoryLimitBytes)).then(reading => {
      const runMs = elapsed() - started;
      const { cpuMs, peakFootprintBytes, exitCode, signal, memoryKill } = reading;
      Object.assign(result, {
        runMs, cpuMs, averageCores: runMs ? cpuMs / runMs : 0,
        peakFootprintBytes, exitCode, signal, memoryKill: memoryKill || signal === "SIGKILL",
      });
      active.delete(job.id);
    });
    active.set(job.id, { job: { ...job, cores, started }, done });
  }

  while (pending.length || waiting.length || active.size) {
    const time = elapsed();
    while (pending.length && pending[0].arrivalMs <= time) waiting.push(pending.shift());
    const running = Array.from(active.values(), entry => entry.job);
    for (const { id, cores } of decide({ machine, running, waiting, time })) {
      const index = waiting.findIndex(job => job.id === id);
      if (index < 0) throw new Error("Policy selected a job that is not waiting");
      launch(waiting.splice(index, 1)[0], cores);
    }
    const events = Array.from(active.values(), entry => entry.done);
    const timer = new AbortController();
    if (pending.length) {
      const ms = Math.min(2 ** 31 - 1, Math.ceil(pending[0].arrivalMs - elapsed()));
      events.push(delay(ms, null, { signal: timer.signal }));
    }
    if (!events.length) throw new Error("Policy made no progress");
    try {
      await Promise.race(events);
    } catch (error) {
      await Promise.allSettled(Array.from(active.values(), entry => entry.done));
      throw error;
    } finally {
      timer.abort();
    }
  }
  const completionMs = elapsed();
  const cpuMs = results.reduce((sum, job) => sum + job.cpuMs, 0);
  return {
    completionMs, cpuMs, cpuUse: cpuMs / (completionMs * machine.cores),
    swapGrowthBytes: Math.max(0, meter.swapBytes() - initialSwap), jobs: results,
  };
}

export async function run({ policy, batch, out, memoryLimitBytes = 0 }, prepare = macMeter) {
  const decide = policyFor(policy);
  if (!batch || !out) throw new Error("Specify --batch <file> and --out <file>");
  if (!Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes < 0)
    throw new Error("Expected a nonnegative integer memory limit in bytes");
  const input = JSON.parse(await readFile(batch, "utf8"));
  validate(input);
  const scored = input.scored ?? true;
  const commit = checkout(scored);
  const root = await mkdtemp(join(tmpdir(), "jobbalancer-bench-"));
  try {
    const state = join(root, "state");
    await mkdir(state);
    const builds = new Map();
    for (const job of input.jobs) builds.set(job.id, await mkdtemp(join(root, "build-")));
    const meter = await prepare(root);
    const stats = await schedule(input.jobs, meter, decide, state, builds, memoryLimitBytes);
    const result = { policy, commit, scored, memoryLimitBytes, ...stats };
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(result, null, 2) + "\n");
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
