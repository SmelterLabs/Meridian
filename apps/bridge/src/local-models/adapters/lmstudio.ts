/**
 * LM Studio, through its REST API.
 *
 * `GET /api/v1/models` lists `models`, each with a `key`, a `display_name`, a
 * `type`, its `max_context_length` and its `loaded_instances` (each with the
 * `context_length` it was loaded with). That API also has
 * `POST /api/v1/models/load` (`{ model }`, answered once the model is loaded)
 * and `POST /api/v1/models/unload` (`{ instance_id }`, one loaded instance at
 * a time; a model can have several). Builds that predate it answer
 * `GET /api/v0/models` instead, with a `state` of `loaded` or `not-loaded` per
 * model and no load or unload request.
 *
 * A chat request loads its model while the server's just-in-time loading
 * setting is on, which is its default.
 */
import {
  cleanContext,
  cleanModelId,
  cleanName,
  collectModels,
  describeFailure,
  isRecord,
  okRecord,
  recordList,
  type LocalModel,
  type ProbeClient,
  type RuntimeAdapter,
} from "../adapter.js";

const V1_MODELS = "/api/v1/models";
const V0_MODELS = "/api/v0/models";

async function readV1(client: ProbeClient): Promise<Record<string, unknown>[] | null> {
  const rows = recordList(okRecord(await client.get(V1_MODELS))?.models);
  // An empty list is accepted: a fresh install has no models yet.
  return rows !== null && rows.every((row) => typeof row.key === "string") ? rows : null;
}

async function readV0(client: ProbeClient): Promise<Record<string, unknown>[] | null> {
  const rows = recordList(okRecord(await client.get(V0_MODELS))?.data);
  // `state` is what tells this list from any other OpenAI-shaped one.
  return rows !== null && rows.length > 0 && rows.every((row) => typeof row.state === "string") ? rows : null;
}

/** Text models only: an embedding model cannot run a coding turn. */
function isChatModel(row: Record<string, unknown>): boolean {
  return row.type === undefined || row.type === "llm" || row.type === "vlm";
}

function fromV1(row: Record<string, unknown>): LocalModel | null {
  const id = cleanModelId(row.key);
  if (id === null || !isChatModel(row)) return null;
  const instances = recordList(row.loaded_instances) ?? [];
  const config = instances[0]?.config;
  const loadedContext = isRecord(config) ? cleanContext(config.context_length) : null;
  return {
    id,
    name: cleanName(row.display_name) ?? id,
    contextWindow: loadedContext ?? cleanContext(row.max_context_length),
    state: instances.length > 0 ? "loaded" : "not_loaded",
  };
}

function fromV0(row: Record<string, unknown>): LocalModel | null {
  const id = cleanModelId(row.id);
  if (id === null || !isChatModel(row)) return null;
  return {
    id,
    name: id,
    contextWindow: cleanContext(row.loaded_context_length) ?? cleanContext(row.max_context_length),
    state: row.state === "loaded" ? "loaded" : "not_loaded",
  };
}

export const lmstudioAdapter: RuntimeAdapter = {
  kind: "lmstudio",

  async identify(client) {
    if ((await readV1(client)) !== null) {
      return { runtime: "LM Studio", version: null, capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true } };
    }
    if ((await readV0(client)) !== null) {
      return { runtime: "LM Studio", version: null, capabilities: { canLoad: false, canUnload: false, loadsOnRequest: true } };
    }
    return null;
  },

  async listModels(client) {
    const v1 = await readV1(client);
    if (v1 !== null) return collectModels(v1.map(fromV1));
    const v0 = await readV0(client);
    return v0 === null ? null : collectModels(v0.map(fromV0));
  },

  async load(io, model, options) {
    return describeFailure(await io.post(`${V1_MODELS}/load`, { model }, options), "loading the model");
  },

  async unload(io, model, options) {
    const rows = await readV1(io.probe());
    if (rows === null) return { ok: false, message: "The server's model list could not be read." };
    const row = rows.find((candidate) => cleanModelId(candidate.key) === model);
    for (const instance of recordList(row?.loaded_instances) ?? []) {
      const instanceId = cleanModelId(instance.id);
      if (instanceId === null) continue;
      const result = describeFailure(
        await io.post(`${V1_MODELS}/unload`, { instance_id: instanceId }, options), "unloading the model");
      if (!result.ok) return result;
    }
    return { ok: true };
  },
};
