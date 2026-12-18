import modelsJson from "../../../../shared/models.json";
import launchJson from "../../../../shared/coding-model-policy.json";

/**
 * The cockpit's typed view of Meridian's one model table. The Bridge reads the
 * same two files (`apps/bridge/src/model-defaults-policy.ts`), so labels,
 * pickers, effort tiers and the legacy upgrade cannot drift between them:
 *  - `shared/models.json`: per harness, the effort tiers, the static model
 *    catalogue and the `legacy` map (retired id → the current id it launches as);
 *  - `shared/coding-model-policy.json`: the default model and effort per
 *    harness (the Runtime's tests read this file too).
 */
export type SharedModelEntry = {
  readonly id: string;
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly selectable?: boolean;
  readonly efforts?: readonly string[];
  readonly group?: string;
};

export type SharedHarnessModels = {
  readonly efforts: readonly string[];
  readonly models: readonly SharedModelEntry[];
  readonly legacy: Readonly<Record<string, string>>;
  /** Provider ids Meridian no longer configures; a model under one launches as the harness default. */
  readonly retiredProviders?: readonly string[];
};

export type SharedModelsTable = {
  readonly harnesses: Readonly<Record<string, SharedHarnessModels>>;
};

export type SharedLaunchDefault = { readonly model: string; readonly effort: string };

export const SHARED_MODELS: SharedModelsTable = modelsJson;

/** Default model + effort per harness. Muse is deliberately absent (no selectable model). */
export const SHARED_LAUNCH_DEFAULTS: Readonly<Record<string, SharedLaunchDefault>> =
  launchJson.harnesses;

/**
 * The current id a retired model id launches as, or undefined when `model` is
 * not retired. With a harness, only that harness's table applies (a harness
 * carrying another harness's legacy id is a mismatch, left alone); without one
 * (a generic tile, or a label lookup) any harness's table may name it — legacy
 * ids are unique across harnesses. A `<provider>/<model>` id under one of a
 * harness's `retiredProviders` is retired too and launches as that harness's
 * default. Same rule as the Bridge's `legacyModelUpgrade`.
 */
export function legacyModelTarget(harness: string | null | undefined, model: string): string | undefined {
  const key = model.trim();
  const named = typeof harness === "string" ? harness.trim().toLowerCase() : "";
  const harnesses = named ? [named] : Object.keys(SHARED_MODELS.harnesses);
  for (const id of harnesses) {
    const current = SHARED_MODELS.harnesses[id]?.legacy[key];
    if (current !== undefined) return current;
  }
  for (const id of harnesses) {
    const retired = SHARED_MODELS.harnesses[id]?.retiredProviders;
    if (retired?.some((provider) => key.startsWith(`${provider}/`))) return SHARED_LAUNCH_DEFAULTS[id]?.model;
  }
  return undefined;
}
