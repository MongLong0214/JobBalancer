import { execFileSync, spawn } from "node:child_process";
import { constants, cpus, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export function availableBytes(memoryLevel, physicalBytes) {
  return Math.floor(physicalBytes * memoryLevel / 100);
}

export function macMeter(root) {
  if (process.platform !== "darwin")
    throw new Error("Benchmark measurement requires macOS and clang");
  const helper = join(root, "meter");
  const source = fileURLToPath(new URL("./meter.c", import.meta.url));
  execFileSync("/usr/bin/clang", ["-O2", source, "-o", helper]);
  let memoryLevel;
  function snapshot() {
    const sample = JSON.parse(execFileSync(helper, ["swap"], { encoding: "utf8" }));
    memoryLevel = sample.memoryLevel;
    return sample;
  }
  return {
    idleMs: () => cpus().reduce((sum, { times }) => sum + times.idle, 0),
    availableMemoryBytes(afterIdleGap) {
      // No job meter was running to refresh the last swap or exit sample.
      if (afterIdleGap) snapshot();
      return availableBytes(memoryLevel, totalmem());
    },
    busyMs() {
      const busy = cpus().reduce((sum, { times }) =>
        sum + times.user + times.nice + times.sys + times.irq, 0);
      const { user, system } = process.cpuUsage();
      return busy - (user + system) / 1000;
    },
    swapBytes: () => snapshot().swapBytes,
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
            memoryLevel = sample.memoryLevel;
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
