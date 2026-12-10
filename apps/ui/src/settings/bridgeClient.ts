import { resolveMeridianBasePath } from "../appPath";
import { isLoopbackHost, resolveDaemonToken } from "../transport/http";

export const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8740";

/** Narrow location shape for deterministic tests; production callers omit it. */
export interface BridgeLocation {
  hostname?: string;
  origin?: string;
  pathname?: string;
}

/**
 * Resolve the Bridge base URL for the settings clients (profiles, accounts,
 * model defaults, model catalog) and the usage roster.
 * Loopback keeps the direct Bridge URL; remote browsers use same-origin paths
 * at the current mount (`/` or `/chat`). Explicit baseUrl always wins.
 *
 * A missing pathname is kept backward-compatible with older deterministic tests
 * and callers by treating a remote origin as the `/chat` mount. Browser
 * locations always provide pathname, so a remote root mount correctly resolves
 * to the origin without a prefix.
 */
export function resolveBridgeUrl(
  baseUrl?: string,
  locationOverride?: BridgeLocation,
): string {
  if (baseUrl) return baseUrl;
  const loc = locationOverride ?? (
    globalThis as { location?: BridgeLocation }
  ).location;
  const mountPath = resolveMeridianBasePath(loc?.pathname);
  if (!loc || isLoopbackHost(loc.hostname)) {
    return mountPath ? `${DEFAULT_BRIDGE_URL}${mountPath}` : DEFAULT_BRIDGE_URL;
  }
  const origin = typeof loc.origin === "string" ? loc.origin.replace(/\/$/, "") : "";
  const remoteMount = typeof loc.pathname === "string" ? mountPath : "/chat";
  return origin ? `${origin}${remoteMount}` : remoteMount || "/";
}

type SleepImpl = (delayMs: number) => Promise<void>;

const RETRY_DELAYS_MS = [600, 1_200, 2_400] as const;
const BRIDGE_UNREACHABLE_MESSAGE =
  "Couldn't reach the Bridge — it may be restarting; try again.";

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, delayMs));
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

async function waitForRetry(
  delayMs: number,
  sleepImpl: SleepImpl,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await sleepImpl(delayMs);
    return;
  }
  if (signal.aborted) {
    throw abortError(signal);
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    sleepImpl(delayMs).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** fetch with a short connection-failure retry ladder (TypeError = no connection). */
export async function fetchWithConnectionRetry(
  fetchFn: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit,
  sleepImpl: SleepImpl = defaultSleep,
): Promise<Response> {
  for (let tryIndex = 0; ; tryIndex += 1) {
    if (init.signal?.aborted) {
      throw abortError(init.signal);
    }
    try {
      return await fetchFn(input, init);
    } catch (error) {
      if (init.signal?.aborted) {
        throw abortError(init.signal);
      }
      if (isAbortError(error)) {
        throw error;
      }
      if (!(error instanceof TypeError)) {
        throw error;
      }
      if (tryIndex >= RETRY_DELAYS_MS.length) {
        throw new Error(BRIDGE_UNREACHABLE_MESSAGE);
      }
      await waitForRetry(
        RETRY_DELAYS_MS[tryIndex],
        sleepImpl,
        init.signal ?? undefined,
      );
    }
  }
}

export interface ReloadProjectsBridgeOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (delayMs: number) => Promise<void>;
  token?: string;
  signal?: AbortSignal;
}

/**
 * Ask the Bridge to reload projects from the registry file.
 * POST /projects/reload with Bearer authentication.
 */
export async function reloadProjectsBridge(
  opts: ReloadProjectsBridgeOptions = {},
): Promise<boolean> {
  const baseUrl = resolveBridgeUrl(opts.baseUrl);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const sleepImpl = opts.sleepImpl ?? defaultSleep;
  const token = opts.token ?? resolveDaemonToken();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetchWithConnectionRetry(
    fetchFn,
    `${baseUrl}/projects/reload`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    sleepImpl,
  );

  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    throw new Error(`Bridge projects reload failed (${res.status}): ${errorText}`);
  }
  return true;
}
