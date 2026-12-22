import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_MODEL,
  DEFAULT_CLAUDE_MODEL,
  CODEX_EFFORT,
  CODEX_MODEL,
  GROK_MODEL,
  MODEL_DEFAULTS_BASELINE,
  MODEL_DEFAULTS_HARNESSES,
  MUSE_SUBSCRIPTION_EFFORT,
  MUSE_SUBSCRIPTION_PROFILE_MODEL,
  OPENCODE_MODEL,
  SELECTABLE_MODELS,
  SHARED_MODELS,
  effortOptionsForModel,
  isModelSelectable,
  normalizePersistedModel,
  policyViewFromProfiles,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import { ProfilesStore } from "./profiles.js";

const POLICY_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "shared",
  "coding-model-policy.json",
);

interface SharedPolicy {
  harnesses: Record<string, { model: string; effort: string }>;
}

const MODELS_PATH = join(dirname(POLICY_PATH), "models.json");

interface SharedModels {
  harnesses: Record<
    string,
    {
      efforts: string[];
      models: { id: string; selectable?: boolean; efforts?: string[] }[];
      legacy: Record<string, string>;
    }
  >;
}

describe("model-defaults baseline and seed", () => {
  it("uses Opus 5.6 and the real GPT-6 Sol as fresh primary defaults without rewriting Sol", () => {
    expect(DEFAULT_CLAUDE_MODEL).toBe("claude-opus-5-6");
    expect(CODEX_MODEL).toBe("gpt-6.2-sol");
    expect(isModelSelectable("claude", "claude-opus-5-6")).toBe(true);
    expect(SELECTABLE_MODELS.claude).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"]);
    expect(isModelSelectable("claude", "claude-sonnet-5-6")).toBe(true);
    expect(isModelSelectable("codex", "gpt-6-sol")).toBe(true);
    expect(normalizePersistedModel("codex", "gpt-6-sol")).toBe("gpt-6-sol");
  });
  it("anchors primary baselines to the launch constants", () => {
    expect(MODEL_DEFAULTS_BASELINE.claude.primary).toEqual({
      model: DEFAULT_CLAUDE_MODEL,
      effort: "medium",
    });
    expect(MODEL_DEFAULTS_BASELINE.codex.primary).toEqual({
      model: CODEX_MODEL,
      effort: CODEX_EFFORT,
    });
    expect(MODEL_DEFAULTS_BASELINE.grok.primary).toEqual({ model: GROK_MODEL, effort: "high" });
    expect(MODEL_DEFAULTS_BASELINE.antigravity.primary).toEqual({
      model: ANTIGRAVITY_MODEL,
      effort: "high",
    });
    expect(MODEL_DEFAULTS_BASELINE.opencode.primary).toEqual({
      model: OPENCODE_MODEL,
      effort: "n/a",
    });
  });

  it("has no default, catalogue entry or seeded provider under a retired provider id", async () => {
    const seed = JSON.parse(await readFile(join(dirname(POLICY_PATH), "opencode.seed.json"), "utf8")) as {
      provider: Record<string, unknown>;
    };
    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      const retired = SHARED_MODELS.harnesses[harness]?.retiredProviders ?? [];
      const ids = [MODEL_DEFAULTS_BASELINE[harness].primary.model, ...SELECTABLE_MODELS[harness]];
      for (const provider of retired) {
        expect(ids.filter((id) => id.startsWith(`${provider}/`)), `${harness}: ${provider}`).toEqual([]);
        // A default under a retired provider would upgrade to itself for ever.
        expect(normalizePersistedModel(harness, `${provider}/any-model`)).toBe(MODEL_DEFAULTS_BASELINE[harness].primary.model);
        if (harness === "opencode") expect(Object.keys(seed.provider)).not.toContain(provider);
      }
    }
    expect(SHARED_MODELS.harnesses.opencode?.retiredProviders?.length).toBeGreaterThan(0);
    expect(normalizePersistedModel("opencode", "example-local/any-model")).toBe("example-local/any-model");
    // A model on a local server is never upgraded away: its server may simply be switched off.
    for (const id of ["ollama/sparrow:7b", "lmstudio/aviary/kestrel-12b", "llamacpp/osprey-9b-q4", "local-ep-0a1b2c3d/nest/osprey-9b:Q4"]) {
      expect(normalizePersistedModel("opencode", id)).toBe(id);
    }
  });

  it("anchors primary baselines to the shared coding-model-policy golden file", async () => {
    const policy = JSON.parse(await readFile(POLICY_PATH, "utf8")) as SharedPolicy;
    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      // Muse is the one harness the golden file deliberately does NOT cover:
      // the browser subscription selects its model server-side.
      if (harness === "muse") {
        expect(policy.harnesses[harness]).toBeUndefined();
        expect(MODEL_DEFAULTS_BASELINE.muse.primary).toEqual({
          model: MUSE_SUBSCRIPTION_PROFILE_MODEL,
          effort: MUSE_SUBSCRIPTION_EFFORT,
        });
        continue;
      }
      const shared = policy.harnesses[harness];
      expect(shared, `golden file missing harness ${harness}`).toBeDefined();
      expect(MODEL_DEFAULTS_BASELINE[harness].primary).toEqual({
        model: shared!.model,
        effort: shared!.effort,
      });
    }
  });

  it("keeps every primary fallback null — the codex primary IS gpt-6-sol, so a sol fallback would equal it", () => {
    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      expect(
        MODEL_DEFAULTS_BASELINE[harness].fallback,
        `${harness}.fallback should be null`,
      ).toBeNull();
    }
  });

  it("lists selectable models per harness", () => {
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6-astra");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6-astra-900k");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-5.6-sol");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-5.6-sol-900k");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-5.6-terra");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-5.6-luna-900k");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-5.5");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6-sol");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6-luna");
    expect(SELECTABLE_MODELS.codex).not.toContain("gpt-5.3-codex-spark");
    expect(SELECTABLE_MODELS.claude).toContain("claude-fable-5-2");
    expect(SELECTABLE_MODELS.claude).toContain(DEFAULT_CLAUDE_MODEL);
    expect(SELECTABLE_MODELS.claude).toContain("claude-haiku-5-5");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6.2-sol");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6.2-astra-900k");
    expect(SELECTABLE_MODELS.codex).toContain("gpt-6.1-terra");
    expect(SELECTABLE_MODELS.grok).toEqual([GROK_MODEL, "grok-4.7-build-fast"]);
    expect(SELECTABLE_MODELS.antigravity[0]).toBe(ANTIGRAVITY_MODEL);
    expect(SELECTABLE_MODELS.antigravity).not.toContain("gemini-3.8-flash-high");
    expect(normalizePersistedModel("antigravity", "gemini-3.8-flash-high")).toBe(ANTIGRAVITY_MODEL);
    expect(normalizePersistedModel("antigravity", "gemini-4-argon-high")).toBe("gemini-4-argon-high");
    expect(normalizePersistedModel("claude", "gemini-3.8-flash-high")).toBe("gemini-3.8-flash-high");
    // The Z.AI coding-plan rows the cockpit already offered are now in the one table.
    expect(SELECTABLE_MODELS.opencode).toEqual([OPENCODE_MODEL, "zai/glm-5.3-flash"]);
    expect(OPENCODE_MODEL).toBe("zai/glm-5.3");
  });

  it("offers effort tiers per harness with the astra override", () => {
    expect(effortOptionsForModel("claude", "claude-opus-5-6")).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
    expect(effortOptionsForModel("codex", "gpt-6-astra")).toContain("ultra");
    expect(effortOptionsForModel("codex", "gpt-6-sol")).toContain("ultra");
    expect(effortOptionsForModel("grok", GROK_MODEL)).toEqual(["high"]);
    expect(isModelSelectable("claude", "opus[1m]")).toBe(false);
    expect(isModelSelectable("claude", "gpt-6-sol")).toBe(false);
  });

  it("migrates retired persisted ids and passes everything else through", () => {
    for (const old of ["claude-opus-5-5", "opus[1m]", "claude-opus-5", "claude-opus-4-8"]) {
      expect(normalizePersistedModel("claude", old)).toBe("claude-opus-5-6");
    }
    expect(normalizePersistedModel("claude", "claude-sonnet-5-5")).toBe("claude-sonnet-5-6");
    expect(normalizePersistedModel("claude", "claude-haiku-4-5")).toBe("claude-haiku-5-5");
    expect(normalizePersistedModel("grok", "grok-4.6")).toBe(GROK_MODEL);
    expect(normalizePersistedModel("codex", "gpt-5.3-codex-spark")).toBe("gpt-5.6-sol");
    expect(normalizePersistedModel("codex", "gpt-5.6-terra")).toBe("gpt-5.6-terra");
    expect(normalizePersistedModel("codex", "gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(normalizePersistedModel("codex", "gpt-6-sol")).toBe("gpt-6-sol");
    expect(normalizePersistedModel("codex", "gpt-5.6")).toBe("gpt-5.6-sol");
    expect(normalizePersistedModel("codex", "gpt-5.6-sol-high")).toBe("gpt-5.6-sol");
    expect(normalizePersistedModel("codex", "gpt-5.6-terra-900k")).toBe("gpt-5.6-sol-900k");
    expect(normalizePersistedModel("claude", "grok-4.6")).toBe("grok-4.6");
    expect(normalizePersistedModel("opencode", "nous/nemotron")).toBe("nous/nemotron");
  });

  /* S0-G: shared/models.json is the one table; every legacy id lands on a selectable
   * catalogue id of the same harness, and no legacy id is claimed by two harnesses. */
  it("migrates every legacy id in shared/models.json to a selectable id of its harness", async () => {
    const table = JSON.parse(await readFile(MODELS_PATH, "utf8")) as SharedModels;
    const seen = new Map<string, string>();
    for (const [harness, entry] of Object.entries(table.harnesses)) {
      for (const [legacy, current] of Object.entries(entry.legacy)) {
        expect(seen.get(legacy), `${legacy} claimed by two harnesses`).toBeUndefined();
        seen.set(legacy, harness);
        expect(normalizePersistedModel(harness as ModelDefaultsHarness, legacy)).toBe(current);
        expect(isModelSelectable(harness as ModelDefaultsHarness, current), `${current}`).toBe(true);
        expect(isModelSelectable(harness as ModelDefaultsHarness, legacy), `${legacy}`).toBe(false);
      }
    }
    expect(seen.size).toBeGreaterThan(10);
  });

  it("reads selectable models and effort tiers from shared/models.json", async () => {
    const table = JSON.parse(await readFile(MODELS_PATH, "utf8")) as SharedModels;
    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      if (harness === "muse") continue;
      const entry = table.harnesses[harness]!;
      expect(SELECTABLE_MODELS[harness]).toEqual(
        entry.models.filter((model) => model.selectable !== false).map((model) => model.id),
      );
      for (const model of entry.models) {
        if (model.selectable === false) continue;
        expect(effortOptionsForModel(harness, model.id)).toEqual(model.efforts ?? entry.efforts);
      }
    }
    // The newest Codex model leads the picker, with its 900K variant, on the full effort ladder.
    expect(SELECTABLE_MODELS.codex.slice(0, 2)).toEqual(["gpt-6.3-astra", "gpt-6.3-astra-900k"]);
    for (const id of ["gpt-6.3-astra", "gpt-6.3-astra-900k"]) {
      expect(effortOptionsForModel("codex", id)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    }
    // The two 900K GPT-6 models the UI table used to miss.
    expect(effortOptionsForModel("codex", "gpt-6-sol-900k")).toContain("ultra");
    expect(effortOptionsForModel("codex", "gpt-6-luna-900k")).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });
});

