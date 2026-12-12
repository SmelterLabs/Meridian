import { resolveMeridianBasePath } from "../appPath";
import { isLoopbackHost } from "../transport/http";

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
