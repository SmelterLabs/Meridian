/**
 * The local models Meridian knows: what every running server lists now, plus
 * what each server listed the last time it was seen running.
 *
 * The second part is why a saved choice survives a server that is switched
 * off. A model server is often not running when the Bridge starts, and a model
 * that is merely unavailable must not be mistaken for one that does not exist:
 * validation accepts a remembered model, pickers can show it as unavailable,
 * and a turn on it is told to start the server. What was seen is kept in
 * `local-models-seen.json`, one entry per server row, and a row's entry goes
 * when the row does.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { LocalModelLoadState, LocalModelsSnapshot } from "../../../../shared/contracts/local-models.js";
import { replaceFileAtomic } from "../atomic-file.js";
import { LocalModelLifecycleError } from "./lifecycle.js";
import {
  assignProviderSlugs,
  opencodeLocalProviders,
  providerIdsDefinedIn,
  splitLocalModelId,
  withoutConfigPlaceholders,
  type OpencodeProviderConfig,
} from "./provider.js";
import type { LocalModelsService } from "./service.js";
import type { LocalModelRef } from "./turn-gate.js";

export const LOCAL_MODELS_SEEN_FILE = "local-models-seen.json";

export interface LocalCatalogModel {
  /** The OpenCode model id: `<provider>/<model>`. */
  readonly id: string;
  readonly providerSlug: string;
  /** The server's row: `default:<port>` or a saved endpoint's id. */
  readonly endpointId: string;
  readonly endpointName: string;
  /** The id as the server reports it. */
  readonly model: string;
  /** The server's display name for the model, or the id when it has none. */
  readonly name: string;
  readonly contextWindow: number | null;
  /** True when the server is running and lists the model now. */
  readonly available: boolean;
  /** `unknown` for a model whose server is not running. */
  readonly state: LocalModelLoadState;
}

interface SeenRow {
  readonly providerSlug: string;
  readonly name: string;
  readonly models: readonly { readonly id: string; readonly name: string; readonly contextWindow: number | null }[];
}

type SeenRows = Record<string, SeenRow>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Reads the remembered rows, dropping anything that is not the shape written here. */
function parseSeen(text: string): SeenRows {
  const rows: SeenRows = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return rows;
  }
  if (!isRecord(parsed) || !isRecord(parsed.rows)) return rows;
  for (const [rowId, raw] of Object.entries(parsed.rows)) {
    if (!isRecord(raw) || typeof raw.providerSlug !== "string" || typeof raw.name !== "string" || !Array.isArray(raw.models)) continue;
    const models = raw.models.filter(isRecord).flatMap((model) =>
      typeof model.id === "string" && typeof model.name === "string"
        ? [{ id: model.id, name: model.name, contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : null }]
        : []);
    rows[rowId] = { providerSlug: raw.providerSlug, name: raw.name, models: withoutConfigPlaceholders(models) };
  }
  return rows;
}

/**
 * The known local models as OpenCode inventory rows, for the model fleet. The
 * label is the server's own name for the model; no effort tiers are claimed.
 */
export function localInventoryModels(
  catalog: Pick<LocalModelCatalog, "list">,
): () => Promise<{ readonly id: string; readonly label: string; readonly efforts: null }[]> {
  return async () => (await catalog.list()).map((entry) => ({ id: entry.id, label: entry.name, efforts: null }));
}

export interface LocalModelCatalogOptions {
  readonly service: Pick<LocalModelsService, "snapshot">;
  readonly appDataDir: string;
  readonly log?: (message: string) => void;
}

export class LocalModelCatalog {
  private readonly service: Pick<LocalModelsService, "snapshot">;
  private readonly path: string;
  private readonly log: (message: string) => void;
  private seen: SeenRows | null = null;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(options: LocalModelCatalogOptions) {
    this.service = options.service;
    this.path = join(options.appDataDir, LOCAL_MODELS_SEEN_FILE);
    this.log = options.log ?? ((message) => console.warn(message));
  }

