import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dynamic, fixed } from "../../bench/policy.js";
import { coreLimits, validate } from "../../bench/runner.js";
import { generate, kinds, preflight, workload } from "../../bench/workloads.js";

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "workloads-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("mixed arrivals include a solo start and simultaneous jobs", async () => {
  const batch = JSON.parse(await readFile(new URL("../../bench/mixed.json", import.meta.url)));
  validate(batch);
  const { jobs } = batch;
  assert.deepEqual(new Set(jobs.map(job => job.kind)), new Set(kinds));
  assert.equal(jobs.filter(job => job.arrivalMs === 0).length, 1);
  assert(new Set(jobs.map(job => job.arrivalMs)).size < jobs.length);
  for (const changes of [{ kind: "unknown" }, { arrivalMs: -1 }, { arrivalMs: 0.5 },
    { share: "none" }, { argv: [] }, { id: jobs[1].id }]) {
    assert.throws(() => validate({ jobs: [{ ...jobs[0], ...changes }, jobs[1]] }), /Invalid job/);
  }
});

// Hold service times constant to isolate queueing effects from workload scaling.
function simulate(jobs, decide) {
  const machine = { cores: 12, memoryBytes: 64 * 1024 ** 3 };
  const seconds = { "swift-build": 36, "swift-test": 39, numeric: 76, encode: 62, serial: 66, memory: 45 };
  const pending = jobs.map(job => ({
    ...job, share: ["serial", "memory"].includes(job.kind) ? "none" : "start",
  })).sort((a, b) => a.arrivalMs - b.arrivalMs);
  const lastArrival = pending.at(-1).arrivalMs;
  const waiting = [];
  let running = [], time = 0, longestWait = 0;
  let queued = false, laterSolo = false, queuedAgain = false, memoryOverlap = false;
  while (pending.length || waiting.length || running.length) {
    while (pending.length && pending[0].arrivalMs <= time) waiting.push(pending.shift());
    for (const { id, cores } of decide({ machine, running, waiting, time })) {
      const job = waiting.shift();
      assert.equal(id, job.id);
      longestWait = Math.max(longestWait, time - job.arrivalMs);
      running.push({ ...job, cores, end: time + seconds[job.kind] * 1000 });
    }
    if (waiting.length) {
      queued = true;
      if (laterSolo) queuedAgain = true;
    }
    if (queued && running.length === 1 && pending.length) laterSolo = true;
    if (running.filter(job => job.kind === "memory").length >= 2) memoryOverlap = true;
    time = Math.min(pending[0]?.arrivalMs ?? Infinity, ...running.map(job => job.end));
    assert(Number.isFinite(time));
    running = running.filter(job => job.end > time);
  }
  return { memoryOverlap, queuedAgain, time, longestWait, lastArrival, seconds };
}

test("fixed queues both bursts and finishes the mixed batch in 8–12 minutes", async () => {
  const { jobs } = JSON.parse(await readFile(new URL("../../bench/mixed.json", import.meta.url)));
  const { memoryOverlap, queuedAgain, time, longestWait, lastArrival, seconds } = simulate(jobs, fixed);
  assert(memoryOverlap && queuedAgain);
  assert(longestWait > 0);
  assert(time >= 480000 && time <= 720000, `finished at ${time} ms`);
  assert(time - lastArrival > Math.max(...Object.values(seconds)) * 1000);
});

test("dynamic reduces the longest simulated mixed batch wait", async t => {
  const { jobs } = JSON.parse(await readFile(new URL("../../bench/mixed.json", import.meta.url)));
  const baseline = simulate(jobs, fixed).longestWait;
  const adaptive = simulate(jobs, dynamic).longestWait;
  t.diagnostic(`Longest wait in ms: fixed ${baseline}, dynamic ${adaptive}`);
  assert(adaptive < baseline);
});

