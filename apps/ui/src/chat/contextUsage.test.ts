import { describe, expect, it } from "vitest";
import type { ProjectChatContextUsage } from "../../../../shared/contracts/project-chat";
import {
  CONTEXT_AMBER_PERCENT, CONTEXT_NOT_REPORTED, CONTEXT_RED_PERCENT, CONTEXT_UNAVAILABLE, CONTEXT_WINDOW_UNKNOWN,
  contextArc, contextLevel, contextNudgeStep, contextNudgeText, contextPercent, describeContextUsage, formatCompactTokens,
  formatExactTokens, placeContextPopover, readingPercent,
} from "./contextUsage";

const labels: Record<string, string> = { "claude:model-main": "Main 5", "claude:model-big": "Big 5 · 1M", "muse:default": "Muse" };
const reading = (patch: Partial<ProjectChatContextUsage> = {}): ProjectChatContextUsage => ({
  used: 76_800, window: 200_000, basis: "request", input: 800, cacheRead: 70_000, cacheWrite: 6_000,
  model: "claude:model-main", at: "2026-01-01T00:00:00.000Z", ...patch,
});
const describe_ = (context: ProjectChatContextUsage | null | undefined, patch: { sessionModel?: string; providerLabel?: string; running?: boolean } = {}) =>
  describeContextUsage({
    context, sessionModel: "claude:model-main", providerLabel: "Claude Code",
    modelLabel: (id) => labels[id] ?? id, ...patch,
  });

describe("percent and level", () => {
  it("rounds to a whole percent inside 0–100, and has none for unusable figures", () => {
    expect(contextPercent(76_800, 200_000)).toBe(38);
    expect(contextPercent(0, 200_000)).toBe(0);
    expect(contextPercent(260_000, 200_000)).toBe(100);
    expect(contextPercent(5, 0)).toBeNull();
    expect(contextPercent(-1, 100)).toBeNull();
    expect(contextPercent(Number.NaN, 100)).toBeNull();
  });

  it("is green, amber from 50% and red from 80%", () => {
    expect([CONTEXT_AMBER_PERCENT, CONTEXT_RED_PERCENT]).toEqual([50, 80]);
    expect([0, 49, 50, 79, 80, 100].map(contextLevel)).toEqual(["ok", "ok", "warn", "warn", "danger", "danger"]);
    expect(contextLevel(null)).toBe("unknown");
  });

  it("suggests clearing from 75%, and once more from 90%, and never for a share that is not known", () => {
    expect([null, 0, 74, 75, 89, 90, 100].map(contextNudgeStep)).toEqual([0, 0, 0, 75, 75, 90, 90]);
    expect(contextNudgeText(78)).toBe("This chat is 78% full. Clear it to start fresh; the conversation is kept.");
    expect(readingPercent(reading({ used: 156_000 }))).toBe(78);
    expect(readingPercent(reading({ window: null }))).toBeNull();
    expect(readingPercent(null)).toBeNull();
    expect(readingPercent(undefined)).toBeNull();
  });

  it("draws a small share long enough to be seen, and nothing for none", () => {
    expect([null, 0, 1, 3, 4, 38, 100].map(contextArc)).toEqual([0, 0, 4, 4, 4, 38, 100]);
  });
});

describe("token formatting", () => {
  it("shortens downward, so a figure never reads as more than it is", () => {
    expect([840, 1_000, 76_899, 99_999, 100_000, 400_500, 1_048_576, 12_900_000].map(formatCompactTokens))
      .toEqual(["840", "1k", "76.8k", "99.9k", "100k", "400k", "1M", "12M"]);
    expect(formatCompactTokens(-1)).toBe("—");
    expect(formatExactTokens(76_800)).toBe("76,800");
  });
});

