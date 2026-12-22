import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  FleetInventory,
  HarnessInventory,
  InventoryModel,
} from "./model-fleet-types.js";

/** A live inventory, one harness's slice of it, or just its model list. */
export type ModelInventoryInput =
  | FleetInventory
  | HarnessInventory
  | readonly InventoryModel[]
  | null
  | undefined;

function inventoryModelsFor(
  harness: ModelDefaultsHarness,
  inventory: ModelInventoryInput,
): readonly InventoryModel[] {
  if (inventory === null || inventory === undefined) return [];
  if (Array.isArray(inventory)) return inventory as readonly InventoryModel[];
  if ("models" in inventory) return (inventory as HarnessInventory).models;
  return (inventory as FleetInventory)[harness]?.models ?? [];
}

/**
 * Per-harness launch defaults. The baseline below is read from the repo's
 * `shared/` folder: every profile store is seeded from it, and
 * `GET /models/policy` reports the baseline beside the view derived from the
 * live profile document.
 */

export const MODEL_DEFAULTS_HARNESSES = [
  "claude",
  "codex",
  "grok",
  "antigravity",
  // Appended, never inserted: `harnessOrder` in profiles.ts walks this list
  // after anything the registry's fleet order already named, and
  // seedProfilesFromBaseline assigns profile `rank` from that index.
  "opencode",
  "muse",
] as const;

export type ModelDefaultsHarness = (typeof MODEL_DEFAULTS_HARNESSES)[number];

export interface ModelSelection {
  readonly model: string;
  readonly effort: string;
}

export interface ModelDefaultsHarnessEntry {
  readonly primary: ModelSelection;
  readonly fallback: ModelSelection | null;
  /** Effective primary before the last save — kept for the settings view. */
  readonly previousPrimary: ModelSelection;
}

export type ModelDefaultsHarnesses = Record<
  ModelDefaultsHarness,
  ModelDefaultsHarnessEntry
>;

export interface ModelDefaultsDocument {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly harnesses: ModelDefaultsHarnesses;
}

export interface ModelDefaultsBaselineEntry {
  readonly primary: ModelSelection;
  readonly fallback: ModelSelection | null;
}

/* ------------------------------------------------------------------ */
/*  The shared model table                                             */
/* ------------------------------------------------------------------ */

/** One catalogue row of `shared/models.json`. */
export interface SharedModelEntry {
  readonly id: string;
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly selectable?: boolean;
  readonly efforts?: readonly string[];
  readonly group?: string;
}

/** One harness of `shared/models.json`. */
export interface SharedHarnessModels {
  readonly efforts: readonly string[];
  readonly models: readonly SharedModelEntry[];
  /** Retired id → the current id it launches as. */
  readonly legacy: Readonly<Record<string, string>>;
  /**
   * Provider ids Meridian once configured for this harness and no longer does.
   * A `<provider>/<model>` id under one of them launches as the harness default.
   */
  readonly retiredProviders?: readonly string[];
}

interface SharedModelsTable {
  readonly harnesses: Readonly<Record<string, SharedHarnessModels>>;
}

interface SharedLaunchDefaults {
  readonly harnesses: Readonly<Record<string, ModelSelection>>;
}

/**
 * The repo's `shared/` folder, resolved from this module: it runs from
 * apps/bridge/{src,dist}/, three levels under the repo root (the same rule as
 * `meridianOpencodeSeedPath`).
 */
const SHARED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "shared");

function readShared<T>(file: string): T {
  return JSON.parse(readFileSync(resolve(SHARED_DIR, file), "utf8")) as T;
}

/** `shared/models.json`: catalogue, effort tiers and legacy upgrades per harness. */
export const SHARED_MODELS = readShared<SharedModelsTable>("models.json");
/** `shared/coding-model-policy.json`: default model + effort (the Runtime reads it too). */
const SHARED_DEFAULTS = readShared<SharedLaunchDefaults>("coding-model-policy.json");

function sharedHarness(harness: ModelDefaultsHarness): SharedHarnessModels {
  const entry = SHARED_MODELS.harnesses[harness];
  if (!entry) throw new Error(`shared/models.json has no "${harness}" harness`);
  return entry;
}

function sharedDefault(harness: ModelDefaultsHarness): ModelSelection {
  const entry = SHARED_DEFAULTS.harnesses[harness];
  if (!entry) throw new Error(`shared/coding-model-policy.json has no "${harness}" harness`);
  return { model: entry.model, effort: entry.effort };
}

/** Launch defaults per harness (the ids the CLIs accept today). */
export const DEFAULT_CLAUDE_MODEL = sharedDefault("claude").model;
export const CODEX_MODEL = sharedDefault("codex").model;
export const CODEX_EFFORT = sharedDefault("codex").effort;
export const GROK_MODEL = sharedDefault("grok").model;
export const ANTIGRAVITY_MODEL = sharedDefault("antigravity").model;
export const OPENCODE_MODEL = sharedDefault("opencode").model;

/**
 * Muse's profile-layer model id. Muse has NO selectable model: the
 * browser-signed-in subscription pins it server-side. A profile record cannot
 * carry an empty model, so the profile layer uses this sentinel.
 */
export const MUSE_SUBSCRIPTION_PROFILE_MODEL = "subscription-default";

/** Muse exposes no reasoning-effort flag; "n/a" is the same sentinel OpenCode uses. */
export const MUSE_SUBSCRIPTION_EFFORT = "n/a";

