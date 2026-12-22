import { afterEach, describe, expect, it } from "vitest";
import {
  setLiveCodexModelsForTesting,
  type CodexModel,
} from "../models/codexModelsClient";
import { chatEffortOptions } from "./effortOptions";

function live(id: string, efforts: string[], visible = true): CodexModel {
  return { id, label: id, efforts, visible, accounts: ["codex_personal"] };
}

const ids = (options: { id: string }[]) => options.map((option) => option.id);

describe("chatEffortOptions", () => {
  afterEach(() => setLiveCodexModelsForTesting(null));

  it("uses the static tables with no live list", () => {
    expect(ids(chatEffortOptions("codex", "gpt-future"))).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(ids(chatEffortOptions("codex", "gpt-6.3-astra-900k"))).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    expect(chatEffortOptions("grok", "grok-4.7")).toEqual([]);
  });

  /* S0-G (UI-7): the effort table is read from shared/models.json, so the two 900K GPT-6
   * models the UI copy missed offer the same tiers the Bridge accepts. */
  it("offers the shared tiers for the GPT-6 Sol and Luna 900K models", () => {
    expect(ids(chatEffortOptions("codex", "gpt-6.2-sol-900k"))).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(ids(chatEffortOptions("codex", "gpt-6-luna-900k"))).toEqual(["low", "medium", "high", "xhigh", "max"]);
    for (const id of ["gpt-6.3-astra", "gpt-6.3-astra-900k"]) {
      expect(ids(chatEffortOptions("codex", id))).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    }
    expect(chatEffortOptions("codex", "gpt-6.2-sol-900k").map((option) => option.label)).toEqual([
      "Low", "Medium", "High", "Extra high", "Max", "Ultra",
    ]);
  });

  it("takes Codex efforts from the live list, labelled, in live order", () => {
    setLiveCodexModelsForTesting([
      live("gpt-6.2-sol", ["low", "medium", "high", "xhigh", "max", "ultra"]),
    ]);
    expect(chatEffortOptions("codex", "gpt-6.2-sol")).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra high" },
      { id: "max", label: "Max" },
      { id: "ultra", label: "Ultra" },
    ]);
  });

  it("gives a -900k variant its base model's live efforts", () => {
    setLiveCodexModelsForTesting([live("gpt-6.2-sol", ["low", "high"])]);
    expect(ids(chatEffortOptions("codex", "gpt-6.2-sol-900k"))).toEqual([
      "low",
      "high",
    ]);
  });

  it("falls back to the static table when the live model lists no efforts", () => {
    setLiveCodexModelsForTesting([live("gpt-6.3-astra", [])]);
    expect(ids(chatEffortOptions("codex", "gpt-6.3-astra"))).toContain("ultra");
  });

  it("offers live efforts for a live-only model", () => {
    setLiveCodexModelsForTesting([live("gpt-7-nova", ["medium", "turbo"])]);
    expect(chatEffortOptions("codex", "gpt-7-nova")).toEqual([
      { id: "medium", label: "Medium" },
      { id: "turbo", label: "Turbo" },
    ]);
  });

  it("does not apply Codex live efforts to Claude", () => {
    setLiveCodexModelsForTesting([live("opus[1m]", ["low"])]);
    expect(ids(chatEffortOptions("claude", "opus[1m]"))).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});
