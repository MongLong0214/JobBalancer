import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { availableBytes } from "../../bench/mac.js";
import { fixed, policyFor } from "../../bench/policy.js";
import { run } from "../../bench/runner.js";

function job(id, share = "none", arrivalMs = 0) {
  return { id, kind: "demo", share, arrivalMs, argv: [process.execPath, "-v"] };
}

async function fixture(t, jobs) {
  const dir = await mkdtemp(join(tmpdir(), "bench-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const batch = join(dir, "batch.json");
  await writeFile(batch, JSON.stringify({ scored: false, jobs }));
  return { policy: "fixed", batch, out: join(dir, "result.json") };
}

test("fixed selects the first four and only refills free slots", () => {
  const waiting = ["a", "b", "c", "d", "e"].map(id => job(id, { argument: "-j{cores}" }));
  assert.equal(policyFor("fixed"), fixed);
  assert.deepEqual(fixed({ running: [], waiting }),
    ["a", "b", "c", "d"].map(id => ({ id, cores: 4 })));
  assert.deepEqual(fixed({ running: waiting.slice(0, 3), waiting: waiting.slice(3) }),
    [{ id: "d", cores: 4 }]);
  assert.deepEqual(fixed({ running: waiting.slice(0, 4), waiting: [waiting[4]] }), []);
});

test("dynamic CLI runs a custom batch on macOS",
  { skip: process.platform !== "darwin" }, async t => {
    const { batch, out } = await fixture(t, [job("demo")]);
    const child = spawnSync(process.execPath, [
      "bench/cli.js", "--policy", "dynamic", "--batch", batch, "--out", out,
    ], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(await readFile(out, "utf8"));
    assert.equal(result.policy, "dynamic");
    assert.equal(result.jobs[0].cores, null);
  });

test("dynamic learns peak maxima from an immutable runner result and the current run", async t => {
  const options = await fixture(t, [
    job("a", { argument: "-j{cores}" }), job("b", { environment: "BENCH_TEST_THREADS" }),
  ]);
  const history = join(dirname(options.out), "seed.json");
  const seed = JSON.stringify({ jobs: [90, 20].map(peakFootprintBytes =>
    ({ kind: "demo", peakFootprintBytes, averageCores: 1 })) });
  await writeFile(history, seed);
  await assert.rejects(run({ ...options, policy: "dynamic", history, out: history }), /separate output/);
  for (const peak of [120, 40]) {
    const result = await run({ ...options, policy: "dynamic", history }, () => ({
      idleMs: () => 0,
      availableMemoryBytes: () => 16 * 1024 ** 3,
      busyMs: () => 0,
      swapBytes: () => 0,
      execute({ argv, env }) {
        const first = argv.at(-1).startsWith("-j");
        if (first) assert.match(argv.at(-1), /^-j[1-9]\d*$/);
        else assert(Number(env.BENCH_TEST_THREADS) > 0);
        return { cpuMs: 1, peakFootprintBytes: first ? peak : 10, exitCode: 0 };
      },
    }));
    assert.equal(result.history[0].peakFootprintBytes, Math.max(90, peak));
    assert.equal(await readFile(history, "utf8"), seed);
  }
});

const GiB = 1024 ** 3;

test("dynamic admits both jobs with reclaimable cache included", async t => {
  const options = await fixture(t, ["a", "b"].map(id => ({
    ...job(id), expectedPeakBytes: 16 * GiB,
  })));
  let launched = 0;
  const available = availableBytes(78, 48 * GiB);
  assert.equal(available, Math.floor(37.44 * GiB));
  await run({ ...options, policy: "dynamic" }, () => ({
    cores: 4, busyMs: () => 0, idleMs: () => 0, swapBytes: () => 0,
    availableMemoryBytes: () => available,
    async execute() {
      launched++;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(launched, 2);
      return { cpuMs: 0, peakFootprintBytes: 16 * GiB, exitCode: 0 };
    },
  }));
});

for (const idle of [false, true]) {
  test(`dynamic retries after memory recovers, low CPU with idle cores = ${idle}`, async t => {
    const options = await fixture(t, [
      job("first", { argument: "-j{cores}" }), { ...job("next"), kind: "external" },
    ]);
    const history = join(dirname(options.out), "seed.json");
    await writeFile(history, JSON.stringify({ history: [
      { kind: "demo", averageCores: 3, peakFootprintBytes: GiB },
      { kind: "external", averageCores: 3, peakFootprintBytes: GiB },
    ] }));
    let tick, launched = 0, level = 0, idleMs = 0;
    t.mock.method(globalThis, "setInterval", (callback, ms) => {
      assert.equal(ms, 1000);
      tick = callback;
    });
    const result = await run({ ...options, policy: "dynamic", history }, () => ({
      cores: 4, busyMs: () => 0, idleMs: () => idleMs, swapBytes: () => 0,
      availableMemoryBytes: () => availableBytes(level, 48 * GiB),
      async execute(cmd, limit, progress) {
        if (++launched === 1) {
          if (idle) idleMs += 1000;
          progress({ cpuMs: 0, footprintBytes: GiB });
          tick();
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(launched, 1);
          level = 78;
          tick();
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(launched, idle ? 2 : 1);
          if (idle) idleMs += 1000;
        }
        return { cpuMs: 0, peakFootprintBytes: GiB, exitCode: 0 };
      },
    }));
    assert.equal(result.jobs[0].averageCores, 0);
    assert.equal(result.history.find(row => row.kind === "demo").averageCores, idle ? 0 : 3);
  });
}

test("macOS CLI writes results before returning failure",
  { skip: process.platform !== "darwin" }, async t => {
    const fail = { ...job("failure"), argv: [process.execPath, "-e", "process.exit(7)"] };
    const { batch, out } = await fixture(t, [fail, job("success")]);
    const child = spawnSync(process.execPath, [
      "bench/cli.js", "--policy", "fixed", "--batch", batch, "--out", out,
    ], { encoding: "utf8" });
    assert.equal(child.status, 1, child.stderr);
    const result = JSON.parse(await readFile(out, "utf8"));
    assert.deepEqual(result.jobs.map(j => j.exitCode), [7, 0]);
  });

test("records failures and kills, keeps scheduling, isolates jobs and runs", async t => {
  const options = await fixture(t, [
    job("later", "none", 5), job("fail", { argument: "-j{cores}" }),
    job("limit", { environment: "BENCH_TEST_THREADS" }),
    { ...job("external"), argv: [process.execPath, "--version"] }, job("ok"),
  ]);
  options.memoryLimitBytes = 100;
  const states = new Set(), builds = new Set();
  const prepare = () => {
    let swap = 10;
    return {
      busyMs: () => 100,
      swapBytes: () => swap += 5,
      async execute({ argv, cwd, env }, limit) {
        assert.equal(limit, 100);
        assert.equal(cwd, env.BENCH_BUILD_DIR);
        assert(!builds.has(cwd));
        builds.add(cwd);
        states.add(env.JOBBALANCER_STATE_DIR);
        assert.deepEqual(await readdir(cwd), []);
        assert.deepEqual(await readdir(env.JOBBALANCER_STATE_DIR), []);
        const base = { cpuMs: 3, peakFootprintBytes: 40, exitCode: 0, signal: null, memoryKill: false };
        if (argv.at(-1) === "-j4") return { ...base, exitCode: 7 };
        if (argv.at(-1) === "--version") return { ...base, exitCode: null, signal: "SIGKILL" };
        assert.deepEqual(argv, [process.execPath, "-v"]);
        if (env.BENCH_TEST_THREADS === "4")
          return { ...base, peakFootprintBytes: 101, memoryKill: true, exitCode: null, signal: "SIGKILL" };
        return base;
      },
    };
  };
  for (let i = 1; i <= 2; i++) {
    await run(options, prepare);
    const raw = await readFile(options.out, "utf8");
    assert(!raw.includes(process.execPath));
    assert(!raw.includes(tmpdir()));
    const result = JSON.parse(raw);
    assert.match(result.commit, /^[0-9a-f]{40}$/);
    assert.equal(result.policy, "fixed");
    assert.equal(result.cpuMs, 15);
    assert.equal(result.outsideCores, 0);
    assert(result.cpuUse > 0);
    assert(result.completionMs >= 5);
    assert.equal(result.swapGrowthBytes, 5);
    assert.deepEqual(result.jobs.map(j => j.id), ["fail", "limit", "external", "ok", "later"]);
    assert.deepEqual(result.jobs.map(j => j.cores), [4, 4, null, null, null]);
    assert.equal(result.jobs[0].exitCode, 7);
    assert.equal(result.jobs[1].peakFootprintBytes, 101);
    assert.deepEqual(result.jobs.map(j => j.memoryKill), [false, true, true, false, false]);
    for (const j of result.jobs) {
      assert.equal(j.kind, "demo");
      assert(j.waitMs >= 0 && j.runMs > 0);
      assert.equal(j.averageCores, 3 / j.runMs);
    }
    assert.equal(states.size, i);
    assert.equal(builds.size, i * 5);
  }
});

test("overlapping jobs subtract both CPU totals from machine busy time once", async t => {
  const options = await fixture(t, [job("a"), job("b")]);
  const readings = [1000, 1000, 1090];
  const result = await run(options, () => ({
    busyMs: () => readings.shift(),
    swapBytes: () => 0,
    execute: () => ({ cpuMs: 30, exitCode: 0 }),
  }));
  assert.equal(result.outsideCores, 30 / result.completionMs);
  for (const row of result.jobs) assert(!("outsideCores" in row));
});

test("outside samples retain completed CPU and subtract only new work from ongoing jobs", async t => {
  const options = await fixture(t, [job("long"), job("short")]);
  let tick;
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 1000);
    tick = callback;
  });
  let busy = 1000, launched = 0;
  const result = await run(options, () => ({
    busyMs: () => busy,
    swapBytes: () => 0,
    async execute(cmd, limit, progress) {
      if (launched++) return { cpuMs: 400, meterMs: 10, exitCode: 0 };
      progress({ cpuMs: 800, meterMs: 20 });
      busy += 1020;
      tick();
      // The short job starts and finishes before the next tick.
      await new Promise(resolve => setImmediate(resolve));
      progress({ cpuMs: 1300, meterMs: 30 });
      busy += 3920;
      tick();
      busy += 310;
      return { cpuMs: 1600, meterMs: 40, exitCode: 0 };
    },
  }));
  const [first, second, tail] = result.outsideCoresSeries;
  assert.equal(first.outsideCores, 200 / first.elapsedMs);
  assert.equal(second.outsideCores, 3000 / (second.elapsedMs - first.elapsedMs));
  assert.equal(tail.outsideCores, 0);
  assert.equal(tail.elapsedMs, result.completionMs);
  assert.equal(result.outsideCores, 3200 / result.completionMs);
  assert.equal(result.cpuMs, 2000);
});

