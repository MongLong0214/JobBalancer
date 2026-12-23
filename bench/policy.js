// Waiting jobs are in arrival order, with ties broken by batch order.
export function fixed({ machine, running, waiting, time }) {
  return waiting.slice(0, Math.max(0, 4 - running.length)).map(job => ({
    id: job.id,
    cores: job.share === "none" ? null : 4,
  }));
}

export function policyFor(name) {
  if (name === "fixed") return fixed;
  if (name === "dynamic") throw new Error("The dynamic policy is not implemented yet");
  throw new Error("Unknown policy. Use --policy fixed");
}
