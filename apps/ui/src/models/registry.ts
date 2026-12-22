import { formatModelDisplayName } from "../mc/modelDisplayName";
import type { Catalog } from "./catalogClient";
import { getLiveCodexModels, type CodexModel } from "./codexModelsClient";
import { getLiveFleetInventory } from "./fleetInventoryClient";
import { legacyModelTarget, SHARED_LAUNCH_DEFAULTS, SHARED_MODELS } from "./sharedModels";
import type { ModelFleetSnapshot } from "../transport/modelFleet";

/**
 * Project-independent model naming, built from Meridian's one model table
 * (`shared/models.json`, see sharedModels.ts). Add a future model there; the
 * Bridge, pickers and user-facing labels all read the same row.
 */
export type ModelHarness = "claude" | "codex" | "grok" | "antigravity" | "opencode" | "muse";

export interface ModelDefinition {
  canonicalId: string;
  label: string;
  harness: ModelHarness;
  aliases: string[];
  selectable: boolean;
  group?: ModelOptionGroup;
  defaultForHarness?: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  group?: ModelOptionGroup;
}

/** Static OpenCode subscription choices that are not part of the live catalog. */
export const ZAI_CODING_PLAN_GROUP = "zai-coding-plan" as const;
export const ZAI_CODING_PLAN_LABEL = "Z.AI / GLM Coding Plan";
/** The one choice that names no provider's model: whatever OpenCode itself is set up to start on. */
export const OPENCODE_OWN_GROUP = "opencode-own" as const;
export const OPENCODE_OWN_LABEL = "OpenCode";
export type ModelOptionGroup = typeof ZAI_CODING_PLAN_GROUP | typeof OPENCODE_OWN_GROUP;

const MODEL_HARNESSES: readonly ModelHarness[] = [
  "claude",
  "codex",
  "grok",
  "antigravity",
  "opencode",
  // Muse lists NO models (86akke6y6): the browser-signed-in subscription pins
  // the model server-side, so there is nothing to select and the bridge never
  // sends `--model` by default.
  "muse",
];

function optionGroup(group: string | undefined): { group?: ModelOptionGroup } {
  return group === ZAI_CODING_PLAN_GROUP || group === OPENCODE_OWN_GROUP ? { group } : {};
}

export const MODEL_REGISTRY: readonly ModelDefinition[] = MODEL_HARNESSES.flatMap((harness) =>
  (SHARED_MODELS.harnesses[harness]?.models ?? []).map((model) => ({
    canonicalId: model.id,
    label: model.label,
    harness,
    aliases: [...(model.aliases ?? [])],
    selectable: model.selectable !== false,
    ...optionGroup(model.group),
    ...(SHARED_LAUNCH_DEFAULTS[harness]?.model === model.id ? { defaultForHarness: true } : {}),
  })),
);

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function hasToleratedSuffix(value: string, candidate: string): boolean {
  if (value.startsWith(`${candidate}[`)) return true;
  if (!value.startsWith(`${candidate}-`)) return false;
  return /^\d{8}(?:\[.*\])?$/.test(value.slice(candidate.length + 1));
}

/**
 * Meridian's `-900k` Codex ids are the base model plus a launch flag; Codex
 * itself only knows the base id.
 */
export function codexBaseModelId(id: string): string {
  return id.trim().replace(/-900k$/i, "");
}

function findIn(
  registry: readonly ModelDefinition[],
  raw?: string,
): ModelDefinition | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const key = normalize(value);

  return registry.find((model) =>
    [model.canonicalId, ...model.aliases].some((candidate) => {
      const normalizedCandidate = normalize(candidate);
      return (
        key === normalizedCandidate ||
        hasToleratedSuffix(key, normalizedCandidate)
      );
    }),
  );
}

/**
 * The registry with the live Codex list applied (see codexModelsClient). The
 * static table stays the source of labels, aliases and the 900K variants; the
 * live list decides Codex selectability:
 *  - a static Codex entry is selectable when its base id is a visible live model
 *    (the Bridge marks only the newest version of each family visible);
 *  - a visible live model the static table does not know is appended as a
 *    selectable entry with the Bridge's label (hidden ones resolve, unselectable).
 * Claude, Grok and Antigravity follow the Fleet inventory the same way when that
 * harness's source is "live": a static entry stays selectable only if its id
 * is in the live list, and an unknown live id is appended with the inventory
 * label. A static source, or no snapshot, leaves them unchanged. OpenCode
 * and Muse are never overlaid. With neither live list this is
 * MODEL_REGISTRY itself.
 */
const FLEET_OVERLAY_HARNESSES = ["claude", "grok", "antigravity"] as const;

let effectiveCache: {
  live: readonly CodexModel[] | null;
  fleet: ModelFleetSnapshot | null;
  registry: readonly ModelDefinition[];
} | null = null;

function fleetOverlayActive(fleet: ModelFleetSnapshot | null): boolean {
  if (!fleet) return false;
  return FLEET_OVERLAY_HARNESSES.some((harness) => fleet.harnesses[harness]?.source === "live");
}

