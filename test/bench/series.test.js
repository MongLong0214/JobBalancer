import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compare, disturbed, readSeries, report, verdict, voidRule } from "../../bench/series.js";

const job = { id: "privateProject", kind: "demo", argv: [process.execPath, "/secret/path"], arrivalMs: 0, share: "none" };
const batch = { scored: false, jobs: [job] };
const samples = (...values) => values.map((outsideCores, i) => ({ elapsedMs: (i + 1) * 1000, outsideCores }));

function result(completionMs) {
  return { completionMs, swapGrowthBytes: 1, outsideCoresSeries: [], outsideCores: 0,
    jobs: [{ id: job.id, waitMs: 1, exitCode: 0 }] };
}

function example() {
  return {
    config: { batch, history: [], memoryLimitBytes: 123, voidRule },
    pairs: Array.from({ length: 10 }, (_, i) => ({
      first: i % 2 ? "dynamic" : "fixed", fixed: result(10000),
      dynamic: result(i ? 9000 : 11000), kills: [],
    })),
  };
}

test("outside activity needs consecutive intervals and elapsed duration", () => {
  assert.equal(disturbed(samples(0, 9, 9, 9, 0), voidRule), true);
  assert.equal(disturbed(samples(6, 6, 0, 6, 6), voidRule), false);
  assert.equal(disturbed([{ elapsedMs: 4000, outsideCores: 12 }], voidRule), false);
  const short = samples(6, 6, 6);
  short[2].elapsedMs = 2999;
  assert.equal(disturbed(short, voidRule), false);
  for (const policy of ["fixed", "dynamic"]) {
    const series = example();
    series.pairs[0][policy].outsideCoresSeries = samples(...Array(100).fill(0), 9, 9, 9);
    assert.equal(verdict(series).count, 9);
    series.pairs[0][policy].jobs[0].memoryKill = true;
    const score = verdict(series);
    assert.equal(score.count, 10);
    assert.deepEqual(score.kills, [policy]);
    assert.equal(score.status, "FAIL");
  }
});

for (const policy of ["fixed", "dynamic"]) {
  test(policy + " job failures count with and without outside activity", () => {
    for (const busy of [false, true]) {
      const series = example();
      const pair = series.pairs[1];
      const failed = pair[policy].jobs[0];
      failed.waitMs = 42;
      if (busy) {
        failed.exitCode = null;
        failed.signal = "SIGTERM";
        pair[policy === "fixed" ? "dynamic" : "fixed"].outsideCoresSeries = samples(7, 7, 7);
      } else {
        failed.exitCode = 1;
      }
      const score = verdict(series);
      assert.equal(score.count, 10);
      assert.equal(score.wins, 9);
      assert.equal(score[policy].failureRate, 0.1);
      assert.equal(score[policy].longestWaitMs, 42);
      assert.equal(score.fixed.completionMs, 100000);
      assert.equal(score.dynamic.completionMs, 92000);
      assert.equal(score.status, policy === "fixed" ? "PASS" : "FAIL");
      assert.ok(report(series).includes("won — failed jobs (" + policy + ")"));
    }
  });
}

test("a disturbed pair lists failures under both policies", () => {
  const series = example();
  const pair = series.pairs[0];
  pair.fixed.outsideCoresSeries = samples(7, 7, 7);
  pair.fixed.jobs[0].exitCode = 1;
  pair.dynamic.jobs[0].exitCode = 2;
  assert.match(report(series), /lost — failed jobs \(fixed, dynamic\)/);
  assert.equal(verdict(series).status, "PASS");
});

test("nine wins pass even below the separate reduction target", () => {
  const series = example();
  series.pairs[0].fixed.outsideCores = 12;
  const score = verdict(series);
  assert.equal(score.status, "PASS");
  assert.equal(score.wins, 9);
  assert.equal(score.reduction, 0.08);
  assert.match(report(series), /8.00% \(missed\)/);
});

