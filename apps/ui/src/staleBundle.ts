import { meridianPath } from "./appPath";
import { PERIODIC_READ_TIMEOUT_MS, readDeadline } from "./transport/readDeadline";

/** How often an already-open window re-checks the served index for a newer bundle. */
export const STALE_BUNDLE_POLL_MS = 30_000;

export const STALE_BUNDLE_MESSAGE =
  "This window is running an older Meridian UI. Reload to show the live terminal tiles.";

const SCRIPT_SRC_RE =
  /<script\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\1[^>]*>/gi;

export function parseServedScriptHrefs(html: string): string[] {
  const hrefs: string[] = [];
  SCRIPT_SRC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCRIPT_SRC_RE.exec(html))) {
    const href = match[2]?.trim();
    if (href) hrefs.push(href);
  }
  return hrefs;
}

/** The hashed app entry (`/assets/index-….js`) or the Vite dev module. */
export function servedAppScriptHref(html: string): string | null {
  const hrefs = parseServedScriptHrefs(html);
  const hashed = hrefs.find((href) => /\/assets\/index-[^/]+\.js(?:\?|$)/i.test(href));
  if (hashed) return hashed;
  const dev = hrefs.find((href) => /\/src\/main\.[jt]sx?(?:\?|$)/i.test(href));
  return dev ?? hrefs[0] ?? null;
}

export function bundleFileName(href: string): string {
  const trimmed = href.trim();
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? trimmed;
  const parts = withoutQuery.split(/[/\\]/);
  return (parts[parts.length - 1] ?? withoutQuery).toLowerCase();
}

export function runningAppScriptHref(
  scripts: ArrayLike<{ src?: string | null }> | null | undefined,
): string | null {
  if (!scripts || scripts.length === 0) return null;
  const hrefs: string[] = [];
  for (let i = 0; i < scripts.length; i++) {
    const src = scripts[i]?.src?.trim();
    if (src) hrefs.push(src);
  }
  const hashed = hrefs.find((href) => /\/assets\/index-[^/]+\.js(?:\?|$)/i.test(href));
  if (hashed) return hashed;
  const dev = hrefs.find((href) => /\/src\/main\.[jt]sx?(?:\?|$)/i.test(href));
  return dev ?? hrefs[0] ?? null;
}

export function isStaleBundle(
  runningHref: string | null | undefined,
  servedHref: string | null | undefined,
): boolean {
  if (!runningHref || !servedHref) return false;
  const running = bundleFileName(runningHref);
  const served = bundleFileName(servedHref);
  if (!running || !served) return false;
  return running !== served;
}

export async function detectStaleBundle(opts: {
  fetchHtml: () => Promise<string>;
  runningHref: string | null;
}): Promise<boolean> {
  try {
    const html = await opts.fetchHtml();
    return isStaleBundle(opts.runningHref, servedAppScriptHref(html));
  } catch {
    return false;
  }
}

export function defaultStaleBundleCheck(
  fetchImpl: typeof fetch = fetch,
  locationHref: string = typeof window === "undefined" ? "" : window.location.href,
  scripts: ArrayLike<{ src?: string | null }> | null | undefined =
    typeof document === "undefined" ? null : document.scripts,
): () => Promise<boolean> {
  return () => {
    const runningHref = runningAppScriptHref(scripts);
    let url = "/index.html";
    try {
      const current = new URL(locationHref || "http://127.0.0.1/");
      url = new URL(meridianPath("index.html", current.pathname), current.origin).toString();
    } catch {
      url = "/index.html";
    }
    const separator = url.includes("?") ? "&" : "?";
    return detectStaleBundle({
      runningHref,
      fetchHtml: async () => {
        // Repeated on a timer: given up when the Bridge does not answer.
        const deadline = readDeadline(PERIODIC_READ_TIMEOUT_MS);
        try {
          const response = await fetchImpl(`${url}${separator}t=${Date.now()}`, {
            cache: "no-store",
            signal: deadline.signal,
          });
          if (!response.ok) {
            throw new Error(`stale-bundle check HTTP ${response.status}`);
          }
          return await response.text();
        } finally {
          deadline.done();
        }
      },
    });
  };
}
