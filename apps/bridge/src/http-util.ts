/**
 * Shared JSON response helper and bounded HTTP request-body reader used by
 * server.ts, termhost-proxy.ts, profiles-routes.ts, and account-api.ts.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
/** The smallest JSON body worth compressing. */
const MIN_COMPRESS_BYTES = 1024;

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : value ?? "";
}

/** The encoding to answer with, from the request's `Accept-Encoding`: brotli, then gzip, else none. */
export function acceptedEncoding(req: IncomingMessage): "br" | "gzip" | null {
  return encodingForHeader(req.headers["accept-encoding"]);
}

export function encodingForHeader(header: string | string[] | undefined): "br" | "gzip" | null {
  const offered = new Map<string, number>();
  for (const part of headerText(header).toLowerCase().split(",")) {
    const [name = "", ...params] = part.split(";").map((piece) => piece.trim());
    const q = params.find((param) => param.startsWith("q="));
    if (name) offered.set(name, q ? Number(q.slice(2)) : 1);
  }
  const takes = (name: string) => {
    const weight = offered.get(name) ?? offered.get("*") ?? 0;
    return Number.isFinite(weight) && weight > 0;
  };
  return takes("br") ? "br" : takes("gzip") ? "gzip" : null;
}

/** If-None-Match on a GET compares weakly, and * matches any current representation. */
export function matchesValidator(header: string | string[] | undefined, etag: string): boolean {
  const opaque = etag.replace(/^W\//, "");
  return headerText(header).split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || value.replace(/^W\//, "") === opaque;
  });
}

/**
 * A JSON answer to a GET that is asked again and again (a poll). The answer carries a validator made from its
 * exact body; a request that names the validator it already holds (`If-None-Match`) gets `304` and no body, and
 * a body that is sent is compressed when the client accepts it. `no-store` keeps the answer out of every cache:
 * the only copy is the one the caller holds, and only its own conditional request reuses it.
 */
export async function sendRevalidatedJson(
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown> | readonly unknown[],
): Promise<void> {
  if (res.headersSent || res.writableEnded) return;
  let payload: Buffer = Buffer.from(JSON.stringify(body), "utf8");
  // Weak: the same validator stands for the body under every encoding.
  const etag = `W/"${createHash("sha256").update(payload).digest("base64url")}"`;
  const headers: Record<string, string | number> = { ETag: etag, "Cache-Control": "no-store", Vary: "Accept-Encoding" };
  if (matchesValidator(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const encoding = payload.length >= MIN_COMPRESS_BYTES ? acceptedEncoding(req) : null;
  if (encoding) {
    payload = encoding === "br"
      ? await brotliAsync(payload, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: payload.length } })
      : await gzipAsync(payload, { level: 6 });
    if (res.headersSent || res.writableEnded) return;
    headers["Content-Encoding"] = encoding;
  }
  res.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length });
  res.end(payload);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown> | readonly unknown[],
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** How long a body may send nothing before the read is given up. The Runtime waits as long for the bodies it reads. */
export const BODY_TIMEOUT_MS = 60_000;
/** How long the 408 has to reach the client before the connection it left half-sent is closed. */
const STALLED_CLOSE_MS = 1_000;

/**
 * The whole body, or the status and words to refuse it with. `timeoutMs` counts from the last bytes that
 * came, so a large picture over a slow phone link is not cut off; Node's own `requestTimeout` (five minutes)
 * ends one that trickles.
 */
export function readBodyBuffer(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = BODY_TIMEOUT_MS,
): Promise<Buffer | { status: number; message: string }> {
  return new Promise((resolve) => {
    const contentLength = req.headers["content-length"];
    if (contentLength !== undefined) {
      const declared = Number.parseInt(
        Array.isArray(contentLength) ? (contentLength[0] ?? "") : contentLength,
        10,
      );
      if (Number.isFinite(declared) && declared > maxBytes) {
        if (typeof req.resume === "function") req.resume();
        resolve({
          status: 413,
          message: `Request body exceeds ${maxBytes} bytes.`,
        });
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => {
      fail(408, "Request body timed out.");
      setTimeout(() => {
        if (!req.complete && typeof req.destroy === "function") req.destroy();
      }, STALLED_CLOSE_MS).unref();
    }, timeoutMs);

    const fail = (status: number, message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      if (typeof req.removeListener === "function") {
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
      }
      // Keep the error handler during draining, including a peer abort.
      if (typeof req.resume === "function") req.resume();
      resolve({ status, message });
    };

    const onData = (chunk: Buffer | string) => {
      timer.refresh();
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        fail(413, `Request body exceeds ${maxBytes} bytes.`);
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", () => fail(400, "Request body aborted."));
    req.on("error", () => fail(400, "Failed to read request body."));
  });
}

export async function readBodyText(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
  const result = await readBodyBuffer(req, maxBytes);
  if (!Buffer.isBuffer(result)) {
    return { ok: false, status: result.status, message: result.message };
  }
  return { ok: true, text: result.toString("utf8") };
}
