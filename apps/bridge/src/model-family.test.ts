import { describe, expect, it } from "vitest";

import {
  compareVersions,
  detectSupersessions,
  parseModelFamily,
} from "./model-family.js";

describe("parseModelFamily", () => {
  it("parses every row of the spec family table", () => {
    expect(parseModelFamily("gpt-6.2-sol")).toEqual({
      family: "gpt-sol",
      version: [6, 2],
    });
    expect(parseModelFamily("gpt-6.1-sol-900k")).toEqual({
      family: "gpt-sol-900k",
      version: [6, 1],
    });
    expect(parseModelFamily("gpt-6.3-astra")).toEqual({
      family: "gpt-astra",
      version: [6, 3],
    });
    expect(parseModelFamily("gpt-6.3-astra-900k")).toEqual({
      family: "gpt-astra-900k",
      version: [6, 3],
    });
    expect(parseModelFamily("gpt-6-sol")).toEqual({
      family: "gpt-sol",
      version: [6],
    });
    expect(parseModelFamily("gpt-5.5")).toEqual({
      family: "gpt",
      version: [5, 5],
    });
    expect(parseModelFamily("claude-opus-5-5")).toEqual({
      family: "claude-opus",
      version: [5, 5],
    });
    expect(parseModelFamily("grok-4.7")).toEqual({
      family: "grok",
      version: [4, 7],
    });
    expect(parseModelFamily("grok-4.7-build-fast")).toEqual({
      family: "grok-build-fast",
      version: [4, 7],
    });
    expect(parseModelFamily("gemini-4-hydrogen-high")).toEqual({
      family: "gemini-hydrogen-high",
      version: [4],
    });
    expect(parseModelFamily("gemini-3.8-flash-high")).toEqual({
      family: "gemini-flash-high",
      version: [3, 8],
    });

    expect(parseModelFamily("opus[1m]")).toBeNull();
    expect(parseModelFamily("gpt-oss-120b-medium")).toBeNull();
    expect(parseModelFamily("example-local/qwen9.9-11b")).toBeNull();
    expect(parseModelFamily("subscription-default")).toBeNull();
  });

  it("handles edge cases like empty strings, bare versions, and multiple numeric runs", () => {
    expect(parseModelFamily("")).toBeNull();
    expect(parseModelFamily("6.2")).toBeNull();
    expect(parseModelFamily("5-5")).toBeNull();
    expect(parseModelFamily("claude-opus-5-5-high")).toEqual({
      family: "claude-opus-high",
      version: [5, 5],
    });
    expect(parseModelFamily("foo-1-bar-2")).toEqual({
      family: "foo-bar-2",
      version: [1],
    });
  });
});

describe("compareVersions", () => {
  it("orders versions numerically part by part (6 < 6.1 < 6.2 < 6.10)", () => {
    const versions = [
      [6, 10],
      [6, 2],
      [6],
      [6, 1],
    ];
    const sorted = [...versions].sort(compareVersions);
    expect(sorted).toEqual([[6], [6, 1], [6, 2], [6, 10]]);

    expect(compareVersions([6], [6, 0])).toBe(0);
    expect(compareVersions([6, 0], [6])).toBe(0);
    expect(compareVersions([6, 2], [6, 10])).toBe(-1);
    expect(compareVersions([6, 10], [6, 2])).toBe(1);
  });
});

describe("detectSupersessions", () => {
  it("yields supersessions for a new highest-version successor against known and current older versions", () => {
    const result = detectSupersessions(
      "grok",
      ["grok-4.6", "grok-4.7-build-fast"],
      ["grok-4.8", "grok-4.7", "grok-4.7-build-fast"],
    );

    expect(result).toEqual([
      { harness: "grok", from: "grok-4.6", to: "grok-4.8" },
      { harness: "grok", from: "grok-4.7", to: "grok-4.8" },
    ]);
  });

  it("only treats the highest version in current as a successor and ignores already-known highest", () => {
    // 6.4 is already known; adding 6.3 must not supersede anything.
    expect(
      detectSupersessions("codex", ["gpt-6.4-sol", "gpt-6.2-sol"], ["gpt-6.4-sol", "gpt-6.3-sol", "gpt-6.2-sol"]),
    ).toEqual([]);

    // Adding both 6.3 and 6.4 only supersedes onto 6.4.
    expect(
      detectSupersessions("codex", ["gpt-6.2-sol"], ["gpt-6.3-sol", "gpt-6.4-sol", "gpt-6.2-sol"]),
    ).toEqual([
      { harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.4-sol" },
      { harness: "codex", from: "gpt-6.3-sol", to: "gpt-6.4-sol" },
    ]);
  });

  it("ignores ids without a numeric version family", () => {
    expect(
      detectSupersessions(
        "antigravity",
        ["gpt-oss-120b-medium"],
        ["gpt-oss-120b-medium", "gemini-pro-orchestrator-neon"],
      ),
    ).toEqual([]);
  });

  it("handles Codex -900k variants naturally as their own family without a special case", () => {
    const result = detectSupersessions(
      "codex",
      ["gpt-6.1-sol", "gpt-6.1-sol-900k", "gpt-6.2-sol", "gpt-6.2-sol-900k"],
      ["gpt-6.2-sol", "gpt-6.2-sol-900k", "gpt-6.3-sol", "gpt-6.3-sol-900k"],
    );

    expect(result).toEqual([
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.3-sol" },
      { harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol" },
      { harness: "codex", from: "gpt-6.1-sol-900k", to: "gpt-6.3-sol-900k" },
      { harness: "codex", from: "gpt-6.2-sol-900k", to: "gpt-6.3-sol-900k" },
    ]);
  });
});
