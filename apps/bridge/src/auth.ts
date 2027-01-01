import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/**
 * Load the daemon bearer token from disk.
 * Never log or return this value in HTTP responses.
 */
export async function loadDaemonToken(tokenFile: string): Promise<string> {
  const raw = await readFile(tokenFile, "utf8");
  const token = raw.trim();
  if (!token) {
    throw new Error("Daemon token file is empty.");
  }
  return token;
}

/** Constant-time compare of two UTF-8 strings of possibly unequal length. */
export function safeEqualString(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    // Still do a compare against itself to keep runtime roughly flat.
    timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

/**
 * Validate `Authorization: Bearer <token>`.
 * Returns false for missing/malformed/wrong tokens. Never includes the token in errors.
 */
export function authorizeBearer(
  authorizationHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!authorizationHeader) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorizationHeader);
  if (!match) return false;
  const presented = match[1] ?? "";
  return safeEqualString(presented, expectedToken);
}

/** The request signals origin admission reads. Forwarding headers are never among them. */
export interface RequestOriginInput {
  readonly peerAddress: string | undefined;
  readonly host: string | undefined;
  readonly origin: string | undefined;
  readonly headerNames: readonly string[];
  readonly allowedOrigins: readonly string[];
  /**
   * Optional served cockpit origin (`config.servedOrigin`, e.g. a Tailscale
   * Serve mount). Tailscale Serve dials the loopback Bridge and keeps the
   * browser's Host, so a request is on the served path when the peer is
   * loopback and Host names exactly this origin's host and port. Only a local
   * forward can ever present it; a non-loopback peer never can.
   */
  readonly servedOrigin?: string | undefined;
}

export interface TokenBootstrapGateInput extends RequestOriginInput {
  readonly secFetchSite?: string | undefined;
}

/** Which trusted front door a request came through. */
type RequestChannel = "loopback" | "served";