function applyLiveCodex(registry: ModelDefinition[], live: readonly CodexModel[]): void {
  const visibleIds = new Set(
    live.filter((model) => model.visible).map((model) => normalize(model.id)),
  );
  for (const model of registry) {
    if (model.harness !== "codex") continue;
    model.selectable = visibleIds.has(normalize(codexBaseModelId(model.canonicalId)));
  }
  for (const model of live) {
    // A retired id a live list still carries is never offered again (shared legacy table).
    if (findIn(registry, model.id) || legacyModelTarget("codex", model.id)) continue;
    registry.push({
      canonicalId: model.id,
      label: formatModelDisplayName(model.id, {
        provider: "codex",
        preferredLabel: model.label,
        includeFamilyPrefix: false,
      }),
      harness: "codex",
      aliases: [],
      selectable: model.visible,
    });
  }
}

function applyFleetOverlay(registry: ModelDefinition[], fleet: ModelFleetSnapshot): void {
  for (const harness of FLEET_OVERLAY_HARNESSES) {
    const inventory = fleet.harnesses[harness];
    if (inventory?.source !== "live") continue;
    const liveIds = new Set(inventory.models.map((model) => normalize(model.id)));
    for (const model of registry) {
      if (model.harness !== harness) continue;
      model.selectable = model.selectable && liveIds.has(normalize(model.canonicalId));
    }
    for (const model of inventory.models) {
      if (findIn(registry, model.id) || legacyModelTarget(harness, model.id)) continue;
      registry.push({
        canonicalId: model.id,
        label: formatModelDisplayName(model.id, {
          provider: harness,
          preferredLabel: model.label,
          includeFamilyPrefix: false,
        }),
        harness,
        aliases: [],
        selectable: true,
      });
    }
  }
}

function effectiveRegistry(): readonly ModelDefinition[] {
  const live = getLiveCodexModels();
  const fleet = getLiveFleetInventory();
  const liveCodex = live && live.length > 0 ? live : null;
  if (!liveCodex && !fleetOverlayActive(fleet)) return MODEL_REGISTRY;
  if (effectiveCache?.live === liveCodex && effectiveCache.fleet === fleet) return effectiveCache.registry;

  const registry: ModelDefinition[] = MODEL_REGISTRY.map((model) => ({ ...model }));
  if (liveCodex) applyLiveCodex(registry, liveCodex);
  if (fleet && fleetOverlayActive(fleet)) applyFleetOverlay(registry, fleet);
  effectiveCache = { live: liveCodex, fleet, registry };
  return registry;
}

/**
 * A retired id resolves through the shared legacy table first, so its label is
 * the label of the model the Bridge actually launches for it.
 */
function findModel(raw?: string): ModelDefinition | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  return findIn(effectiveRegistry(), legacyModelTarget(undefined, value) ?? value);
}

export function canonicalModelId(raw?: string): string | undefined {
  return findModel(raw)?.canonicalId;
}

export function modelLabel(raw?: string): string {
  if (!raw?.trim()) return "";
  return findModel(raw)?.label ?? raw;
}

export function modelsForHarness(harness: string): ModelOption[] {
  return effectiveRegistry().filter(
    (model) => model.harness === harness && model.selectable,
  ).map((model) => ({
    id: model.canonicalId,
    label: model.label,
    ...(model.group ? { group: model.group } : {}),
  }));
}

/** The three catalog providers, in the order the picker renders them. */
export const CATALOG_PROVIDER_ORDER = ["opencode", "openrouter", "nous"] as const;

/**
 * Human label for a catalog model: the provider's own label first, then a
 * structurally derived name, then the raw id. `label` may be an empty string
 * straight from the provider, so the fallbacks are load-bearing.
 */
export function catalogModelLabel(model: { id: string; label: string }): string {
  return formatModelDisplayName(model.id, {
    provider: "opencode",
    preferredLabel: model.label,
    includeFamilyPrefix: false,
  });
}

/**
 * The picker's flat option list for a harness. For `opencode` with a catalog
 * this is the static registry entries followed by every catalog model, free
 * before paid, providers in CATALOG_PROVIDER_ORDER. Every other harness — and
 * `opencode` with `catalog === null` — is exactly `modelsForHarness`, which
 * Slice B2 migrates deliberately.
 */
export function modelsForHarnessWithCatalog(
  harness: string,
  catalog: Catalog | null,
): ModelOption[] {
  if (harness !== "opencode" || catalog === null) {
    return modelsForHarness(harness);
  }
  const options: ModelOption[] = modelsForHarness("opencode");
  for (const providerId of CATALOG_PROVIDER_ORDER) {
    const provider = catalog.providers.find((entry) => entry.id === providerId);
    if (!provider) continue;
    for (const model of [...provider.free, ...provider.paid]) {
      options.push({ id: model.id, label: catalogModelLabel(model) });
    }
  }
  return options;
}

export function defaultModelForHarness(
  harness: string,
): ModelOption | undefined {
  const model = MODEL_REGISTRY.find(
    (candidate) =>
      candidate.harness === harness && candidate.defaultForHarness,
  );
  return model
    ? {
        id: model.canonicalId,
        label: model.label,
        ...(model.group ? { group: model.group } : {}),
      }
    : undefined;
}
