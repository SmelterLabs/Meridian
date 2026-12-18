// @ts-check
/**
 * How a model on a server on the user's own computer is named, imported by
 * both the cockpit (apps/ui) and the Bridge (apps/bridge). Plain JavaScript
 * with a hand-written `local-model-id.d.ts` beside it, like `model-display.js`.
 *
 * A local model runs in OpenCode, so its canonical id is
 * `opencode:<providerId>/<modelId>`. The provider id names the server, not the
 * model, and is the key of the provider Meridian writes into OpenCode's
 * settings. The model id is kept exactly as the server reports it.
 *
 * Provider ids come from two closed sets, so an id can be told to be local
 * from its text alone, with no server to ask:
 * - the default port of a supported runtime has that runtime's id
 *   (`LOCAL_DEFAULT_PROVIDER_IDS`);
 * - any other server has an id that starts with `local-`: a server the user
 *   added is `local-<endpoint id, lowercased>`.
 */

/** The CLI that runs local models. */
export const LOCAL_MODEL_HARNESS = "opencode";

/** Provider ids of the default ports. `llamacpp` has no dot: `llama.cpp` is a retired provider id. */
export const LOCAL_DEFAULT_PROVIDER_IDS = Object.freeze(["ollama", "lmstudio", "llamacpp", "vllm"]);

export const LOCAL_ENDPOINT_PROVIDER_PREFIX = "local-";

/**
 * The provider id of a server the user added.
 * @param {string} endpointId
 * @returns {string}
 */
export function localProviderIdForEndpoint(endpointId) {
  return LOCAL_ENDPOINT_PROVIDER_PREFIX + endpointId.trim().toLowerCase();
}

/**
 * @param {string | null | undefined} providerId
 * @returns {boolean}
 */
export function isLocalProviderId(providerId) {
  if (typeof providerId !== "string" || providerId.length === 0) return false;
  return LOCAL_DEFAULT_PROVIDER_IDS.includes(providerId)
    || (providerId.startsWith(LOCAL_ENDPOINT_PROVIDER_PREFIX) && providerId.length > LOCAL_ENDPOINT_PROVIDER_PREFIX.length);
}

/**
 * Splits an OpenCode `<providerId>/<modelId>` model. Null when it does not name a local server.
 * @param {string | null | undefined} model
 * @returns {{ providerId: string; modelId: string } | null}
 */
export function parseLocalModel(model) {
  if (typeof model !== "string") return null;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  const providerId = model.slice(0, slash);
  return isLocalProviderId(providerId) ? { providerId, modelId: model.slice(slash + 1) } : null;
}

/**
 * Whether `model`, as `harness` names it, runs on a server on the user's own computer.
 * @param {string | null | undefined} harness
 * @param {string | null | undefined} model
 * @returns {boolean}
 */
export function isLocalModel(harness, model) {
  return harness === LOCAL_MODEL_HARNESS && parseLocalModel(model) !== null;
}

/**
 * Splits a canonical `opencode:<providerId>/<modelId>` id. Null for anything else.
 * @param {string | null | undefined} canonicalId
 * @returns {{ providerId: string; modelId: string } | null}
 */
export function parseLocalModelId(canonicalId) {
  const prefix = LOCAL_MODEL_HARNESS + ":";
  if (typeof canonicalId !== "string" || !canonicalId.startsWith(prefix)) return null;
  return parseLocalModel(canonicalId.slice(prefix.length));
}

/**
 * The canonical id of a local model.
 * @param {string} providerId
 * @param {string} modelId
 * @returns {string}
 */
export function localModelId(providerId, modelId) {
  return `${LOCAL_MODEL_HARNESS}:${providerId}/${modelId}`;
}
