import { resolveDaemonToken } from "../transport/http";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

/**
 * Client for the Bridge model catalog (spec
 * 2026-09-16-provider-model-catalog, Slice B1). GET /models/catalog is the
 * grouped, dispatchable-model list behind the provider picker: provider id,
 * truthful status (live/stale/unavailable), and free/paid splits. The id is
 * the dispatchable model id, byte-for-byte (including `~` rolling aliases).
 *
 * A small in-memory cache with a subscribe means every picker in the window
 * shares one fetch; mounting a picker explicitly refreshes. A malformed response
 * is an error, never a partial catalog: half a catalog reads as truth.
 */

export type CatalogProviderId = "opencode" | "openrouter" | "nous";
export type CatalogProviderStatus = "live" | "stale" | "unavailable";

export interface CatalogModel {
  id: string;
  label: string;
  contextLength?: number;
  pricing?: { prompt: number; completion: number };
  aliases?: string[];
}

export interface CatalogProvider {
  id: CatalogProviderId;
  label: string;
  status: CatalogProviderStatus;
  fetchedAt: string | null;
  free: CatalogModel[];
  paid: CatalogModel[];
}

export interface Catalog {
  fetchedAt: string;
  providers: CatalogProvider[];
}

export type CatalogClientErrorCode =
  | "connection_failed"
  | "invalid_response"
  | "request_failed";

const CONNECTION_FAILED_MESSAGE =
  "Couldn't reach the model catalog. Try again.";
const INVALID_RESPONSE_MESSAGE =
  "The model catalog returned an invalid response. Try again.";

export class CatalogClientError extends Error {
  readonly name = "CatalogClientError";