/**
 * The id a model launches as on `harness`: a retired id in that harness's
 * `legacy` table becomes its current id, and an id under one of the harness's
 * `retiredProviders` becomes the harness default (no model of a provider
 * Meridian stopped configuring can be launched, whatever its name). A blank
 * Antigravity selection uses the shared launch default. Everything else (current ids,
 * provider-catalogue picks, another harness's legacy id, unknown harnesses)
 * comes back byte-identical. This is the one launch-time upgrade: the Bridge
 * applies it on `/pty/start` and when it writes a registry row.
 */
export function legacyModelUpgrade(harness: string, model: string): string;
export function legacyModelUpgrade(harness: string, model: string | undefined): string | undefined;
export function legacyModelUpgrade(harness: string, model: string | undefined): string | undefined {
  const key = harness.trim().toLowerCase();
  const selection = model?.trim();
  if (key === "antigravity" && !selection) return ANTIGRAVITY_MODEL;
  if (!selection) return model;
  const table = SHARED_MODELS.harnesses[key];
  const current = table?.legacy[selection];
  if (current !== undefined) return current;
  if (table?.retiredProviders?.some((provider) => selection.startsWith(`${provider}/`))) {
    return SHARED_DEFAULTS.harnesses[key]?.model ?? model;
  }
  return model;
}

export function normalizePersistedModel(
  harness: ModelDefaultsHarness,
  model: string,
): string {
  return legacyModelUpgrade(harness, model);
}

/** The resolved baseline, one entry per harness. */
export const MODEL_DEFAULTS_BASELINE: Record<
  ModelDefaultsHarness,
  ModelDefaultsBaselineEntry
> = {
  claude: { primary: sharedDefault("claude"), fallback: null },
  codex: { primary: sharedDefault("codex"), fallback: null },
  grok: { primary: sharedDefault("grok"), fallback: null },
  antigravity: { primary: sharedDefault("antigravity"), fallback: null },
  opencode: { primary: sharedDefault("opencode"), fallback: null },
  // Muse is subscription-only. BOTH fallbacks are null and must stay null: a
  // non-null fallback would reroute Muse onto a model outside the
  // browser subscription. There is also nothing to fall back TO.
  muse: {
    primary: {
      model: MUSE_SUBSCRIPTION_PROFILE_MODEL,
      effort: MUSE_SUBSCRIPTION_EFFORT,
    },
    fallback: null,
  },
};

function selectableIds(harness: ModelDefaultsHarness): readonly string[] {
  return sharedHarness(harness)
    .models.filter((model) => model.selectable !== false)
    .map((model) => model.id);
}

/** Selectable model ids per harness — the same set the cockpit lists. */
export const SELECTABLE_MODELS: Record<ModelDefaultsHarness, readonly string[]> = {
  claude: selectableIds("claude"),
  codex: selectableIds("codex"),
  grok: selectableIds("grok"),
  antigravity: selectableIds("antigravity"),
  opencode: selectableIds("opencode"),
  // Exactly one entry, the subscription sentinel — no Muse profile can name a billable model.
  muse: [MUSE_SUBSCRIPTION_PROFILE_MODEL],
};

export function effortOptionsForModel(
  harness: ModelDefaultsHarness,
  model: string,
  inventory?: ModelInventoryInput,
): readonly string[] {
  const live = inventoryModelsFor(harness, inventory).find((entry) => entry.id === model);
  if (live?.efforts !== null && live?.efforts !== undefined && live.efforts.length > 0) {
    return live.efforts;
  }
  const table = sharedHarness(harness);
  const override = table.models.find((entry) => entry.id === model)?.efforts;
  return override ?? table.efforts;
}

export function isModelSelectable(
  harness: ModelDefaultsHarness,
  model: string,
  inventory?: ModelInventoryInput,
): boolean {
  if (SELECTABLE_MODELS[harness].includes(model)) return true;
  // An earlier version is not offered, but a profile already on it must not block the next save.
  if (sharedHarness(harness).models.some((entry) => entry.id === model)) return true;
  return inventoryModelsFor(harness, inventory).some((entry) => entry.id === model);
}

/**
 * Derive the model-defaults view from a profile list. The primary is
 * the harness-id profile (falling back to the first profile on the harness);
 * the fallback follows `fallbackProfileId`.
 */
export function policyViewFromProfiles(
  profiles: readonly {
    readonly id: string;
    readonly harness: ModelDefaultsHarness;
    readonly model: string;
    readonly effort: string | null;
    readonly fallbackProfileId: string | null;
  }[],
): ModelDefaultsDocument {
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));

  function selectionOf(
    profile: { readonly model: string; readonly effort: string | null } | undefined,
    fallback: ModelSelection,
  ): ModelSelection {
    if (profile === undefined) return { ...fallback };
    return {
      model: profile.model,
      effort: profile.effort ?? fallback.effort,
    };
  }

  function fallbackOf(
    profile: { readonly fallbackProfileId: string | null } | undefined,
  ): ModelSelection | null {
    if (profile?.fallbackProfileId == null) return null;
    const target = byId.get(profile.fallbackProfileId);
    if (target === undefined) return null;
    return {
      model: target.model,
      effort: target.effort ?? "high",
    };
  }

  const harnesses = {} as ModelDefaultsHarnesses;
  for (const harness of MODEL_DEFAULTS_HARNESSES) {
    const baseline = MODEL_DEFAULTS_BASELINE[harness];
    const primary =
      profiles.find((p) => p.id === harness) ??
      profiles.find((p) => p.harness === harness);
    const selection = selectionOf(primary, baseline.primary);
    harnesses[harness] = {
      primary: selection,
      fallback: fallbackOf(primary),
      previousPrimary: { ...selection },
    };
  }
  return { schemaVersion: 1, revision: 1, harnesses };
}
