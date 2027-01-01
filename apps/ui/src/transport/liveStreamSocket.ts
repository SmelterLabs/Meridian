import { meridianPath, resolveMeridianBasePath } from "../appPath";
import { isDocumentVisible } from "../visibility";
import * as http from "./http";
import { HttpTransportError } from "./types";

/**
 * Path of the Bridge's WebSocket carrier for a live stream (`LIVE_STREAM_WS_PATH` in the Bridge's
 * `live-stream-ws.ts`, and the dev proxy key in `vite.config.ts`).
 */
export const LIVE_STREAM_WS_PATH = "/live-ws";
/** How long to wait for an initial socket or background probe to open. */
export const SOCKET_OPEN_TIMEOUT_MS = 8_000;
/** Firefox can hold simultaneous reconnects for over 30 seconds after a restart. Give the final
 *  retry on a previously working connection time to open before falling back on all six connections. */
export const SOCKET_RECONNECT_TIMEOUT_MS = 35_000;
/** Trust a previously working socket through this many failed opens. */
export const SOCKET_FAILURES_BEFORE_DOUBT = 2;
/**
 * While a stream is being fetched in place of a socket, the socket is tried again in the background after
 * each of these waits; the last repeats. Bounded so that a way to the Bridge that never carries a WebSocket
 * costs one small handshake every five minutes, and a page whose socket comes and goes is moved at most
 * that often.
 */
export const SOCKET_RECHECK_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];

/** What a stream reader needs of a `fetch` response. */
export interface LiveStreamResponse {
  readonly body: ReadableStream<Uint8Array> | null;
}

export interface LiveStreamSocketEnv {
  /** Absent where there is no WebSocket: the stream is fetched. */
  readonly WebSocket: typeof WebSocket | undefined;
  /** True when this page reaches the Bridge over HTTP/1.x, where the browser caps connections per host. */
  onHttp1(): boolean;
  /** A one-time ticket for one socket. It rejects when the Bridge is away, or refuses this browser. */
  requestTicket(signal: AbortSignal): string | Promise<string>;
  isVisible(): boolean;
}

/**
 * A browser allows six HTTP/1.1 connections per host across every window of a profile, and a live stream
 * holds one for as long as it is open. HTTP/2 and HTTP/3 have no such cap, so a page that came over them
 * keeps fetching its streams exactly as before.
 *
 * A page with no navigation entry is not a browser page (a test), and fetches. An entry without a protocol
 * is a page shown from the cache: over plain `http:` a browser only ever speaks HTTP/1.x.
 */
function pageIsOnHttp1(): boolean {
  const entry = globalThis.performance?.getEntriesByType?.("navigation")[0] as
    PerformanceNavigationTiming | undefined;
  if (!entry) return false;
  const protocol = entry.nextHopProtocol ?? "";
  if (protocol) return protocol.startsWith("http/1");
  return globalThis.location?.protocol === "http:";
}

const browserEnv: LiveStreamSocketEnv = {
  get WebSocket() { return globalThis.WebSocket; },
  onHttp1: pageIsOnHttp1,
  requestTicket: (signal) => http.requestWsTicket({ signal }),
  isVisible: isDocumentVisible,
};

/** The Bridge answered while the socket failed twice: streams are fetched until a background check opens one. */
let socketBlocked = false;
/** A WebSocket has opened on this page: the way to the Bridge carries one. */
let socketWorked = false;
/** Opens in a row that never opened. */
let socketFailures = 0;
/** Streams being fetched in place of a socket. Each entry ends its stream, so that it is reopened. */
const standIns = new Set<() => void>();
let recheckTimer: ReturnType<typeof setTimeout> | undefined;
let recheckIndex = 0;

/**
 * Six HTTP/1 fetch streams across windows can hold every connection. If a list round stalls,
 * check whether even a small read is queued before releasing one slot. A slow Git read alone
 * should never interrupt a conversation. LiveStream reopens from a fresh snapshot on the
 * usual retry or resume. Sockets and multiplexed HTTP have no fallback to release.
 */
