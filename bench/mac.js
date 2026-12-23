import { execFileSync, spawn } from "node:child_process";
import { constants, cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function macMeter(root) {
  if (process.platform !== "darwin")
    throw new Error("Benchmark measurement requires macOS and clang");
  const helper = join(root, "meter");
  const source = fileURLToPath(new URL("./meter.c", import.meta.url));
  execFileSync("/usr/bin/clang", ["-O2", source, "-o", helper]);
  return {
    busyMs: () => cpus().reduce((sum, { times }) =>
      sum + times.user + times.nice + times.sys + times.irq, 0),
    swapBytes: () => Number(execFileSync(helper, ["swap"], { encoding: "utf8" })),
    async execute({ argv, cwd, env }, limit) {
      const child = spawn(helper, [String(limit), ...argv], {
        cwd, env, stdio: ["ignore", "ignore", "inherit", "pipe"],
      });
      let data = "";
      child.stdio[3].on("data", chunk => { data += chunk; });
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => code === 0 ? resolve() : reject(new Error("Measurement failed")));
      });
      const reading = JSON.parse(data);
      reading.signal = Object.keys(constants.signals)
        .find(name => constants.signals[name] === reading.signal) ?? null;
      if (reading.signal) reading.exitCode = null;
      return reading;
    },
  };
}
