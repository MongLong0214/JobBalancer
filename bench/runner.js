import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { macMeter } from "./mac.js";
import { estimateCores, policyFor, SAMPLE_MS } from "./policy.js";
import { generate, kinds, preflight, workload } from "./workloads.js";

export function checkout(scored) {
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

export function validate({ jobs, scored = true }) {
  if (!Array.isArray(jobs) || !jobs.length || typeof scored !== "boolean")
    throw new Error("Expected a nonempty jobs array and optional boolean scored");
  const ids = new Set();
  const label = value => typeof value === "string" && /^[\w-]+$/.test(value);
  for (const job of jobs) {
    const validCommand = job?.argv === undefined
      ? kinds.includes(job?.kind) && job.share === undefined
      : Array.isArray(job.argv) && job.argv[0] &&
        job.argv.every(arg => typeof arg === "string" && !arg.includes("\0")) &&
        validShare(job.share);
    if (!label(job?.id) || ids.has(job.id) || !label(job.kind) ||
        !Number.isSafeInteger(job.arrivalMs) || job.arrivalMs < 0 ||
        !validCommand || (job.expectedPeakBytes !== undefined &&
          (!Number.isSafeInteger(job.expectedPeakBytes) || job.expectedPeakBytes < 0)))
      throw new Error("Invalid job or duplicate id at index " + ids.size);
    ids.add(job.id);
  }
}

function command(job, cores, state, cwd) {
  const env = { ...process.env, JOBBALANCER_STATE_DIR: state, BENCH_BUILD_DIR: cwd };
  if (!job.argv) return { argv: workload(job.kind, cores, cwd, env, job.frameworks), cwd, env };
  const argv = [...job.argv];
  if (job.share.argument) argv.push(job.share.argument.replaceAll("{cores}", String(cores)));
  if (job.share.environment) env[job.share.environment] = String(cores);
  return { argv, cwd, env };
}

function outsideCores(before, after, cpuMs, elapsedMs) {
  return elapsedMs > 0 ? Math.max(0, after - before - cpuMs) / elapsedMs : 0;
}

function learn(history, { kind, peakFootprintBytes, averageCores }) {
  const previous = history.get(kind);
  history.set(kind, {
    kind, peakFootprintBytes: Math.max(previous?.peakFootprintBytes ?? 0, peakFootprintBytes),
    averageCores,
  });
}

// A previous runner result is a read-only seed. Each run owns its own copy.
export async function loadHistory(path, out) {
  const history = new Map();
  if (path === undefined) return history;
  const source = await stat(path);
  const target = await stat(out).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (target && source.dev === target.dev && source.ino === target.ino)
    throw new Error("--history requires a separate output file");
  const seed = JSON.parse(await readFile(path, "utf8"));
  const rows = seed?.history ?? seed?.jobs;
  if (!Array.isArray(rows)) throw new Error("Expected a runner result for --history");
  for (const row of rows) {
    if (typeof row?.kind !== "string" || !Number.isSafeInteger(row.peakFootprintBytes) ||
        row.peakFootprintBytes < 0 || !Number.isFinite(row.averageCores) || row.averageCores < 0)
      throw new Error("Invalid history reading");
    learn(history, row);
  }
  return history;
}

async function schedule(jobs, meter, decide, state, builds, memoryLimitBytes, history, onKill) {
  const machine = { cores: meter.cores ?? availableParallelism(), memoryBytes: totalmem() };
  const pending = [...jobs].sort((a, b) => a.arrivalMs - b.arrivalMs);
  const waiting = [];
  const active = new Map();
  const results = [];
  const initialSwap = meter.swapBytes();
  const initialBusy = meter.busyMs();
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const outsideCoresSeries = [];
  let ownMs = 0, previousOwn = 0, previousBusy = initialBusy, previousTime = 0;
  let wakeWaiting;
  let afterIdleGap = false;

  function sample() {
    const elapsedMs = elapsed();
    const busy = meter.busyMs();
    outsideCoresSeries.push({
      elapsedMs,
      outsideCores: outsideCores(previousBusy, busy, ownMs - previousOwn, elapsedMs - previousTime),
    });
    previousTime = elapsedMs;
    previousBusy = busy;
    previousOwn = ownMs;
    wakeWaiting?.();
  }

  function launch(job, cores) {
    const busy = active.size === 0 ? meter.busyMs() : undefined;
    const started = elapsed();
    const result = { id: job.id, kind: job.kind, cores, waitMs: started - job.arrivalMs };
    if (job.limit !== undefined && !job.argv) result.limit = job.limit;
    const launched = results.push(result);
    const cmd = command(job, cores, state, builds.get(job.id));
    // Replace this job's cumulative reading, retaining its final CPU after exit.
    let accounted = 0;
    const live = { ...job, cores, started, averageCores: undefined, footprintBytes: 0 };
    const initialIdle = history && meter.idleMs();
    let lastIdle = initialIdle, lastDuration = 0;
    function progress({ cpuMs, meterMs = 0, footprintBytes }, final = false) {
      const duration = elapsed() - started;
      if (history) {
        if (duration > lastDuration || final) {
          const idle = meter.idleMs();
          // Check both the cumulative CPU window and the newest interval.
          const idleCores = duration > lastDuration ? Math.min((idle - initialIdle) / duration,
            (idle - lastIdle) / (duration - lastDuration)) : 0;
          const average = duration ? cpuMs / duration : 0;
          live.averageCores = estimateCores(live, history, average, idleCores / machine.cores, final);
          lastIdle = idle;
          lastDuration = duration;
        }
        live.footprintBytes = footprintBytes;
      }
      const total = cpuMs + meterMs;
      ownMs += total - accounted;
      accounted = total;
      return duration;
    }
    const done = Promise.resolve().then(() => meter.execute(cmd, memoryLimitBytes, progress)).then(reading => {
      const { cpuMs, peakFootprintBytes, exitCode, signal, memoryKill } = reading;
      const killed = memoryKill || signal === "SIGKILL";
      if (killed) onKill?.();
      const runMs = progress(reading, true);
      // A peer may have started and finished before this job returned.
      if (busy !== undefined && results.length === launched)
        result.outsideCores = outsideCores(busy, meter.busyMs(), accounted, runMs);
      Object.assign(result, {
        runMs, cpuMs, averageCores: runMs ? cpuMs / runMs : 0,
        peakFootprintBytes, exitCode, signal, memoryKill: killed,
      });
      if (history) learn(history, { ...result, averageCores: live.averageCores });
      active.delete(job.id);
    });
    active.set(job.id, { job: live, done });
  }

  const interval = setInterval(sample, SAMPLE_MS);
  try {
    while (pending.length || waiting.length || active.size) {
      const time = elapsed();
      while (pending.length && pending[0].arrivalMs <= time) waiting.push(pending.shift());
      const running = Array.from(active.values(), entry => entry.job);
      if (history && waiting.length) machine.freeMemoryBytes = meter.availableMemoryBytes(afterIdleGap);
      for (const { id, cores } of decide({ machine, running, waiting, time, history })) {
        const index = waiting.findIndex(job => job.id === id);
        if (index < 0) throw new Error("Policy selected a job that is not waiting");
        launch(waiting.splice(index, 1)[0], cores);
      }
      const events = Array.from(active.values(), entry => entry.done);
      afterIdleGap = active.size === 0;
      if (history && waiting.length && active.size)
        events.push(new Promise(resolve => { wakeWaiting = resolve; }));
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
        wakeWaiting = undefined;
        timer.abort();
      }
    }
  } finally {
    clearInterval(interval);
  }
  sample();
  const completionMs = previousTime;
  const cpuMs = results.reduce((sum, job) => sum + job.cpuMs, 0);
  return {
    completionMs, cpuMs, machineCores: machine.cores, cpuUse: cpuMs / (completionMs * machine.cores),
    outsideCores: outsideCores(initialBusy, previousBusy, ownMs, completionMs),
    outsideCoresSeries,
    swapGrowthBytes: Math.max(0, meter.swapBytes() - initialSwap), jobs: results,
  };
}