describe("describeContextUsage", () => {
  it("gives the percent, the tokens of the window, what is left and whose window it is", () => {
    const view = describe_(reading());
    expect(view.level).toBe("ok");
    expect(view.percent).toBe(38);
    expect(view.headline).toBe("38% used");
    expect(view.rows).toEqual([
      { label: "In context", value: "76.8k of 200k tokens", exact: "76,800 of 200,000 tokens" },
      { label: "Remaining", value: "123k tokens", exact: "123,200 tokens" },
      { label: "Window of", value: "Main 5" },
    ]);
    expect(view.accessibleName).toBe("Context window: 38% used, 76.8k of 200k tokens, 123k remaining, Main 5");
  });

  it("says what a request reading counts, with its parts", () => {
    const [counts] = describe_(reading()).notes;
    expect(counts).toBe("Counts everything sent in the latest model request: new input 800 · cache read 70,000 · cache write 6,000. Replies and earlier requests are not added on top.");
  });

  it("says a gauge is the CLI's own figure, and never lists parts it was not given", () => {
    const view = describe_(reading({ basis: "gauge", input: undefined, cacheRead: undefined, cacheWrite: undefined, model: "muse:default" }),
      { sessionModel: "muse:default", providerLabel: "Muse" });
    expect(view.notes[0]).toBe("Counted by Muse: the figure is its own report of what is in context.");
    expect(view.rows[2]).toEqual({ label: "Window of", value: "Muse" });
  });

  it("tells the session's window apart from the account's limits", () => {
    expect(describe_(reading()).notes.at(-1)).toBe("This session’s context window only, not the account’s usage limits.");
  });

  it("goes amber and red with the share in use", () => {
    expect(describe_(reading({ used: 100_000 })).level).toBe("warn");
    expect(describe_(reading({ used: 160_000 })).level).toBe("danger");
  });

  it("shows a full ring and by how much when the CLI counts more than the window", () => {
    const view = describe_(reading({ used: 230_000 }));
    expect(view.percent).toBe(100);
    expect(view.headline).toBe("115% used");
    expect(view.rows[1]).toEqual({ label: "Remaining", value: "none, 30k over" });
    expect(view.notes).toContain("Claude Code counted more tokens than this window.");
  });

  it("marks the share approximate while the window is the model's last reported one", () => {
    const view = describe_(reading({ windowAssumed: true }));
    expect(view.headline).toBe("~38% used");
    expect(view.notes[0]).toBe("The window size is the one Claude Code last reported for this model. It is confirmed when this reply ends.");
  });

  it("says when the figures are from another model than the one the session is set to", () => {
    const view = describe_(reading(), { sessionModel: "claude:model-big" });
    expect(view.rows[2]!.value).toBe("Main 5");
    expect(view.notes[0]).toBe("This session is set to Big 5 · 1M. The figures are from Main 5, which served the last reply, and update after the next one.");
  });

  it("says a reading may still change while a reply is running", () => {
    expect(describe_(reading(), { running: true }).notes).toContain("Updating during this reply.");
    expect(describe_(reading()).notes).not.toContain("Updating during this reply.");
  });

  it("is an empty ring that says why before the CLI has reported anything", () => {
    const view = describe_(null);
    expect(view).toMatchObject({ level: "unknown", percent: null, headline: CONTEXT_UNAVAILABLE });
    expect(view.rows).toEqual([{ label: "Model", value: "Main 5" }]);
    expect(view.notes).toEqual(["Shown once Claude Code reports this session’s context size, after its next reply."]);
    expect(view.accessibleName).toBe("Context window: usage is not available yet. Shown once Claude Code reports this session’s context size, after its next reply.");
  });

  it("says a CLI that reports no context usage does not, in place of promising a figure", () => {
    const view = describe_(null, { sessionModel: "othercli:model-x", providerLabel: "Other CLI" });
    expect(view).toMatchObject({ level: "unknown", percent: null, headline: CONTEXT_NOT_REPORTED });
    expect(view.notes).toEqual(["Other CLI does not report context usage, so there is nothing to show for this session."]);
  });

  it("says so when the service is too old to send readings at all", () => {
    const view = describe_(undefined);
    expect(view).toMatchObject({ level: "unknown", percent: null, headline: CONTEXT_UNAVAILABLE });
    expect(view.notes[0]).toContain("does not send context usage yet");
  });

  it("shows the tokens and draws no share when the window is not known: no window is guessed", () => {
    const view = describe_(reading({ window: null }));
    expect(view).toMatchObject({ level: "unknown", percent: null, headline: CONTEXT_WINDOW_UNKNOWN });
    expect(view.rows).toEqual([
      { label: "In context", value: "76.8k tokens", exact: "76,800 tokens" },
      { label: "Model", value: "Main 5" },
    ]);
    expect(view.notes[0]).toBe("Claude Code has not reported this model’s context window, so the share in use cannot be shown.");
  });

  it("shows an empty window as 0%, which is a reading, not the unknown state", () => {
    const view = describe_(reading({ used: 0, basis: "gauge" }));
    expect(view).toMatchObject({ level: "ok", percent: 0, headline: "0% used" });
  });
});

describe("placeContextPopover", () => {
  const viewport = { width: 1200, height: 800 };

  it("opens above the ring, on its left edge", () => {
    expect(placeContextPopover({ left: 300, top: 700, bottom: 728 }, viewport))
      .toEqual({ left: 300, top: null, bottom: 108, width: 288, maxHeight: 684 });
  });

  it("opens below when there is too little room above", () => {
    expect(placeContextPopover({ left: 300, top: 60, bottom: 88 }, viewport))
      .toMatchObject({ top: 96, bottom: null, maxHeight: 696 });
  });

  it("stays inside a narrow window", () => {
    expect(placeContextPopover({ left: 1100, top: 700, bottom: 728 }, viewport).left).toBe(904);
    expect(placeContextPopover({ left: 200, top: 500, bottom: 528 }, { width: 240, height: 640 }))
      .toMatchObject({ left: 8, width: 224 });
  });
});