test("build and test generate identical packages and Python inputs repeat", async t => {
  async function sources(kind) {
    const cwd = await directory(t);
    await generate(kind, cwd);
    const files = await readdir(cwd, { recursive: true });
    const contents = {};
    for (const file of files.filter(name => /\.(swift|py)$/.test(name))) {
      contents[file] = await readFile(join(cwd, file), "utf8");
    }
    return contents;
  }
  const pkg = await sources("swift-build");
  assert.match(pkg["Package.swift"], /testTarget/);
  assert.match(pkg["Package.swift"], /platforms: \[\.macOS\(\.v14\)\]/);
  const tests = pkg["Tests/KernelTests/KernelTests.swift"];
  assert.match(tests, /import Testing/);
  assert.match(tests, /@Test func testBlock0/);
  assert.match(tests, /#expect\(Block0\.step0\(x\) == expected\)/);
  assert.doesNotMatch(tests, /XCTest/);
  assert.deepEqual(pkg, await sources("swift-test"));
  for (const kind of ["numeric", "serial"]) {
    const first = await sources(kind);
    assert(first[`${kind}.py`]);
    assert.deepEqual(first, await sources(kind));
  }
  const input = cores => {
    const argv = workload("encode", cores);
    return argv[argv.indexOf("-i") + 1];
  };
  assert.equal(input(1), input(8));
});

test("preflight identifies missing tools even for later arrivals", () => {
  const jobs = [{ kind: "serial" }, { kind: "numeric" }];
  assert.throws(() => preflight(jobs, ".", (_, args) => {
    if (args.includes("-c")) throw new Error("import failed");
    return "Python";
  }), /NumPy/);
  assert.throws(() => preflight([...jobs, { kind: "encode" }], ".", () => ""), /libx264/);
  assert.throws(() => preflight([...jobs, { argv: ["missing-bench-tool-42"] }], "."), /missing-bench-tool-42/);
});

test("only swift-test needs Testing.framework under the selected developer directory", async t => {
  const root = await directory(t);
  const frameworks = join(root, "Library/Developer/Frameworks");
  const exec = (tool, args) => {
    if (tool !== "xcode-select") return "";
    assert.deepEqual(args, ["-p"]);
    return root + "\n";
  };
  const jobs = [{ kind: "swift-build" }];
  preflight(jobs, root, exec);
  jobs.push({ kind: "swift-test" });
  assert.throws(() => preflight(jobs, root, exec), /Testing\.framework/);
  await mkdir(join(frameworks, "Testing.framework"), { recursive: true });
  assert.equal(preflight(jobs, root, exec).frameworks, frameworks);
});

test("a filtered sweep preflights only selected kinds and clamps negative outside load", async t => {
  const out = join(await directory(t), "limits.json");
  const meter = {
    busyMs: () => 500,
    swapBytes: () => 0,
    execute: () => ({ cpuMs: 3, exitCode: 0 }),
  };
  const result = await coreLimits(out, ["serial"], () => meter, jobs => {
    assert(jobs.every(job => job.kind === "serial"));
    return {};
  });
  assert.deepEqual(result.jobs.map(job => job.limit), [1, 2, 4, 8, "all"]);
  assert(result.jobs.every(job => job.outsideCores === 0));
  await assert.rejects(coreLimits(out, ["unknown"]), /--kinds/);
  await assert.rejects(coreLimits(out, ["serial", "serial"]), /--kinds/);
});

test("explicit memory sweep repeats the same command without a share", async t => {
  const out = join(await directory(t), "memory.json");
  const result = await coreLimits(out, ["memory"], () => ({
    busyMs: () => 0,
    swapBytes: () => 0,
    execute({ argv }) {
      assert.deepEqual(argv, workload("memory", 8));
      assert.equal(argv[0], process.execPath);
      return { cpuMs: 0, exitCode: 0 };
    },
  }));
  assert.deepEqual(result.jobs.map(job => job.limit), [1, 2, 4, 8, "all"]);
  assert(result.jobs.every(job => job.cores === null));
});

test("core sweep runs in isolation, passes limits and retains actual CPU usage", async t => {
  const out = join(await directory(t), "limits.json");
  const commands = [];
  let busy = false;
  let machineMs = 200;
  const meter = {
    busyMs: () => machineMs,
    swapBytes: () => 0,
    async execute(cmd) {
      assert(!busy);
      busy = true;
      commands.push(cmd);
      await new Promise(resolve => setImmediate(resolve));
      busy = false;
      machineMs += 12;
      return { cpuMs: 7, exitCode: 0, signal: null, memoryKill: false };
    },
  };
  const frameworks = "/Mock Developer/Library/Developer/Frameworks";
  await coreLimits(out, undefined, () => meter, () => ({ blas: "accelerate", frameworks }));
  const raw = await readFile(out, "utf8");
  assert(!raw.includes(frameworks));
  const result = JSON.parse(raw);
  assert.equal(result.blas, "accelerate");
  assert.equal(new Set(commands.map(cmd => cmd.cwd)).size, commands.length);
  assert(!result.jobs.some(job => job.kind === "memory"));
  for (const kind of kinds.filter(kind => kind !== "memory")) {
    assert.deepEqual(result.jobs.filter(j => j.kind === kind).map(j => j.limit), [1, 2, 4, 8, "all"]);
  }
  for (const [i, job] of result.jobs.entries()) {
    const { argv, env, cwd } = commands[i];
    const n = String(job.limit === "all" ? availableParallelism() : job.limit);
    assert.equal(job.averageCores, 7 / job.runMs);
    assert.equal(job.outsideCores, 5 / job.runMs);
    if (job.kind.startsWith("swift-")) {
      assert.deepEqual(argv.slice(0, 4), ["swift", job.kind.slice(6), "-j", n]);
      assert.equal(argv[argv.indexOf("--scratch-path") + 1], join(cwd, "scratch"));
      assert.equal(env.CLANG_MODULE_CACHE_PATH, join(cwd, "clang-cache"));
      assert.equal(env.SWIFTPM_MODULECACHE_OVERRIDE, join(cwd, "swift-cache"));
      if (job.kind === "swift-test") {
        assert(!argv.includes("--num-workers"));
        assert.deepEqual(argv.slice(argv.indexOf("--disable-xctest")), [
          "--disable-xctest", "--enable-swift-testing", "--parallel",
          "-Xswiftc", "-F", "-Xswiftc", frameworks,
          "-Xlinker", "-F", "-Xlinker", frameworks,
          "-Xlinker", "-rpath", "-Xlinker", frameworks,
        ]);
      }
    } else if (job.kind === "numeric") {
      assert.equal(env.OMP_NUM_THREADS, n);
      assert.equal(env.OPENBLAS_NUM_THREADS, n);
    } else if (job.kind === "serial") {
      assert.equal(job.cores, null);
      assert.deepEqual(argv, ["python3", "-B", "serial.py"]);
      assert.equal(env.OMP_NUM_THREADS, process.env.OMP_NUM_THREADS);
      assert.equal(env.OPENBLAS_NUM_THREADS, process.env.OPENBLAS_NUM_THREADS);
    } else {
      assert.equal(argv[argv.indexOf("-threads") + 1], n);
      assert.match(argv[argv.indexOf("-i") + 1], /^testsrc2=/);
    }
  }
});
