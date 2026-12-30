import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { machineReader } from "../engine/machine.js";

const GiB = 1024 ** 3;
const desktop = {
  performanceCores: 8, efficiencyCores: 4, memoryBytes: 51539607552,
  memoryLevel: 79, pressureLevel: 1, swapBytes: 5068947456,
};
const small = {
  performanceCores: 2, efficiencyCores: 0, memoryBytes: 4 * GiB,
  memoryLevel: 25, pressureLevel: 1, swapBytes: GiB,
};

test("machine capacity uses physical cores and the kernel's available percentage", () => {
  assert.deepEqual(machineReader()(desktop), {
    performanceCores: 8, efficiencyCores: 4, cores: 12,
    memoryBytes: 48 * GiB, freeBytes: Math.floor(48 * GiB * 0.79),
  });
  assert.deepEqual(machineReader()(small), {
    performanceCores: 2, efficiencyCores: 0, cores: 2,
    memoryBytes: 4 * GiB, freeBytes: GiB,
  });
});

test("only positive swap growth within ten minutes reduces available memory", () => {
  const read = machineReader();
  const sample = (now, swapBytes) => read({ ...small, swapBytes }, now).freeBytes;
  assert.equal(sample(0, GiB), GiB);
  assert.equal(sample(1000, 1.5 * GiB), GiB / 2);
  assert.equal(sample(600000, 3 * GiB), 0);
  assert.equal(sample(600001, 1.75 * GiB), 0.75 * GiB);
  assert.equal(sample(610000, GiB), GiB);
  assert.equal(sample(1300000, 3 * GiB), GiB);
});

test("warning and critical pressure leave no free bytes", () => {
  const read = machineReader();
  for (const pressureLevel of [2, 4])
    assert.equal(read({ ...desktop, pressureLevel }).freeBytes, 0);
  assert.ok(read(desktop).freeBytes > 0);
});

test("the macOS probe measures a process tree and excludes zombies", {
  skip: process.platform !== "darwin",
}, async t => {
  const dir = mkdtempSync("probe-");
  t.after(() => rmSync(dir, { recursive: true }));
  const probe = join(dir, "probe");
  execFileSync("cc", ["-O2", "native/probe.c", "-o", probe]);
  const sample = (...pids) => JSON.parse(execFileSync(probe, pids.map(String)));
  const machine = sample();
  assert.equal(machine.memoryBytes, totalmem());
  assert.ok(machine.performanceCores > 0 && machine.efficiencyCores >= 0);
  assert.ok(machine.memoryLevel >= 0 && machine.memoryLevel <= 100);
  assert.ok(machine.pressureLevel > 0 && machine.swapBytes >= 0);
  assert.deepEqual(machine.processes, []);

  const child = spawn(process.execPath, ["-e", [
    "global.data = Buffer.alloc(32 * 1024 ** 2, 1)",
    "console.log('ready')",
    "process.stdin.resume()",
  ].join("\n")]);
  t.after(() => child.kill());
  await once(child.stdout, "data");
  // Keep the event loop blocked so libuv cannot reap this child until after the probe.
  const zombie = spawn("true");
  const state = () => execFileSync("ps", ["-o", "stat=", "-p", String(zombie.pid)], { encoding: "utf8" });
  const deadline = performance.now() + 2000;
  while (!state().includes("Z")) assert.ok(performance.now() < deadline);

  const [tree, leaf, dead] = sample(process.pid, child.pid, zombie.pid).processes;
  assert.equal(tree.pid, process.pid);
  assert.ok(tree.alive && tree.startTime > 0);
  assert.equal(sample(process.pid).processes[0].startTime, tree.startTime);
  assert.ok(leaf.alive && leaf.footprintBytes > 0 && leaf.cpuMs > 0);
  assert.deepEqual(leaf.ancestors.slice(0, 2), [process.pid, process.ppid]);
  assert.deepEqual(tree.ancestors, leaf.ancestors.slice(1));
  assert.ok(tree.footprintBytes > leaf.footprintBytes && tree.cpuMs > leaf.cpuMs);
  assert.equal(dead.alive, false);
});