for (const [reason, change] of Object.entries({
  tie: pair => pair.dynamic.completionMs = 10000,
  swap: pair => pair.dynamic.swapGrowthBytes++,
  failure: pair => pair.dynamic.jobs[0].exitCode = 1,
  skipped: pair => pair.dynamic.jobs = [],
  missingFixed: pair => pair.fixed.jobs = [],
  wait: pair => pair.dynamic.jobs[0].waitMs++,
  fixedKill: pair => pair.fixed.jobs[0].memoryKill = true,
  dynamicKill: pair => pair.dynamic.jobs[0].memoryKill = true,
})) {
  test("fails independently on " + reason, () => {
    const series = example();
    change(series.pairs[1]);
    assert.equal(verdict(series).status, "FAIL");
  });
}

test("Markdown lists all attempts without echoing private inputs", () => {
  const series = example();
  series.pairs.push({ first: "fixed", kills: [], fixed: result(5000) }, structuredClone(series.pairs[0]));
  series.pairs[11].dynamic.outsideCoresSeries = samples(8, 8, 8);
  series.pairs[1].dynamic.hostname = "privateHost";
  series.pairs[2].fixed.jobs[0].memoryKill = true;
  const md = report(series);
  assert.match(md, /1 \| fixed \| 10.000 \| 11.000 \| lost/);
  assert.match(md, /memory kill \(fixed\)/);
  assert.match(md, /11 .*aborted/);
  assert.match(md, /12 .*void/);
  assert.match(md, /outside cores/);
  assert.match(md, /Fixed \| 100.000 \| 10 \| 10/);
  assert.doesNotMatch(md, /private|secret|argv|node|demo|\//i);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pair-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { file: join(dir, "series.json"), batch: join(dir, "batch.json"), history: join(dir, "seed.json") };
  await writeFile(options.batch, JSON.stringify(batch));
  await writeFile(options.history, JSON.stringify({ history: [{ kind: "demo", averageCores: 1, peakFootprintBytes: 5 }] }));
  return options;
}

function meter(peakFootprintBytes = 1, memoryKill = false) {
  return {
    idleMs: () => 0, busyMs: () => 0, swapBytes: () => 0, availableMemoryBytes: () => 1e9,
    execute: () => ({ cpuMs: 1, peakFootprintBytes, exitCode: 0, memoryKill }),
  };
}

test("a runner error is distinct from an interruption and both are replaced", async t => {
  const options = await fixture(t);
  await assert.rejects(compare(options, () => { throw new Error("private meter error"); }), /private meter error/);
  const series = readSeries(options.file);
  assert.match(report(series), /1 .*aborted \(runner error\)/);
  assert.doesNotMatch(report(series), /private meter error/);
  series.pairs.push({ first: "fixed", kills: [], fixed: result(5000) });
  series.pairs[1].fixed.jobs[0].exitCode = 1;
  await writeFile(options.file, JSON.stringify(series));
  const resumed = await compare(options, () => meter());
  assert.match(report(resumed), /2 .*aborted$/m);
  assert.equal(resumed.pairs.length, 3);
  assert.equal(verdict(resumed).count, 1);
  assert.equal(resumed.pairs[2].first, "fixed");
});

test("resume preserves finished pairs, replaces aborts and resets learned history", async t => {
  const options = await fixture(t);
  let calls = 0;
  await assert.rejects(compare({ ...options, pairs: 2 }, () => {
    assert.deepEqual(readSeries(options.file).config.voidRule, voidRule);
    if (++calls === 4) throw new Error("interrupted");
    return meter(90);
  }), /interrupted/);
  const original = readSeries(options.file);
  const resumed = await compare({ ...options, pairs: 2 }, () => meter());
  assert.deepEqual(resumed.pairs.slice(0, 2), original.pairs);
  assert.equal(verdict(resumed).rows[1].status, "aborted");
  assert.equal(verdict(resumed).count, 3);
  assert.deepEqual(resumed.pairs.map(p => p.first), ["fixed", "dynamic", "dynamic", "fixed"]);
  assert.equal(resumed.pairs[0].dynamic.history[0].peakFootprintBytes, 90);
  assert.equal(resumed.pairs[2].dynamic.history[0].peakFootprintBytes, 5);
  for (const p of resumed.pairs) {
    assert.equal(p.dynamic.memoryLimitBytes, 14 * 1024 ** 3);
    if (p.fixed) assert.equal(p.fixed.memoryLimitBytes, p.dynamic.memoryLimitBytes);
  }
});

test("resume replaces a void and stops at ten counted pairs", async t => {
  const options = await fixture(t);
  const series = await compare(options, () => meter());
  series.pairs = example().pairs;
  series.pairs[9].fixed.outsideCoresSeries = samples(7, 7, 7);
  await writeFile(options.file, JSON.stringify(series));
  const resumed = await compare({ ...options, pairs: 10 }, () => meter());
  assert.equal(resumed.pairs.length, 11);
  assert.equal(verdict(resumed).rows[9].status, "void");
  assert.deepEqual(resumed.pairs.slice(-2).map(p => p.first), ["dynamic", "dynamic"]);
  assert.deepEqual(resumed.pairs.filter((_, i) => i !== 9).map(p => p.first), example().pairs.map(p => p.first));
  assert.equal(verdict(resumed).count, 10);
  await compare(options, () => assert.fail("already complete"));
});

test("repeated voids exhaust the default attempt budget and resume in the same order", async t => {
  const options = await fixture(t);
  let now = 0, tick, calls = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; });
  const stopped = await compare(options, () => {
    assert.ok(++calls <= 6, "started a fourth attempt");
    return {
      ...meter(),
      busyMs: () => now * 8,
      execute() {
        now += 1500;
        tick();
        now += 1500;
        return meter().execute();
      },
    };
  });
  assert.deepEqual(verdict(stopped).rows.map(row => row.status), ["void", "void", "void"]);
  assert.match(report(stopped), /Stopped at the attempt limit \(3\)/);
  assert.doesNotMatch(report(readSeries(options.file)), /attempt limit/);
  const resumed = await compare({ ...options, pairs: 2, maxAttempts: 2 }, () => meter());
  assert.deepEqual(resumed.pairs.map(p => p.first), ["fixed", "fixed", "fixed", "fixed", "dynamic"]);
  assert.doesNotMatch(report(resumed), /attempt limit/);
});

