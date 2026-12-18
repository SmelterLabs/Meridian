/**
 * How a model on a local server is named, and how OpenCode is told about it.
 *
 * A local model's id is `<provider>/<model>`: the provider is a slug Meridian
 * derives from the server's row, the model is the id exactly as the server
 * reports it. With the CLI in front it is the canonical `opencode:<provider>/<model>`.
 *
 * OpenCode learns the provider from configuration generated here at session
 * start, from what detection finds at that moment. It is never committed and
 * never written into a project folder.
 */
import type { LocalEndpoint, LocalRuntime, LocalRuntimeKind } from "../../../../shared/contracts/local-models.js";

/**
 * The runtimes whose own name is the provider id of the server found on a
 * default port. They are also the ids OpenCode itself uses for these runtimes.
 * Any other OpenAI-compatible server has no name of its own to go by.
 */
const KIND_SLUGS: Partial<Record<LocalRuntimeKind, string>> = {
  ollama: "ollama",
  lmstudio: "lmstudio",
  llamacpp: "llamacpp",
};

const ROW_SLUG_PREFIX = "local-";

/** The provider id every row can be reached by, whatever answers there: `local-<row id>`, lowercase. */
export function rowProviderSlug(rowId: string): string {
  return ROW_SLUG_PREFIX + rowId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * The provider id of each row, keyed by row id. A server on a default port is
 * named after its runtime (`ollama`, `lmstudio`, `llamacpp`); when two default
 * ports answer as the same runtime only the first keeps the name. Every other
 * row, saved endpoints included, is `local-<row id>`, so the id stays the same
 * whatever is started there later.
 */
export function assignProviderSlugs(
  runtimes: readonly Pick<LocalRuntime, "id" | "kind" | "source">[],
): Map<string, string> {
  const slugs = new Map<string, string>();
  const taken = new Set<string>();
  for (const runtime of runtimes) {
    const named = runtime.source === "default" && runtime.kind !== null ? KIND_SLUGS[runtime.kind] : undefined;
    const slug = named !== undefined && !taken.has(named) ? named : rowProviderSlug(runtime.id);
    taken.add(slug);
    slugs.set(runtime.id, slug);
  }
  return slugs;
}

/** True for a provider id of the kind Meridian gives a local server. Says nothing about whether one exists. */
export function isLocalProviderSlug(slug: string): boolean {
  return slug.startsWith(ROW_SLUG_PREFIX) ? slug.length > ROW_SLUG_PREFIX.length : Object.values(KIND_SLUGS).includes(slug);
}

/** `<provider>/<model>` split at the first slash: a model id may contain slashes and colons of its own. */
export function splitLocalModelId(modelId: string): { readonly slug: string; readonly model: string } | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return null;
  const slug = modelId.slice(0, slash);
  return isLocalProviderSlug(slug) ? { slug, model: modelId.slice(slash + 1) } : null;
}

/**
 * True when `model` on `harness` is, by its id, a model on a local server.
 * Only OpenCode runs local models. Such a model has no account, no usage
 * window and no paid lane.
 */
export function isLocalModelId(harness: string, model: string): boolean {
  return harness === "opencode" && splitLocalModelId(model.trim()) !== null;
}

/** The same question for a canonical `<cli>:<model>` id. */
export function isLocalCanonicalModel(fullId: string): boolean {
  const colon = fullId.indexOf(":");
  return colon > 0 && isLocalModelId(fullId.slice(0, colon), fullId.slice(colon + 1));
}

/** One provider of an OpenCode configuration, in the shape of its `provider` map. */
export interface OpencodeProviderConfig {
  readonly npm: "@ai-sdk/openai-compatible";
  readonly name: string;
  readonly options: { readonly baseURL: string; readonly apiKey?: string };
  readonly models: Record<string, { readonly name: string; readonly limit?: { readonly context: number; readonly output: number } }>;
}

/**
 * OpenCode's schema wants an output limit beside a context limit, and no
 * server reports one. A quarter of the context, at most 8192 tokens, leaves
 * the rest of a small local context for the conversation.
 */
export function outputLimitFor(contextWindow: number): number {
  return Math.max(1, Math.min(8192, Math.floor(contextWindow / 4)));
}

/**
 * One OpenAI-compatible provider per running server, with the models it
 * lists. A server that is not running, or lists nothing, gets no provider. A
 * key is passed as OpenCode's own `{env:NAME}` reference, so the key itself is
 * never in the configuration.
 */
export function opencodeLocalProviders(
  runtimes: readonly (LocalRuntime & { readonly providerSlug?: string })[],
  endpoints: readonly Pick<LocalEndpoint, "id" | "apiKeyEnv">[] = [],
): Record<string, OpencodeProviderConfig> {
  const slugs = assignProviderSlugs(runtimes);
  const providers: Record<string, OpencodeProviderConfig> = {};
  for (const runtime of runtimes) {
    if (runtime.status !== "running" || runtime.models.length === 0) continue;
    const apiKeyEnv = endpoints.find((endpoint) => endpoint.id === runtime.id)?.apiKeyEnv ?? null;
    const models: OpencodeProviderConfig["models"] = {};
    for (const model of runtime.models) {
      models[model.id] = {
        name: model.name,
        ...(model.contextWindow !== null
          ? { limit: { context: model.contextWindow, output: outputLimitFor(model.contextWindow) } }
          : {}),
      };
    }
    providers[runtime.providerSlug ?? slugs.get(runtime.id)!] = {
      npm: "@ai-sdk/openai-compatible",
      name: runtime.source === "endpoint" || runtime.runtime === null ? runtime.name : `${runtime.runtime} (this computer)`,
      options: { baseURL: runtime.baseUrl, ...(apiKeyEnv ? { apiKey: `{env:${apiKeyEnv}}` } : {}) },
      models,
    };
  }
  return providers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The provider ids a configuration text defines, under either of OpenCode's two keys. Empty when it is not plain JSON. */
export function providerIdsDefinedIn(configText: string | null): Set<string> {
  const ids = new Set<string>();
  if (configText === null) return ids;
  try {
    const parsed: unknown = JSON.parse(configText);
    if (!isRecord(parsed)) return ids;
    for (const key of ["provider", "providers"]) {
      const map = parsed[key];
      if (isRecord(map)) for (const id of Object.keys(map)) ids.add(id);
    }
  } catch {
    // Not plain JSON (a `.jsonc` file with comments): nothing can be said about it.
  }
  return ids;
}

/**
 * `settings` with the local providers added to its `provider` map. A provider
 * id the settings already define is left exactly as written: whoever wrote the
 * file speaks for that id. Null when the settings are not a JSON object, in
 * which case they must be used as they are.
 */
export function mergeLocalProviders(
  settings: string | null,
  providers: Record<string, OpencodeProviderConfig>,
): string | null {
  let base: Record<string, unknown>;
  if (settings === null) {
    base = { $schema: "https://opencode.ai/config.json" };
  } else {
    try {
      const parsed: unknown = JSON.parse(settings);
      if (!isRecord(parsed)) return null;
      base = parsed;
    } catch {
      return null;
    }
  }
  const defined = providerIdsDefinedIn(settings);
  const added = Object.entries(providers).filter(([id]) => !defined.has(id));
  if (added.length === 0) return settings;
  const existing = isRecord(base.provider) ? base.provider : {};
  return `${JSON.stringify({ ...base, provider: { ...existing, ...Object.fromEntries(added) } }, null, 2)}\n`;
}
