import {
  commitModelChanges,
  readModelChanges,
} from "./model-defaults-apply.js";
import {
  MODEL_DEFAULTS_HARNESSES,
  normalizePersistedModel,
  policyViewFromProfiles,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import { newestPerFamily, withoutOutdated } from "./model-family.js";
import type {
  FleetInventory,
  HarnessInventory,
  InventoryModel,
  ModelFleetSnapshot,
  ModelSelectionInput,
} from "./model-fleet-types.js";
import type {
  ModelInventoryService,
  ModelInventorySnapshot,
} from "./model-inventory.js";
import type { ProfilesStore } from "./profiles.js";

export interface ModelFleetDeps {
  readonly appDataDir: string;
  readonly inventory: Pick<ModelInventoryService, "snapshot" | "refresh" | "acknowledge">;
  readonly profilesStore: ProfilesStore;
  readonly now?: () => Date;
  /**
   * The models on local servers, as OpenCode model ids. They are added to the
   * OpenCode list that is returned and validated against, and to nothing else:
   * the inventory, its known ids and its supersessions never see them.
   */
  readonly localModels?: () => Promise<readonly InventoryModel[]>;
  readonly commitChanges?: typeof commitModelChanges;
  readonly readChanges?: typeof readModelChanges;
}

export interface ModelFleet {
  snapshot(): Promise<ModelFleetSnapshot>;
  refresh(): Promise<ModelFleetSnapshot>;
  setDefault(input: ModelSelectionInput): Promise<ModelFleetSnapshot>;
  validationInventory(): FleetInventory | null;
}

const VALID_HARNESSES: ReadonlySet<string> = new Set(MODEL_DEFAULTS_HARNESSES);

export type ModelDefaultsBodyValidation =
  | { readonly ok: true; readonly input: ModelSelectionInput }
  | { readonly ok: false; readonly error: string };

/**
 * Strictly validate the JSON body for `PUT /models/defaults`:
 * exactly `{ harness, model, effort }` with a known harness and string values.
 */
export function validateModelDefaultsBody(body: unknown): ModelDefaultsBodyValidation {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }

  const keys = Object.keys(body);
  if (
    keys.length !== 3 ||
    !keys.includes("harness") ||
    !keys.includes("model") ||
    !keys.includes("effort")
  ) {
    return {
      ok: false,
      error: "Request body must contain exactly harness, model, and effort.",
    };
  }

  const record = body as { harness?: unknown; model?: unknown; effort?: unknown };
  if (typeof record.harness !== "string" || !VALID_HARNESSES.has(record.harness)) {
    return { ok: false, error: "Unknown harness." };
  }
  if (typeof record.model !== "string") {
    return { ok: false, error: "model must be a string." };
  }
  if (typeof record.effort !== "string") {
    return { ok: false, error: "effort must be a string." };
  }

  return {
    ok: true,
    input: {
      harness: record.harness as ModelDefaultsHarness,
      model: record.model,
      effort: record.effort,
    },
  };
}

function isRetiredModel(harness: ModelDefaultsHarness, id: string): boolean {
  return normalizePersistedModel(harness, id) !== id;
}

function filterHarnessModels(
  harness: ModelDefaultsHarness,
  entry: HarnessInventory,
): HarnessInventory {
  const current = entry.models.filter((model) => !isRetiredModel(harness, model.id));
  return {
    source: entry.source,
    // The CLIs list earlier versions beside the newest; only the newest of each family is offered.
    models: newestPerFamily(current),
    error: entry.error,
  };
}

function filterRetiredFromInventory(harnesses: FleetInventory): FleetInventory {
  const filtered = {} as Record<ModelDefaultsHarness, HarnessInventory>;
  for (const harness of MODEL_DEFAULTS_HARNESSES) {
    filtered[harness] = filterHarnessModels(harness, harnesses[harness]);
  }
  // Antigravity resells Claude models and can lag behind Claude Code; an overtaken one is not offered either.
  if (filtered.claude.source === "live") {
    filtered.antigravity = {
      ...filtered.antigravity,
      models: withoutOutdated(filtered.antigravity.models, filtered.claude.models),
    };
  }
  return filtered;
}

function buildValidationInventory(
  harnesses: FleetInventory,
  known: Partial<Record<ModelDefaultsHarness, readonly string[]>>,
): FleetInventory {
  const result = {} as Record<ModelDefaultsHarness, HarnessInventory>;
  for (const harness of MODEL_DEFAULTS_HARNESSES) {
    const base = filterHarnessModels(harness, harnesses[harness]);
    const models: InventoryModel[] = [...base.models];
    const seen = new Set(models.map((m) => m.id));
    for (const knownId of known[harness] ?? []) {
      if (seen.has(knownId) || isRetiredModel(harness, knownId)) continue;
      seen.add(knownId);
      models.push({ id: knownId, label: knownId, efforts: null });
    }
    result[harness] = {
      source: base.source,
      models,
      error: base.error,
    };
  }
  return result;
}

