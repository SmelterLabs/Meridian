import type { IncomingMessage, Server } from "node:http";
import { request as httpRequest, type ClientRequest } from "node:http";
import type { Socket } from "node:net";
import { createHash } from "node:crypto";

import { authorizeApiOrigin, safeEqualString } from "./auth.js";
import { DEFAULT_ALLOWED_ORIGINS } from "./config.js";
import { isStrippedProxyHeader, resolveTermhostOrigin } from "./termhost-proxy.js";

/** Path the Bridge exposes for WebSocket passthrough to the daemon. */
export const TERMHOST_WS_PATH = "/termhost-ws";

export function isTermhostWsPath(pathname: string): boolean {
  return pathname === TERMHOST_WS_PATH;
}

export const DEFAULT_DAEMON_WS_PORT = 8850;
export const TERMHOST_WS_TIMEOUT_MS = 30_000;
/** RFC 6455 §1.3 handshake GUID. Browsers verify Sec-WebSocket-Accept; Node clients do not. */
export const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export function wsAcceptKey(clientKey: string): string {
  return createHash("sha1").update(clientKey + WS_MAGIC_GUID).digest("base64");
}

export interface TermhostWsOptions {
  /** Daemon token appended as `?token=` query param. */
  readonly token: string;
  /** Daemon WS origin (scheme + host, no path). */
  readonly daemonOrigin?: string;
  /** Origin presented to the daemon on the upstream upgrade (default: the HTTP daemon origin). */
  readonly originHeader?: string;
  /** Allowed browser origins on direct loopback (defaults to DEFAULT_ALLOWED_ORIGINS). */
  readonly allowedOrigins?: readonly string[];
  /** Optional served cockpit origin (e.g. Tailscale Serve mount). */
  readonly servedOrigin?: string | undefined;
  readonly timeoutMs?: number;
}

export interface TermhostWsHandler {
  (req: IncomingMessage, socket: Socket, head: Buffer): boolean;
  dispose(): void;
}

/**
 * Wire a `/termhost-ws` upgrade handler onto the Bridge's HTTP server.
 *
 * On upgrade:
 * 1. Validates the client carries a valid `?token=<bridge token>` query param
 *    (browsers cannot set headers on WebSocket). On mismatch responds HTTP/1.1
 *    401 and destroys the socket.
 * 2. Opens a TCP connection to the daemon WS listener (default 8850).
 * 3. Performs the WebSocket opening handshake with the daemon, setting the
 *    `Origin` header to the daemon origin (`resolveTermhostOrigin`, default
 *    `http://127.0.0.1:8750`) and appending `?token=<daemon token>` to the
 *    upstream URL.
 * 4. Sends the WebSocket accept frame to the client.
 * 5. Pipes bytes bidirectionally between client and daemon.
 *
 * Returns true if the upgrade was handled by this function, false otherwise.
 */
