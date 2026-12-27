import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliDecompress, gunzip } from "node:zlib";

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

/** The request headers the static handler reads. All optional: without them every answer is the whole file, uncompressed. */
export interface StaticUiRequestHeaders {
  "accept-encoding"?: string | string[] | undefined;
  "if-none-match"?: string | string[] | undefined;
  range?: string | string[] | undefined;
}

export type StaticUiHandler = (
  res: StaticUiResponse,
  pathname: string,
  requestHeaders?: StaticUiRequestHeaders,
) => Promise<boolean>;

/**
 * Where the UI build leaves its record, inside the UI directory (written by
 * `apps/ui/tools/precompress.mjs` after every file of the build is complete):
 * - `<sha256 of a file>.br` and `.gz`: that file compressed, named by the content it was made from;
 * - `manifest.json`: `{ "immutable": { "assets/<name>": "<sha256>" } }`, the files the build gave a
 *   content-hashed name, with the content each had when the build finished.
 * All of it is optional. Without it the handler sends each file whole under the day-long rule.
 */
export const STATIC_RECORD_DIR = ".meridian-static";

/** Text formats worth compressing; fonts and images already are. */
const COMPRESSIBLE_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg"]);

/**
 * The only request paths that can be kept for a year: directly under `/assets/`, with the build
 * tool's eight-character content hash before the extension. The name alone is never enough
 * (`icon-material.png` has the same shape), so the build's manifest must also list this exact path
 * with this exact content.
 */
const HASHED_ASSET_PATH = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const DAY_CACHE_CONTROL = "public, max-age=86400";

/** How many checked compressed copies one handler holds in memory. A build has about six. */
const VERIFIED_COPY_LIMIT = 32;

const brotliDecompressAsync = promisify(brotliDecompress);
const gunzipAsync = promisify(gunzip);

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : value ?? "";
}

/** The best encoding the client accepts that a copy can exist for; `q=0` is a refusal. */
export function acceptedEncoding(header: string | string[] | undefined): "br" | "gzip" | null {
  const offered = new Map<string, number>();
  for (const part of headerText(header).toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((piece) => piece.trim());
    if (!name) continue;
    let quality = 1;
    for (const param of params) {
      const match = /^q=([0-9.]+)$/.exec(param);
      if (match) quality = Number(match[1]);
    }
    offered.set(name, quality);
  }
  for (const encoding of ["br", "gzip"] as const) {
    if ((offered.get(encoding) ?? 0) > 0) return encoding;
  }
  return null;
}

/** True when `If-None-Match` names this validator. The comparison is the weak one, as that header requires. */
function matchesValidator(header: string | string[] | undefined, etag: string): boolean {
  const opaque = etag.replace(/^W\//, "");
  return headerText(header)
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === opaque);
}