describe("policyViewFromProfiles", () => {
  it("derives the baseline view from a seeded profile set", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-model-defaults-"));
    try {
      const store = new ProfilesStore(dir, {
        log: () => {},
      });
      const seeded = await store.getDocument();
      const view = policyViewFromProfiles(seeded.profiles);
      expect(view.schemaVersion).toBe(1);
      for (const harness of MODEL_DEFAULTS_HARNESSES) {
        const entry = view.harnesses[harness];
        const baseline = MODEL_DEFAULTS_BASELINE[harness];
        expect(entry.primary).toEqual(baseline.primary);
        expect(entry.fallback).toEqual(baseline.fallback);
        expect(entry.previousPrimary).toEqual(entry.primary);
        expect(entry).not.toHaveProperty("planner");
        expect(entry).not.toHaveProperty("plannerFallback");
        expect(entry).not.toHaveProperty("previousPlanner");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("picks the harness-id profile as the primary and follows its fallbackProfileId", () => {
    const view = policyViewFromProfiles([
      {
        id: "claude-heavy",
        harness: "claude",
        model: "claude-fable-5-2",
        effort: "max",
        fallbackProfileId: null,
      },
      {
        id: "claude",
        harness: "claude",
        model: "claude-sonnet-5-5",
        effort: "medium",
        fallbackProfileId: "claude-heavy",
      },
    ]);
    // The harness-id profile wins even when another profile on the harness is listed first.
    expect(view.harnesses.claude.primary).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
    expect(view.harnesses.claude.fallback).toEqual({
      model: "claude-fable-5-2",
      effort: "max",
    });
    expect(view.harnesses.claude.previousPrimary).toEqual(view.harnesses.claude.primary);
    expect(view.harnesses.codex.primary).toEqual(MODEL_DEFAULTS_BASELINE.codex.primary);
  });

  it("falls back to the first profile on the harness when no profile carries the harness id", () => {
    const view = policyViewFromProfiles([
      {
        id: "sonnet-fast",
        harness: "claude",
        model: "claude-sonnet-5-5",
        effort: "low",
        fallbackProfileId: "missing-profile",
      },
      {
        id: "fable",
        harness: "claude",
        model: "claude-fable-5-2",
        effort: null,
        fallbackProfileId: null,
      },
    ]);
    expect(view.harnesses.claude.primary).toEqual({ model: "claude-sonnet-5-5", effort: "low" });
    // A dangling fallbackProfileId yields no fallback rather than a throw.
    expect(view.harnesses.claude.fallback).toBeNull();
  });
});

describe("live inventory acceptance", () => {
  const liveCodex = {
    source: "live" as const,
    error: null,
    models: [{ id: "gpt-9-live", label: "GPT 9 Live", efforts: ["medium", "high"] as readonly string[] }],
  };
  const inventory = {
    claude: { source: "static" as const, error: null, models: [] },
    codex: liveCodex,
    grok: { source: "static" as const, error: null, models: [] },
    antigravity: { source: "static" as const, error: null, models: [] },
    opencode: { source: "static" as const, error: null, models: [] },
    muse: { source: "static" as const, error: null, models: [] },
  };

  it("accepts a live-only id only when the inventory supplies it, with its efforts", () => {
    expect(isModelSelectable("codex", "gpt-9-live")).toBe(false);
    expect(isModelSelectable("codex", "gpt-9-live", inventory)).toBe(true);
    expect(isModelSelectable("claude", "gpt-9-live", inventory)).toBe(false);
    expect(effortOptionsForModel("codex", "gpt-9-live", inventory)).toEqual(["medium", "high"]);
    // Static behaviour without inventory is unchanged.
    expect(effortOptionsForModel("codex", "gpt-9-live")).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("falls back to static efforts when the inventory lists none for the model", () => {
    const noEfforts = {
      ...inventory,
      codex: { source: "live" as const, error: null, models: [{ id: "gpt-9-live", label: "x", efforts: null }] },
    };
    expect(effortOptionsForModel("codex", "gpt-9-live", noEfforts)).toEqual(["low", "medium", "high", "xhigh"]);
  });
});

describe("muse as a native harness", () => {
  it("appends muse LAST and leaves every pre-existing harness in place", () => {
    expect([...MODEL_DEFAULTS_HARNESSES]).toEqual([
      "claude",
      "codex",
      "grok",
      "antigravity",
      "opencode",
      "muse",
    ]);
  });

  it("offers muse exactly one model and one effort, both subscription sentinels", () => {
    expect(SELECTABLE_MODELS.muse).toEqual([MUSE_SUBSCRIPTION_PROFILE_MODEL]);
    expect(effortOptionsForModel("muse", MUSE_SUBSCRIPTION_PROFILE_MODEL)).toEqual([
      MUSE_SUBSCRIPTION_EFFORT,
    ]);
    expect(isModelSelectable("muse", "opus[1m]")).toBe(false);
    expect(isModelSelectable("muse", "gpt-6-sol")).toBe(false);
  });

  it("keeps the muse fallback null", () => {
    expect(MODEL_DEFAULTS_BASELINE.muse.fallback).toBeNull();
  });
});
