import { resolveDaemonToken } from "../transport/http";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

/**
 * Client for the Bridge's live Codex model list. GET /models/codex serves
 * what Codex itself publishes in each account's `models_cache.json`: the ids
 * Codex accepts, their effort tiers, and whether Codex shows them.
 *
 * The list loads once at app start (`primeCodexModels`) into a module-level
 * cache so the registry and effort options can stay synchronous. Until it
 * loads, or when the route fails, `getLiveCodexModels()` is null and callers
 * use the static registry unchanged: failing open means the UI never loses
 * Codex. A 503 (no cache readable) is an empty list, not an error.
 */

export interface CodexModel {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  visible: boolean;
  accounts: string[];
}

export interface CodexModels {
  fetchedAt: string | null;
  models: CodexModel[];
}

export type CodexModelsClientErrorCode =
  | "connection_failed"
  | "invalid_response"
  | "request_failed";

const CONNECTION_FAILED_MESSAGE =
  "Couldn't reach the Codex model list. Try again.";
const INVALID_RESPONSE_MESSAGE =
  "The Codex model list returned an invalid response. Try again.";

export class CodexModelsClientError extends Error {
  readonly name = "CodexModelsClientError";

  constructor(
    message: string,
    readonly code: CodexModelsClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface CodexModelsClientOptions {
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly token?: string | null;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseCodexModel(value: unknown): CodexModel | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.trim().length === 0) return null;
  if (typeof value.label !== "string") return null;
  if (!isStringArray(value.efforts)) return null;
  if (typeof value.visible !== "boolean") return null;
  if (value.accounts !== undefined && !isStringArray(value.accounts)) return null;
  if (
    value.defaultEffort !== undefined &&
    value.defaultEffort !== null &&
    typeof value.defaultEffort !== "string"
  ) {
    return null;
  }
  const model: CodexModel = {
    id: value.id.trim(),
    label: value.label,
    efforts: [...value.efforts],
    visible: value.visible,
    accounts: value.accounts === undefined ? [] : [...value.accounts],
  };
  if (typeof value.defaultEffort === "string") {
    model.defaultEffort = value.defaultEffort;
  }
  return model;
}

/** Validate a /models/codex body. Malformed anywhere means null, never a partial list. */
export function parseCodexModels(value: unknown): CodexModels | null {
  if (!isRecord(value)) return null;
  if (typeof value.fetchedAt !== "string") return null;
  if (!Array.isArray(value.models)) return null;
  const models: CodexModel[] = [];
  for (const raw of value.models) {
    const model = parseCodexModel(raw);
    if (!model) return null;
    models.push(model);
  }
  return { fetchedAt: value.fetchedAt, models };
}

function requestUrl(options: CodexModelsClientOptions): string {
  const resolved = resolveBridgeUrl(options.baseUrl, options.location);
  const baseUrl = resolved.replace(/\/+$/, "") || resolved;
  return `${baseUrl}/models/codex`;
}

function requestHeaders(
  options: CodexModelsClientOptions,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = resolveDaemonToken(options.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** Fetch the live Codex list. 503 (no cache readable) resolves to an empty list. */
export async function fetchCodexModels(
  options: CodexModelsClientOptions = {},
): Promise<CodexModels> {
  const init: RequestInit = {
    method: "GET",
    headers: requestHeaders(options),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  let response: Response;
  try {
    const fetchImpl =
      options.fetchImpl ??
      (typeof globalThis.fetch === "function"
        ? globalThis.fetch.bind(globalThis)
        : undefined);
    if (!fetchImpl) {
      throw new CodexModelsClientError(
        CONNECTION_FAILED_MESSAGE,
        "connection_failed",
      );
    }
    response = await fetchImpl(requestUrl(options), init);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof CodexModelsClientError) throw error;
    throw new CodexModelsClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }
  if (response.status === 503) return { fetchedAt: null, models: [] };
  if (!response.ok) {
    throw new CodexModelsClientError(
      `Codex model list request failed (${response.status}). Try again.`,
      "request_failed",
      response.status,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CodexModelsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  }
  const parsed = parseCodexModels(body);
  if (!parsed) {
    throw new CodexModelsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  }
  return parsed;
}

// ── module cache (loaded once at app start) ───────────────────────────────

let liveModels: readonly CodexModel[] | null = null;
let inFlight: Promise<void> | null = null;

/**
 * The live Codex list, or null before it loads, when the route failed, or
 * when Codex published nothing. Null means "use the static registry".
 */
export function getLiveCodexModels(): readonly CodexModel[] | null {
  return liveModels;
}

/**
 * Load the live list into the module cache. Never rejects: any failure leaves
 * the cache as it was, so the static registry keeps applying.
 */
export function primeCodexModels(
  options: CodexModelsClientOptions = {},
): Promise<void> {
  if (inFlight) return inFlight;
  const run = fetchCodexModels(options).then(
    (result) => {
      liveModels = result.models.length > 0 ? result.models : null;
    },
    () => {
      // Fail open: the static registry stays authoritative.
    },
  );
  inFlight = run.finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Test hook: set (or clear with null) the live list directly. */
export function setLiveCodexModelsForTesting(
  models: readonly CodexModel[] | null,
): void {
  liveModels = models && models.length > 0 ? models : null;
  inFlight = null;
}
