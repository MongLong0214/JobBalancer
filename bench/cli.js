import { parseArgs } from "node:util";
import { coreLimits, run } from "./runner.js";

try {
  const { values } = parseArgs({
    options: {
      policy: { type: "string", default: "fixed" },
      batch: { type: "string" },
      out: { type: "string" },
      history: { type: "string" },
      "core-limits": { type: "boolean" },
      kinds: { type: "string" },
      "memory-limit-bytes": { type: "string" },
    },
  });
  if (values["core-limits"] && (values.batch || values.history || values.policy !== "fixed" || values["memory-limit-bytes"]))
    throw new Error("Use --core-limits with --out and optional --kinds");
  if (!values["core-limits"] && values.kinds !== undefined)
    throw new Error("--kinds requires --core-limits");
  const result = values["core-limits"] ? await coreLimits(values.out, values.kinds?.split(",")) : await run({
    ...values,
    memoryLimitBytes: Number(values["memory-limit-bytes"] ?? 0),
  });
  if (values["core-limits"]) {
    if (result.blas) console.log(`NumPy BLAS: ${result.blas}`);
    console.log(`all = ${result.machineCores} cores`);
    console.table(result.jobs.map(job => ({
      kind: job.kind, limit: job.limit, requested: job.cores ?? "none",
      seconds: (job.runMs / 1000).toFixed(3), averageCores: job.averageCores.toFixed(3),
      outsideCores: job.outsideCores.toFixed(3),
      status: job.memoryKill ? "killed" : job.signal ?? job.exitCode,
    })));
  }
  if (result.jobs.some(job => job.exitCode !== 0 || job.memoryKill)) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
