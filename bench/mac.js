import { execFileSync, spawn } from "node:child_process";
import { constants, cpus } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export function macMeter(root) {
  if (process.platform !== "darwin")
    throw new Error("Benchmark measurement requires macOS and clang");
  const helper = join(root, "meter");
  const source = fileURLToPath(new URL("./meter.c", import.meta.url));
  execFileSync("/usr/bin/clang", ["-O2", source, "-o", helper]);
  return {
    busyMs() {
      const busy = cpus().reduce((sum, { times }) =>
        sum + times.user + times.nice + times.sys + times.irq, 0);
      const { user, system } = process.cpuUsage();
      return busy - (user + system) / 1000;
    },
    swapBytes: () => Number(execFileSync(helper, ["swap"], { encoding: "utf8" })),
    async execute({ argv, cwd, env }, limit, progress) {
      const child = spawn(helper, [String(limit), ...argv], {
        cwd, env, stdio: ["ignore", "ignore", "inherit", "pipe"],
      });
      let reading;
      await new Promise((resolve, reject) => {
        const lines = createInterface({ input: child.stdio[3] });
        lines.on("line", line => {
          try {
            const sample = JSON.parse(line);
            if ("exitCode" in sample) reading = sample;
            else progress(sample);
          } catch (error) {
            reject(error);
          }
        });
        child.once("error", reject);
        child.once("close", code => code === 0 && reading ? resolve() : reject(new Error("Measurement failed")));
      });
      reading.signal = Object.keys(constants.signals)
        .find(name => constants.signals[name] === reading.signal) ?? null;
      if (reading.signal) reading.exitCode = null;
      return reading;
    },
  };
}
