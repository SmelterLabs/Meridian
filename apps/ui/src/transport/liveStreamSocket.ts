import { meridianPath, resolveMeridianBasePath } from "../appPath";
import * as http from "./http";

/**
 * Path of the Bridge's WebSocket carrier for a live stream (`LIVE_STREAM_WS_PATH` in the Bridge's
 * `live-stream-ws.ts`, and the dev proxy key in `vite.config.ts`).
 */
export const LIVE_STREAM_WS_PATH = "/live-ws";
/** A WebSocket that has not opened in this long is given up. Longer than the few seconds a browser may hold
 *  back a new socket after several failed ones (a Bridge that was away). */
export const SOCKET_OPEN_TIMEOUT_MS = 8_000;
/** After the WebSocket could not be opened while the Bridge was answering, streams are fetched for this long. */
export const SOCKET_RETRY_AFTER_MS = 60_000;
/** On a page where the WebSocket has worked, this many failed opens in a row are taken as the Bridge being
 *  away, with no further question: the stream reopens on its usual timer, as a failed fetch always has. */
export const SOCKET_FAILURES_BEFORE_DOUBT = 2;

/** What a stream reader needs of a `fetch` response. */
export interface LiveStreamResponse {
  readonly body: ReadableStream<Uint8Array> | null;
}

export interface LiveStreamSocketEnv {
  /** Absent where there is no WebSocket: the stream is fetched. */
  readonly WebSocket: typeof WebSocket | undefined;
  /** True when this page reaches the Bridge over HTTP/1.x, where the browser caps connections per host. */
  onHttp1(): boolean;
  /** Whether the Bridge answers an ordinary request right now. */
  bridgeAnswers(signal: AbortSignal): Promise<boolean>;
  now(): number;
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

/** `/health` is answered to anybody who can reach the Bridge, so it is asked with no token and renews none. */
async function bridgeAnswers(signal: AbortSignal): Promise<boolean> {
  try {
    const response = await http.requestBridge(
      meridianPath("/health", globalThis.location?.pathname),
      { signal, cache: "no-store" },
      { token: null },
    );
    void response.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

const browserEnv: LiveStreamSocketEnv = {
  get WebSocket() { return globalThis.WebSocket; },
  onHttp1: pageIsOnHttp1,
  bridgeAnswers,
  now: () => Date.now(),
};

let socketBlockedUntil = 0;
/** A WebSocket has opened on this page: the way to the Bridge carries one. */
let socketWorked = false;
/** Opens in a row that never opened. */
let socketFailures = 0;

/** Forgets what this page has learnt about the WebSocket (tests). */
export function resetLiveStreamSocket(): void {
  socketBlockedUntil = 0;
  socketWorked = false;
  socketFailures = 0;
}

/** The WebSocket address for a same-origin stream URL, or null when the stream has to be fetched. */
function socketUrl(url: string): string | null {
  const location = globalThis.location;
  const token = http.resolveDaemonToken();
  if (!location?.host || !token) return null;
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
  const query = new URLSearchParams({ token, path: `${route}${target.search}` });
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${meridianPath(LIVE_STREAM_WS_PATH, location.pathname)}?${query}`;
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

function openOverSocket(wsUrl: string, signal: AbortSignal, env: LiveStreamSocketEnv): Promise<SocketOutcome> {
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
    }, SOCKET_OPEN_TIMEOUT_MS);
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
        resolve({ body });
        return;
      }
      settle();
      closeSocket();
      // A token the Bridge no longer takes is renewed by the fetch path, which owns that.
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
        // An orderly end is the stream finishing; anything else is the connection failing under a read.
        if (event.wasClean) controller?.close();
        else controller?.error(new TypeError("network error"));
      } catch { /* already closed */ }
    };
  });
}

/**
 * Opens one of the Bridge's live NDJSON streams and returns its body.
 *
 * On HTTP/1.x the stream is carried over a WebSocket, which the browser does not count against its six
 * connections per host, so open conversations cannot leave the page unable to make any other request. The
 * bytes are the ones the fetched stream carries, in the same order, and a refusal is the same error.
 *
 * The fetch is still what happens whenever the WebSocket is not the better carrier or cannot be had: on
 * HTTP/2 or HTTP/3, for a stream on another origin, without a token, and when the socket cannot be opened
 * although the Bridge is answering. A socket that fails because the Bridge is away is a failed open like any
 * other, and never a reason to stop using the socket: a page that fetched its streams after every Bridge
 * restart would be back at the connection limit.
 */
export function openLiveStream(
  url: string,
  signal: AbortSignal,
  env: LiveStreamSocketEnv = browserEnv,
): Promise<LiveStreamResponse> {
  const fetchStream = () => http.requestBridge(url, { signal, headers: { Accept: "application/x-ndjson" } });
  // Where the stream is fetched as before, the fetch's own promise is returned: nothing is added around it.
  if (!env.WebSocket || env.now() < socketBlockedUntil || !env.onHttp1()) return fetchStream();
  const wsUrl = socketUrl(url);
  if (!wsUrl) return fetchStream();
  if (signal.aborted) return Promise.reject(aborted(signal));
  const unreachable = () => new TypeError("Failed to fetch");
  return openOverSocket(wsUrl, signal, env).then(async (outcome) => {
    if (typeof outcome !== "string") return outcome;
    // The socket is carried; the Bridge ended it before answering, or wants the token renewed.
    if (outcome === "dropped") return fetchStream();
    socketFailures++;
    if (socketWorked && socketFailures <= SOCKET_FAILURES_BEFORE_DOUBT) throw unreachable();
    if (!await env.bridgeAnswers(signal)) {
      signal.throwIfAborted();
      throw unreachable();
    }
    // The Bridge answers now, so one more try tells the socket not being carried from a Bridge that was
    // only just coming back.
    const again = await openOverSocket(socketUrl(url) ?? wsUrl, signal, env);
    if (typeof again !== "string") return again;
    const response = await fetchStream();
    if (again === "unavailable") socketBlockedUntil = env.now() + SOCKET_RETRY_AFTER_MS;
    return response;
  });
}
