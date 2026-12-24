import assert from "node:assert/strict";
import { test } from "node:test";
import { dynamic } from "../../bench/policy.js";

const GiB = 1024 ** 3;
const machine = { cores: 12, memoryBytes: 16 * GiB };
const a = { id: "a", kind: "unknown", share: "start" };
const b = { ...a, id: "b" };
const c = { ...a, id: "c" };

test("solo, simultaneous and later starts reuse idle and released cores", () => {
  const waiting = [c];
  assert.deepEqual(dynamic({ machine, running: [], waiting }), [{ id: "c", cores: 12 }]);
  assert.deepEqual(dynamic({ machine, running: [], waiting: [a, b] }),
    [{ id: "a", cores: 6 }, { id: "b", cores: 6 }]);
  const running = [{ ...a, cores: 8, averageCores: 3 }, { ...b, cores: 4, averageCores: 4 }];
  assert.deepEqual(dynamic({ machine, running, waiting }), [{ id: "c", cores: 5 }]);
  assert.deepEqual(dynamic({ machine, running: running.slice(0, 1), waiting }), [{ id: "c", cores: 9 }]);
});

test("unlimited jobs keep their command and Swift tests can outgrow the build share", () => {
  const history = new Map([
    ["external", { averageCores: 3, peakFootprintBytes: GiB }],
    ["swift-test", { averageCores: 4, peakFootprintBytes: GiB }],
  ]);
  const running = [{ ...a, kind: "swift-test", cores: 1, averageCores: 1 }];
  const waiting = [{ ...b, kind: "external", share: "none" }, c];
  assert.deepEqual(dynamic({ machine, history, running, waiting }),
    [{ id: "b", cores: null }, { id: "c", cores: 5 }]);
});

test("reserve room for predicted growth and an unknown peak without double-counting live bytes", () => {
  const history = new Map([["known", { peakFootprintBytes: 6 * GiB }]]);
  const running = [{ ...a, kind: "known", cores: 2, footprintBytes: 3 * GiB, expectedPeakBytes: 1 }];
  const decide = freeMemoryBytes => dynamic({
    machine: { ...machine, freeMemoryBytes }, history, running, waiting: [b, c],
  });
  // 3 GiB growth + 4 GiB default + 1 GiB reserve.
  assert.deepEqual(decide(8 * GiB - 1), []);
  assert.deepEqual(decide(8 * GiB).map(start => start.id), ["b"]);
});

test("a stream of small jobs cannot bypass a large head, even if it exceeds RAM", () => {
  const small = { ...a, expectedPeakBytes: 2 * GiB, cores: 1 };
  for (const expectedPeakBytes of [14 * GiB, 20 * GiB]) {
    const waiting = [{ ...b, expectedPeakBytes }];
    for (let i = 0; i < 10; i++) {
      waiting.push({ ...small, id: String(i) });
      assert.deepEqual(dynamic({ machine, running: [small], waiting }), []);
    }
    assert.deepEqual(dynamic({ machine, running: [], waiting }), [{ id: "b", cores: 12 }]);
  }
});
