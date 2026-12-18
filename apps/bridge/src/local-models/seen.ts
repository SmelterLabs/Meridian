/**
 * The models each local server listed the last time it answered:
 * `local-models-seen.json` in the Bridge's data folder.
 *
 * Without it a model saved as a default would look unknown whenever its
 * server happened to be switched off, most of all right after the Bridge
 * starts, and the saved choice would be replaced. Only what detection already
 * returns is kept (ids, names, context sizes), for servers still known.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { LocalModel, LocalModelsSnapshot } from "../../../../shared/contracts/local-models.js";
import { replaceFileAtomic } from "../atomic-file.js";
import { cleanContext, cleanModelId, cleanName, collectModels, isRecord, recordList } from "./adapter.js";

export const SEEN_LOCAL_MODELS_FILE = "local-models-seen.json";

type SeenMap = Map<string, readonly LocalModel[]>;

function parseSeen(text: string): SeenMap {
  const seen: SeenMap = new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return seen;
  }
  const servers = isRecord(parsed) && isRecord(parsed.servers) ? parsed.servers : {};
  for (const [providerId, rows] of Object.entries(servers)) {
    const models = collectModels((recordList(rows) ?? []).map((row): LocalModel | null => {
      const id = cleanModelId(row.id);
      if (id === null) return null;
      // Whatever was in memory then is not known to be in memory now.
      return { id, name: cleanName(row.name) ?? id, contextWindow: cleanContext(row.contextWindow), state: "unknown" };
    }));
    if (models.length > 0) seen.set(providerId, models);
  }
  return seen;
}

function serialize(seen: SeenMap): string {
  const servers: Record<string, unknown> = {};
  for (const providerId of [...seen.keys()].sort()) {
    servers[providerId] = seen.get(providerId)!.map(({ id, name, contextWindow }) => ({ id, name, contextWindow }));
  }
  return `${JSON.stringify({ version: 1, servers }, null, 2)}\n`;
}

export class SeenLocalModels {
  readonly path: string;
  private loaded: Promise<SeenMap> | null = null;
  private written: string | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(appDataDir: string, private readonly log: (message: string) => void = () => {}) {
    this.path = join(appDataDir, SEEN_LOCAL_MODELS_FILE);
  }

  /** What each server listed last, by provider id. */
  read(): Promise<SeenMap> {
    this.loaded ??= readFile(this.path, "utf8").then((text) => {
      const seen = parseSeen(text);
      this.written = serialize(seen);
      return seen;
    }, () => new Map());
    return this.loaded;
  }

  /**
   * Takes in one detection: a server that lists its models replaces what was kept for it, a server that
   * does not answer keeps it, and a server Meridian no longer asks is dropped. Never throws.
   */
  remember(snapshot: LocalModelsSnapshot): Promise<void> {
    const run = this.queue.then(async () => {
      const seen = await this.read();
      const known = new Set(snapshot.runtimes.map((runtime) => runtime.providerId));
      for (const providerId of [...seen.keys()]) {
        if (!known.has(providerId)) seen.delete(providerId);
      }
      for (const runtime of snapshot.runtimes) {
        if (runtime.status !== "running" || runtime.error !== null) continue;
        if (runtime.models.length === 0) seen.delete(runtime.providerId);
        else seen.set(runtime.providerId, runtime.models.map((model) => ({ ...model, state: "unknown" as const })));
      }
      const next = serialize(seen);
      if (next === this.written) return;
      try {
        await replaceFileAtomic(this.path, next, { ensureDir: true, description: "The local models file" });
        this.written = next;
      } catch (error) {
        this.log(`[bridge] the models local servers listed were not saved: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    this.queue = run.catch(() => undefined);
    return this.queue;
  }
}
