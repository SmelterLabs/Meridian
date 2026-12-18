/**
 * How a model on a local server is recognised by its id, for the Bridge and
 * the cockpit alike.
 *
 * A local model is an OpenCode model `<provider>/<model>`. The provider is the
 * runtime's own name for a server on a default port, or `local-<row id>` for
 * any other row. The model part is the server's own id and may contain slashes
 * and colons, so the id is split at the first slash.
 */

/** The provider id of a default-port server, by runtime kind. */
export const LOCAL_KIND_PROVIDER_SLUGS = Object.freeze({
  ollama: "ollama",
  lmstudio: "lmstudio",
  llamacpp: "llamacpp",
});

/** Each of those runtimes' own name, for a server that is not running and so cannot say it. */
export const LOCAL_KIND_PROVIDER_NAMES = Object.freeze({
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
});

export const LOCAL_ROW_PROVIDER_PREFIX = "local-";

/** True for a provider id of the kind Meridian gives a local server. Says nothing about whether one exists. */
export function isLocalProviderSlug(slug) {
  return slug.startsWith(LOCAL_ROW_PROVIDER_PREFIX)
    ? slug.length > LOCAL_ROW_PROVIDER_PREFIX.length
    : Object.values(LOCAL_KIND_PROVIDER_SLUGS).includes(slug);
}

/** `<provider>/<model>` split at the first slash, or null when the provider is not a local server's. */
export function splitLocalModelId(modelId) {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return null;
  const slug = modelId.slice(0, slash);
  return isLocalProviderSlug(slug) ? { slug, model: modelId.slice(slash + 1) } : null;
}

/** True when `model` on `harness` is, by its id, a model on a local server. Only OpenCode runs them. */
export function isLocalModelId(harness, model) {
  return harness === "opencode" && splitLocalModelId(model.trim()) !== null;
}

/** The same question for a canonical `<cli>:<model>` id. */
export function isLocalCanonicalModel(fullId) {
  const colon = fullId.indexOf(":");
  return colon > 0 && isLocalModelId(fullId.slice(0, colon), fullId.slice(colon + 1));
}
