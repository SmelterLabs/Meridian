/**
 * Shared JSON response helper and bounded HTTP request-body reader used by
 * server.ts, termhost-proxy.ts, profiles-routes.ts, and account-api.ts.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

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

export function readBodyBuffer(
  req: IncomingMessage,
  maxBytes: number,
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

    const fail = (status: number, message: string): void => {
      if (settled) return;
      settled = true;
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
