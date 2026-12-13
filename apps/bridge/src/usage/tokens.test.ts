import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexTurnUsage, turnCounts } from "./cli-usage.js";
import { readTokenUsage, recordTokenUsage } from "./tokens.js";

describe("recorded token usage", () => {
  let dir: string;
  const now = new Date(2026, 2, 10, 8);
  const counts = { input: 100, cached: 50, output: 20, total: 120 };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "meridian-tokens-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("uses inclusive calendar days across midnight and excludes future turns", async () => {
    for (const offset of [-31, -30, -29, -7, -6, -1, 0, 1]) {
      recordTokenUsage(dir, "one", "claude:large", counts, undefined, new Date(2026, 2, 10 + offset));
    }
    for (const [period, turns] of [["today", 1], ["7d", 3], ["30d", 5], ["all", 7]] as const) {
      const report = await readTokenUsage(dir, period, now);
      expect(report.totals).toEqual({ turns, total: 120 * turns, input: 100 * turns, cached: 50 * turns, output: 20 * turns });
    }
  });

  it("groups by model within provider and project independently, including deleted projects", async () => {
    expect((await readTokenUsage(dir, "all")).totals.turns).toBe(0);
    recordTokenUsage(dir, "one", "claude:model", counts);
    recordTokenUsage(dir, "two", "codex:model", counts);
    recordTokenUsage(dir, "two", "claude:model", counts);
    recordTokenUsage(dir, "one", "opencode:local:model", { ...counts, total: 200, cached: null });
    const report = await readTokenUsage(dir, "all");
    expect(report.byModel).toMatchObject([
      { provider: "claude", model: "model", total: 240, turns: 2 },
      { provider: "opencode", model: "local:model", cached: null },
      { provider: "codex", model: "model", total: 120 },
    ]);
    expect(report.byProject).toMatchObject([{ project: "one", total: 320 }, { project: "two", total: 240 }]);
    expect(report.totals.total).toBe(560);
    expect(report.incomplete).toBe(false);
  });

  it("isolates corrupt records, writes only metadata and never breaks a turn on write failure", async () => {
    const file = join(dir, "token-usage.jsonl");
    appendFileSync(file, '{"truncated":');
    const detail = { ...counts, text: "private prompt" };
    recordTokenUsage(dir, "one", "claude:model", detail);
    expect(readFileSync(file, "utf8")).not.toContain("private prompt");
    expect(await readTokenUsage(dir, "today")).toMatchObject({ incomplete: true, totals: { turns: 1 } });
    const log = vi.fn();
    recordTokenUsage(file, "one", "claude:model", counts, log);
    expect(log).toHaveBeenCalledOnce();
  });
});

describe("provider counters", () => {
  it("includes Claude cache writes and reads once and honors explicitly reported totals", () => {
    expect(turnCounts({ input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 3 }))
      .toEqual({ input: 15, output: 5, cached: 10, total: 20 });
    expect(turnCounts({ inputTokens: 9, outputTokens: 5, cachedReadTokens: 3, totalTokens: 17 }))
      .toEqual({ input: 12, output: 5, cached: 3, total: 17 });
    expect(turnCounts({ inputTokens: 12, outputTokens: 5, cachedReadTokens: 3, totalTokens: 17 }))
      .toEqual({ input: 12, output: 5, cached: 3, total: 17 });
    expect(turnCounts({ totalTokens: 7 })).toEqual({ input: null, output: null, cached: null, total: 7 });
    for (const bad of [{}, null, { input_tokens: 3 }, { inputTokens: -1, outputTokens: 3 }, { totalTokens: "123" }]) {
      expect(turnCounts(bad)).toBeNull();
    }
  });

  it("counts distinct Codex responses once and never bills resumed history", () => {
    const turn = new CodexTurnUsage();
    const update = (totalTokens: number) => ({
      total: { totalTokens }, last: { inputTokens: 8, cachedInputTokens: 5, outputTokens: 2, totalTokens: 10 },
    });
    turn.update("old", update(5000), false);
    turn.update("new", update(5000), true);
    turn.update("new", update(5010), true);
    turn.update("new", update(5010), true);
    turn.update("new", update(5020), true);
    expect(turn.finish("new")).toEqual({ total: 20, input: 16, cached: 10, output: 4 });
    expect(turn.finish("new")).toBeNull();
    turn.update("next", update(5030), true);
    expect(turn.finish("next")?.total).toBe(10);
  });
});