  constructor(
    message: string,
    readonly code: CatalogClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface CatalogClientOptions {
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly token?: string | null;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

const PROVIDER_IDS: readonly CatalogProviderId[] = [
  "opencode",
  "openrouter",
  "nous",
];
const PROVIDER_STATUSES: readonly CatalogProviderStatus[] = [
  "live",
  "stale",
  "unavailable",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCatalogModel(value: unknown): CatalogModel | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.label !== "string") return null;
  const model: CatalogModel = { id: value.id, label: value.label };
  if (value.contextLength !== undefined) {
    if (typeof value.contextLength !== "number" || !Number.isFinite(value.contextLength)) {
      return null;
    }
    model.contextLength = value.contextLength;
  }
  if (value.pricing !== undefined) {
    const pricing = value.pricing;
    if (
      !isRecord(pricing) ||
      typeof pricing.prompt !== "number" ||
      typeof pricing.completion !== "number"
    ) {
      return null;
    }
    model.pricing = { prompt: pricing.prompt, completion: pricing.completion };
  }
  if (value.aliases !== undefined) {
    if (!Array.isArray(value.aliases) || value.aliases.some((a) => typeof a !== "string")) {
      return null;
    }
    model.aliases = [...value.aliases];
  }
  return model;
}

function parseCatalogProvider(value: unknown): CatalogProvider | null {
  if (!isRecord(value)) return null;
  if (!PROVIDER_IDS.includes(value.id as CatalogProviderId)) return null;
  if (typeof value.label !== "string") return null;
  if (!PROVIDER_STATUSES.includes(value.status as CatalogProviderStatus)) {
    return null;
  }
  if (value.fetchedAt !== null && typeof value.fetchedAt !== "string") return null;
  if (!Array.isArray(value.free) || !Array.isArray(value.paid)) return null;
  const free: CatalogModel[] = [];
  const paid: CatalogModel[] = [];
  for (const raw of value.free) {
    const model = parseCatalogModel(raw);
    if (!model) return null;
    free.push(model);
  }
  for (const raw of value.paid) {
    const model = parseCatalogModel(raw);
    if (!model) return null;
    paid.push(model);
  }
  return {
    id: value.id as CatalogProviderId,
    label: value.label,
    status: value.status as CatalogProviderStatus,
    fetchedAt: value.fetchedAt === null ? null : value.fetchedAt,
    free,
    paid,
  };
}

export function parseCatalog(value: unknown): Catalog | null {
  if (!isRecord(value)) return null;
  if (typeof value.fetchedAt !== "string") return null;
  if (!Array.isArray(value.providers)) return null;
  const providers: CatalogProvider[] = [];
  for (const raw of value.providers) {
    const provider = parseCatalogProvider(raw);
    if (!provider) return null;
    providers.push(provider);
  }
  return { fetchedAt: value.fetchedAt, providers };
}

// ── in-memory cache + subscription (one fetch per window) ─────────────────

let cachedCatalog: Catalog | null = null;
let inFlight: Promise<Catalog> | null = null;
const subscribers = new Set<(catalog: Catalog) => void>();

/** The cached catalog, or null before the first successful fetch. */
export function peekCatalogCache(): Catalog | null {
  return cachedCatalog;
}

/**
 * Observe catalog updates: the listener fires on successful fetches and when
 * a failed refresh marks cached providers stale. Returns the unsubscribe function.
 */
export function subscribeCatalog(
  listener: (catalog: Catalog) => void,
): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/** Test hook: clear cache, in-flight promise and subscribers. */
export function resetCatalogForTesting(): void {
  cachedCatalog = null;
  inFlight = null;
  subscribers.clear();
}

function publish(catalog: Catalog): void {
  cachedCatalog = catalog;
  for (const listener of [...subscribers]) listener(catalog);
}

function requestUrl(options: CatalogClientOptions, refresh: boolean): string {
  const resolved = resolveBridgeUrl(options.baseUrl, options.location);
  const baseUrl = resolved.replace(/\/+$/, "") || resolved;
  return `${baseUrl}/models/catalog${refresh ? "?refresh=1" : ""}`;
}

function requestHeaders(
  options: CatalogClientOptions,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = resolveDaemonToken(options.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Fetch the catalog. Without `refresh`, a cached catalog is returned without
 * touching the network; concurrent callers share one in-flight request.
 * `refresh: true` always refetches (the Bridge refreshes stale providers).
 */
export async function fetchCatalog(
  options: CatalogClientOptions & { readonly refresh?: boolean } = {},
): Promise<Catalog> {
  const refresh = options.refresh === true;
  if (!refresh && cachedCatalog) return cachedCatalog;
  if (inFlight) return inFlight;

  const url = requestUrl(options, refresh);
  const init: RequestInit = {
    method: "GET",
    headers: requestHeaders(options),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const run = (async () => {
    let response: Response;
    try {
      const fetchImpl =
        options.fetchImpl ??
        (typeof globalThis.fetch === "function"
          ? globalThis.fetch.bind(globalThis)
          : undefined);
      if (!fetchImpl) {
        throw new CatalogClientError(
          CONNECTION_FAILED_MESSAGE,
          "connection_failed",
        );
      }
      response = await fetchImpl(url, init);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof CatalogClientError) throw error;
      throw new CatalogClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
    }
    if (!response.ok) {
      throw new CatalogClientError(
        `Model catalog request failed (${response.status}). Try again.`,
        "request_failed",
        response.status,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new CatalogClientError(
        INVALID_RESPONSE_MESSAGE,
        "invalid_response",
      );
    }
    const catalog = parseCatalog(body);
    if (!catalog) {
      throw new CatalogClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
    }
    return catalog;
  })();
  const tracked = run
    .catch((error: unknown) => {
      if (cachedCatalog && !options.signal?.aborted) {
        publish({
          ...cachedCatalog,
          providers: cachedCatalog.providers.map((provider) => ({
            ...provider,
            status: provider.status === "live" ? "stale" : provider.status,
          })),
        });
      }
      throw error;
    })
    .finally(() => {
      inFlight = null;
    });
  inFlight = tracked;
  const catalog = await tracked;
  publish(catalog);
  return catalog;
}