test("a custom attempt limit includes counted pairs and must be a positive integer", async t => {
  const options = await fixture(t);
  for (const maxAttempts of [0, -1, 1.5, NaN]) {
    await assert.rejects(compare({ ...options, maxAttempts }, () => assert.fail("started")), /attempt limit/);
  }
  const stopped = await compare({ ...options, pairs: 2, maxAttempts: 1 }, () => meter());
  assert.equal(verdict(stopped).count, 1);
  assert.match(report(stopped), /Stopped at the attempt limit \(1\)/);
});

test("an interrupted kill counts once even if the other run never returns", async t => {
  const options = await fixture(t);
  let calls = 0;
  await assert.rejects(compare(options, () => {
    if (++calls === 2) throw new Error("interrupted");
    return meter(10, true);
  }), /interrupted/);
  const series = await compare(options, () => meter());
  assert.equal(series.pairs.length, 2);
  assert.equal(verdict(series).count, 2);
  assert.equal(verdict(series).status, "FAIL");
  assert.match(report(series), /memory kill \(fixed\)/);
});

test("refuses changes to each recorded input before launching work", async t => {
  const options = await fixture(t);
  const series = await compare(options, () => meter());
  for (const key of ["commit", "policyHash", "batch", "history", "memoryLimitBytes", "voidRule"]) {
    const changed = structuredClone(series);
    changed.config[key] = null;
    await writeFile(options.file, JSON.stringify(changed));
    await assert.rejects(compare(options, () => assert.fail("started")), /configuration changed/);
  }
});
