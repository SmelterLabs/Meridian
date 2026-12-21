import { afterEach, describe, expect, it } from "vitest";
import type { Catalog } from "./catalogClient";
import { setLiveCodexModelsForTesting, type CodexModel } from "./codexModelsClient";
import { publishFleetInventory, resetFleetInventoryForTesting } from "./fleetInventoryClient";
import { MODEL_FLEET_HARNESSES, type HarnessInventory, type ModelFleetSnapshot } from "../transport/modelFleet";
import {
  MODEL_REGISTRY,
  CATALOG_PROVIDER_ORDER,
  canonicalModelId,
  catalogModelLabel,
  defaultModelForHarness,
  modelLabel,
  modelsForHarness,
  modelsForHarnessWithCatalog,
} from "./registry";

describe("model registry", () => {
  it("resolves GPT-6 Sol and Claude Opus 5.5 as themselves, not their older counterparts", () => {
    expect(canonicalModelId("gpt-6-sol")).toBe("gpt-6-sol");
    expect(canonicalModelId("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(canonicalModelId("claude-opus-5-6")).toBe("claude-opus-5-6");
    expect(defaultModelForHarness("codex")?.id).toBe("gpt-6.2-sol");
    expect(defaultModelForHarness("claude")?.id).toBe("claude-opus-5-6");
  });
  it("resolves every canonical id and alias to the configured label", () => {
    for (const model of MODEL_REGISTRY) {
      expect(modelLabel(model.canonicalId)).toBe(model.label);
      for (const alias of model.aliases) {
        expect(modelLabel(alias)).toBe(model.label);
      }
    }
  });

  it("normalizes case, surrounding whitespace, bracket suffixes, and dated suffixes", () => {
    expect(modelLabel("  OPUS[1M]  ")).toBe("Opus 5 · 1M");
    expect(canonicalModelId("claude-opus-5")).toBe("opus[1m]");
    expect(canonicalModelId("fable")).toBe("claude-fable-5-2");
    expect(modelLabel("claude-opus-4-8[1m]")).toBe("Opus 4.8");
    expect(modelLabel("claude-opus-4-8-20260101")).toBe("Opus 4.8");
    expect(canonicalModelId(" CLAUDE-HAIKU-4-5-20251001 ")).toBe(
      "claude-haiku-4-5",
    );
  });

  it("migrates the legacy Fable ids to Fable 5.2", () => {
    expect(canonicalModelId("claude-fable-5")).toBe("claude-fable-5-2");
    expect(canonicalModelId("claude-fable-5-1")).toBe("claude-fable-5-2");
    expect(canonicalModelId("claude-sonnet-5")).toBe("claude-sonnet-5-6");
    expect(modelLabel("fable")).toBe("Fable 5.2");
    expect(modelLabel("claude-fable-5")).toBe("Fable 5.2");
  });

  // S0-G (UI-6): Gemini 3.7 and 3.8 Flash were both retired; the shared legacy table sends
  // them to Gemini 4 Hydrogen, which is also what the Bridge launches for them.
  it("migrates persisted Gemini 3.7 and 3.8 Flash selections to Gemini 4 Hydrogen", () => {
    expect(canonicalModelId("gemini-3.7-flash-high")).toBe("gemini-4-hydrogen-high");
    expect(canonicalModelId("Gemini 3.7 Flash (High)")).toBe("gemini-4-hydrogen-high");
    expect(canonicalModelId("gemini-3.8-flash")).toBe("gemini-4-hydrogen-high");
    expect(modelLabel("gemini-3.7-flash-high")).toBe("Gemini 4 Hydrogen");
  });

  it("migrates persisted Grok 4.6 selections to the verified Grok 4.7 id", () => {
    expect(canonicalModelId("grok-4.6")).toBe("grok-4.7");
    expect(modelLabel("grok-4.6")).toBe("Grok 4.7");
  });

  it("resolves the GPT-6 alias to the canonical Astra id", () => {
    expect(canonicalModelId("gpt-6")).toBe("gpt-6-astra");
    expect(modelLabel("gpt-6")).toBe("GPT-6 Astra");
    expect(modelLabel("gpt-6-astra")).toBe("GPT-6 Astra");
  });

  // S0-G (UI-6): Spark is retired. The Bridge and Runtime already launched it as GPT-5.6 Sol,
  // so its label now names the model that actually runs instead of "GPT-5.3 Codex Spark".
  it("resolves GPT-5.3 Codex Spark ids to GPT-5.6 Sol, the model they launch as", () => {
    expect(canonicalModelId("gpt-5.3-codex-spark")).toBe("gpt-5.6-sol");
    expect(canonicalModelId("gpt-5.3-spark")).toBe("gpt-5.6-sol");
    expect(canonicalModelId("spark")).toBe("gpt-5.6-sol");
    expect(canonicalModelId("codex-spark")).toBe("gpt-5.6-sol");
    expect(modelLabel("gpt-5.3-codex-spark")).toBe("GPT-5.6 Sol");
    expect(modelLabel("spark")).toBe("GPT-5.6 Sol");
  });

  it("passes unknown non-empty values through verbatim and leaves empty values blank", () => {
    expect(modelLabel("  future-model  ")).toBe("  future-model  ");
    expect(modelLabel("")).toBe("");
    expect(modelLabel("   ")).toBe("");
    expect(modelLabel(undefined)).toBe("");
    expect(canonicalModelId("future-model")).toBeUndefined();
    expect(canonicalModelId(undefined)).toBeUndefined();
  });

  it("lists the real Codex selections and preserves retired ids only as migrations", () => {
    expect(modelsForHarness("claude")).toEqual([
      { id: "claude-opus-5-6", label: "Opus 5.6" },
      { id: "claude-opus-5-5", label: "Opus 5.5" },
      { id: "opus[1m]", label: "Opus 5 · 1M" },
      { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      { id: "claude-fable-5-2", label: "Fable 5.2" },
      { id: "claude-haiku-5-5", label: "Haiku 5.5" },
    ]);
    expect(modelsForHarness("codex")).toEqual([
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
    // Spark stays resolvable (aliases above) but is not offered in the picker.
    expect(modelsForHarness("codex").map((o) => o.id)).not.toContain("gpt-5.3-codex-spark");
    expect(modelsForHarness("unknown")).toEqual([]);
    expect(canonicalModelId("gpt-6-sol")).toBe("gpt-6-sol");
    expect(canonicalModelId("gpt-6-sol-900k")).toBe("gpt-6-sol-900k");
    expect(canonicalModelId("gpt-6-luna")).toBe("gpt-6-luna");
    expect(canonicalModelId("gpt-6-luna-900k")).toBe("gpt-6-luna-900k");
    expect(modelLabel("gpt-6-sol")).toBe("GPT-6 Sol");
    expect(canonicalModelId("gpt-5.6-terra-900k")).toBe("gpt-5.6-sol-900k");
  });

  it("returns the registry-marked default model for each harness", () => {
    expect(defaultModelForHarness("claude")).toEqual({
      id: "claude-opus-5-6",
      label: "Opus 5.6",
    });
    expect(defaultModelForHarness("codex")).toEqual({
      id: "gpt-6.2-sol",
      label: "GPT-6.2 Sol",
    });
    expect(defaultModelForHarness("opencode")).toEqual({
      id: "zai/glm-5.3",
      label: "GLM 5.3",
      group: "zai-coding-plan",
    });
    expect(modelsForHarness("opencode")).toEqual([
      {
        id: "zai/glm-5.3",
        label: "GLM 5.3",
        group: "zai-coding-plan",
      },
      {
        id: "zai/glm-5.3-flash",
        label: "GLM 5.3 Flash",
        group: "zai-coding-plan",
      },
    ]);
    expect(defaultModelForHarness("unknown")).toBeUndefined();
  });

  it("marks exactly one default per harness", () => {
    const harnesses = [...new Set(MODEL_REGISTRY.map((model) => model.harness))];
    for (const harness of harnesses) {
      expect(
        MODEL_REGISTRY.filter(
          (model) => model.harness === harness && model.defaultForHarness,
        ),
        harness,
      ).toHaveLength(1);
    }
  });

  it("does not register unverified OpenCode Go model ids", () => {
    expect(
      MODEL_REGISTRY.filter((model) =>
        model.canonicalId.startsWith("opencode-go/"),
      ),
    ).toEqual([]);
  });

  it("lists grok, antigravity, and unknown harnesses exactly", () => {
    expect(modelsForHarness("grok")).toEqual([
      { id: "grok-4.7", label: "Grok 4.7" },
      { id: "grok-4.7-build-fast", label: "Grok 4.7 Build Fast" },
    ]);
    expect(modelsForHarness("antigravity")).toEqual([
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen" },
      { id: "gemini-4-argon-high", label: "Gemini 4 Argon" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon" },
    ]);
  });
});

const CATALOG_FIXTURE: Catalog = {
  fetchedAt: "2026-09-16T10:00:00Z",
  providers: [
    {
      id: "opencode",
      label: "OpenCode Zen",
      status: "live",
      fetchedAt: "2026-09-16T10:00:00Z",
      free: [
        { id: "opencode/alpha-free", label: "Alpha Free" },
        { id: "opencode/zeta-free", label: "" },
      ],
      paid: [{ id: "opencode/omega", label: "Omega" }],
    },
    {
      id: "openrouter",
      label: "OpenRouter",
      status: "stale",
      fetchedAt: "2026-09-16T09:00:00Z",
      free: [{ id: "openrouter/v/thing:free", label: "" }],
      paid: [{ id: "openrouter/v/other", label: "Other" }],
    },
    {
      id: "nous",
      label: "Nous Portal",
      status: "unavailable",
      fetchedAt: null,
      free: [{ id: "nous/~openai/gpt-sol-latest", label: "" }],
      paid: [],
    },
  ],
};

describe("catalogModelLabel", () => {
  it("prefers the provider label, then a derived name, then the raw id", () => {
    expect(catalogModelLabel({ id: "opencode/alpha-free", label: "Alpha Free" })).toBe(
      "Alpha Free",
    );
    // Empty label falls through to the structural name...
    expect(
      catalogModelLabel({ id: "opencode/muse-spark-1.3-contributor-free", label: "" }),
    ).toBe("Muse Spark 1.3");
    // ...and an unnameable id falls through to the raw id.
    expect(catalogModelLabel({ id: "opencode/free", label: "" })).toBe(
      "opencode/free",
    );
  });
});

describe("modelsForHarnessWithCatalog", () => {
  it("is byte-identical to modelsForHarness for a null catalog on every harness", () => {
    for (const harness of [
      "claude",
      "codex",
      "grok",
      "antigravity",
      "opencode",
      "muse",
    ]) {
      expect(modelsForHarnessWithCatalog(harness, null)).toEqual(
        modelsForHarness(harness),
      );
    }
  });

  it("leaves non-opencode harnesses untouched even with a catalog", () => {
    for (const harness of ["claude", "codex", "grok", "antigravity", "muse"]) {
      expect(modelsForHarnessWithCatalog(harness, CATALOG_FIXTURE)).toEqual(
        modelsForHarness(harness),
      );
    }
  });

  it("lists no selectable models for muse — the subscription pins the model", () => {
    expect(modelsForHarness("muse")).toEqual([]);
    expect(defaultModelForHarness("muse")).toBeUndefined();
  });

  it("merges static entries then catalog models, free before paid, in provider order", () => {
    expect(modelsForHarnessWithCatalog("opencode", CATALOG_FIXTURE)).toEqual([
      {
        id: "zai/glm-5.3",
        label: "GLM 5.3",
        group: "zai-coding-plan",
      },
      {
        id: "zai/glm-5.3-flash",
        label: "GLM 5.3 Flash",
        group: "zai-coding-plan",
      },
      // opencode: free (alpha-free, zeta-free) then paid (omega)
      { id: "opencode/alpha-free", label: "Alpha Free" },
      // Empty label → derived name; the trailing "free" qualifier is dropped.
      { id: "opencode/zeta-free", label: "Zeta" },
      { id: "opencode/omega", label: "Omega" },
      // openrouter: free then paid
      { id: "openrouter/v/thing:free", label: "Thing" },
      { id: "openrouter/v/other", label: "Other" },
      // nous: free (the ~ alias, label falls back to the derived name)
      { id: "nous/~openai/gpt-sol-latest", label: "GPT Sol Latest" },
    ]);
  });

  it("keeps the ~ alias id byte-for-byte", () => {
    const options = modelsForHarnessWithCatalog("opencode", CATALOG_FIXTURE);
    expect(options.some((o) => o.id === "nous/~openai/gpt-sol-latest")).toBe(true);
  });

  it("respects the declared provider order, not the catalog's array order", () => {
    // Shuffled providers in the catalog still come out in CATALOG_PROVIDER_ORDER.
    const shuffled: Catalog = {
      ...CATALOG_FIXTURE,
      providers: [
        CATALOG_FIXTURE.providers[2],
        CATALOG_FIXTURE.providers[0],
        CATALOG_FIXTURE.providers[1],
      ],
    };
    expect(modelsForHarnessWithCatalog("opencode", shuffled)).toEqual(
      modelsForHarnessWithCatalog("opencode", CATALOG_FIXTURE),
    );
  });
});

describe("live Codex model list", () => {
  afterEach(() => setLiveCodexModelsForTesting(null));

  function live(id: string, visible = true, label = id): CodexModel {
    return { id, label, efforts: ["low", "high"], visible, accounts: ["codex_personal"] };
  }

  it("makes a static entry absent from the live list unselectable, its -900k with it", () => {
    setLiveCodexModelsForTesting([
      live("gpt-6-astra"),
      live("gpt-5.6-sol"),
      live("gpt-5.6-terra"),
      live("gpt-5.5"),
    ]);
    expect(modelsForHarness("codex").map((o) => o.id)).toEqual([
      "gpt-6-astra",
      "gpt-6-astra-900k",
      "gpt-5.6-sol",
      "gpt-5.6-sol-900k",
      "gpt-5.6-terra",
      "gpt-5.5",
    ]);
    // Still resolvable to a readable name.
    expect(modelLabel("gpt-5.6-luna-900k")).toBe("GPT-5.6 Luna · 900K");
    expect(canonicalModelId("gpt-6-luna")).toBe("gpt-6-luna");
  });

  it("-900k selectability follows its base id", () => {
    setLiveCodexModelsForTesting([live("gpt-5.6-luna")]);
    expect(modelsForHarness("codex").map((o) => o.id)).toEqual([
      "gpt-5.6-luna",
      "gpt-5.6-luna-900k",
    ]);
  });

  it("never selects hidden live models, static or new", () => {
    setLiveCodexModelsForTesting([
      live("gpt-5.6-sol"),
      live("gpt-5.5", false),
      live("gpt-7-hidden", false, "GPT-7 Hidden"),
    ]);
    expect(modelsForHarness("codex").map((o) => o.id)).toEqual([
      "gpt-5.6-sol",
      "gpt-5.6-sol-900k",
    ]);
    expect(modelLabel("gpt-7-hidden")).toBe("GPT-7 Hidden");
  });

  it("appends a live, visible model missing from the static table with the Bridge's label", () => {
    setLiveCodexModelsForTesting([
      live("gpt-5.6-sol"),
      live("gpt-7-nova", true, "GPT-7-Nova"),
    ]);
    expect(modelsForHarness("codex")).toEqual([
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
      { id: "gpt-5.6-sol-900k", label: "GPT-5.6 Sol · 900K" },
      { id: "gpt-7-nova", label: "GPT-7 Nova" },
    ]);
    expect(canonicalModelId("GPT-7-NOVA")).toBe("gpt-7-nova");
    expect(modelLabel("gpt-7-nova")).toBe("GPT-7 Nova");
  });

  it("lists each live GPT-6 and GPT-5.6 Sol once without reviving Spark", () => {
    setLiveCodexModelsForTesting([
      live("gpt-5.6-sol"),
      live("gpt-6-sol"),
      live("gpt-5.3-codex-spark"),
    ]);
    expect(modelsForHarness("codex").map((o) => o.id)).toEqual([
      "gpt-6-sol",
      "gpt-6-sol-900k",
      "gpt-5.6-sol",
      "gpt-5.6-sol-900k",
    ]);
  });

  it("leaves other harnesses alone", () => {
    setLiveCodexModelsForTesting([live("gpt-5.6-sol")]);
    expect(modelsForHarness("claude").map((o) => o.id)).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
      "opus[1m]",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-fable-5-2",
      "claude-haiku-5-5",
    ]);
  });

  it("is the static behaviour again with no live list or an empty one", () => {
    const staticCodex = modelsForHarness("codex");
    setLiveCodexModelsForTesting([live("gpt-5.6-sol")]);
    expect(modelsForHarness("codex")).not.toEqual(staticCodex);
    setLiveCodexModelsForTesting(null);
    expect(modelsForHarness("codex")).toEqual(staticCodex);
    setLiveCodexModelsForTesting([]);
    expect(modelsForHarness("codex")).toEqual(staticCodex);
    expect(staticCodex).toHaveLength(22);
  });
});

function fleetSnapshot(grok: HarnessInventory, antigravity: HarnessInventory): ModelFleetSnapshot {
  const harnesses = {} as ModelFleetSnapshot["harnesses"];
  const defaults = {} as ModelFleetSnapshot["defaults"];
  for (const harness of MODEL_FLEET_HARNESSES) {
    harnesses[harness] = { source: "static", models: [], error: null };
    defaults[harness] = { model: "m", effort: "high" };
  }
  harnesses.grok = grok;
  harnesses.antigravity = antigravity;
  return { schema: "meridian-model-fleet/v1", refreshedAt: null, harnesses, defaults, lastChanges: [] };
}

describe("live Fleet inventory for Claude, Grok and Antigravity", () => {
  afterEach(() => resetFleetInventoryForTesting());

  const staticGrok = [
    { id: "grok-4.7", label: "Grok 4.7" },
    { id: "grok-4.7-build-fast", label: "Grok 4.7 Build Fast" },
  ];
  const staticAntigravity = [
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen" },
    { id: "gemini-4-argon-high", label: "Gemini 4 Argon" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon" },
  ];

  it("adds unknown live Claude and Grok ids and drops static ids the live list lacks", () => {
    const snapshot = fleetSnapshot(
      {
        source: "live",
        models: [
          { id: "grok-4.7", label: "Grok 4.7 raw", efforts: ["high"] },
          { id: "grok-5-nova", label: "Grok 5 Nova", efforts: ["high"] },
        ],
        error: null,
      },
      {
        source: "live",
        models: [
          { id: "gemini-4-hydrogen-high", label: "Hydrogen raw", efforts: ["high"] },
          { id: "gemini-4-neon-high", label: "Neon raw", efforts: ["high"] },
          { id: "gemini-3.8-flash-high", label: "old flash", efforts: ["high"] },
        ],
        error: null,
      },
    );
    snapshot.harnesses.claude = {
      source: "live",
      models: [
        { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high"] },
        { id: "claude-opus-5-7", label: "Opus 5.7", efforts: ["low", "medium", "high"] },
      ],
      error: null,
    };
    publishFleetInventory(snapshot);
    expect(modelsForHarness("grok")).toEqual([
      { id: "grok-4.7", label: "Grok 4.7" },
      { id: "grok-5-nova", label: "Grok 5 Nova" },
    ]);
    expect(modelsForHarness("antigravity").map((option) => option.id)).toEqual([
      "gemini-4-hydrogen-high",
      "gemini-4-neon-high",
    ]);
    expect(modelsForHarness("antigravity").map((option) => option.id)).not.toContain("gemini-4-argon-high");
    expect(modelLabel("grok-5-nova")).toBe("Grok 5 Nova");
    expect(modelsForHarness("claude")).toEqual([
      { id: "claude-opus-5-6", label: "Opus 5.6" },
      { id: "claude-opus-5-7", label: "Opus 5.7" },
    ]);
    expect(modelLabel("claude-opus-5-7")).toBe("Opus 5.7");
  });

  it("leaves the registry unchanged when the inventory source is static", () => {
    publishFleetInventory(fleetSnapshot(
      { source: "static", models: [{ id: "grok-9", label: "Grok 9", efforts: null }], error: "fell back" },
      { source: "static", models: [], error: null },
    ));
    expect(modelsForHarness("grok")).toEqual(staticGrok);
    expect(modelsForHarness("antigravity")).toEqual(staticAntigravity);
  });

  it("does not overlay OpenCode, Muse or Codex from the Fleet snapshot", () => {
    const before = {
      opencode: modelsForHarness("opencode"),
      muse: modelsForHarness("muse"),
      codex: modelsForHarness("codex"),
    };
    const snapshot = fleetSnapshot(
      { source: "static", models: [], error: null },
      { source: "static", models: [], error: null },
    );
    snapshot.harnesses.codex = { source: "live", models: [{ id: "gpt-9", label: "GPT-9", efforts: null }], error: null };
    snapshot.harnesses.opencode = { source: "live", models: [{ id: "opencode/new", label: "New", efforts: null }], error: null };
    snapshot.harnesses.muse = { source: "live", models: [{ id: "muse-new", label: "Muse New", efforts: null }], error: null };
    publishFleetInventory(snapshot);
    expect(modelsForHarness("opencode")).toEqual(before.opencode);
    expect(modelsForHarness("muse")).toEqual(before.muse);
    expect(modelsForHarness("codex")).toEqual(before.codex);
  });
});

describe("CATALOG_PROVIDER_ORDER", () => {
  it("is the fixed render order opencode, openrouter, nous", () => {
    expect(CATALOG_PROVIDER_ORDER).toEqual([
      "opencode",
      "openrouter",
      "nous",
    ]);
  });
});