function sendJson(
  res: StaticUiResponse,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    ...extraHeaders,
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

/** One static file as read from disk, and how it is to be answered. */
interface StaticFile {
  buffer: Buffer;
  /** sha256 of `buffer`: the validator, and the name its compressed copies are stored under. */
  sha: string;
  ext: string;
  mime: string;
  cacheControl: string;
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
 * - a real file is served with its MIME type; everything else is index.html,
 *   except a missing file under `/assets/`, which is a 404 that is never
 *   stored: a script or stylesheet answered with the page is broken either
 *   way, and beside a year-long cache rule the wrong answer must not be kept;
 * - `..`, backslash, and absolute paths are 404.
 *
 * How a file is answered (the reasons are in TECHNICAL-GUIDE.md, Browser behavior, "Static files"):
 * - every answer carries an `ETag` made from the file's content, and a request
 *   whose `If-None-Match` names it gets a 304 with the same headers and no body;
 * - text is sent as the build's brotli or gzip copy when the client accepts one
 *   and the copy decompresses to exactly the bytes on disk; otherwise the file
 *   itself is sent, as before;
 * - a file is `immutable` only when its path is a hashed asset name and the
 *   build's manifest lists that path with the content being sent; otherwise it
 *   keeps the day-long rule.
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

  const recordDir = join(root, STATIC_RECORD_DIR);
  const verifiedCopies = new Map<string, Buffer>();
  // Keep at most one script and one stylesheet per handler. Compare all the bytes
  // on every read: an update can preserve both the length and the timestamp.
  const lastBundles = new Map<string, { buffer: Buffer; sha: string }>();
  const bundleHash = (buffer: Buffer, ext: string): string => {
    if ((ext !== ".js" && ext !== ".css") || buffer.length > 4 * 1024 * 1024) return sha256Hex(buffer);
    const last = lastBundles.get(ext);
    if (last?.buffer.equals(buffer)) return last.sha;
    const sha = sha256Hex(buffer);
    lastBundles.set(ext, { buffer, sha });
    return sha;
  };

  /**
   * The build's compressed copy of this content, or null to send the file itself. A copy is named
   * by the sha256 of its source, so a copy left by another build can only be found by a file with
   * that build's content. It is still decompressed and compared once before its first use, so a
   * damaged, mislabelled or half-written copy is never sent.
   */
  const compressedCopy = async (file: StaticFile, encoding: "br" | "gzip"): Promise<Buffer | null> => {
    const name = `${file.sha}.${encoding === "br" ? "br" : "gz"}`;
    const held = verifiedCopies.get(name);
    if (held) return held;
    try {
      const copy = await readFile(join(recordDir, name));
      if (copy.length >= file.buffer.length) return null;
      const limit = { maxOutputLength: file.buffer.length };
      const plain = encoding === "br" ? await brotliDecompressAsync(copy, limit) : await gunzipAsync(copy, limit);
      if (!plain.equals(file.buffer)) return null;
      if (verifiedCopies.size >= VERIFIED_COPY_LIMIT) {
        verifiedCopies.delete(verifiedCopies.keys().next().value as string);
      }
      verifiedCopies.set(name, copy);
      return copy;
    } catch {
      return null;
    }
  };

  /** Only the finished build records which bytes belong to a hashed path. */
  const recordedHash = async (decodedPath: string): Promise<string | undefined> => {
    try {
      const record = JSON.parse(await readFile(join(recordDir, "manifest.json"), "utf8")) as {
        immutable?: Record<string, unknown>;
      } | null;
      const listed = record?.immutable;
      const key = decodedPath.slice(1);
      const value = listed && Object.hasOwn(listed, key) ? listed[key] : undefined;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const sendFile = async (
    res: StaticUiResponse,
    file: StaticFile,
    requestHeaders: StaticUiRequestHeaders | undefined,
  ): Promise<void> => {
    const compressible = COMPRESSIBLE_EXTENSIONS.has(file.ext);
    const etag = `W/"${file.sha.slice(0, 32)}"`;
    const headers: Record<string, string> = {
      "Content-Type": file.mime,
      "Cache-Control": file.cacheControl,
      ETag: etag,
      // Named whether or not a copy exists, so a cache between the Bridge and a browser never
      // hands a compressed answer to a client that did not ask for one.
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(file.mime.startsWith("text/html") ? NO_FRAMING_HEADERS : {}),
    };
    if (matchesValidator(requestHeaders?.["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    // A request for part of a file is answered with the whole file, uncompressed, as it always was.
    const encoding =
      compressible && requestHeaders?.range === undefined
        ? acceptedEncoding(requestHeaders?.["accept-encoding"])
        : null;
    const copy = encoding ? await compressedCopy(file, encoding) : null;
    const body = copy ?? file.buffer;
    if (copy && encoding) headers["Content-Encoding"] = encoding;
    headers["Content-Length"] = String(body.length);
    res.writeHead(200, headers);
    res.end(body);
  };

  return async function handleStaticUi(
    res: StaticUiResponse,
    pathname: string,
    requestHeaders?: StaticUiRequestHeaders,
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
          // Read the current manifest alongside the asset so an update can revoke
          // immutable caching without adding a second disk wait to the request.
          const [buffer, listedHash] = await Promise.all([
            readFile(candidate),
            HASHED_ASSET_PATH.test(decoded) ? recordedHash(decoded) : undefined,
          ]);
          const ext = extname(candidate).toLowerCase();
          const sha = listedHash ? bundleHash(buffer, ext) : sha256Hex(buffer);
          const mime = MIME_BY_EXTENSION[ext] ?? FALLBACK_MIME;
          // The manifest names the icons; a day-long cache on it kept an
          // installed app on the old icon. The service worker
          // is revalidated every time so a new one is never held back.
          const cacheControl =
            ext === ".html" || ext === ".json" || basename(candidate).toLowerCase() === SERVICE_WORKER_FILE
              ? "no-cache"
              : listedHash === sha
                ? IMMUTABLE_CACHE_CONTROL
                : DAY_CACHE_CONTROL;
          await sendFile(res, { buffer, sha, ext, mime, cacheControl }, requestHeaders);
          return true;
        }
      } catch {
        // Not a file — fall through to the SPA shell.
      }
    }

    if (/^\/+assets\//i.test(decoded)) {
      sendJson(res, 404, JSON.stringify({ error: "Not found" }), { "Cache-Control": "no-store" });
      return true;
    }

    const index = await readIndex();
    if (index === null) {
      sendJson(res, 503, JSON.stringify({ error: "Meridian UI not built" }));
      return true;
    }
    await sendFile(
      res,
      { buffer: index, sha: sha256Hex(index), ext: ".html", mime: "text/html; charset=utf-8", cacheControl: "no-cache" },
      requestHeaders,
    );
    return true;
  };
}