export function createTermhostWsHandler(
  server: Server,
  options: TermhostWsOptions,
): TermhostWsHandler {
  let disposed = false;
  const sockets = new Set<Socket>();
  const requests = new Set<ClientRequest>();
  const trackSocket = (socket: Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const timeoutMs = options.timeoutMs ?? TERMHOST_WS_TIMEOUT_MS;
  const daemonOrigin = options.daemonOrigin ?? resolveTermhostOrigin();
  const target = new URL(daemonOrigin);
  const daemonPort = target.port
    ? Number(target.port)
    : DEFAULT_DAEMON_WS_PORT;
  // The daemon's WS listener (8850) trusts BROWSER origins in the HTTP range
  // 8750-8759, not its own port — so the Origin we present is the HTTP daemon
  // origin, never derived from the WS target. Overridable for tests.
  const daemonOriginHeader = options.originHeader ?? resolveTermhostOrigin();

  const allowedOrigins = options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS;
  const servedOrigin = options.servedOrigin;

  function handleUpgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): boolean {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!isTermhostWsPath(url.pathname)) {
      return false;
    }
    if (disposed) {
      socket.destroy();
      return true;
    }

    // Validate client token via ?token= query param (browsers cannot set WS headers).
    const clientToken = url.searchParams.get("token");
    if (!clientToken || !safeEqualString(clientToken, options.token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return true;
    }

    // Apply the same channel and origin admission the HTTP routes enforce.
    if (
      !authorizeApiOrigin({
        peerAddress: req.socket.remoteAddress,
        host: req.headers.host,
        origin: req.headers.origin,
        headerNames: Object.keys(req.headers),
        allowedOrigins,
        servedOrigin,
      })
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return true;
    }

    // Validate client key
    const clientKey = req.headers["sec-websocket-key"];
    if (!clientKey) {
      socket.destroy();
      return true;
    }

    // Build the upstream request using the shared HTTP proxy strip list plus WS hop-by-hop headers.
    const hint = url.searchParams.get("scoped") === "1" ? "&scoped=1" : "";
    const upstreamUrl = new URL(`${TERMHOST_WS_PATH}?token=${encodeURIComponent(options.token)}${hint}`, daemonOrigin);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (
        isStrippedProxyHeader(name) ||
        lower === "upgrade" ||
        lower === "sec-websocket-key" ||
        lower === "sec-websocket-version" ||
        lower === "sec-websocket-protocol" ||
        lower === "sec-websocket-extensions"
      ) {
        continue;
      }
      if (typeof value === "string") {
        headers[name] = value;
      } else if (Array.isArray(value)) {
        headers[name] = value.join(", ");
      }
    }

    const upstreamReq = httpRequest({
      protocol: target.protocol,
      hostname: target.hostname,
      port: daemonPort,
      path: upstreamUrl.pathname + upstreamUrl.search,
      method: "GET",
      headers: {
        ...headers,
        Origin: daemonOriginHeader,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": clientKey,
        "sec-websocket-version": "13",
      },
    });

    requests.add(upstreamReq);
    trackSocket(socket);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        upstreamReq.destroy();
        socket.destroy();
      }
    }, timeoutMs);
    socket.once("close", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        requests.delete(upstreamReq);
        upstreamReq.destroy();
      }
    });

    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      requests.delete(upstreamReq);
      if (settled || disposed || socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      trackSocket(upstreamSocket);

      // Send the WebSocket accept frame to the client
      const acceptKey = wsAcceptKey(String(clientKey));

      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
          "\r\n",
      );

      // Flush any buffered data from the client
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      if (upstreamHead.length > 0) {
        socket.write(upstreamHead);
      }

      // Bidirectional pipe
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);

      // Cleanup on close
      socket.on("close", () => {
        upstreamSocket.destroy();
      });
      upstreamSocket.on("close", () => {
        socket.destroy();
      });
      socket.on("error", () => {
        upstreamSocket.destroy();
      });
      upstreamSocket.on("error", () => {
        socket.destroy();
      });
    });

    upstreamReq.on("response", (upstreamRes) => {
      requests.delete(upstreamReq);
      upstreamRes.resume();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (!disposed && !socket.destroyed) {
          const statusCode = upstreamRes.statusCode ?? 502;
          const statusMessage = upstreamRes.statusMessage || "Bad Gateway";
          socket.write(`HTTP/1.1 ${statusCode} ${statusMessage}\r\nConnection: close\r\n\r\n`);
        }
        socket.destroy();
      }
    });

    upstreamReq.on("error", () => {
      requests.delete(upstreamReq);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
      }
    });

    upstreamReq.end();

    return true;
  }

  server.on("upgrade", handleUpgrade);

  return Object.assign(handleUpgrade, {
    dispose(): void {
      disposed = true;
      // HTTP Server.closeAllConnections excludes upgraded sockets. End both
      // proxy sides and pending handshakes so an open UI cannot retain Bridge.
      for (const request of requests) request.destroy();
      for (const socket of sockets) socket.destroy();
      requests.clear();
      sockets.clear();
    },
  });
}
