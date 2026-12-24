import { parseArgs } from "node:util";
import { compare, readSeries, report } from "./series.js";

try {
  const [command, file, ...args] = process.argv.slice(2);
  if (!file || !["run", "report"].includes(command))
    throw new Error("Use run <series.json> [options] or report <series.json>");
  const { values } = parseArgs({ args, options: command === "report" ? {} : {
    pairs: { type: "string" },
    "max-attempts": { type: "string" },
    batch: { type: "string" },
    history: { type: "string" },
    "memory-limit-bytes": { type: "string" },
  } });
  const series = command === "report" ? readSeries(file) : await compare({
    file, batch: values.batch, history: values.history,
    pairs: values.pairs === undefined ? 1 : Number(values.pairs),
    maxAttempts: values["max-attempts"] === undefined ? undefined : Number(values["max-attempts"]),
    memoryLimitBytes: values["memory-limit-bytes"] === undefined ? undefined : Number(values["memory-limit-bytes"]),
  });
  console.log(report(series));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