/** `harnesses` with the local models appended to OpenCode's list. */
function withLocalModels(harnesses: FleetInventory, local: readonly InventoryModel[]): FleetInventory {
  if (local.length === 0) return harnesses;
  const listed = new Set(harnesses.opencode.models.map((model) => model.id));
  return {
    ...harnesses,
    opencode: { ...harnesses.opencode, models: [...harnesses.opencode.models, ...local.filter((model) => !listed.has(model.id))] },
  };
}

export function createModelFleet(deps: ModelFleetDeps): ModelFleet {
  const now = deps.now ?? (() => new Date());

  /** A failed read of the local servers must never take the other models away. */
  async function localModels(): Promise<readonly InventoryModel[]> {
    try {
      return (await deps.localModels?.()) ?? [];
    } catch {
      return [];
    }
  }
  const commitChanges = deps.commitChanges ?? commitModelChanges;
  const readChanges = deps.readChanges ?? readModelChanges;

  let lastValidationInventory: FleetInventory | null = null;
  let inFlightRefresh: Promise<ModelFleetSnapshot> | null = null;
  let mutationTail: Promise<void> = Promise.resolve();

  function enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationTail.then(fn, fn);
    mutationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function buildSnapshot(invSnap: ModelInventorySnapshot, local: readonly InventoryModel[]): Promise<ModelFleetSnapshot> {
    const [profilesDoc, lastChanges] = await Promise.all([
      deps.profilesStore.getDocument(),
      readChanges({ appDataDir: deps.appDataDir }),
    ]);
    const view = policyViewFromProfiles(profilesDoc.profiles);
    const defaults = {} as Record<
      ModelDefaultsHarness,
      { readonly model: string; readonly effort: string }
    >;
    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      defaults[harness] = view.harnesses[harness].primary;
    }
    return {
      schema: "meridian-model-fleet/v1",
      refreshedAt: invSnap.refreshedAt,
      harnesses: withLocalModels(filterRetiredFromInventory(invSnap.harnesses), local),
      defaults,
      lastChanges,
    };
  }

  async function runRefresh(): Promise<ModelFleetSnapshot> {
    const refreshResult = await deps.inventory.refresh();
    const invSnap = await deps.inventory.snapshot();
    const local = await localModels();
    const valInventory = withLocalModels(buildValidationInventory(invSnap.harnesses, invSnap.known), local);
    lastValidationInventory = valInventory;

    if (refreshResult.supersessions.length > 0) {
      await commitChanges(
        {
          appDataDir: deps.appDataDir,
          profilesStore: deps.profilesStore,
        },
        {
          supersessions: refreshResult.supersessions,
          setDefault: null,
          inventory: valInventory,
          at: refreshResult.refreshedAt,
        },
      );
    }
    await deps.inventory.acknowledge(refreshResult.supersessions);

    return buildSnapshot(invSnap, local);
  }

  async function runSetDefault(input: ModelSelectionInput): Promise<ModelFleetSnapshot> {
    const invSnap = await deps.inventory.snapshot();
    const local = await localModels();
    const valInventory = withLocalModels(buildValidationInventory(invSnap.harnesses, invSnap.known), local);
    lastValidationInventory = valInventory;

    await commitChanges(
      {
        appDataDir: deps.appDataDir,
        profilesStore: deps.profilesStore,
      },
      {
        supersessions: [],
        setDefault: input,
        inventory: valInventory,
        at: now().toISOString(),
      },
    );

    return buildSnapshot(invSnap, local);
  }

  return {
    async snapshot(): Promise<ModelFleetSnapshot> {
      const invSnap = await deps.inventory.snapshot();
      const local = await localModels();
      lastValidationInventory = withLocalModels(buildValidationInventory(invSnap.harnesses, invSnap.known), local);
      return buildSnapshot(invSnap, local);
    },

    refresh(): Promise<ModelFleetSnapshot> {
      if (inFlightRefresh) return inFlightRefresh;
      inFlightRefresh = enqueueMutation(runRefresh).finally(() => {
        inFlightRefresh = null;
      });
      return inFlightRefresh;
    },

    setDefault(input: ModelSelectionInput): Promise<ModelFleetSnapshot> {
      return enqueueMutation(() => runSetDefault(input));
    },

    validationInventory(): FleetInventory | null {
      return lastValidationInventory;
    },
  };
}