  /** Every known local model: the available ones first as their servers list them, then the remembered ones. */
  async list(options: { readonly refresh?: boolean } = {}): Promise<LocalCatalogModel[]> {
    const snapshot = await this.service.snapshot(options);
    const seen = await this.remember(snapshot);
    const slugs = assignProviderSlugs(snapshot.runtimes);
    const models: LocalCatalogModel[] = [];
    const taken = new Set<string>();
    const listed = (runtime: (typeof snapshot.runtimes)[number]): boolean =>
      runtime.status === "running" || runtime.models.some((model) => model.managed !== undefined);
    for (const runtime of snapshot.runtimes) {
      if (!listed(runtime)) continue;
      const providerSlug = slugs.get(runtime.id)!;
      taken.add(providerSlug);
      for (const model of runtime.models) {
        models.push({
          id: `${providerSlug}/${model.id}`, providerSlug, endpointId: runtime.id, endpointName: runtime.name,
          model: model.id, name: model.name, contextWindow: model.contextWindow,
          // A model with a start command is available while its server is off: starting it is a turn's first step.
          available: runtime.status === "running" || model.managed?.canStart === true, state: model.state,
        });
      }
    }
    for (const runtime of snapshot.runtimes) {
      const row = seen[runtime.id];
      // A provider id belongs to one server at a time: a running server's claim wins over a remembered one.
      if (listed(runtime) || !row || taken.has(row.providerSlug)) continue;
      taken.add(row.providerSlug);
      for (const model of row.models) {
        models.push({
          id: `${row.providerSlug}/${model.id}`, providerSlug: row.providerSlug, endpointId: runtime.id,
          endpointName: runtime.name, model: model.id, name: model.name, contextWindow: model.contextWindow,
          available: false, state: "unknown",
        });
      }
    }
    return models;
  }

  /** The catalogue entry of an OpenCode model id, or null when it is not a known local model. */
  async find(modelId: string): Promise<LocalCatalogModel | null> {
    if (splitLocalModelId(modelId) === null) return null;
    return (await this.list()).find((entry) => entry.id === modelId) ?? null;
  }

  /**
   * Which server and model an OpenCode model id means, for the turn gate. Null
   * when the id is not shaped like a local model, so the turn is not Meridian's
   * to prepare. An id that is shaped like one but belongs to no server Meridian
   * knows is refused in the user's words.
   */
  async resolve(modelId: string): Promise<LocalModelRef | null> {
    const split = splitLocalModelId(modelId);
    if (split === null) return null;
    const entries = await this.list();
    // The server is matched by its provider id alone: whether it has the model is the engine's question.
    const entry = entries.find((candidate) => candidate.providerSlug === split.slug);
    if (entry) return { endpointId: entry.endpointId, model: split.model };
    // A server that is running but lists no models still owns its provider id.
    const snapshot = await this.service.snapshot();
    const slugs = assignProviderSlugs(snapshot.runtimes);
    const runtime = snapshot.runtimes.find((candidate) => candidate.status === "running" && slugs.get(candidate.id) === split.slug);
    if (runtime) return { endpointId: runtime.id, model: split.model };
    throw new LocalModelLifecycleError(
      409, "server_unavailable",
      `${split.model} cannot be used: the model server it belongs to ("${split.slug}") is not running, or is no longer set up in Meridian. ` +
        "Start the server, or pick another model.",
    );
  }

  /**
   * The OpenCode providers for the servers running now. Given a folder's own
   * configuration, a provider id that configuration defines is left to it.
   */
  async opencodeProviders(folderConfig: string | null = null): Promise<Record<string, OpencodeProviderConfig>> {
    const snapshot = await this.service.snapshot();
    const own = providerIdsDefinedIn(folderConfig);
    return Object.fromEntries(
      Object.entries(opencodeLocalProviders(snapshot.runtimes, snapshot.endpoints)).filter(([id]) => !own.has(id)),
    );
  }

  /** Brings the remembered rows up to date with a snapshot and saves them when they changed. */
  private async remember(snapshot: LocalModelsSnapshot): Promise<SeenRows> {
    if (this.seen === null) {
      try {
        this.seen = parseSeen(await readFile(this.path, "utf8"));
      } catch {
        this.seen = {};
      }
    }
    const slugs = assignProviderSlugs(snapshot.runtimes);
    const next: SeenRows = {};
    for (const runtime of snapshot.runtimes) {
      if (runtime.status === "running") {
        next[runtime.id] = {
          providerSlug: slugs.get(runtime.id)!,
          name: runtime.name,
          models: runtime.models.map((model) => ({ id: model.id, name: model.name, contextWindow: model.contextWindow })),
        };
      } else if (this.seen[runtime.id]) {
        // Not running now: what it listed when it last ran still stands.
        next[runtime.id] = this.seen[runtime.id]!;
      }
    }
    const text = JSON.stringify({ version: 1, rows: next }, null, 2);
    if (text !== JSON.stringify({ version: 1, rows: this.seen }, null, 2)) {
      this.seen = next;
      const write = this.writes.then(() => replaceFileAtomic(this.path, `${text}\n`, { ensureDir: true }));
      this.writes = write.catch((error: unknown) => {
        this.log(`[bridge] the list of known local models was not saved (${error instanceof Error ? error.message : String(error)})`);
      });
      await this.writes;
    }
    return this.seen;
  }
}
