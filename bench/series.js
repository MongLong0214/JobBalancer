import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkout, loadHistory, runTrial, validate } from "./runner.js";

export const voidRule = Object.freeze({ outsideCores: 4, durationMs: 3000, minSamples: 2 });
const policies = ["fixed", "dynamic"];
const target = 10;

export function disturbed(samples, rule) {
  let start = 0, count = 0;
  for (const { elapsedMs, outsideCores } of samples) {
    if (outsideCores < rule.outsideCores) {
      start = elapsedMs;
      count = 0;
    } else if (++count >= rule.minSamples && elapsedMs - start >= rule.durationMs) {
      return true;
    }
  }
  return false;
}

function jobFailed(job) {
  return job.exitCode !== 0 || job.memoryKill || Boolean(job.signal);
}

function classify(pair, rule) {
  const kills = policies.filter(p => pair.kills.includes(p) || pair[p]?.jobs.some(j => j.memoryKill));
  const failed = policies.filter(p => !kills.includes(p) && pair[p]?.jobs.some(jobFailed));
  const note = failed.length ? " — failed jobs (" + failed.join(", ") + ")" : "";
  if (kills.length) return { counted: true, kills, status: "memory kill (" + kills.join(", ") + ")" + note };
  if (pair.runnerError || !pair.fixed || !pair.dynamic) return { counted: false, kills, status: "aborted" };
  if (!failed.length && policies.some(p => disturbed(pair[p].outsideCoresSeries, rule)))
    return { counted: false, kills, status: "void" };
  const win = pair.dynamic.completionMs < pair.fixed.completionMs;
  return { counted: true, kills, win, status: (win ? "won" : "lost") + note };
}

function totals(pairs, policy, jobs) {
  let completionMs = 0, swapGrowthBytes = 0, longestWaitMs = 0, ran = 0, failed = 0;
  let allRan = true;
  for (const pair of pairs) {
    const result = pair[policy];
    if (!result) {
      allRan = false;
      continue;
    }
    completionMs += result.completionMs;
    swapGrowthBytes += result.swapGrowthBytes;
    const ids = new Set(result.jobs.map(job => job.id));
    if (result.jobs.length !== jobs.length || !jobs.every(job => ids.has(job.id))) allRan = false;
    for (const job of result.jobs) {
      ran++;
      if (jobFailed(job)) failed++;
      longestWaitMs = Math.max(longestWaitMs, job.waitMs);
    }
  }
  return { completionMs, swapGrowthBytes, longestWaitMs, allRan, ran, failed,
    failureRate: ran ? failed / ran : 0 };
}

export function verdict({ config, pairs }) {
  const rows = pairs.map(pair => classify(pair, config.voidRule));
  const counted = pairs.filter((_, i) => rows[i].counted);
  const wins = rows.filter(row => row.win).length;
  const kills = [...new Set(rows.flatMap(row => row.kills))];
  const fixed = totals(counted, "fixed", config.batch.jobs);
  const dynamic = totals(counted, "dynamic", config.batch.jobs);
  const complete = counted.length === target;
  const pass = complete && wins >= 9 && !kills.length && fixed.allRan && dynamic.allRan &&
    dynamic.swapGrowthBytes <= fixed.swapGrowthBytes && dynamic.failureRate <= fixed.failureRate &&
    dynamic.longestWaitMs <= fixed.longestWaitMs;
  const reduction = fixed.completionMs && fixed.allRan && dynamic.allRan
    ? (fixed.completionMs - dynamic.completionMs) / fixed.completionMs : null;
  return { rows, count: counted.length, wins, kills, fixed, dynamic, reduction,
    status: pass ? "PASS" : complete || kills.length ? "FAIL" : "INCOMPLETE" };
}

