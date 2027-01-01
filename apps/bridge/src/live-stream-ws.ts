import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable, Writable } from "node:stream";

import { LIVE_STREAM_WS_PATH } from "./routes-table.js";
import { wsAcceptKey } from "./termhost-ws.js";
import { closeEndedSession, wsCloseFrame, type WsAccess } from "./ws-access.js";

export { LIVE_STREAM_WS_PATH };

/**
 * The only routes that may be asked for through {@link LIVE_STREAM_WS_PATH}: the two never-ending NDJSON
 * streams. Everything else stays on ordinary requests.
 */
export const LIVE_STREAM_ROUTES: readonly string[] = ["/project-chat/stream", "/project-chat/review/stream"];

/** How long a page has to answer the Bridge's close before the connection is cut. */
const CLOSE_GRACE_MS = 5_000;
/** The page only ever sends a close frame; anything larger than this is not the cockpit. */
const MAX_INBOUND_FRAME_BYTES = 4096;

const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** One unmasked, unfragmented server-to-client frame (RFC 6455 section 5.2). */
export function wsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let head: Buffer;
  if (length < 126) {
    head = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/**
 * Stands where the HTTP response stands for a stream handler, and writes to a WebSocket instead.
 *
 * The stream handlers are written against `ServerResponse`; they are called with this unchanged, so the
 * snapshot, the events, their order, the keep-alives, the per-chat cap and the rule that drops a reader who
 * has fallen too far behind are the same code on both carriers. What the handler uses is kept true to HTTP:
 *
 * - `writableLength` is what has been written and not yet taken by the network, so a slow reader is seen
 *   exactly as it is on HTTP (`publish` and `keepStreamAlive` read it).
 * - `close` fires when the page goes away, `destroy()` cuts the connection, `end()` finishes it.
 *
 * On the wire: one text frame carrying the status (`{"status":200}`, or the status and JSON body of a
 * refusal), then each chunk of the stream as one binary frame, in the order written.
 */
export class LiveStreamResponse extends Writable {
  statusCode = 200;
  headersSent = false;
  private readonly refusal: Buffer[] = [];
  /** The handler ended the response: what it wrote is left to reach the page. */
  private finished = false;

  constructor(readonly socket: Socket) {
    super({ decodeStrings: true });
    // A write that loses a race with the page going away must not become an unhandled stream error.
    this.on("error", () => {});
    socket.once("close", () => this.destroy());
  }

  setHeader(): this { return this; }
  getHeader(): undefined { return undefined; }
  removeHeader(): void {}
  flushHeaders(): void {}

  writeHead(status: number): this {
    if (this.headersSent) return this;
    this.statusCode = status;
    this.headersSent = true;
    // A refusal is sent whole, with its body, when the handler ends the response.
    if (status === 200 && !this.socket.destroyed) {
      this.socket.write(wsFrame(OP_TEXT, Buffer.from('{"status":200}')));
    }
    return this;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (!this.headersSent) this.writeHead(this.statusCode);
    if (this.statusCode !== 200) {
      this.refusal.push(chunk);
      done();
      return;
    }
    if (this.socket.destroyed) {
      done();
      return;
    }
    // `done` runs when the network has taken the frame: until then the chunk counts in `writableLength`.
    this.socket.write(wsFrame(OP_BINARY, chunk), () => done());
  }

  override _final(done: (error?: Error | null) => void): void {
    if (!this.headersSent) this.writeHead(this.statusCode);
    if (!this.socket.destroyed) {
      if (this.statusCode !== 200) {
        const head = JSON.stringify({ status: this.statusCode, body: Buffer.concat(this.refusal).toString("utf8") });
        this.socket.write(wsFrame(OP_TEXT, Buffer.from(head)));
      }
      // 1000: a normal end, as when an HTTP stream's response finishes. The connection closes once the
      // page has everything; one that never answers is cut.
      this.finished = true;
      const socket = this.socket;
      const cut = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
      cut.unref?.();
      socket.once("close", () => clearTimeout(cut));
      socket.end(wsCloseFrame(1000));
    }
    done();
  }

  /** The browser's session has ended: the handler sees its reader go, and the page is told why. */
  endForSession(): void {
    this.finished = true;
    closeEndedSession(this.socket);
    this.destroy();
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    // Cut at once, unless the response was ended in order and is still on its way out.
    if (!this.finished || error) this.socket.destroy();
    done(error);
  }
}

export interface LiveStreamWsOptions {
  /** Who may connect, and whose each connection is. */
  readonly access: WsAccess;
  /** The daemon token: what an admitted socket's request carries on its way through the Bridge's own router. */
  readonly token: string;
  /** The Bridge's own request router. The stream is served by the same code as a plain GET of the route. */
  readonly serve: (req: IncomingMessage, res: ServerResponse) => void;
}

export interface LiveStreamWsHandler {
  (req: IncomingMessage, socket: Socket, head: Buffer): boolean;
  /** Ends every open stream socket: `Server.closeAllConnections` does not reach upgraded sockets. */
  dispose(): void;
}

/**
 * Wires `/live-ws?ticket=<one-time ticket>&path=<stream route and query>` onto the Bridge's HTTP server.
 *
 * Why: a browser allows six HTTP/1.1 connections per host for the whole profile, and every live stream
 * held one for as long as its conversation was on screen. Three windows could hold all six, and then no
 * other request was answered. A WebSocket is not counted against the six.
 *
 * Admission is the rule `/termhost-ws` uses (`WsAccess.admit`): the ticket (401), then the origin check
 * (403). Only the routes in {@link LIVE_STREAM_ROUTES} may be named (400). `?probe=1` in place of a path is
 * admitted by the same rule and answered with a 204 and a close: a page uses it to learn that a WebSocket
 * reaches the Bridge again, without opening a stream. The request is then handed to
 * the Bridge's router as a GET of that route carrying the page's own Host and Origin, so the route's usual
 * checks run again and nothing refused over HTTP is admitted here. The ticket is used up by then and the page's
 * cookie may belong to another session by now, so the request carries the daemon token in their place.
 *
 * When the browser's session ends, its sockets are closed with code 4401.
 *
 * Returns true when the upgrade was for this path.
 */
export function createLiveStreamWsHandler(server: Server, options: LiveStreamWsOptions): LiveStreamWsHandler {
  let disposed = false;
  const sockets = new Set<Socket>();

  function refuse(socket: Socket, statusLine: string): true {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
    return true;
  }

  function handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): boolean {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== LIVE_STREAM_WS_PATH) return false;
    if (disposed) {
      socket.destroy();
      return true;
    }

    const admission = options.access.admit(req, url);
    if ("refusal" in admission) return refuse(socket, admission.refusal);

    // Only the path and query are taken from what the page named; a scheme or host in it is dropped.
    let target: URL;
    try {
      target = new URL(url.searchParams.get("path") ?? "", "http://127.0.0.1");
    } catch {
      return refuse(socket, "400 Bad Request");
    }
    const clientKey = req.headers["sec-websocket-key"];
    // A page asking only whether a WebSocket reaches the Bridge at all names no route and is served none.
    const probe = url.searchParams.get("probe") === "1" && !url.searchParams.has("path");
    if ((!probe && !LIVE_STREAM_ROUTES.includes(target.pathname)) || typeof clientKey !== "string" ||
        (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
      return refuse(socket, "400 Bad Request");
    }

    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${wsAcceptKey(clientKey)}\r\n` +
        "\r\n",
    );

    const res = new LiveStreamResponse(socket);
    options.access.hold(admission.owner, socket, () => res.endForSession());
    listenForClose(socket, head, res);
    if (probe) {
      // Answered and ended: `{"status":204,"body":""}`, then a close.
      res.writeHead(204);
      res.end();
      return true;
    }

    // The route sees what a plain GET from the same page would have carried.
    const inner = Readable.from([]) as Readable & {
      method?: string; url?: string; headers?: IncomingHttpHeaders; socket?: Socket;
    };
    inner.method = "GET";
    inner.url = `${target.pathname}${target.search}`;
    inner.headers = { ...req.headers, authorization: `Bearer ${options.token}`, accept: "application/x-ndjson" };
    inner.socket = req.socket;
    options.serve(inner as unknown as IncomingMessage, res as unknown as ServerResponse);
    return true;
  }

  server.on("upgrade", handleUpgrade);

  return Object.assign(handleUpgrade, {
    dispose(): void {
      disposed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  });
}

/**
 * Reads what the page sends. The cockpit sends nothing but a close frame, which ends the stream as closing
 * the HTTP response did; a ping is answered; anything else is skipped, and an oversized or unmasked frame
 * ends the connection.
 */
function listenForClose(socket: Socket, head: Buffer, res: LiveStreamResponse): void {
  let pending: Buffer = Buffer.alloc(0);
  const onData = (data: Buffer): void => {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    while (pending.length >= 2) {
      const opcode = pending[0]! & 0x0f;
      const masked = (pending[1]! & 0x80) !== 0;
      let length = pending[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      }
      if (!masked || length === 127 || length > MAX_INBOUND_FRAME_BYTES) {
        res.destroy();
        return;
      }
      const end = offset + 4 + length;
      if (pending.length < end) return;
      if (socket.destroyed) return;
      if (opcode === OP_CLOSE) {
        // After our own close this is the acknowledgment. No more frames can be written.
        if (socket.writableEnded) socket.destroy();
        else socket.write(wsFrame(OP_CLOSE, Buffer.alloc(0)));
        res.destroy();
        return;
      }
      if (opcode === OP_PING && !socket.writableEnded) {
        const mask = pending.subarray(offset, offset + 4);
        const payload = Buffer.from(pending.subarray(offset + 4, end));
        for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
        socket.write(wsFrame(OP_PONG, payload));
      }
      pending = pending.subarray(end);
    }
  };
  socket.on("data", onData);
  if (head.length > 0) onData(head);
}