export function yieldFallbackOnStall(ms: number): (() => void) | undefined {
  const end = standIns.values().next().value;
  if (!end) return;
  const probe = new AbortController();
  let release: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(start);
    clearTimeout(release);
    probe.abort();
  };
  const start = setTimeout(() => {
    if (!standIns.has(end)) return;
    release = setTimeout(() => {
      stop();
      end();
    }, 1_000);
    // Any answer (even a refusal) proves a connection was available.
    void http.requestBridge(
      meridianPath("/health", globalThis.location?.pathname),
      { signal: probe.signal, cache: "no-store" },
      { timeoutMs: http.PERIODIC_READ_TIMEOUT_MS },
    ).then(stop, stop);
  }, ms);
  return stop;
}

/** Forgets what this page has learnt about the WebSocket (tests). */
export function resetLiveStreamSocket(): void {
  socketBlocked = false;
  socketWorked = false;
  socketFailures = 0;
  standIns.clear();
  if (recheckTimer !== undefined) clearTimeout(recheckTimer);
  recheckTimer = undefined;
  recheckIndex = 0;
}

/** The address of the Bridge's stream socket, opened with one ticket for what `query` asks. */
function socketAddress(ticket: string, query: Record<string, string>): string {
  const { protocol, host, pathname } = globalThis.location;
  const scheme = protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${host}${meridianPath(LIVE_STREAM_WS_PATH, pathname)}?${new URLSearchParams({ ticket, ...query })}`;
}

/** The Bridge's own route for a same-origin stream URL, or null when the stream has to be fetched. */
function streamRoute(url: string): string | null {
  const location = globalThis.location;
  if (!location?.host) return null;
  let target: URL;
  try {
    target = new URL(url, location.href);
  } catch {
    return null;
  }
  if (target.origin !== location.origin) return null;
  // The Bridge is asked for its own route: the page's mount prefix is the proxy's, not the Bridge's.
  const mount = resolveMeridianBasePath(location.pathname);
  const route = mount && target.pathname.startsWith(`${mount}/`) ? target.pathname.slice(mount.length) : target.pathname;
  return `${route}${target.search}`;
}

type SocketOutcome =
  | LiveStreamResponse
  /** The WebSocket never opened: refused, not carried by a proxy, or too slow to open. */
  | "unavailable"
  /** It opened and ended before the Bridge answered. */
  | "dropped";

function aborted(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** What a failed connection is to a stream reader: opened again by its timer, with no sentence to show. */
const unreachable = () => new TypeError("Failed to fetch");

/**
 * Opens a stream's socket with a ticket of its own. Without a ticket there is no socket: the Bridge is away, or
 * this browser is signed out. Neither says anything about whether the way to the Bridge carries a WebSocket.
 */
function openWithTicket(
  route: string, signal: AbortSignal, env: LiveStreamSocketEnv, timeoutMs?: number,
): Promise<SocketOutcome> {
  const open = (ticket: string) => openOverSocket(socketAddress(ticket, { path: route }), signal, env, timeoutMs);
  let ticket: string | Promise<string>;
  try {
    ticket = env.requestTicket(signal);
  } catch (error) {
    ticket = Promise.reject(error);
  }
  if (typeof ticket === "string") return open(ticket);
  return ticket.then(open, (error: unknown) => {
    signal.throwIfAborted();
    throw error instanceof HttpTransportError && error.status === 401 ? error : unreachable();
  });
}

function openOverSocket(
  wsUrl: string, signal: AbortSignal, env: LiveStreamSocketEnv, timeoutMs = SOCKET_OPEN_TIMEOUT_MS,
): Promise<SocketOutcome> {
  return new Promise<SocketOutcome>((resolve, reject) => {
    if (signal.aborted) {
      reject(aborted(signal));
      return;
    }
    let ws: WebSocket;
    try {
      ws = new env.WebSocket!(wsUrl);
    } catch {
      resolve("unavailable");
      return;
    }
    ws.binaryType = "arraybuffer";
    let phase: "connecting" | "waiting" | "streaming" | "done" = "connecting";
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const closeSocket = () => { try { ws.close(); } catch { /* already closed */ } };
    const settle = (): typeof phase => {
      const was = phase;
      phase = "done";
      clearTimeout(openTimer);
      signal.removeEventListener("abort", onAbort);
      return was;
    };
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      // The reader let go: the same as cancelling a fetched body.
      cancel() {
        if (phase === "done") return;
        settle();
        closeSocket();
      },
    });
    const openTimer = setTimeout(() => {
      if (phase !== "connecting") return;
      settle();
      closeSocket();
      resolve("unavailable");
    }, timeoutMs);
    function onAbort(): void {
      if (phase === "done") return;
      const was = settle();
      closeSocket();
      if (was === "streaming") {
        try { controller?.error(aborted(signal)); } catch { /* already closed */ }
      } else {
        reject(aborted(signal));
      }
    }
    signal.addEventListener("abort", onAbort);

    ws.onopen = () => {
      socketWorked = true;
      socketFailures = 0;
      if (phase !== "connecting") return;
      phase = "waiting";
      clearTimeout(openTimer);
    };
    ws.onmessage = (event: MessageEvent) => {
      if (phase === "done") return;
      if (phase === "streaming") {
        if (typeof event.data !== "string") controller?.enqueue(new Uint8Array(event.data as ArrayBuffer));
        return;
      }
      // The first frame is the Bridge's answer: 200, or a refusal with the body an HTTP refusal carries.
      let head: { status?: unknown; body?: unknown } = {};
      try {
        head = JSON.parse(typeof event.data === "string" ? event.data : "") as typeof head;
      } catch { /* not the Bridge's answer */ }
      const status = typeof head.status === "number" ? head.status : 0;
      if (status === 200) {
        phase = "streaming";
        // A stream is on a socket: later background checks start from the shortest wait again.
        recheckIndex = 0;
        resolve({ body });
        return;
      }
      settle();
      closeSocket();
      // The fetch path finds out whether this browser is signed out.
      if (status < 400 || status > 599 || status === 401) {
        resolve("dropped");
        return;
      }
      void http.errorFromResponse(new Response(typeof head.body === "string" ? head.body : "", { status }))
        .then(reject, reject);
    };
    ws.onerror = () => { /* `close` follows and decides */ };
    ws.onclose = (event: CloseEvent) => {
      if (phase === "done") return;
      const was = settle();
      if (was !== "streaming") {
        resolve(was === "connecting" ? "unavailable" : "dropped");
        return;
      }
      try {
        // An orderly end is the stream finishing; anything else is the connection failing under a read. So is an
        // orderly close because this browser's session ended: the stream itself goes on.
        const ended = event.code === http.WS_SESSION_ENDED;
        if (ended) void http.checkSession();
        if (event.wasClean && !ended) controller?.close();
        else controller?.error(new TypeError("network error"));
      } catch { /* already closed */ }
    };
  });
}

/**
 * Asks the Bridge's socket for nothing: it answers `{"status":204}` and closes. True when that arrived, so
 * the way to the Bridge carries a WebSocket right now. No stream is opened and no route is served.
 */
async function socketCarried(env: LiveStreamSocketEnv): Promise<boolean> {
  const SocketClass = env.WebSocket;
  if (!SocketClass) return false;
  let ticket: string;
  try {
    ticket = await env.requestTicket(new AbortController().signal);
  } catch {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let ws: WebSocket;
    try {
      ws = new SocketClass(socketAddress(ticket, { probe: "1" }));
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (carried: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      resolve(carried);
    };
    const timer = setTimeout(() => finish(false), SOCKET_OPEN_TIMEOUT_MS);
    ws.onmessage = (event: MessageEvent) => {
      let status: unknown;
      try { status = (JSON.parse(typeof event.data === "string" ? event.data : "") as { status?: unknown }).status; } catch { /* not the Bridge */ }
      finish(status === 204);
    };
    ws.onerror = () => { /* `close` follows */ };
    ws.onclose = () => finish(false);
  });
}

/** Arms the next background check, while there is anything it could move back onto a socket. */
function scheduleRecheck(env: LiveStreamSocketEnv): void {
  if (recheckTimer !== undefined || (!socketBlocked && standIns.size === 0)) return;
  const delay = SOCKET_RECHECK_DELAYS_MS[Math.min(recheckIndex, SOCKET_RECHECK_DELAYS_MS.length - 1)]!;
  recheckTimer = setTimeout(() => {
    recheckTimer = undefined;
    void recheck(env);
  }, delay);
}

async function recheck(env: LiveStreamSocketEnv): Promise<void> {
  if (!socketBlocked && standIns.size === 0) return;
  // Nobody is looking: a hidden page keeps the streams it has (ending one there would leave it closed until
  // the person returns, and a hidden page still needs its stream to say that a reply has arrived).
  if (!env.isVisible()) {
    scheduleRecheck(env);
    return;
  }
  recheckIndex++;
  if (!await socketCarried(env)) {
    scheduleRecheck(env);
    return;
  }
  socketBlocked = false;
  socketFailures = 0;
  // Interrupt each fetch so its reader reopens on a socket with a fresh snapshot.
  // Should that open fail again, the next check waits longer.
  for (const end of [...standIns]) end();
}

/**
 * Fetches a stream in place of a socket, and remembers it so that it can be moved onto a socket later: a
 * fetched stream holds one of the browser's six connections for as long as it is open, which is the limit
 * the socket exists to avoid.
 */
async function fetchInPlace(fetchStream: () => Promise<Response>, env: LiveStreamSocketEnv): Promise<LiveStreamResponse> {
  const response = await fetchStream();
  const source = response.body;
  if (!source) return response;
  const reader = source.getReader();
  let over = false;
  let end = (): void => {};
  const forget = () => {
    over = true;
    standIns.delete(end);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      end = () => {
        if (over) return;
        forget();
        void reader.cancel().catch(() => {});
        // A clean EOF would make the reader parse a partial NDJSON line as a complete event.
        controller.error(new TypeError("network error"));
      };
      standIns.add(end);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (over) return;
        if (done) {
          forget();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        if (over) return;
        forget();
        controller.error(error);
      }
    },
    cancel(reason) {
      forget();
      return reader.cancel(reason);
    },
  });
  if (env.WebSocket) scheduleRecheck(env);
  return { body };
}

/**
 * Opens one of the Bridge's live NDJSON streams and returns its body.
 *
 * On HTTP/1.x the stream is carried over a WebSocket, which the browser does not count against its six
 * connections per host, so open conversations cannot leave the page unable to make any other request. The
 * bytes are the ones the fetched stream carries, in the same order, and a refusal is the same error.
 *
 * The fetch is still what happens whenever the WebSocket is not the better carrier or cannot be had: on
 * HTTP/2 or HTTP/3, for a stream on another origin, and when the socket cannot be opened
 * although the Bridge is answering. A socket that fails because the Bridge is away is a failed open like any
 * other, and never a reason to stop using the socket: a page that fetched its streams after every Bridge
 * restart would be back at the connection limit. A stream that was fetched in place of a socket is moved
 * back onto one by the background check as soon as a socket opens.
 */
export function openLiveStream(
  url: string,
  signal: AbortSignal,
  env: LiveStreamSocketEnv = browserEnv,
): Promise<LiveStreamResponse> {
  const init = { signal, headers: { Accept: "application/x-ndjson" } };
  // Where the stream is fetched as before, the fetch's own promise is returned: nothing is added around it.
  const route = env.onHttp1() ? streamRoute(url) : null;
  if (!route) return http.requestBridge(url, init);
  if (!env.WebSocket) return fetchInPlace(() => http.requestBridge(url, init), env);
  // Otherwise Firefox can queue a second window's identical GET behind a stream that never finishes.
  const fetchStream = () => http.requestBridge(url, { ...init, cache: "no-store" });
  if (socketBlocked) return fetchInPlace(fetchStream, env);
  if (signal.aborted) return Promise.reject(aborted(signal));
  return openWithTicket(route, signal, env).then(async (outcome) => {
    if (typeof outcome !== "string") return outcome;
    // The socket is carried; the Bridge ended it before answering.
    if (outcome === "dropped") return fetchInPlace(fetchStream, env);
    socketFailures++;
    signal.throwIfAborted();
    if (socketWorked && socketFailures <= SOCKET_FAILURES_BEFORE_DOUBT) throw unreachable();
    // The next ticket also says whether the Bridge answers at all: without one this is a failed open like any other.
    const again = await openWithTicket(route, signal, env, socketWorked ? SOCKET_RECONNECT_TIMEOUT_MS : SOCKET_OPEN_TIMEOUT_MS);
    if (typeof again !== "string") return again;
    if (again === "unavailable") socketBlocked = true;
    return fetchInPlace(fetchStream, env);
  });
}
