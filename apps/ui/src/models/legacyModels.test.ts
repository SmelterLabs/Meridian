import { describe, expect, it } from "vitest";

// The Bridge's launch resolver, imported from its source: this test is where the
// two sides are compared directly instead of each being compared to a fixture.
import { normalizePersistedModel as bridgeLaunchModel } from "../../../bridge/src/model-defaults-policy";
import { normalizePersistedSeatModel } from "../mc/projectModel";
import { canonicalModelId, modelLabel, modelsForHarness } from "./registry";
import SHARED_MODELS from "../../../../shared/models.json";

/**
 * S0-G (UI-6, BR-13). Every retired model id in shared/models.json resolves to one answer
 * everywhere: the model the Bridge launches on /pty/start, the id the UI's seat-open
 * normalises to, the registry's canonical id, and the label the tile shows. Before the
 * shared table the four copies disagreed (`gpt-5.6-terra-900k` was labelled Sol 900K
 * but launched Terra; Spark was labelled Spark but launched Sol).
 */
const LEGACY_ROWS = Object.entries(SHARED_MODELS.harnesses).flatMap(([harness, entry]) =>
  Object.entries(entry.legacy as Record<string, string>).map(([legacy, current]) => ({ harness, legacy, current })),
);

describe("legacy model ids: UI label and Bridge launch agree", () => {
  it("covers every harness that has retired ids", () => {
    expect(new Set(LEGACY_ROWS.map((row) => row.harness))).toEqual(
      new Set(["claude", "codex", "grok", "antigravity"]),
    );
  });

  it.each(LEGACY_ROWS)("$harness $legacy launches and reads as $current", ({ harness, legacy, current }) => {
    const launched = bridgeLaunchModel(harness as Parameters<typeof bridgeLaunchModel>[0], legacy);
    expect(launched).toBe(current);
    expect(normalizePersistedSeatModel(harness, legacy)).toBe(launched);
    expect(canonicalModelId(legacy)).toBe(launched);
    expect(modelLabel(legacy)).toBe(modelLabel(launched));
    expect(modelLabel(launched)).not.toBe(launched);
    expect(modelsForHarness(harness).map((option) => option.id)).toContain(launched);
    expect(modelsForHarness(harness).map((option) => option.id)).not.toContain(legacy);
  });

  it("leaves a legacy id on another harness's seat untouched on both sides", () => {
    expect(bridgeLaunchModel("codex", "grok-4.6")).toBe("grok-4.6");
    expect(normalizePersistedSeatModel("codex", "grok-4.6")).toBe("grok-4.6");
  });
});