function detached(script, delayMs = 0, beforeSpawn = "") {
  return [process.execPath, "-e", `
    ${beforeSpawn}
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" });
    child.unref();
    if (${delayMs}) setTimeout(() => process.exit(0), ${delayMs});
    else process.exit(0);
  `];
}

for (const delayMs of [0, 500]) {
  test(`macOS follows detached CPU work when the root exits after ${delayMs} ms`,
    { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
      const cpu = job("detached");
      cpu.argv = detached(`
        while (process.cpuUsage().user < 2000000) {
          for (let i = 0; i < 100000; ++i) {}
        }
      `, delayMs);
      const { jobs: [result] } = await run(await fixture(t, [cpu]));
      assert.equal(result.exitCode, 0);
      assert(result.runMs >= 1900, `ran for ${result.runMs} ms`);
      assert(result.cpuMs >= 1900 && result.cpuMs < 3000, `CPU ${result.cpuMs} ms`);
    });
}

test("macOS adds waited CPU exactly once to detached CPU",
  { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
    const cpu = job("mixed");
    const work = `
      const start = process.cpuUsage();
      for (;;) {
        const { user, system } = process.cpuUsage(start);
        if (user + system >= 1000000) break;
      }
    `;
    cpu.argv = detached(work, 0, `
      require("node:child_process").execFileSync(process.execPath,
        ["-e", ${JSON.stringify(work)}]);
    `);
    const { jobs: [result] } = await run(await fixture(t, [cpu]));
    assert.equal(result.exitCode, 0);
    assert(result.cpuMs >= 1900 && result.cpuMs < 2900, `CPU ${result.cpuMs} ms`);
  });