export async function run({ policy, batch, out, history, memoryLimitBytes = 0 }, prepare = macMeter) {
  const decide = policyFor(policy);
  if (!batch || !out) throw new Error("Specify --batch <file> and --out <file>");
  if (!Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes < 0)
    throw new Error("Expected a nonnegative integer memory limit in bytes");
  const input = JSON.parse(await readFile(batch, "utf8"));
  validate(input);
  if (history !== undefined && policy !== "dynamic") throw new Error("--history requires --policy dynamic");
  const seed = policy === "dynamic" ? await loadHistory(history, out) : undefined;
  return runBatch(input.jobs, input.scored ?? true, policy, decide, out, memoryLimitBytes, prepare, { history: seed });
}

export async function coreLimits(out, selected = kinds.filter(kind => kind !== "memory"), prepare = macMeter, check = preflight) {
  if (!out) throw new Error("Specify --out <file>");
  if (!selected.length || selected.some(kind => !kinds.includes(kind)) || new Set(selected).size !== selected.length)
    throw new Error("Specify distinct --kinds from " + kinds.join(","));
  const jobs = selected.flatMap(kind => [1, 2, 4, 8, "all"].map(limit => ({
    id: `${kind}-${limit}`, kind, arrivalMs: 0, limit,
  })));
  function alone({ machine, running, waiting }) {
    if (running.length || !waiting.length) return [];
    const { id, share, limit } = waiting[0];
    return [{ id, cores: share === "none" ? null : limit === "all" ? machine.cores : limit }];
  }
  return runBatch(jobs, false, "core-limits", alone, out, 0, prepare, { check });
}

export function runTrial({ batch, commit, memoryLimitBytes, history }, policy, save, onKill, prepare = macMeter) {
  const seed = policy === "dynamic" ? new Map(structuredClone(history)) : undefined;
  return runBatch(structuredClone(batch.jobs), batch.scored ?? true, policy, policyFor(policy),
    undefined, memoryLimitBytes, prepare, { history: seed, expectedCommit: commit, save, onKill });
}

async function runBatch(jobs, scored, policy, decide, out, memoryLimitBytes, prepare,
  { check = preflight, history, expectedCommit, save, onKill }) {
  const commit = checkout(scored);
  if (expectedCommit && commit !== expectedCommit) throw new Error("Series commit changed");
  const root = await mkdtemp(join(tmpdir(), "jobbalancer-bench-"));
  try {
    const state = join(root, "state");
    await mkdir(state);
    const { blas, frameworks } = check(jobs, root);
    const builds = new Map();
    for (const job of jobs) {
      const cwd = await mkdtemp(join(root, "build-"));
      builds.set(job.id, cwd);
      if (!job.argv) {
        if (job.kind === "swift-test") job.frameworks = frameworks;
        job.share = job.kind === "serial" || job.kind === "memory" ? "none" : "start";
        await generate(job.kind, cwd);
      }
    }
    const meter = await prepare(root);
    const stats = await schedule(jobs, meter, decide, state, builds, memoryLimitBytes, history, onKill);
    const result = { policy, commit, scored, memoryLimitBytes, blas, ...stats };
    if (history) result.history = [...history.values()];
    if (save) save(result);
    else {
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify(result, null, 2) + "\n");
    }
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
