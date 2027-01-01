import { resolveMeridianBasePath } from "../appPath";

/** Where the Bridge listens, for a caller that is not a page (a test). */
export const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8740";

/** Narrow location shape for deterministic tests; production callers omit it. */
export interface BridgeLocation {
  origin?: string;
  pathname?: string;
}

/**
 * Resolve the Bridge base URL for the settings clients (profiles, accounts,
 * model defaults, model catalog) and the usage roster: the page's own origin,
 * at its current mount (`/` or `/chat`). The cookie that signs this browser in
 * is sent only to that origin, so the Bridge is never asked at another address,
 * not even another name of this computer. Explicit baseUrl always wins.
 */
export function resolveBridgeUrl(
  baseUrl?: string,
  locationOverride?: BridgeLocation,
): string {
  if (baseUrl) return baseUrl;
  const loc = locationOverride ?? (
    globalThis as { location?: BridgeLocation }
  ).location;
  if (!loc?.origin) return DEFAULT_BRIDGE_URL;
  return `${loc.origin.replace(/\/$/, "")}${resolveMeridianBasePath(loc.pathname ?? "/")}`;
}
