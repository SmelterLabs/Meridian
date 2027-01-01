import { request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { authorizeBearer } from "./auth.js";
import { readBodyBuffer, sendJson } from "./http-util.js";
import {
  isTermhostProxyDenied,
  isTermhostProxyPath,
  TERMHOST_PROXY_DENIED_PATHS,
  TERMHOST_PROXY_PREFIXES,
} from "./routes-table.js";

export {
  isTermhostProxyDenied,
  isTermhostProxyPath,
  TERMHOST_PROXY_DENIED_PATHS,
  TERMHOST_PROXY_PREFIXES,
};

export const DEFAULT_TERMHOST_ORIGIN = "http://127.0.0.1:8750";
export const TERMHOST_ORIGIN_ENV = "MERIDIAN_TERMHOST_ORIGIN";
export const TERMHOST_PROXY_TIMEOUT_MS = 10_000;
/**
 * The native folder dialog holds `POST /dialog/pick-folder` open while a person
 * browses. Ten minutes, fixed in the proxy — not a config knob. Every other
 * path keeps `TERMHOST_PROXY_TIMEOUT_MS`.
 */
export const TERMHOST_PICK_FOLDER_PATH = "/dialog/pick-folder";
export const TERMHOST_PICK_FOLDER_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * `POST /projects/delete` with files removes each linked worktree and the
 * checkout synchronously; a project with several worktrees takes well over a minute on
 * Windows. A short budget reported a 504 while the delete completed anyway.
 */
export const TERMHOST_PROJECT_DELETE_PATH = "/projects/delete";
export const TERMHOST_PROJECT_DELETE_TIMEOUT_MS = 10 * 60 * 1000;
export const TERMHOST_CLIENT_HEADER_VALUE = "cockpit";

/** The largest body the proxy reads before forwarding: the Runtime's own limit (`ROUTE_MAX_BODY_BYTES`), which would refuse more. */
export const TERMHOST_PROXY_MAX_BODY_BYTES = 1024 * 1024;

/** Termhost origin: MERIDIAN_TERMHOST_ORIGIN override, else 127.0.0.1:8750. */
export function resolveTermhostOrigin(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[TERMHOST_ORIGIN_ENV]?.trim();
  return override || DEFAULT_TERMHOST_ORIGIN;
}

export interface TermhostProxyOptions {
  readonly origin: string;
  /** The runtime token the Bridge already loaded (Bearer-injected upstream). */
  readonly token: string;
  /** Who may use the proxy. Default: whoever presents `token`. The Bridge passes the rule its own routes use. */
  readonly authorize?: (req: IncomingMessage) => boolean;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export type TermhostProxyHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  pathWithSearch: string,
  /** A body the caller already consumed and (possibly) rewrote; forwarded verbatim in place of `req`'s stream. */
  bodyOverride?: Buffer,
) => Promise<void>;

const STRIPPED_PROXY_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "content-length",
  "authorization",
  "origin",
  "cookie",
  "tailscale-funnel-request",
]);

/** True when a client header must never be forwarded upstream to the runtime. */
export function isStrippedProxyHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return STRIPPED_PROXY_HEADERS.has(lower) || lower.startsWith("tailscale-user-");
}

/**
 * Server-side reverse proxy for the termhost-owned prefixes.
 *
 * - Requires the Bridge's own request auth (a browser session or the daemon
 *   token), so an unauthenticated browser cannot reach the runtime.
 * - Injects `Authorization: Bearer <daemon token>`, `Origin: <configured termhost origin>`,
 *   and `X-Meridian-Client: cockpit`; strips the browser's Cookie.
 * - Forwards method, query, body, and Content-Type; returns the upstream
 *   status, body, and Content-Type unchanged. Never follows redirects.
 * - Total request budget timeoutMs (default 10 s) → 504 JSON.
 *   `/dialog/pick-folder` waits up to 10 minutes instead, so the native folder
 *   dialog is not cut off. No other path gets that budget.
 */
