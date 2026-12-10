/** Public mount used by the Tailscale Serve configuration. */
export const MERIDIAN_CHAT_MOUNT = "/chat";

type LocationLike = { pathname?: unknown };

function currentPathname(): string | undefined {
  const location = (globalThis as { location?: LocationLike }).location;
  return typeof location?.pathname === "string" ? location.pathname : undefined;
}

/**
 * Return the Meridian mount prefix for the current page.
 *
 * The same bundle is served directly at `/` and through Tailscale Serve at
 * `/chat/`. Only the known mount is treated as a prefix; a route such as
 * `/chatty` remains a root-mounted route.
 */
export function resolveMeridianBasePath(pathname?: string): string {
  const raw = pathname ?? currentPathname();
  if (typeof raw !== "string" || raw.length === 0) return "";
  const path = raw.split(/[?#]/, 1)[0] || "/";
  const withoutTrailingSlash =
    path.length > 1 ? path.replace(/\/+$/, "") : path;
  return withoutTrailingSlash === MERIDIAN_CHAT_MOUNT ||
    withoutTrailingSlash.startsWith(`${MERIDIAN_CHAT_MOUNT}/`)
    ? MERIDIAN_CHAT_MOUNT
    : "";
}

/** Prefix a same-origin app path with the page's known mount. */
export function meridianPath(path: string, pathname?: string): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${resolveMeridianBasePath(pathname)}${suffix}` || "/";
}
