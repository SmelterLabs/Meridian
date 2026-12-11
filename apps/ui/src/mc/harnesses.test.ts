import { describe, it, expect } from "vitest";
import { modelsFor, defaultModelFor, HARNESSES } from "./harnesses";

describe("harness catalog", () => {
  it("lists each harness's current selectable models with the largest first", () => {
    expect(modelsFor("claude")).toEqual([
      { id: "claude-opus-5-5", label: "Opus 5.5" },
      { id: "opus[1m]", label: "Opus 5 · 1M" },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      { id: "claude-fable-5-2", label: "Fable 5.2" },
      { id: "claude-haiku-5-5", label: "Haiku 5.5" },
    ]);
    expect(modelsFor("codex")).toEqual([
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
      { id: "gpt-6.3-astra-900k", label: "GPT-6.3 Astra · 900K" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6.2-sol-900k", label: "GPT-6.2 Sol · 900K" },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
      { id: "gpt-6.2-astra-900k", label: "GPT-6.2 Astra · 900K" },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
      { id: "gpt-6.1-terra-900k", label: "GPT-6.1 Terra · 900K" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
      { id: "gpt-6-astra-900k", label: "GPT-6 Astra · 900K" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6.1-sol-900k", label: "GPT-6.1 Sol · 900K" },
      { id: "gpt-6-sol", label: "GPT-6 Sol" },
      { id: "gpt-6-sol-900k", label: "GPT-6 Sol · 900K" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-6-luna-900k", label: "GPT-6 Luna · 900K" },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
      { id: "gpt-5.6-sol-900k", label: "GPT-5.6 Sol · 900K" },
      { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
      { id: "gpt-5.5", label: "GPT-5.5" },
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
      { id: "gpt-5.6-luna-900k", label: "GPT-5.6 Luna · 900K" },
    ]);
    expect(modelsFor("cmd")).toEqual([]);
    expect(modelsFor("nope")).toEqual([]);
  });

  it("includes the L1 subscription harnesses grok + antigravity", () => {
    const ids = HARNESSES.map((h) => h.id);
    expect(ids).toContain("grok");
    expect(ids).toContain("antigravity");
  });

  it("includes OpenCode as its own coding harness, not as cmd", () => {
    const ids = HARNESSES.map((h) => h.id);
    expect(ids).toContain("opencode");
    expect(ids).toContain("cmd");
    expect(ids.filter((id) => id === "opencode")).toHaveLength(1);
    expect(ids.indexOf("opencode")).toBeLessThan(ids.indexOf("cmd"));
    expect(defaultModelFor("opencode")).toBe("llama.cpp/qwen3.8-27b");
    expect(modelsFor("opencode")).toEqual([
      { id: "llama.cpp/qwen3.8-27b", label: "Local Qwen 3.8" },
      { id: "zai/glm-5.3", label: "GLM 5.3", group: "zai-coding-plan" },
      { id: "zai/glm-5.3-flash", label: "GLM 5.3 Flash", group: "zai-coding-plan" },
    ]);
  });

  it("includes Muse as a selectable harness with the subscription default", () => {
    const ids = HARNESSES.map((h) => h.id);
    expect(ids).toContain("muse");
    expect(ids.filter((id) => id === "muse")).toHaveLength(1);
    expect(ids.indexOf("muse")).toBeLessThan(ids.indexOf("cmd"));
    // Subscription-pinned model: no options, empty default — the bridge omits --model.
    expect(modelsFor("muse")).toEqual([]);
    expect(defaultModelFor("muse")).toBe("");
  });

  it("default model mirrors the Builder coding policy for each harness", () => {
    expect(defaultModelFor("claude")).toBe("claude-opus-5-5");
    expect(defaultModelFor("codex")).toBe("gpt-6.2-sol");
    expect(defaultModelFor("grok")).toBe("grok-4.7");
    expect(defaultModelFor("antigravity")).toBe("gemini-4-hydrogen-high");
    expect(defaultModelFor("opencode")).toBe("llama.cpp/qwen3.8-27b");
    expect(defaultModelFor("muse")).toBe("");
    expect(defaultModelFor("cmd")).toBe("");
    expect(defaultModelFor("nope")).toBe("");
  });

  it("lists Fable as an explicit option but never as an automatic default", () => {
    for (const h of HARNESSES) {
      expect(h.defaultModel.toLowerCase()).not.toContain("fable");
    }
    expect(modelsFor("claude").map((model) => model.id)).toContain("claude-fable-5-2");
  });
});

// ---------------------------------------------------------------------------
// 86akkupvu — ONE compiler-enforced chat-harness registry.
//
// "Which harnesses are chat harnesses" used to be hand-maintained in ten
// independent `Set<string>`s and string-literal chains. Every one of them
// accepted any string, so a miss was invisible to the compiler AND to the
// gates: Muse (86akke6y6) shipped missing from five of them, which made its
// primary chat button spawn a terminal, made MissionControl refuse its seats,
// dropped its seats on reload, and titled its tiles "Claude".
//
// These tests pin the two halves of the fix:
//   1. every site now RESOLVES from the canonical registry, and resolves to
//      exactly today's six harnesses;
//   2. a hypothetical seventh harness either propagates everywhere for free, or
//      stops the BUILD. The `@ts-expect-error` lines below are that second half
//      — and they are load-bearing in both directions: if the registry were ever
//      loosened back to `Record<string, …>` the expected error would vanish and
//      `tsc` would fail on the unused `@ts-expect-error` itself.
// ---------------------------------------------------------------------------

import {
  CHAT_HARNESSES,
  CHAT_HARNESS_IDS,
  asChatHarness,
  isChatHarness,
  isOpenableChatHarness,
  type ChatHarness,
  type ChatHarnessEntry,
} from "../settings/harnessTypes";
import { harnessDisplayName } from "../settings/harnessDisplayName";
import { isOpenableHarness } from "./seatPresentation";
import { seatDisplay } from "./railLabel";

/** Today's membership, written out ONCE, as the thing every site is compared
 *  against. Requirement 3 is "no behaviour change for the six" — so the six are
 *  spelled out here deliberately, and nowhere else. */
const TODAYS_CHAT_HARNESSES = [
  "claude",
  "codex",
  "grok",
  "antigravity",
  "opencode",
  "muse",
] as const;

describe("canonical chat-harness registry (86akkupvu)", () => {
  it("declares exactly today's six harnesses, in the order the UI renders", () => {
    expect([...CHAT_HARNESS_IDS]).toEqual([...TODAYS_CHAT_HARNESSES]);
    expect(Object.keys(CHAT_HARNESSES)).toEqual([...TODAYS_CHAT_HARNESSES]);
  });

  it("resolves to today's membership at EVERY converted site", () => {
    // Each entry is one of the duplicated enumerations the card lists, reduced
    // to the predicate/label the site now calls. Every one is asked about the
    // same universe: the six real harnesses plus the kinds of thing that must
    // NOT be treated as a chat harness.
    const outsiders = ["cmd", "planner", "nope"];

    for (const id of TODAYS_CHAT_HARNESSES) {
      // TerminalStage.tsx `CHAT_HARNESSES` / `isChatHarness`
      expect(isChatHarness(id)).toBe(true);
      // useTerminalLifecycle.ts + spawnAll.ts `CHAT_HARNESSES`/`asChatHarness`
      expect(asChatHarness(id)).toBe(id);
      // seatPresentation.ts `OPENABLE_HARNESSES`
      expect(isOpenableHarness(id)).toBe(true);
      expect(isOpenableChatHarness(id)).toBe(true);
      // The harness catalog row.
      expect(HARNESSES.some((h) => h.id === id)).toBe(true);
      // chat/harnessDisplayName.ts
      expect(harnessDisplayName(id)).toBe(CHAT_HARNESSES[id].label);
      // railLabel.ts configured-row identity resolves the harness word from
      // the registry (a configured seat on the harness with a model).
      expect(
        seatDisplay(
          { id: "atlas-w3", number: 3, harness: id, model: "some-model" },
          { profiles: [] },
        ).harness,
      ).toBe(id);
    }

    for (const outsider of outsiders) {
      expect(isChatHarness(outsider)).toBe(false);
      expect(asChatHarness(outsider)).toBeNull();
      expect(isOpenableHarness(outsider)).toBe(false);
    }
  });

  it("derives `openable` from the registry instead of a second list", () => {
    // Deliberately a different QUESTION (a chat harness could land before the
    // seat surfaces can host it) but no longer a different LIST: every row must
    // state it, so the two can only diverge where someone wrote it down.
    for (const id of CHAT_HARNESS_IDS) {
      expect(isOpenableHarness(id)).toBe(CHAT_HARNESSES[id].openable);
    }
    expect(CHAT_HARNESS_IDS.filter((id) => CHAT_HARNESSES[id].openable)).toEqual([
      ...TODAYS_CHAT_HARNESSES,
    ]);
  });

  it("makes a hypothetical seventh harness work everywhere it is looked up live", () => {
    // Requirement 2, the propagating half. Nothing below knows the name
    // "hypothetical"; every site answers correctly because it reads the
    // registry at call time rather than its own copy. Before this card, adding
    // a harness meant editing ten places and MISSING five of them.
    const registry = CHAT_HARNESSES as unknown as Record<string, ChatHarnessEntry>;
    try {
      registry.hypothetical = { label: "Hypothetical", openable: true };

      expect(isChatHarness("hypothetical")).toBe(true);
      expect(asChatHarness("hypothetical")).toBe("hypothetical");
      expect(isOpenableHarness("hypothetical")).toBe(true);
      expect(harnessDisplayName("hypothetical")).toBe("Hypothetical");
      expect(
        seatDisplay(
          { id: "atlas-w3", number: 3, harness: "hypothetical", model: "some-model" },
          { profiles: [] },
        ).harness,
      ).toBe("hypothetical");
    } finally {
      delete registry.hypothetical;
    }
    // Restored, so the membership assertions above still describe the product.
    expect(isChatHarness("hypothetical")).toBe(false);
  });

  it("cannot compile a site that omits a harness — the type gate", () => {
    // Requirement 2, the breaking half, and the reason this card is not "ten
    // copies became two". The sites that must be EXHAUSTIVE (the registry
    // itself, `HARNESS_PICKER_LABELS` in harnesses.ts) are
    // `Record<ChatHarness, …>`; widening the union by one member is a type
    // error at each of them until the row is written.
    //
    // These are compile-time assertions. `@ts-expect-error` FAILS THE BUILD if
    // the error stops happening, so weakening the registry back to
    // `Record<string, …>` — the shape that let Muse slip — breaks
    // `npm run typecheck`.
    type Hypothetical = ChatHarness | "hypothetical";

    // @ts-expect-error — the registry has no `hypothetical` row, so it cannot
    // satisfy a widened union. This is the omission-is-a-compile-error gate.
    const registryMustCoverEveryHarness: Record<Hypothetical, ChatHarnessEntry> =
      CHAT_HARNESSES;

    // Same shape as `HARNESS_PICKER_LABELS`: a rendered list keyed by harness.
    const labelsForTodaysSix = {
      claude: "Claude",
      codex: "Codex",
      grok: "Grok",
      antigravity: "Antigravity",
      opencode: "OpenCode",
      muse: "Muse",
    } as const;
    // Today's six satisfy the real union...
    const labelsAreExhaustiveToday: Record<ChatHarness, string> = labelsForTodaysSix;
    // @ts-expect-error — ...and the same object cannot satisfy the widened one.
    const labelsMissTheSeventh: Record<Hypothetical, string> = labelsForTodaysSix;

    // An id outside the union is rejected at the point of use, not silently
    // accepted the way every former `Set<string>` accepted it.
    // @ts-expect-error — "hypothetical" is not a ChatHarness.
    const notAChatHarness: ChatHarness = "hypothetical";

    expect(registryMustCoverEveryHarness).toBeDefined();
    expect(labelsAreExhaustiveToday.muse).toBe("Muse");
    expect(labelsMissTheSeventh).toBeDefined();
    expect(notAChatHarness).toBe("hypothetical");
  });
});
