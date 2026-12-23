import { parseArgs } from "node:util";
import { run } from "./runner.js";

try {
  const { values } = parseArgs({
    options: {
      policy: { type: "string", default: "fixed" },
      batch: { type: "string" },
      out: { type: "string" },
      "memory-limit-bytes": { type: "string" },
    },
  });
  const result = await run({
    ...values,
    memoryLimitBytes: Number(values["memory-limit-bytes"] ?? 0),
  });
  if (result.jobs.some(job => job.exitCode !== 0 || job.memoryKill)) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
