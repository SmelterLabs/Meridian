import { readFile, stat } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { isBridgeApiPath } from "./routes-table.js";

export { isBridgeApiPath };

/** Env var overriding where the Meridian UI build is served from. */
export const MERIDIAN_UI_DIR_ENV = "MERIDIAN_UI_DIR";

/**
 * Default UI directory: `<repo>/apps/ui/dist`, resolved from THIS module's own
 * location (src/ in dev, dist/ when compiled — both sit two levels under apps/).
 */
export function defaultUiDir(moduleDir: string): string {
  return join(moduleDir, "..", "..", "ui", "dist");
}

/** UI directory: MERIDIAN_UI_DIR override, else <repo>/apps/ui/dist. */
export function resolveUiDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[MERIDIAN_UI_DIR_ENV]?.trim();
  if (override) {
    return override;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return defaultUiDir(moduleDir);
}

/** True when the UI directory exists and contains an index.html to serve. */
export function isUiServed(uiDir: string): boolean {
  try {
    return (
      statSync(uiDir).isDirectory() &&
      existsSync(join(uiDir, "index.html"))
    );
  } catch {
    return false;
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

const FALLBACK_MIME = "application/octet-stream";

/** The UI's service worker, at the UI root so its scope is the whole app under either mount. */
const SERVICE_WORKER_FILE = "sw.js";

/** Minimal response surface the static handler needs (satisfied by ServerResponse). */
export interface StaticUiResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  write(chunk: Buffer): unknown;
  end(chunk?: Buffer): unknown;
}

export type StaticUiHandler = (
  res: StaticUiResponse,
  pathname: string,
) => Promise<boolean>;

function sendJson(res: StaticUiResponse, status: number, body: string): void {
  const payload = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
  });
  res.end(payload);
}

/**
 * Sent with every HTML page. A framed cockpit is still signed in, so a foreign
 * page could lay it under its own buttons and steal a click on an approval.
 */
const NO_FRAMING_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

function sendFile(
  res: StaticUiResponse,
  buffer: Buffer,
  mime: string,
  cacheControl: string,
): void {
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": String(buffer.length),
    "Cache-Control": cacheControl,
    ...(mime.startsWith("text/html") ? NO_FRAMING_HEADERS : {}),
  });
  res.end(buffer);
}

/**
 * True when a decoded path escapes or names the UI root by absolute means:
 * a `..` segment, a backslash anywhere, or a drive-letter segment.
 */
function isUnsafeDecodedPath(decoded: string): boolean {
  const segments = decoded.split("/");
  return segments.some(
    (segment) =>
      segment === ".." ||
      segment.includes("\\") ||
      /^[a-zA-Z]:$/.test(segment),
  );
}

/**
 * Static UI + SPA fallback for the Meridian cockpit.
 *
 * GET semantics for a NORMALIZED (mount-stripped) pathname:
 * - a reserved path (Bridge API route or proxied prefix) is 404, never the
 *   SPA shell — an API call must not silently render the cockpit;
 * - a missing UI directory (or missing index.html) is a 503, never a crash;
 * - a real file is served with its MIME type; everything else is index.html;
 * - `..`, backslash, and absolute paths are 404.
 */
export function createStaticUiHandler(uiDir: string): StaticUiHandler {
  const root = resolve(uiDir);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;

  const readIndex = async (): Promise<Buffer | null> => {
    try {
      return await readFile(join(root, "index.html"));
    } catch {
      return null;
    }
  };

  return async function handleStaticUi(
    res: StaticUiResponse,
    pathname: string,
  ): Promise<boolean> {
    // Reserved first: a colliding file under the UI dir must not shadow an
    // API route or a proxied prefix.
    if (isBridgeApiPath(pathname)) {
      sendJson(res, 404, JSON.stringify({ error: "Not found" }));
      return true;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, JSON.stringify({ error: "Invalid request path." }));
      return true;
    }

    if (isUnsafeDecodedPath(decoded)) {
      sendJson(res, 404, JSON.stringify({ error: "Not found" }));
      return true;
    }

    const candidate = join(root, decoded);
    const contained =
      candidate === root || candidate.startsWith(rootWithSep);

    if (contained) {
      try {
        const info = await stat(candidate);
        if (info.isFile()) {
          const buffer = await readFile(candidate);
          const ext = extname(candidate).toLowerCase();
          const mime = MIME_BY_EXTENSION[ext] ?? FALLBACK_MIME;
          sendFile(
            res,
            buffer,
            mime,
            // The manifest names the icons; a day-long cache on it kept an
            // installed app on the old icon. The service worker
            // is revalidated every time so a new one is never held back.
            ext === ".html" || ext === ".json" || basename(candidate).toLowerCase() === SERVICE_WORKER_FILE
              ? "no-cache"
              : "public, max-age=86400",
          );
          return true;
        }
      } catch {
        // Not a file — fall through to the SPA shell.
      }
    }

    const index = await readIndex();
    if (index === null) {
      sendJson(res, 503, JSON.stringify({ error: "Meridian UI not built" }));
      return true;
    }
    sendFile(res, index, "text/html; charset=utf-8", "no-cache");
    return true;
  };
}
