// Waiting jobs are in arrival order, with ties broken by batch order.
export function fixed({ machine, running, waiting, time }) {
  return waiting.slice(0, Math.max(0, 4 - running.length)).map(job => ({
    id: job.id,
    cores: job.share === "none" ? null : 4,
  }));
}

const UNKNOWN_PEAK = 4 * 1024 ** 3; // Allow for a multi-GiB working set before the first sample.
const RESERVE = 1024 ** 3; // Leave headroom for the OS and growth between samples.
const UNKNOWN_CORES = 1; // Assume one worker for commands without a limit.
const INITIAL_USE = 0.5; // Leave room for overlap while a new parallel job ramps up.
const TEST_CORES = 2; // Allow concurrent tests even with a single build worker.
const MIN_IDLE_FRACTION = 0.5; // A few idle cores can coexist with CPU starvation.
export const SAMPLE_MS = 1000; // Recheck blocked jobs at the machine sampling cadence.

function demand(job, history, live = false) {
  const observed = history.get(job.kind)?.averageCores;
  const limit = live ? job.cores ?? 1 : 1;
  const usage = live ? job.averageCores : undefined;
  if (job.share === "none") return Math.max(1, usage ?? observed ?? UNKNOWN_CORES);
  // -j controls compilation only. A quiet build doesn't bound the test phase.
  if (job.kind === "swift-test")
    return Math.max(1, observed ?? TEST_CORES, usage ?? limit * INITIAL_USE);
  return Math.max(1, usage ?? Math.min(limit, observed ?? limit * INITIAL_USE));
}

export function estimateCores(job, history, average, idleFraction, learning = false) {
  if (idleFraction >= MIN_IDLE_FRACTION) return average;
  const prior = demand(job, history, true);
  // A narrow grant can hide a larger estimate learned from another run.
  return Math.max(average, prior, learning ? history.get(job.kind)?.averageCores ?? 0 : 0);
}

// History is indexed by kind. Grants are immutable, but actual usage may be lower.
export function dynamic({ machine, running, waiting, history = new Map() }) {
  const peak = job => history.get(job.kind)?.peakFootprintBytes ?? job.expectedPeakBytes ?? UNKNOWN_PEAK;

  let bytes = (machine.freeMemoryBytes ?? machine.memoryBytes) - RESERVE;
  let cores = machine.cores;
  for (const job of running) {
    // Live allocations have already been deducted from free memory.
    const current = job.footprintBytes ?? 0;
    bytes -= Math.max(peak(job), current) - (machine.freeMemoryBytes === undefined ? 0 : current);
    cores -= demand(job, history, true);
  }

  // Admit a FIFO prefix at minimum shares. Drain for a blocked head, even
  // when smaller jobs fit, and always let the head run on an idle machine.
  const starts = [];
  let adjustable = 0;
  for (const job of waiting) {
    const required = Math.ceil(demand(job, history));
    if ((running.length || starts.length) && (peak(job) > bytes || required > cores)) break;
    bytes -= peak(job);
    cores -= required;
    const share = job.share !== "none";
    starts.push({ id: job.id, cores: share ? Math.min(required, machine.cores) : null });
    if (share) adjustable++;
  }
  for (const start of starts) {
    if (start.cores === null || cores < 1) continue;
    const extra = Math.ceil(Math.floor(cores) / adjustable);
    adjustable--;
    start.cores += extra;
    cores -= extra;
  }
  return starts;
}

export function policyFor(name) {
  if (name === "fixed") return fixed;
  if (name === "dynamic") return dynamic;
  throw new Error("Unknown policy. Use --policy fixed or dynamic");
}