test("macOS enforces the memory limit after the root exits",
  { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
    const hog = job("orphan");
    hog.argv = detached(`
      setTimeout(() => { global.data = Buffer.alloc(256 * 1024 * 1024, 1); }, 300);
      setTimeout(() => {}, 10000);
    `);
    const memoryLimitBytes = 192 * 1024 * 1024;
    const { jobs: [result] } = await run({ ...await fixture(t, [hog]), memoryLimitBytes });
    assert.equal(result.exitCode, 0);
    assert(result.peakFootprintBytes > memoryLimitBytes);
    assert(result.memoryKill);
    assert(result.runMs < 10000);
  });

test("macOS measures exited child CPU and kills a detached memory hog",
  { skip: process.platform !== "darwin", timeout: 30000 }, async t => {
    const cpu = job("cpu");
    cpu.argv = [process.execPath, "-e", `
      require("node:child_process").execFileSync(process.execPath,
        ["-e", "while (process.cpuUsage().user < 200000) {}"]);
    `];
    const hog = job("hog");
    hog.argv = [process.execPath, "-e", `
      const child = require("node:child_process").spawn(process.execPath, ["-e",
        "global.data = Buffer.alloc(256 * 1024 * 1024, 1); setTimeout(() => {}, 10000)"
      ], { detached: true, stdio: "ignore" });
    `];
    const options = await fixture(t, [cpu, hog]);
    const memoryLimitBytes = 192 * 1024 * 1024;
    const { jobs } = await run({ ...options, memoryLimitBytes });
    assert.equal(jobs[0].exitCode, 0);
    assert(jobs[0].cpuMs >= 190);
    assert(jobs[1].peakFootprintBytes > memoryLimitBytes);
    assert.equal(jobs[1].signal, "SIGKILL");
    assert(jobs[1].memoryKill);
    assert(jobs[1].runMs < 10000);
  });
