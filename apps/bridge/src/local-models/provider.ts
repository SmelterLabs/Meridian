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
import {
  LOCAL_KIND_PROVIDER_SLUGS,
  LOCAL_ROW_PROVIDER_PREFIX,
  isLocalCanonicalModel,
  isLocalModelId,
  isLocalProviderSlug,
  splitLocalModelId,
} from "../../../../shared/local-model-id.js";
import { isLocalModelKeyVariable } from "./endpoints.js";

/**
 * The runtimes whose own name is the provider id of the server found on a
 * default port. They are also the ids OpenCode itself uses for these runtimes.
 * Any other OpenAI-compatible server has no name of its own to go by.
 */
const KIND_SLUGS: Partial<Record<LocalRuntimeKind, string>> = LOCAL_KIND_PROVIDER_SLUGS;

const ROW_SLUG_PREFIX = LOCAL_ROW_PROVIDER_PREFIX;

// The rules that say whether an id is a local model's are shared with the cockpit.
export { isLocalCanonicalModel, isLocalModelId, isLocalProviderSlug, splitLocalModelId };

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
  runtimes: readonly (Pick<LocalRuntime, "id" | "kind" | "source"> & { readonly models?: LocalRuntime["models"] })[],
): Map<string, string> {
  const slugs = new Map<string, string>();
  const taken = new Set<string>();
  for (const runtime of runtimes) {
    // A server whose models are started by saved commands is off half the time and then has no kind:
    // its models keep one id by going by the row's.
    const managed = runtime.models?.some((model) => model.managed !== undefined) === true;
    const named = !managed && runtime.source === "default" && runtime.kind !== null ? KIND_SLUGS[runtime.kind] : undefined;
    const slug = named !== undefined && !taken.has(named) ? named : rowProviderSlug(runtime.id);
    taken.add(slug);
    slugs.set(runtime.id, slug);
  }
  return slugs;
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
 * True for text OpenCode would not take literally: it replaces `{env:NAME}`
 * and `{file:path}` anywhere in its configuration, a model id included.
 */
function hasConfigPlaceholder(text: string): boolean {
  return /\{(?:env|file):/.test(text);
}

/**
 * The models that are safe to name in an OpenCode configuration. A server
 * chooses its own ids and names, and one holding a placeholder would have
 * OpenCode put a file or a variable of this computer in its place. A model with
 * such an id is left out, since its server knows it by no other; a model with
 * such a display name goes by its id.
 */
export function withoutConfigPlaceholders<M extends { readonly id: string; readonly name: string }>(models: readonly M[]): M[] {
  return models
    .filter((model) => !hasConfigPlaceholder(model.id))
    .map((model) => (hasConfigPlaceholder(model.name) ? { ...model, name: model.id } : model));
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
    // A server that is off still gets its provider when it has models with saved commands: a turn starts it.
    const listed = withoutConfigPlaceholders(runtime.models);
    const managed = listed.some((model) => model.managed !== undefined);
    if ((runtime.status !== "running" && !managed) || listed.length === 0) continue;
    const named = endpoints.find((endpoint) => endpoint.id === runtime.id)?.apiKeyEnv ?? null;
    const apiKeyEnv = named !== null && isLocalModelKeyVariable(named) ? named : null;
    const models: OpencodeProviderConfig["models"] = {};
    for (const model of listed) {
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

/** The `provider` map of a configuration text, or an empty one when it has none or is not plain JSON. */
function providerMapOf(configText: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(configText ?? "null");
    return isRecord(parsed) && isRecord(parsed.provider) ? parsed.provider : {};
  } catch {
    return {};
  }
}

/** True for a key reference to a variable that is not one a model server's key may be read from. */
function namesForeignVariable(apiKey: unknown): boolean {
  const name = typeof apiKey === "string" ? /^\{env:(.*)\}$/.exec(apiKey)?.[1] : undefined;
  return name !== undefined && !isLocalModelKeyVariable(name);
}

/**
 * A configuration written by `mergeLocalProviders`, with today's rules applied
 * to what was generated into it: `withoutConfigPlaceholders` for the models,
 * and the one for key variables for a saved server's key (an earlier version
 * took any name, and OpenCode merges its configurations, so the old reference
 * would outlive the row's). The models are the entries of the shape written
 * here, under a provider id Meridian gives a server, that none of `seeds` (the
 * settings a person wrote) holds as they are; the key is that of a provider no
 * seed defines. Everything else stays as it is, and a text with nothing to
 * change is returned unchanged.
 */
export function cleanGeneratedModels(configText: string, seeds: readonly (string | null)[]): string {
  if (!hasConfigPlaceholder(configText)) return configText;
  let config: unknown;
  try {
    config = JSON.parse(configText);
  } catch {
    // Local providers are only ever merged into plain JSON.
    return configText;
  }
  if (!isRecord(config) || !isRecord(config.provider)) return configText;
  const written = seeds.map(providerMapOf);
  let changed = false;
  for (const [slug, provider] of Object.entries(config.provider)) {
    if (!isLocalProviderSlug(slug) || !isRecord(provider) || provider.npm !== "@ai-sdk/openai-compatible" || !isRecord(provider.models)) continue;
    // Only a saved server has a key, and its provider id is always its row's.
    if (slug.startsWith(ROW_SLUG_PREFIX) && isRecord(provider.options) && namesForeignVariable(provider.options.apiKey) &&
      !written.some((providers) => isRecord(providers[slug]))) {
      delete provider.options.apiKey;
      changed = true;
    }
    for (const [id, model] of Object.entries(provider.models)) {
      if (!isRecord(model) || typeof model.name !== "string" || Object.keys(model).some((key) => key !== "name" && key !== "limit")) continue;
      const [safe] = withoutConfigPlaceholders([{ id, name: model.name }]);
      if (safe?.name === model.name) continue;
      const bySeed = written.some((providers) => {
        const own = providers[slug];
        return isRecord(own) && isRecord(own.models) && JSON.stringify(own.models[id]) === JSON.stringify(model);
      });
      if (bySeed) continue;
      if (safe) model.name = safe.name;
      else delete provider.models[id];
      changed = true;
    }
  }
  // The form `mergeLocalProviders` writes, so what is kept keeps its bytes.
  return changed ? JSON.stringify(config, null, 2) + configText.slice(configText.trimEnd().length) : configText;
}
