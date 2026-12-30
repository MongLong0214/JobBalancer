const NORMAL = 1;
const WINDOW_MS = 10 * 60 * 1000;

export function machineReader() {
  const samples = [];
  return function read({ performanceCores, efficiencyCores, memoryBytes, memoryLevel,
    pressureLevel, swapBytes }, now = performance.now()) {
    samples.push({ now, swapBytes });
    while (samples[0].now < now - WINDOW_MS) samples.shift();
    const growth = Math.max(0, swapBytes - samples[0].swapBytes);
    const available = Math.floor(memoryBytes * memoryLevel / 100);
    return {
      performanceCores, efficiencyCores, cores: performanceCores + efficiencyCores,
      memoryBytes, freeBytes: pressureLevel === NORMAL ? Math.max(0, available - growth) : 0,
    };
  };
}
