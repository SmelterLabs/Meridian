import { describe, expect, it } from "vitest";
import {
  GrokModelWindows, KnownContextWindows, acpGaugeContext, claudeContextWindow, claudeRequestContext, codexContext,
  grokRequestContext, parseContextUsage,
} from "./context-usage.js";

// Each frame below has the shape the CLI sends, with invented figures.

describe("Claude Code", () => {
  const usage = {
    input_tokens: 12, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 60_000, output_tokens: 250,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 4_000 }, service_tier: "standard",
  };

  it("counts the whole input of one request: new input, cache read and cache write, never the reply", () => {
    expect(claudeRequestContext(usage)).toEqual({
      used: 64_012, window: null, basis: "request", input: 12, cacheRead: 60_000, cacheWrite: 4_000,
    });
    expect(claudeRequestContext(usage, 200_000)?.window).toBe(200_000);
  });

  it("treats a counter the frame leaves out as zero, and a malformed one as no reading", () => {
    expect(claudeRequestContext({ input_tokens: 900 })).toMatchObject({ used: 900, cacheRead: 0, cacheWrite: 0 });
    expect(claudeRequestContext({ input_tokens: 900, cache_read_input_tokens: "many" })).toBeNull();
    expect(claudeRequestContext({ cache_read_input_tokens: 5 })).toBeNull();
    expect(claudeRequestContext({ input_tokens: -1 })).toBeNull();
    expect(claudeRequestContext(undefined)).toBeNull();
  });

  const modelUsage = {
    "model-main": { inputTokens: 12, outputTokens: 250, contextWindow: 200_000, maxOutputTokens: 64_000 },
    "model-helper": { inputTokens: 40, outputTokens: 9, contextWindow: 1_000_000, maxOutputTokens: 64_000 },
  };

  it("takes the window of the session's own model, not of a model a subagent ran on", () => {
    expect(claudeContextWindow(modelUsage, "model-main")).toBe(200_000);
    expect(claudeContextWindow(modelUsage, "model-helper")).toBe(1_000_000);
    expect(claudeContextWindow({ "model-main[1m]": { canonicalModel: "model-main", contextWindow: 1_000_000 } }, "model-main")).toBe(1_000_000);
  });

  it("names no window when it cannot tell which entry is the session's", () => {
    expect(claudeContextWindow(modelUsage, "model-other")).toBeNull();
    expect(claudeContextWindow(modelUsage, undefined)).toBeNull();
    expect(claudeContextWindow({ only: { contextWindow: 200_000 } }, undefined)).toBe(200_000);
    expect(claudeContextWindow({ only: { contextWindow: 0 } }, "only")).toBeNull();
    expect(claudeContextWindow(undefined, "model-main")).toBeNull();
  });
});

describe("Codex", () => {
  const breakdown = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
    totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens,
    reasoningOutputTokens: 0,
  });

  it("reads the last response, not the thread's running total, and the window beside it", () => {
    const tokenUsage = { total: breakdown(900_000, 700_000, 30_000), last: breakdown(52_000, 40_000, 800), modelContextWindow: 258_400 };
    expect(codexContext(tokenUsage)).toEqual({
      used: 52_000, window: 258_400, basis: "request", input: 12_000, cacheRead: 40_000, cacheWrite: 0,
    });
  });

  it("keeps the figure without a window when Codex names none", () => {
    expect(codexContext({ last: breakdown(52_000, 40_000, 800), modelContextWindow: null }))
      .toMatchObject({ used: 52_000, window: null });
  });

  it("gives no parts that do not fit inside the input they are parts of", () => {
    const reading = codexContext({ last: { inputTokens: 100, cachedInputTokens: 400 }, modelContextWindow: 1000 });
    expect(reading).toEqual({ used: 100, window: 1000, basis: "request" });
  });

  it("has no reading without a last response", () => {
    expect(codexContext({ total: breakdown(10, 0, 1), modelContextWindow: 1000 })).toBeNull();
    expect(codexContext({ last: { inputTokens: "12" } })).toBeNull();
    expect(codexContext(null)).toBeNull();
  });
});

describe("Agent Client Protocol usage_update (Antigravity, OpenCode, Muse)", () => {
  it("passes on the agent's own gauge", () => {
    expect(acpGaugeContext({ sessionUpdate: "usage_update", used: 20_006, size: 1_048_576 }))
      .toEqual({ used: 20_006, window: 1_048_576, basis: "gauge" });
    // Extra fields an agent adds (a cost, vendor metadata) change nothing.
    expect(acpGaugeContext({ sessionUpdate: "usage_update", used: 24_772, size: 1_048_576, cost: { amount: 0, currency: "USD" }, _meta: { vendor: {} } }))
      .toEqual({ used: 24_772, window: 1_048_576, basis: "gauge" });
  });

  it("keeps an empty window as a reading: zero is what the agent said", () => {
    expect(acpGaugeContext({ sessionUpdate: "usage_update", used: 0, size: 1_048_576 })).toMatchObject({ used: 0 });
  });

  it("has no window when the agent sends none, and no reading from another update", () => {
    expect(acpGaugeContext({ sessionUpdate: "usage_update", used: 500 })).toEqual({ used: 500, window: null, basis: "gauge" });
    expect(acpGaugeContext({ sessionUpdate: "usage_update", used: 500, size: 0 })?.window).toBeNull();
    expect(acpGaugeContext({ sessionUpdate: "usage_update", size: 1000 })).toBeNull();
    expect(acpGaugeContext({ sessionUpdate: "agent_message_chunk", used: 5, size: 10 })).toBeNull();
  });
});

