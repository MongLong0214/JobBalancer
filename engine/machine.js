const NORMAL = 1;
const WINDOW_MS = 10 * 60 * 1000;
const sum = levels => levels.reduce((total, level) => total + level.cores, 0);

export function machineReader() {
  const samples = [];
  return function read({ cores, levels, memoryBytes, memoryLevel, pressureLevel, swapBytes },
    now = performance.now()) {
    samples.push({ now, swapBytes });
    while (samples[0].now < now - WINDOW_MS) samples.shift();
    // From the lowest value in the window, so a drop cannot hide growth after it.
    const growth = swapBytes - Math.min(...samples.map(sample => sample.swapBytes));
    const available = Math.floor(memoryBytes * memoryLevel / 100);
    // Levels named Efficiency are efficiency cores, all others performance cores.
    const efficiencyCores = sum(levels.filter(level => level.name === "Efficiency"));
    const performanceCores = levels.length ? sum(levels) - efficiencyCores : cores;
    return {
      performanceCores, efficiencyCores, cores: performanceCores + efficiencyCores,
      memoryBytes, freeBytes: pressureLevel === NORMAL ? Math.max(0, available - growth) : 0,
    };
  };
}
