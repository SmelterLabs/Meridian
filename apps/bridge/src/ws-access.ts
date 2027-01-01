/**
 * Who may open a WebSocket, and what ends when a browser's session does.
 *
 * A browser cannot set headers on a WebSocket, so what admits it stands in the address, where proxies and logs may
 * keep it. It is therefore a ticket: asked for over an ordinary request (`POST /ws-ticket`), good for one socket
 * and for 30 seconds. It also says whose socket it is, so the socket can be closed with its session.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { authorizeApiOrigin } from "./auth.js";
import { DEFAULT_ALLOWED_ORIGINS } from "./config.js";

export const WS_TICKET_TTL_MS = 30_000;
/** How many unused tickets are kept. A page uses one within moments, so the oldest is the one nobody will miss. */
export const WS_TICKET_CAPACITY = 512;
/** The owner of what was opened with the daemon token: no browser session, so nothing to revoke. */
export const DAEMON_OWNER = "daemon";
/** The close code of a socket whose session has ended. 4000 to 4999 are an application's own; 4401 after HTTP's 401. */
export const WS_SESSION_ENDED = 4401;
/** How long a close frame has to reach a page whose session has ended. */
const ENDED_GRACE_MS = 1_000;

/** An unmasked close frame (RFC 6455 section 5.5.1). */
export function wsCloseFrame(code: number): Buffer {
  return Buffer.from([0x88, 0x02, code >> 8, code & 0xff]);
}

/** Closes an upgraded socket because its session has ended. Nothing more may be written to it. */
export function closeEndedSession(socket: Socket): void {
  if (socket.destroyed || socket.writableEnded) {
    socket.destroy();
    return;
  }
  const cut = setTimeout(() => socket.destroy(), ENDED_GRACE_MS);
  cut.unref();
  socket.once("close", () => clearTimeout(cut));
  socket.end(wsCloseFrame(WS_SESSION_ENDED));
}

export interface WsAccessOptions {
  /** Allowed browser origins on direct loopback. */
  readonly allowedOrigins?: readonly string[];
  /** Optional served cockpit origin (e.g. Tailscale Serve mount). */
  readonly servedOrigin?: string | undefined;
  /** Milliseconds from any fixed point. The default does not move when the computer's clock is set. */
  readonly now?: () => number;
}

interface Ticket {
  readonly owner: string;
  readonly expiresAt: number;
}

const keyOf = (ticket: string): string => createHash("sha256").update(ticket).digest("hex");

export class WsAccess {
  /** By a hash of the ticket, the oldest first: all live equally long, so that is also the order they expire in. */
  private readonly tickets = new Map<string, Ticket>();
  private readonly open = new Map<string, Set<() => void>>();
  private readonly now: () => number;

  constructor(private readonly options: WsAccessOptions = {}) {
    this.now = options.now ?? (() => performance.now());
  }

  /** A ticket for one socket of `owner`: a browser session's id, or `DAEMON_OWNER`. */
  mint(owner: string): string {
    const at = this.now();
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt > at && this.tickets.size < WS_TICKET_CAPACITY) break;
      this.tickets.delete(key);
    }
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(keyOf(ticket), { owner, expiresAt: at + WS_TICKET_TTL_MS });
    return ticket;
  }

  /** Whose ticket this is. It is used up by the asking, whatever becomes of the socket. */
  private take(given: string | null): string | null {
    if (!given) return null;
    const key = keyOf(given);
    const ticket = this.tickets.get(key);
    this.tickets.delete(key);
    return ticket && ticket.expiresAt > this.now() ? ticket.owner : null;
  }

  /** The rule of both WebSockets: the ticket (401), then the origin admission every HTTP route has (403). */
  admit(req: IncomingMessage, url: URL): { readonly owner: string } | { readonly refusal: "401 Unauthorized" | "403 Forbidden" } {
    const owner = this.take(url.searchParams.get("ticket"));
    if (owner === null) return { refusal: "401 Unauthorized" };
    const admitted = authorizeApiOrigin({
      peerAddress: req.socket.remoteAddress,
      host: req.headers.host,
      origin: req.headers.origin,
      headerNames: Object.keys(req.headers),
      allowedOrigins: this.options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS,
      servedOrigin: this.options.servedOrigin,
    });
    return admitted ? { owner } : { refusal: "403 Forbidden" };
  }

  /** Has `end` called if the owner's session ends while `connection` is open. */
  hold(owner: string, connection: { once(event: "close", listener: () => void): unknown }, end: () => void): void {
    const held = this.open.get(owner) ?? new Set();
    this.open.set(owner, held);
    held.add(end);
    connection.once("close", () => {
      held.delete(end);
      if (held.size === 0 && this.open.get(owner) === held) this.open.delete(owner);
    });
  }

  /** A browser's session has ended: its unused tickets are void and everything it has open is closed. */
  endSession(sessionId: string): void {
    for (const [key, ticket] of this.tickets) if (ticket.owner === sessionId) this.tickets.delete(key);
    const held = this.open.get(sessionId);
    this.open.delete(sessionId);
    for (const end of held ?? []) end();
  }
}
