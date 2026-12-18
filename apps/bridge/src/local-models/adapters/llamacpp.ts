/**
 * llama.cpp's `llama-server`.
 *
 * Started with a model, it serves that one model: `GET /v1/models` has one
 * entry (`owned_by: "llamacpp"`), and `GET /props` reports `build_info` and
 * the context each slot runs with (`default_generation_settings.n_ctx`).
 * Nothing can be loaded or unloaded.
 *
 * Started without a model it is a router: the model list has every model it
 * can serve, each with a `status.value` (`loaded`, `loading`, `unloaded`,
 * `sleeping`, `downloading`, `incomplete`), and it has `POST /models/load` and
 * `POST /models/unload` (`{ model }`). A request for a model that is not
 * loaded loads it unless the router was started with autoload off.
 *
 * A load is answered at once, before the model is ready. An unload is too,
 * unless it carries `?wait=1`, which answers once the model's process has
 * gone and its slot is free; a router that predates the parameter ignores it.
 * A `sleeping` model has freed its memory but kept its place: its next
 * request wakes it, so nothing is sent to load it.
 */
import {
  NO_CAPABILITIES,
  cleanContext,
  cleanModelId,
  cleanVersion,
  collectModels,
  describeFailure,
  isRecord,
  okRecord,
  recordList,
  type LocalModel,
  type ProbeClient,
  type RuntimeAdapter,
} from "../adapter.js";

function statusValue(row: Record<string, unknown>): string | null {
  return isRecord(row.status) && typeof row.status.value === "string" ? row.status.value : null;
}

async function modelRows(client: ProbeClient): Promise<Record<string, unknown>[] | null> {
  return recordList(okRecord(await client.openai("/models"))?.data);
}

async function props(client: ProbeClient): Promise<Record<string, unknown> | null> {
  const body = okRecord(await client.get("/props"));
  return body !== null && (typeof body.build_info === "string" || isRecord(body.default_generation_settings)) ? body : null;
}

function isRouter(rows: readonly Record<string, unknown>[]): boolean {
  return rows.some((row) => statusValue(row) !== null);
}

export const llamacppAdapter: RuntimeAdapter = {
  kind: "llamacpp",

  async identify(client) {
    const [serverProps, rows] = await Promise.all([props(client), modelRows(client)]);
    const router = rows !== null && isRouter(rows);
    const named = rows !== null && rows.some((row) => row.owned_by === "llamacpp");
    if (serverProps === null && !router && !named) return null;
    return {
      runtime: "llama.cpp",
      version: cleanVersion(serverProps?.build_info),
      capabilities: router ? { canLoad: true, canUnload: true, loadsOnRequest: true } : NO_CAPABILITIES,
    };
  },

  async listModels(client) {
    const [serverProps, rows] = await Promise.all([props(client), modelRows(client)]);
    if (rows === null) return null;
    if (isRouter(rows)) {
      return collectModels(rows.map((row): LocalModel | null => {
        const id = cleanModelId(row.id);
        const status = statusValue(row);
        // A model still downloading cannot be served yet.
        if (id === null || status === "downloading" || status === "incomplete") return null;
        const meta = isRecord(row.meta) ? row.meta : null;
        return {
          id,
          name: id,
          contextWindow: status === "loaded" ? cleanContext(meta?.n_ctx) : null,
          state: status === "loaded" ? "loaded" : status === null ? "unknown" : "not_loaded",
        };
      }));
    }
    const settings = serverProps?.default_generation_settings;
    const context = isRecord(settings) ? cleanContext(settings.n_ctx) : null;
    return collectModels(rows.map((row): LocalModel | null => {
      const id = cleanModelId(row.id);
      return id === null ? null : { id, name: id, contextWindow: context, state: "loaded" };
    }));
  },

  async load(io, model, options) {
    const rows = await modelRows(io.probe());
    const row = rows?.find((candidate) => cleanModelId(candidate.id) === model);
    if (row && statusValue(row) === "sleeping") return { ok: true, wakesOnRequest: true };
    return describeFailure(await io.post("/models/load", { model }, options), "loading the model");
  },

  async unload(io, model, options) {
    return describeFailure(await io.post("/models/unload?wait=1", { model }, options), "unloading the model");
  },
};