export function createTermhostProxy(
  options: TermhostProxyOptions,
): TermhostProxyHandler {
  const timeoutMs = options.timeoutMs ?? TERMHOST_PROXY_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? TERMHOST_PROXY_MAX_BODY_BYTES;
  const authorize = options.authorize ?? ((req: IncomingMessage) => authorizeBearer(req.headers.authorization, options.token));
  const target = new URL(options.origin);
  const targetPort = target.port
    ? Number(target.port)
    : target.protocol === "https:"
      ? 443
      : 80;

  return async function proxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathWithSearch: string,
    bodyOverride?: Buffer,
  ): Promise<void> {
    if (!authorize(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    // Defense in depth: deny paths the Bridge now serves natively.
    const pathOnly = pathWithSearch.split("?")[0] ?? pathWithSearch;
    if (isTermhostProxyDenied(pathOnly)) {
      sendJson(res, 404, { error: "route is served by the Bridge" });
      return;
    }

    const body = bodyOverride ?? (await readBodyBuffer(req, maxBodyBytes));
    if (!Buffer.isBuffer(body)) {
      sendJson(res, body.status, { error: body.message });
      return;
    }

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (isStrippedProxyHeader(name)) {
        continue;
      }
      if (typeof value === "string") {
        headers[name] = value;
      } else if (Array.isArray(value)) {
        headers[name] = value.join(", ");
      }
    }
    headers["authorization"] = `Bearer ${options.token}`;
    headers["content-length"] = String(body.length);
    headers["x-meridian-client"] = TERMHOST_CLIENT_HEADER_VALUE;
    headers["origin"] = options.origin;

    const method = (req.method ?? "GET").toUpperCase();
    const requestTimeoutMs =
      pathOnly === TERMHOST_PICK_FOLDER_PATH
        ? TERMHOST_PICK_FOLDER_TIMEOUT_MS
        : pathOnly === TERMHOST_PROJECT_DELETE_PATH
          ? TERMHOST_PROJECT_DELETE_TIMEOUT_MS
          : timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

    try {
      const upstreamResponse = await new Promise<{
        statusCode: number;
        headers: IncomingMessage["headers"];
        body: Buffer;
      }>((resolvePromise, rejectPromise) => {
        const upstream = httpRequest(
          {
            protocol: target.protocol,
            hostname: target.hostname,
            port: targetPort,
            path: pathWithSearch,
            method,
            headers,
            signal: controller.signal,
          },
          (upstreamRes) => {
            const chunks: Buffer[] = [];
            upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
            upstreamRes.on("end", () => {
              resolvePromise({
                statusCode: upstreamRes.statusCode ?? 502,
                headers: upstreamRes.headers,
                body: Buffer.concat(chunks),
              });
            });
            upstreamRes.on("error", (error: Error) =>
              rejectPromise(error),
            );
          },
        );
        upstream.on("error", (error: Error) => {
          const code = (error as NodeJS.ErrnoException).code;
          rejectPromise(
            controller.signal.aborted
              ? new Error("abort")
              : code === "ECONNREFUSED"
                ? new Error("econnrefused")
                : error,
          );
        });
        upstream.end(body);
      });

      const headersOut: Record<string, string | number> = {};
      const contentType = upstreamResponse.headers["content-type"];
      if (typeof contentType === "string") {
        headersOut["Content-Type"] = contentType;
      }
      headersOut["Content-Length"] = upstreamResponse.body.length;
      res.writeHead(upstreamResponse.statusCode, headersOut);
      res.end(upstreamResponse.body);
    } catch (error) {
      const aborted =
        controller.signal.aborted ||
        (error instanceof Error && error.message === "abort");
      if (!res.headersSent && !res.writableEnded) {
        if (aborted) {
          sendJson(res, 504, { error: "Upstream timed out." });
        } else {
          sendJson(res, 502, { error: "Upstream unavailable." });
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      clearTimeout(timer);
    }
  };
}