/** A bare Host header value: a DNS name or bracketed IPv6 literal, optional port. */
const HOST_HEADER = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/** True when a Host header names exactly the origin's host and port (default port implied). */
function hostMatchesOrigin(host: string | undefined, origin: string): boolean {
  if (!host) return false;
  const trimmed = host.trim();
  if (!HOST_HEADER.test(trimmed)) return false;
  try {
    const expected = new URL(origin);
    return new URL(`${expected.protocol}//${trimmed}`).host === expected.host;
  } catch {
    return false;
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase();
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (normalized.startsWith("::ffff:")) {
    return isLoopbackAddress(normalized.slice("::ffff:".length));
  }
  if (isIP(normalized) !== 4) return false;
  return normalized.split(".", 1)[0] === "127";
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const match = /^(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i.exec(
    host.trim(),
  );
  if (!match) return false;
  const port = match[1];
  return port === undefined || Number(port) <= 65_535;
}

function hasHeader(names: readonly string[], predicate: (lower: string) => boolean): boolean {
  return names.some((name) => predicate(name.toLowerCase()));
}

/**
 * Classify the front door: the configured served origin (loopback peer + exact
 * Host), else the direct loopback cockpit (loopback Host), else none. A
 * Tailscale Funnel request is public internet and is never admitted.
 */
function requestChannel(input: RequestOriginInput): RequestChannel | null {
  if (hasHeader(input.headerNames, (name) => name === "tailscale-funnel-request")) {
    return null;
  }
  if (
    input.servedOrigin &&
    isLoopbackAddress(input.peerAddress) &&
    hostMatchesOrigin(input.host, input.servedOrigin)
  ) {
    return "served";
  }
  return isLoopbackHost(input.host) ? "loopback" : null;
}

/** Request headers a proxy or a forwarding hop adds. Any of them means the request came from elsewhere. */
const FORWARDING_HEADER = /^(?:forwarded|x-forwarded-.+|x-real-ip|via|tailscale-.+)$/;

/**
 * True only for a request from a browser on the computer the Bridge runs on:
 * a loopback peer, a loopback `Host` (the direct cockpit, never the served
 * origin a proxy presents) and no header a proxy adds. A browser on another
 * device reaches the Bridge only through such a proxy, so it is never one.
 * Used for what must not be settable from another device: which programs the
 * Bridge runs.
 */
export function isThisComputerRequest(input: Pick<RequestOriginInput, "peerAddress" | "host" | "headerNames">): boolean {
  return isLoopbackAddress(input.peerAddress) &&
    isLoopbackHost(input.host) &&
    !hasHeader(input.headerNames, (name) => FORWARDING_HEADER.test(name));
}

/** `isThisComputerRequest` for a request as Node hands it over. */
export function fromThisComputer(req: IncomingMessage): boolean {
  return isThisComputerRequest({
    peerAddress: req.socket.remoteAddress, host: req.headers.host, headerNames: Object.keys(req.headers),
  });
}

/**
 * Origin admission for bearer-authenticated Bridge routes. The bearer stays
 * required; this only decides which browser origins may present it. A
 * same-origin GET carries no Origin and is admitted on either channel.
 */
export function authorizeApiOrigin(input: RequestOriginInput): boolean {
  const channel = requestChannel(input);
  if (channel === "served") {
    return input.origin === undefined || input.origin === input.servedOrigin;
  }
  if (channel === "loopback") {
    return input.origin === undefined || input.allowedOrigins.includes(input.origin);
  }
  return false;
}

/** The signed-in browsers, as request admission needs them (`BrowserSessionStore`). */
export interface SessionLookup {
  /** The session a `Cookie` header proves, or null. */
  find(cookieHeader: string | undefined): string | null;
  seen(id: string): void;
}

export interface RequestAuthInput extends TokenBootstrapGateInput {
  readonly authorization: string | undefined;
  readonly cookie: string | undefined;
}

/** `sessionId` is null for a request with the daemon token. */
export type RequestAdmission =
  | { readonly ok: true; readonly sessionId: string | null }
  | { readonly ok: false; readonly status: 401 | 403 };

/**
 * Who may use the API: a signed-in browser, by its session cookie, or a program on this computer, by the daemon
 * token. Who is asking is settled first (401), then where the page comes from (403).
 *
 * A browser attaches the cookie by itself, and `SameSite` does not tell one port of this computer from another.
 * A page of some other local server could therefore send it with a GET, which names no Origin. Such a request is
 * admitted only when the browser says it is the cockpit's own, or is too old to say.
 */
export function authorizeRequest(
  input: RequestAuthInput,
  token: string,
  sessions: SessionLookup,
): RequestAdmission {
  const bearer = authorizeBearer(input.authorization, token);
  const session = bearer ? null : sessions.find(input.cookie);
  if (!bearer && session === null) return { ok: false, status: 401 };
  if (!authorizeApiOrigin(input)) return { ok: false, status: 403 };
  if (session !== null) {
    const site = input.secFetchSite?.trim().toLowerCase();
    if (input.origin === undefined && site !== undefined && site !== "same-origin" && site !== "none") {
      return { ok: false, status: 403 };
    }
    sessions.seen(session);
  }
  return { ok: true, sessionId: session };
}

/** True when the browser reached the Bridge over HTTPS, which only the served origin offers. */
export function isHttpsRequest(input: RequestOriginInput): boolean {
  return requestChannel(input) === "served" && new URL(input.servedOrigin!).protocol === "https:";
}

/**
 * Token bootstrap is intentionally stricter than ordinary bridge auth.
 * Every signal must identify a cockpit page on a trusted channel; missing data denies.
 */
export function authorizeTokenBootstrap(
  input: TokenBootstrapGateInput,
): boolean {
  // Peer must be loopback on every channel: the bridge binds 127.0.0.1, and
  // Tailscale Serve dials loopback too.
  if (!isLoopbackAddress(input.peerAddress)) return false;
  const channel = requestChannel(input);
  if (channel === null) return false;

  // A same-origin browser GET omits Origin; the fetch marker is browser-set.
  const sameOriginFetch =
    input.origin === undefined &&
    input.secFetchSite?.trim().toLowerCase() === "same-origin";

  if (channel === "served") {
    // Tailscale-User-* identity headers are expected here (server-set; tagged
    // nodes get none) and neither grant nor deny.
    return input.origin === input.servedOrigin || sameOriginFetch;
  }

  // Direct loopback: Tailscale identity headers are a spoof signal.
  if (hasHeader(input.headerNames, (name) => name.startsWith("tailscale-user-"))) {
    return false;
  }
  return (
    (input.origin !== undefined && input.allowedOrigins.includes(input.origin)) ||
    sameOriginFetch
  );
}