describe("Grok", () => {
  const models = {
    currentModelId: "model-big",
    availableModels: [
      { modelId: "model-big", name: "Big", _meta: { totalContextTokens: 256_000 } },
      { modelId: "model-small", name: "Small", _meta: { totalContextTokens: 128_000 } },
      { modelId: "model-unsized", name: "Unsized", _meta: {} },
    ],
  };

  it("counts one model response's input with its cache read and write", () => {
    const update = {
      sessionUpdate: "response_completed",
      usage: { input_tokens: 30_569, output_tokens: 31, cache_read_input_tokens: 1_792, cache_creation_input_tokens: 0, reasoning_tokens: 30 },
    };
    expect(grokRequestContext(update, 256_000)).toEqual({
      used: 32_361, window: 256_000, basis: "request", input: 30_569, cacheRead: 1_792, cacheWrite: 0,
    });
  });

  it("ignores the turn total, which adds every response of the turn together", () => {
    expect(grokRequestContext({ sessionUpdate: "turn_completed", usage: { inputTokens: 90_000, outputTokens: 31 } })).toBeNull();
    expect(grokRequestContext({ sessionUpdate: "response_completed" })).toBeNull();
  });

  it("reads each model's window from the model list and follows the current model", () => {
    const windows = new GrokModelWindows();
    expect(windows.window()).toBeNull();
    windows.update(models);
    expect(windows.window()).toBe(256_000);
    windows.select("model-small");
    expect(windows.window()).toBe(128_000);
    windows.select("model-unsized");
    expect(windows.window()).toBeNull();
    // A later list without the current model's size keeps what was learned about the others.
    windows.update({ currentModelId: "model-big" });
    expect(windows.window()).toBe(256_000);
  });
});

describe("KnownContextWindows", () => {
  const at = new Date("2026-01-01T00:00:00.000Z");

  it("stamps a reading with the session's model and the time", () => {
    const known = new KnownContextWindows();
    expect(known.stamp({ used: 10, window: 100, basis: "gauge" }, "muse:default", at))
      .toEqual({ used: 10, window: 100, basis: "gauge", model: "muse:default", at: "2026-01-01T00:00:00.000Z" });
  });

  it("fills a missing window from the same model's last report, and says it is assumed", () => {
    const known = new KnownContextWindows();
    // Nobody has reported this model's window: the reading stays without one.
    expect(known.stamp({ used: 10, window: null, basis: "request" }, "claude:model-main", at).window).toBeNull();
    known.stamp({ used: 10, window: 200_000, basis: "request" }, "claude:model-main", at);
    expect(known.stamp({ used: 900, window: null, basis: "request" }, "claude:model-main", at))
      .toMatchObject({ used: 900, window: 200_000, windowAssumed: true });
    // Another model's window is never borrowed.
    expect(known.stamp({ used: 900, window: null, basis: "request" }, "claude:model-other", at).window).toBeNull();
    // A reading with its own window is not marked.
    expect(known.stamp({ used: 900, window: 200_000, basis: "request" }, "claude:model-main", at).windowAssumed).toBeUndefined();
  });
});

describe("parseContextUsage", () => {
  const saved = { used: 64_012, window: 200_000, basis: "request", input: 12, cacheRead: 60_000, cacheWrite: 4_000, model: "claude:model-main", at: "2026-01-01T00:00:00.000Z" };

  it("reads back what was saved", () => {
    expect(parseContextUsage(saved)).toEqual(saved);
    expect(parseContextUsage({ ...saved, window: null, windowAssumed: true })).toEqual({ ...saved, window: null });
    expect(parseContextUsage({ ...saved, windowAssumed: true })).toEqual({ ...saved, windowAssumed: true });
  });

  it("has no reading for anything malformed", () => {
    expect(parseContextUsage(undefined)).toBeUndefined();
    expect(parseContextUsage({ ...saved, used: "64012" })).toBeUndefined();
    expect(parseContextUsage({ ...saved, window: 0 })).toBeUndefined();
    expect(parseContextUsage({ ...saved, basis: "guess" })).toBeUndefined();
    expect(parseContextUsage({ ...saved, model: "" })).toBeUndefined();
    expect(parseContextUsage({ ...saved, input: -4 })).toEqual({ ...saved, input: undefined });
  });
});
