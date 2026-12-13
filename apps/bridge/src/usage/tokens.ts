import { appendFileSync, createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type {
  TokenCounts, TokenUsagePeriod, TokenUsageResponse, TokenUsageTotals,
} from "../../../../shared/contracts/diagnostics.js";

const LEDGER = "token-usage.jsonl";

type Reading = TokenCounts & { at: string; project: string; provider: string; model: string };

export function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validReading(row: Reading): boolean {
  return !!row && typeof row.at === "string" && Number.isFinite(Date.parse(row.at))
    && [row.project, row.provider, row.model].every((name) => typeof name === "string" && name.length > 0)
    && tokenCount(row.total) && [row.input, row.output, row.cached].every((v) => v === null || tokenCount(v));
}

/** One append per settled turn, independent of transcript saves, truncation and task deletion. */
export function recordTokenUsage(
  dataDir: string, project: string, selectedModel: string, counts: TokenCounts,
  log?: (message: string) => void, now = new Date(),
): void {
  const split = selectedModel.indexOf(":");
  if (split <= 0) return;
  const row: Reading = {
    at: now.toISOString(), project, provider: selectedModel.slice(0, split), model: selectedModel.slice(split + 1),
    input: counts.input, output: counts.output, cached: counts.cached, total: counts.total,
  };
  if (!validReading(row)) return;
  try {
    // Put the separator before each subsequent record to isolate a torn final write.
    const file = join(dataDir, LEDGER);
    appendFileSync(file, (existsSync(file) ? "\n" : "") + JSON.stringify(row), { mode: 0o600 });
  } catch {
    log?.("[usage] Could not record token counts for this turn.");
  }
}

function sum(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : a + b;
}

export function addCounts(a: TokenCounts | null, b: TokenCounts): TokenCounts {
  if (!a) return b;
  return {
    input: sum(a.input, b.input), output: sum(a.output, b.output),
    cached: sum(a.cached, b.cached), total: a.total + b.total,
  };
}

const EMPTY: TokenUsageTotals = { turns: 0, input: null, output: null, cached: null, total: 0 };

function aggregate(previous: TokenUsageTotals = EMPTY, reading: Reading): TokenUsageTotals {
  return { ...addCounts(previous, reading), turns: previous.turns + 1 };
}

export function isTokenPeriod(period: string): period is TokenUsagePeriod {
  return period === "today" || period === "7d" || period === "30d" || period === "all";
}

export async function readTokenUsage(
  dataDir: string, period: TokenUsagePeriod, now = new Date(),
): Promise<TokenUsageResponse> {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (period === "30d" ? 29 : period === "7d" ? 6 : 0));
  const since = period === "all" ? null : start.toISOString();
  let totals = EMPTY;
  let incomplete = false;
  const models = new Map<string, TokenUsageResponse["byModel"][number]>();
  const projects = new Map<string, TokenUsageResponse["byProject"][number]>();
  const file = createReadStream(join(dataDir, LEDGER), { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input: file, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let row: Reading;
      try { row = JSON.parse(line); } catch { incomplete = true; continue; }
      if (!validReading(row)) { incomplete = true; continue; }
      const time = Date.parse(row.at);
      if ((since && time < start.getTime()) || time > now.getTime()) continue;
      const { provider, model, project } = row;
      totals = aggregate(totals, row);
      const key = JSON.stringify([provider, model]);
      models.set(key, { provider, model, ...aggregate(models.get(key), row) });
      projects.set(project, { project, ...aggregate(projects.get(project), row) });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    file.destroy();
  }
  const descending = (a: TokenCounts, b: TokenCounts) => b.total - a.total;
  return {
    period, since, asOf: now.toISOString(), incomplete, totals,
    byModel: [...models.values()].sort(descending),
    byProject: [...projects.values()].sort(descending),
  };
}
