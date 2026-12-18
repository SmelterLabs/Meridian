/**
 * What a session needs from local model detection: the OpenCode provider
 * settings that let OpenCode reach each local server, and the check, made as
 * a turn starts, that a picked local model can answer.
 *
 * OpenCode reaches any OpenAI-compatible server through a provider entry in
 * its settings. The entries are written in the `provider` form with `npm` and
 * `options.baseURL`: OpenCode 2 marks that form deprecated in favour of
 * `providers` with `package` and `settings`, but still reads it, and
 * OpenCode 1 reads nothing else.
 */
import type { LocalModelServer } from "../../../../shared/contracts/local-models.js";
import { isLocalProviderId, parseLocalModelId } from "../../../../shared/local-model-id.js";

export const OPENCODE_CONFIG_SCHEMA = "https://opencode.ai/config.json";
export const OPENAI_COMPATIBLE_PACKAGE = "@ai-sdk/openai-compatible";

/** The local servers a session can name models of (`LocalModelsService.servers`). */
export interface LocalModelServers {
  servers(options?: { readonly refresh?: boolean }): Promise<LocalModelServer[]>;
}

export type OpencodeProviders = Record<string, Record<string, unknown>>;

/**
 * The reply room reserved in a known context window: a quarter of it, at most 8192 tokens. The provider
 * form used here takes a context size only together with an output size, and no server reports one.
 */
export function outputLimitFor(contextWindow: number): number {
  return Math.max(1, Math.min(8192, Math.floor(contextWindow / 4)));
}

/**
 * One OpenAI-compatible provider per server, keyed by its provider id. A server that is not answering is
 * written too, with the models it listed last: a session opened while it is off can then use it as soon as
 * it is started, and is told plainly until then (`localModelProblem`). The key itself is never written:
 * OpenCode reads it from the named environment variable.
 */
export function opencodeProvidersFor(servers: readonly LocalModelServer[]): OpencodeProviders {
  const providers: OpencodeProviders = {};
  for (const server of servers) {
    const models: Record<string, unknown> = {};
    for (const model of server.models) {
      models[model.id] = {
        name: model.name,
        ...(model.contextWindow !== null
          ? { limit: { context: model.contextWindow, output: outputLimitFor(model.contextWindow) } }
          : {}),
      };
    }
    providers[server.providerId] = {
      npm: OPENAI_COMPATIBLE_PACKAGE,
      name: server.name,
      options: {
        baseURL: server.baseUrl,
        ...(server.apiKeyEnv ? { apiKey: `{env:${server.apiKeyEnv}}` } : {}),
      },
      models,
    };
  }
  return providers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * OpenCode settings text with the local providers in it. `base` is the settings to start from (null for
 * none). Returns null when there is nothing to write, and `base` itself when it needs no change or cannot
 * be read as JSON.
 *
 * - `authored`: `base` is a settings file someone wrote. Its own providers win over a local one of the
 *   same id, and nothing is taken out of it.
 * - `generated`: `base` is what an earlier session start wrote. The local providers in it are replaced by
 *   the current ones, and everything else is kept.
 */
export function withLocalProviders(
  base: string | null,
  providers: OpencodeProviders,
  mode: "authored" | "generated",
): string | null {
  const ids = Object.keys(providers);
  if (base === null) {
    return ids.length === 0 ? null : `${JSON.stringify({ $schema: OPENCODE_CONFIG_SCHEMA, provider: providers }, null, 2)}\n`;
  }
  if (mode === "authored" && ids.length === 0) return base;
  let parsed: unknown;
  try {
    parsed = JSON.parse(base);
  } catch {
    return base;
  }
  if (!isRecord(parsed)) return base;
  const existing = isRecord(parsed.provider) ? parsed.provider : {};
  let provider: Record<string, unknown>;
  if (mode === "authored") {
    // The file's own providers first, in both modes: a terminal and a chat in one folder then write the
    // same text, and neither rewrites the other's file.
    const added = Object.fromEntries(Object.entries(providers).filter(([id]) => !(id in existing)));
    provider = { ...existing, ...added };
  } else {
    const kept = Object.fromEntries(Object.entries(existing).filter(([id]) => !isLocalProviderId(id)));
    provider = { ...kept, ...providers };
    const unchanged = JSON.stringify(provider) === JSON.stringify(existing);
    if (unchanged) return base;
  }
  return `${JSON.stringify({ ...parsed, provider }, null, 2)}\n`;
}

/**
 * Why the local model `canonicalId` cannot answer just now, in words for the person, or null when it can
 * (and for any model that is not local). The model is called what its server calls it.
 */
export function localModelProblem(servers: readonly LocalModelServer[], canonicalId: string): string | null {
  const local = parseLocalModelId(canonicalId);
  if (!local) return null;
  const server = servers.find((row) => row.providerId === local.providerId);
  const label = server?.models.find((model) => model.id === local.modelId)?.name ?? local.modelId;
  if (!server) {
    return `${label} runs on a model server on this computer that Meridian no longer finds. Start the server, or add it again in Settings, then send your message again. Or pick another model.`;
  }
  if (!server.available) {
    if (server.status === "needs_key") {
      return `${server.name} asks for an API key, so ${label} cannot answer. Set the key's environment variable where Meridian runs, then send your message again.`;
    }
    if (server.status === "not_running") {
      return `${server.name} is not running, so ${label} cannot answer. Start ${server.name}, then send your message again.`;
    }
    return `${server.name} is not answering, so ${label} cannot answer. Check that ${server.name} is running, then send your message again.`;
  }
  if (!server.models.some((model) => model.id === local.modelId)) {
    return `${server.name} no longer has the model ${label}. Add it to ${server.name} again, or pick another model, then send your message again.`;
  }
  return null;
}