export function report(series) {
  const { batch, memoryLimitBytes, voidRule: rule, history } = series.config;
  const { status, rows, count, wins, fixed, dynamic, reduction } = verdict(series);
  const seconds = ms => ms == null ? "—" : (ms / 1000).toFixed(3);
  const percent = value => (100 * value).toFixed(2) + "%";
  const summary = (policy, t) => [
    policy, seconds(t.completionMs), t.swapGrowthBytes, t.ran, t.failed, percent(t.failureRate),
    seconds(t.longestWaitMs),
  ].join(" | ");
  return [
    "# Policy comparison" + (batch.scored === false ? " (unscored trial)" : ""),
    "",
    `**${status}** — ${wins} dynamic wins in ${count} counted pairs.`,
    ...(series.attemptLimit ? ["", `Stopped at the attempt limit (${series.attemptLimit}). Run again to continue.`] : []),
    "",
    `Each attempt runs the same ${batch.jobs.length} jobs under fixed (four slots) and dynamic. Counted pairs alternate the first policy.`,
    `Both limit each job to ${Number(memoryLimitBytes)} bytes. Each dynamic run starts with the same ${history.length} history entries.`,
    `If no jobs fail, either run voids the pair at ≥${Number(rule.outsideCores)} outside cores for ≥${Number(rule.durationMs)} ms across ≥${Number(rule.minSamples)} consecutive intervals.`,
    "Void and aborted attempts are replaced. A memory kill always counts and fails the series.",
    "Dynamic must finish sooner in at least 9 of 10 counted pairs. Every job must run.",
    "Total swap growth, pooled failure rate and maximum wait must each be no higher than fixed.",
    "",
    "## Counted runs",
    "",
    "Policy | Total seconds | Swap growth (bytes) | Jobs run | Failed | Failure rate | Longest wait (s)",
    "--- | ---: | ---: | ---: | ---: | ---: | ---:",
    summary("Fixed", fixed),
    summary("Dynamic", dynamic),
    "",
    "Reduction in total time (separate 20% target) " +
      (reduction === null ? "unavailable" : percent(reduction) + (reduction >= 0.2 ? " (met)" : " (missed)")),
    "",
    "Attempt | First | Fixed (s) | Dynamic (s) | Dynamic outcome",
    "---: | --- | ---: | ---: | ---",
    ...series.pairs.map((pair, i) => [
      i + 1, pair.first === "fixed" ? "fixed" : "dynamic", seconds(pair.fixed?.completionMs),
      seconds(pair.dynamic?.completionMs), rows[i].status + (pair.runnerError ? " (runner error)" : ""),
    ].join(" | ")),
  ].join("\n");
}

export function readSeries(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export async function compare({ file, batch = new URL("./mixed.json", import.meta.url), history,
  memoryLimitBytes = 14 * 1024 ** 3, pairs = 1, maxAttempts = pairs + 2 }, prepare) {
  if (!Number.isSafeInteger(pairs) || pairs < 1) throw new Error("Expected a positive pair count");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error("Expected a positive integer attempt limit");
  if (!Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes <= 0)
    throw new Error("Expected a positive memory limit in bytes");
  const input = readSeries(batch);
  validate(input);
  const config = {
    commit: checkout(input.scored ?? true), batch: input, memoryLimitBytes, voidRule,
    policyHash: createHash("sha256").update(readFileSync(new URL("./policy.js", import.meta.url))).digest("hex"),
    history: [...await loadHistory(history, file)],
  };
  let series;
  try {
    series = readSeries(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    mkdirSync(dirname(file), { recursive: true });
    series = { config, pairs: [] };
  }
  if (!isDeepStrictEqual(config, series.config)) throw new Error("Series configuration changed");

  function save() {
    const temp = file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(series) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  }

  // A partial attempt is already an abort (or a counted kill) on restart.
  let counted = verdict(series).count;
  const end = Math.min(target, counted + pairs);
  for (let attempts = 0; counted < end; attempts++) {
    if (attempts === maxAttempts) return { ...series, attemptLimit: maxAttempts };
    const order = counted % 2 ? ["dynamic", "fixed"] : policies;
    const pair = { first: order[0], kills: [] };
    series.pairs.push(pair);
    save();
    try {
      for (const policy of order) {
        await runTrial(series.config, policy, result => {
          pair[policy] = result;
          save();
        }, () => {
          if (!pair.kills.includes(policy)) {
            pair.kills.push(policy);
            save();
          }
        }, prepare);
      }
    } catch (error) {
      pair.runnerError = true;
      save();
      throw error;
    }
    if (classify(pair, config.voidRule).counted) counted++;
  }
  return series;
}
