/**
 * Any other OpenAI-compatible server: whatever answers `GET <base>/models`
 * with a `data` list of ids.
 *
 * vLLM is recognised by name inside this adapter (its entries say
 * `owned_by: "vllm"`): it reports `max_model_len` per model and its version at
 * `GET /version`, and it serves exactly the models it was started with, so
 * they are loaded. For every other server the loaded state is unknown and
 * nothing can be loaded or unloaded through a request Meridian knows.
 */
import {
  NO_CAPABILITIES,
  cleanContext,
  cleanModelId,
  cleanVersion,
  collectModels,
  okRecord,
  recordList,
  type LocalModel,
  type ProbeClient,
  type RuntimeAdapter,
} from "../adapter.js";

/** Field names servers use for a model's context size, most specific first. */
const CONTEXT_FIELDS = ["max_model_len", "context_length", "context_window", "max_context_length"] as const;

async function modelRows(client: ProbeClient): Promise<Record<string, unknown>[] | null> {
  const rows = recordList(okRecord(await client.openai("/models"))?.data);
  // An empty list is not evidence of a model server: many unrelated services answer `{ "data": [] }`.
  return rows !== null && rows.some((row) => cleanModelId(row.id) !== null) ? rows : null;
}

function isVllm(rows: readonly Record<string, unknown>[]): boolean {
  return rows.every((row) => row.owned_by === "vllm");
}

export const genericAdapter: RuntimeAdapter = {
  kind: "generic",

  async identify(client) {
    const rows = await modelRows(client);
    if (rows === null) return null;
    if (!isVllm(rows)) return { runtime: "OpenAI-compatible server", version: null, capabilities: NO_CAPABILITIES };
    return {
      runtime: "vLLM",
      version: cleanVersion(okRecord(await client.get("/version"))?.version),
      capabilities: NO_CAPABILITIES,
    };
  },

  async listModels(client) {
    const rows = await modelRows(client);
    if (rows === null) return null;
    const state = isVllm(rows) ? "loaded" : "unknown";
    return collectModels(rows.map((row): LocalModel | null => {
      const id = cleanModelId(row.id);
      if (id === null) return null;
      let contextWindow: number | null = null;
      for (const field of CONTEXT_FIELDS) {
        contextWindow = cleanContext(row[field]);
        if (contextWindow !== null) break;
      }
      return { id, name: id, contextWindow, state };
    }));
  },
};
