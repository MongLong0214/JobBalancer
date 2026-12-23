import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
  assert.match(pkg["Tests/KernelTests/KernelTests.swift"], /XCTAssertEqual/);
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

test("core sweep runs in isolation, passes limits and retains actual CPU usage", async t => {
  const out = join(await directory(t), "limits.json");
  const commands = [];
  let busy = false;
  const meter = {
    swapBytes: () => 0,
    async execute(cmd) {
      assert(!busy);
      busy = true;
      commands.push(cmd);
      await new Promise(resolve => setImmediate(resolve));
      busy = false;
      return { cpuMs: 7, exitCode: 0, signal: null, memoryKill: false };
    },
  };
  await coreLimits(out, () => meter, () => "accelerate");
  const result = JSON.parse(await readFile(out));
  assert.equal(result.blas, "accelerate");
  assert.equal(new Set(commands.map(cmd => cmd.cwd)).size, commands.length);
  for (const kind of kinds) {
    assert.deepEqual(result.jobs.filter(j => j.kind === kind).map(j => j.limit), [1, 2, 4, 8, "all"]);
  }
  for (const [i, job] of result.jobs.entries()) {
    const { argv, env, cwd } = commands[i];
    const n = String(job.limit === "all" ? availableParallelism() : job.limit);
    assert.equal(job.averageCores, 7 / job.runMs);
    if (job.kind.startsWith("swift-")) {
      assert.deepEqual(argv.slice(0, 4), ["swift", job.kind.slice(6), "-j", n]);
      assert.equal(argv[argv.indexOf("--scratch-path") + 1], join(cwd, "scratch"));
      assert.equal(env.CLANG_MODULE_CACHE_PATH, join(cwd, "clang-cache"));
      assert.equal(env.SWIFTPM_MODULECACHE_OVERRIDE, join(cwd, "swift-cache"));
      if (job.kind === "swift-test")
        assert.deepEqual(argv.slice(-3), ["--parallel", "--num-workers", n]);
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
