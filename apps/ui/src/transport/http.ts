import { resolveMeridianBasePath, meridianPath } from "../appPath";
import { type Transport, HttpTransportError, TransportUnavailableError } from "./types";
import { VIEWER_PROTOCOL_VERSION, getViewerId } from "../mc/viewerOwnership";
import { isDocumentVisible, onPageResume, resumePage } from "../visibility";
import { PERIODIC_READ_TIMEOUT_MS, readDeadline } from "./readDeadline";

// ---------------------------------------------------------------------------
// Config point — the ONE place base URLs are derived.
//
// HTTP: route paths are prefixed with the page's known mount (`""` or
// `"/chat"`) so the SAME code works at the Bridge root and behind Tailscale
// Serve. WS: `new WebSocket(url)` needs an absolute ws://|wss:// URL, so we
// derive it from the page origin and apply that same mount prefix.
//
// WS_PATH is duplicated verbatim in `vite.config.ts` (the proxy key). Keep the
// two in sync — a Node config can't cheaply import this browser module.
// ---------------------------------------------------------------------------

export const WS_PATH = "/termhost-ws";

export interface TransportEndpoints {
  /** Prefix for HTTP routes: "" at `/`, "/chat" at the Tailnet mount. */
  httpBase: string;
  /** Absolute WebSocket URL for the muxed event stream. */
  wsUrl: string;
}

/** Derive endpoints from the page origin; tolerant of a missing `location` (tests / non-browser). */
export function browserEndpoints(): TransportEndpoints {
  const loc = (globalThis as {
    location?: {
      protocol?: string;
      host?: string;
      pathname?: string;
    };
  }).location;
  const host = loc && typeof loc.host === "string" && loc.host ? loc.host : "localhost";
  const wsProto = loc && loc.protocol === "https:" ? "wss:" : "ws:";
  return {
    httpBase: resolveMeridianBasePath(loc?.pathname),
    wsUrl: `${wsProto}//${host}${meridianPath(WS_PATH, loc?.pathname)}`,
  };
}

// ---------------------------------------------------------------------------
// Command → daemon HTTP route map. ONLY routes that exist TODAY in
// `fleet_bus/mod.rs` route() (verified against the Wave-1 inventory twin table).
// Commands absent here reject with TransportUnavailableError (except the two
// special cases handled in call(): pty_ack over WS, termhost_mode constant).
// ---------------------------------------------------------------------------

type Method = "GET" | "POST" | "PUT";

interface RouteSpec {
  method: Method;
  path: string;
  /** true = daemon returns {ok:true}-style ack we discard → resolve void. */
  void?: boolean;
  /** If set, return only body[unwrap] from the JSON response (daemon envelope → bare payload). */
  unwrap?: string;
}

const HTTP_ROUTES: Record<string, RouteSpec> = {
  // PTY / termhost — POST (JSON body)
  pty_start: { method: "POST", path: "/pty/start" }, // → string id
  pty_write: { method: "POST", path: "/pty/write", void: true },
  pty_resize: { method: "POST", path: "/pty/resize", void: true },
  pty_close: { method: "POST", path: "/pty/close", void: true },
  pty_claim: { method: "POST", path: "/pty/claim" }, // → {ok, owner, epoch, version}
  pty_release: { method: "POST", path: "/pty/release", void: true },
  pty_owner: { method: "GET", path: "/pty/owner" }, // → {owner, epoch, version}
  // PTY / termhost — GET (query params)
  pty_size: { method: "GET", path: "/pty/size" }, // → [cols, rows]
  pty_list_sessions: { method: "GET", path: "/pty/list_sessions" }, // → array
  // Full project registry (HTTP twin of the Tauri projects_list command).
  projects_list: { method: "GET", path: "/projects" },

  project_scaffold: { method: "POST", path: "/projects/scaffold" },
  // Project-registry mutations: every rail button needs one of these.
  projects_set_pinned: { method: "POST", path: "/projects/pinned", void: true },
  projects_set_order: { method: "POST", path: "/projects/order", void: true },
  projects_set_preview_command: { method: "POST", path: "/projects/preview-command", void: true },
  // Mission Control rail app-launcher buttons — the daemon launches the local app.
  open_external_app: { method: "POST", path: "/external-apps/open", void: true },
  // Which of those apps are installed on the host: the rail draws a button for each and no others.
  list_external_apps: { method: "GET", path: "/external-apps", unwrap: "apps" },
  projects_delete: { method: "POST", path: "/projects/delete", void: true },
  projects_touch: { method: "POST", path: "/projects/touch", void: true },
  claude_recent_sessions: { method: "GET", path: "/projects/recent-sessions" },
  // Native folder picker — the browser tab cannot reach the filesystem, so the
  // daemon (same machine) pops a native Windows chooser and returns the path.
  // Response is a bare { folder: string | null } (null = cancelled).
  pick_folder: { method: "POST", path: "/dialog/pick-folder" },
};

/**
 * Viewer write paths (F-E): the transport stamps this tab's viewer id onto
 * each unless the caller set one explicitly. pty_start stamps the spawner as
 * the terminal's first owner; close and the read paths stay unidentified.
 */
const VIEWER_WRITE_COMMANDS: ReadonlySet<string> = new Set([
  "pty_start",
  "pty_write",
  "pty_resize",
]);

/** Command names that have a daemon HTTP twin. Exported for the parity test. */
export function httpRoutedCommands(): ReadonlySet<string> {
  return new Set(Object.keys(HTTP_ROUTES));
}

/** The full command → route table. Exported for the route-contract test, which
 * checks every path here against the daemon's real dispatcher in fleet_bus/mod.rs. */
export function httpRouteTable(): ReadonlyMap<string, Readonly<RouteSpec>> {
  return new Map(Object.entries(HTTP_ROUTES));
}

// A missing route (or a 404 from one that no longer exists on the daemon) is
// swallowed by callers on purpose — a dead control must not crash the app. That
// also makes it invisible, which is how the dashboard sat frozen for 21 hours.
// Warn ONCE per command so a polling caller can't spam the console.
const warnedCommands = new Set<string>();

function warnNoRoute(name: string, detail: string): void {
  if (warnedCommands.has(name)) return;
  warnedCommands.add(name);
  console.warn(`[transport] no daemon route for "${name}" (${detail}) — this control does nothing in the browser`);
}

// ---------------------------------------------------------------------------
// Signing in. The Bridge keeps this browser signed in with an HttpOnly cookie, which the page can neither read
// nor attach: the browser sends it with every same-origin request. So the page learns whether it is signed in
// only from the Bridge's answers.
// ---------------------------------------------------------------------------

/** Where the page kept a credential before the cookie. It is never read, only removed. */
const LEGACY_TOKEN_KEY = "meridian.daemon.token";

/** Removes a credential an earlier version left in this browser: in its storage, or in the address (`?token=`). */
function dropLegacyToken(): void {
  try {
    globalThis.localStorage?.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Storage is not available, so nothing is kept in it either.
  }
  try {
    const loc = globalThis.location;
    const params = new URLSearchParams(loc?.search);
    if (!params.has("token")) return;
    params.delete("token");
    const rest = params.toString();
    globalThis.history?.replaceState(null, "", `${loc.pathname || ""}${rest ? `?${rest}` : ""}${loc.hash || ""}`);
  } catch {
    // No address to clean.
  }
}

/** The Bridge said that this browser is signed out. */
let signedOut = false;
const signedOutListeners = new Set<() => void>();
export const isSignedOut = (): boolean => signedOut;

export function subscribeSignedOut(listener: () => void): () => void {
  signedOutListeners.add(listener);
  return () => { signedOutListeners.delete(listener); };
}

function setSignedOut(next: boolean): void {
  if (signedOut === next) return;
  signedOut = next;
  for (const listener of [...signedOutListeners]) listener();
  // Streams, sockets and polls stopped or slowed down while they were refused: they start again at once.
  if (!next) resumePage();
}

/** Counts sign-ins, so that an answer to a question asked before one cannot undo it. */
let signIns = 0;
let sessionCheck: Promise<void> | undefined;

/** Whether the Bridge takes this browser's cookie; null when it did not say. */
async function askSignedIn(fetchImpl?: typeof fetch): Promise<boolean | null> {
  const fn = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!fn) return null;
  const deadline = readDeadline(PERIODIC_READ_TIMEOUT_MS);
  try {
    const res = await fn(meridianPath("/sessions"), {
      method: "GET", credentials: "same-origin", cache: "no-store", signal: deadline.signal,
    });
    void res.body?.cancel().catch(() => {});
    return res.ok ? true : res.status === 401 ? false : null;
  } catch {
    return null;
  } finally {
    deadline.done();
  }
}

/**
 * Asks the Bridge whether this browser is signed in, and tells the page when that changed. A refused request or
 * a socket ended with its session asks here rather than deciding by itself: another tab may have signed this
 * browser in again meanwhile. Callers share one question; a Bridge that is away changes nothing.
 */
export function checkSession(fetchImpl?: typeof fetch): Promise<void> {
  if (sessionCheck) return sessionCheck;
  const asked = signIns;
  const check = askSignedIn(fetchImpl).then((signedIn) => {
    if (signedIn !== null && asked === signIns) setSignedOut(!signedIn);
  }).finally(() => { if (sessionCheck === check) sessionCheck = undefined; });
  sessionCheck = check;
  return check;
}

/** Signs this browser in with the one-time code. Answers with what went wrong, or null. */
export async function signInWithCode(code: string, fetchImpl?: typeof fetch): Promise<string | null> {
  const fn = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  dropLegacyToken();
  try {
    const res = await fn(meridianPath("/sign-in"), {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ code }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
    if (res.ok && body?.ok === true) {
      signIns++;
      // The page cannot see whether the browser kept the cookie, so it uses it once.
      if (await askSignedIn(fn) === false) {
        return "This browser did not keep the sign-in. Allow this site to store cookies, and try again.";
      }
      setSignedOut(false);
      return null;
    }
    return typeof body?.error === "string" ? body.error : "Meridian did not accept that. Try again.";
  } catch {
    return "Meridian did not answer. Check that it is running on the computer, and try again.";
  }
}

/** A code in the address (`#sign-in=…`), which the sign-in command opens the browser with. Taken out at once. */
function takeUrlCode(): string | null {
  try {
    const loc = globalThis.location;
    const found = /^#sign-in=([A-Za-z0-9-]{1,32})$/.exec(loc?.hash ?? "");
    if (!found) return null;
    globalThis.history?.replaceState(null, "", `${loc.pathname || ""}${loc.search || ""}`);
    return found[1]!;
  } catch {
    return null;
  }
}

/** Before the page is drawn: finds out whether this browser is signed in, and uses a code from the address if it is not. */
export async function bootstrapSession(fetchImpl?: typeof fetch): Promise<void> {
  const code = takeUrlCode();
  dropLegacyToken();
  await checkSession(fetchImpl);
  if (code && signedOut) await signInWithCode(code, fetchImpl);
}

/** A socket waits this long for its ticket. A ticket nobody collected expires by itself. */
const WS_TICKET_TIMEOUT_MS = 8_000;

/** The one-time ticket that opens one WebSocket. Every open, reopen and probe needs its own. */
export async function requestWsTicket(
  { fetchImpl, signal }: { readonly fetchImpl?: typeof fetch; readonly signal?: AbortSignal } = {},
): Promise<string> {
  const res = await requestBridge(
    meridianPath("/ws-ticket"),
    { method: "POST", cache: "no-store", ...(signal ? { signal } : {}) },
    { ...(fetchImpl ? { fetchImpl } : {}), timeoutMs: WS_TICKET_TIMEOUT_MS },
  );
  const ticket = ((await res.json()) as { ticket?: unknown } | null)?.ticket;
  if (typeof ticket !== "string" || !ticket) throw new Error("Meridian did not return a connection ticket.");
  // Another tab may have signed this browser in while this one was asking for the code.
  setSignedOut(false);
  return ticket;
}

/** The Bridge closes a socket with this code when the session that opened it ends (`WS_SESSION_ENDED` in its `ws-access.ts`). */
export const WS_SESSION_ENDED = 4401;

interface BridgeRequestOptions {
  readonly fetchImpl?: typeof fetch;
  /** Give the whole read up after this long, body included. For reads only: see {@link PERIODIC_READ_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

export { PERIODIC_READ_TIMEOUT_MS, STATUS_READ_TIMEOUT_MS, readDeadline } from "./readDeadline";

/** Whether an address is the Bridge this page came from: only its 401 says anything about this browser. */
function isOwnBridge(url: string): boolean {
  const own = globalThis.location?.origin || "http://127.0.0.1:8740";
  try {
    return new URL(url, own).origin === own;
  } catch {
    return false;
  }
}

/** One request to the Bridge with this browser's cookie. A 401 makes the page find out whether it is signed out. */
export async function fetchBridge(url: string, init: RequestInit, fetchImpl?: typeof fetch): Promise<Response> {
  const fn = fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!fn) throw new Error("No fetch implementation available");
  const response = await fn(url, { ...init, headers: init.headers ?? {}, credentials: "same-origin" });
  if (response.status === 401 && !signedOut && isOwnBridge(url)) void checkSession(fn);
  return response;
}

/** Send a Bridge request and return its answer; a refusal rejects with the Bridge's own sentence. */
export async function requestBridge(
  url: string,
  init: RequestInit,
  options: BridgeRequestOptions = {},
): Promise<Response> {
  if (options.timeoutMs) {
    const { timeoutMs, ...rest } = options;
    const deadline = readDeadline(timeoutMs, init.signal);
    try {
      const response = await requestBridge(url, { ...init, signal: deadline.signal }, rest);
      // The answer is read whole here, so the limit covers its body and nothing is left that could hang.
      const empty = response.status === 204 || response.status === 205 || response.status === 304;
      return new Response(empty ? null : await response.arrayBuffer(), {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    } finally {
      deadline.done();
    }
  }
  const response = await fetchBridge(url, init, options.fetchImpl);
  // "Not changed" is an answer, not a failure, to a request that named the copy it holds.
  if (response.status === 304 && new Headers(init.headers).has("if-none-match")) return response;
  if (!response.ok) throw await errorFromResponse(response);
  return response;
}

/** camelCase → snake_case for a single arg key (maxBytes→max_bytes, terminalRole→terminal_role). */
function toSnake(key: string): string {
  return key.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
}

function snakeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[toSnake(k)] = v;
  return out;
}

function serializePtyStartArgs(args: Record<string, unknown>): Record<string, unknown> {
  return snakeArgs(args);
}

function queryString(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

function unwrapResponse(body: unknown, key?: string): unknown {
  if (!key || body === null || typeof body !== "object") return body;
  return (body as Record<string, unknown>)[key];
}

export async function errorFromResponse(res: Response): Promise<HttpTransportError> {
  let body = "";
  try {
    body = await res.text();
  } catch {
    body = "";
  }
  // Keep the parsed error envelope: the Bridge's fail-closed diagnostics
  // (code / failure / registryPath) ride in the body, not in `error`.
  let envelope: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      envelope = parsed as Record<string, unknown>;
    }
  } catch {
    // body was not JSON — keep the raw text
  }
  const statusLine = `Daemon HTTP ${res.status}`;
  // A parsed envelope is the daemon speaking for itself: use its sentence, and
  // if that field is present-but-empty fall through to the machine-readable
  // discriminator and then the status line. NEVER the raw body — an envelope
  // whose `error` is "" would otherwise put `{"error":"","code":...}` in front
  // of a person. `error` may be a string OR the Bridge's structured refusal
  // `{ code, message, folder?, branch? }` (registry-routes): an object error's
  // `message` is the sentence. A body that is not JSON has no envelope, so its
  // text (a proxy or gateway's own sentence) is still the most informative
  // thing we have; it is trimmed, and bounded so an HTML error page cannot
  // become the message.
  const objectError =
    envelope?.error !== null && typeof envelope?.error === "object"
      ? (envelope.error as Record<string, unknown>)
      : undefined;
  const objectErrorMessage =
    objectError !== undefined && typeof objectError.message === "string"
      ? objectError.message
      : "";
  const message = envelope
    ? (typeof envelope.error === "string" && envelope.error.trim()) ||
      (objectErrorMessage.trim() && objectErrorMessage) ||
      (typeof envelope.failure === "string" && envelope.failure.trim()
        ? `${statusLine} (${envelope.failure.trim()})`
        : "") ||
      statusLine
    : body.trim().slice(0, 500) || statusLine;
  return new HttpTransportError(message, res.status, envelope ?? {});
}

// ---------------------------------------------------------------------------
// WsHub — ONE lazily-opened WebSocket shared by every subscriber. Demuxes
// termhost frames to topic callbacks using the exact event names + payload
// shapes `pty/mod.rs::start_ws_client` reconstructs. Also carries client→server
// ack frames (the same {id,kind:"ack"} the cockpit's WS_TX sends per drain).
// Reconnects with capped backoff; topic map persists across reconnects.
// After open (and on topic churn), sends `{"kind":"sub","ids":[...]}` so the
// daemon scopes pty data + scrollback to sessions this hub is showing.
// ---------------------------------------------------------------------------

type Callback = (payload: unknown) => void;
type WsLike = Pick<WebSocket, "send" | "close" | "readyState"> & {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { readonly code?: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};
type WsCtor = new (url: string) => WsLike;

const WS_OPEN = 1;
const MAX_BACKOFF_MS = 30_000;
/** Cap outbound ack queue — drop-oldest beyond this. */
export const MAX_OUTBOUND_ACKS = 500;
/** Only reset reconnect backoff after the socket has stayed open this long. */
export const BACKOFF_STABLE_MS = 5_000;
/**
 * A socket that had stayed open {@link BACKOFF_STABLE_MS} and then closes is reopened once after this long
 * plus up to {@link QUICK_RECONNECT_JITTER_MS}, instead of after the first backoff step. The link was good a
 * moment ago, so the likeliest cause is a blip, and every terminal's output is frozen until the socket is back.
 */
export const QUICK_RECONNECT_MS = 50;
/** Spread of the quick reopen, so several tabs that lost one link do not reopen in the same millisecond. */
export const QUICK_RECONNECT_JITTER_MS = 100;

/**
 * Cheap pre-parse: if a frame looks like pty data and no one subscribed to that
 * session, skip JSON.parse. Falls through to full parse when extraction fails.
 * Exported for unit tests.
 */
export function trySkipUnsubscribedPtyData(
  raw: string,
  hasSubscriber: (topic: string) => boolean,
): "skip" | "parse" {
  // Fast path only for kind:data frames — look for "kind":"data" and "id":"..."
  if (raw.indexOf('"kind":"data"') === -1 && raw.indexOf('"kind": "data"') === -1) {
    return "parse";
  }
  // Extract id with a light scan
  const idKey = '"id":"';
  let idStart = raw.indexOf(idKey);
  let keyLen = idKey.length;
  if (idStart === -1) {
    const spaced = '"id": "';
    idStart = raw.indexOf(spaced);
    keyLen = spaced.length;
  }
  if (idStart === -1) return "parse";
  const from = idStart + keyLen;
  const idEnd = raw.indexOf('"', from);
  if (idEnd === -1) return "parse";
  const id = raw.slice(from, idEnd);
  if (!id) return "parse";
  if (!hasSubscriber(`pty:data:${id}`)) return "skip";
  return "parse";
}

const PTY_DATA_PREFIX = "pty:data:";
/**
 * ECMA-48 RIS. A replay that starts past the cursor replaces the visible stream.
 * The runtime also sends these two bytes as a data frame with no `end` before a
 * rolled-off tail, so a client that only appends data frames still resets.
 * `kind: "resync"` is the explicit signal for a client that does not write raw
 * data bytes; ignoring that kind and appending the tail is not a reset.
 */
const STREAM_RESET = "\u001bc";
/** Shown when one reconnect still cannot fill a hole before the process exits. */
const MISSING_OUTPUT = "\r\n[terminal output missing]\r\n";

export class WsHub {
  private ws: WsLike | undefined;
  private connecting = false;
  private disposed = false;
  private backoff: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly topics = new Map<string, Set<Callback>>();
  /** Per-mounted-session byte cursor survives socket reconnects. */
  private readonly ptyEnds = new Map<string, number>();
  private readonly awaitingReplay = new Set<string>();
  /** Live gaps already asked the runtime to resnapshot, once per hole. */
  private readonly gapResyncSent = new Set<string>();
  /** Holes not yet covered. Exit must not look like a complete stream. */
  private readonly unresolvedGaps = new Set<string>();
  /** Reconnects already used because exit arrived while a hole was open. */
  private readonly gapExitReconnects = new Map<string, number>();
  private readonly announcedIds = new Set<string>();
  /** Connection incarnation increments on each open to fence stale ACKs. */
  private connectionIncarnation = 0;
  private readonly ptyGenerations = new Map<string, string>();
  /** Frames (acks) queued while the socket is not OPEN; flushed on open. */
  private readonly outbound: string[] = [];
  private stableOpenTimer: ReturnType<typeof setTimeout> | undefined;
  /** Coalesce topic-driven sub updates into one send per microtask. */
  private subFlushScheduled = false;
  /** F-E: reconnect observers (ownership revalidation). Not fired on first open. */
  private readonly reconnectListeners = new Set<() => void>();
  private hasOpened = false;
  /** The socket that has stayed open long enough to have reset the backoff: its close earns one quick reopen. */
  private provenSocket: WsLike | undefined;
  private readonly urlProvider: () => string | Promise<string>;

  constructor(
    /** Asked on every open. A promise is waited for: the Bridge's socket needs a new ticket each time. */
    urlOrProvider: string | (() => string | Promise<string>),
    private readonly makeSocket: () => WsCtor | undefined,
    private readonly baseReconnectMs: number,
    /** Nobody is waiting on a hidden page, and browsers slow its timers: it reopens by the backoff alone. */
    private readonly isVisible: () => boolean = isDocumentVisible,
    private readonly random: () => number = Math.random,
    /** The far end closed the socket because this browser's session ended. */
    private readonly onSessionEnded: () => void = () => {},
  ) {
    this.backoff = baseReconnectMs;
    this.urlProvider =
      typeof urlOrProvider === "function" ? urlOrProvider : () => urlOrProvider;
  }

  subscribe(topic: string, cb: Callback): () => void {
    let set = this.topics.get(topic);
    if (!set) {
      set = new Set();
      this.topics.set(topic, set);
      if (topic.startsWith(PTY_DATA_PREFIX)) {
        this.awaitingReplay.add(topic.slice(PTY_DATA_PREFIX.length));
      }
    }
    set.add(cb);
    this.ensureOpen();
    if (topic.startsWith(PTY_DATA_PREFIX)) {
      this.scheduleSubSend();
    }
    return () => {
      const current = this.topics.get(topic);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) {
        this.topics.delete(topic);
        if (topic.startsWith(PTY_DATA_PREFIX)) {
          const id = topic.slice(PTY_DATA_PREFIX.length);
          this.ptyEnds.delete(id);
          this.ptyGenerations.delete(id);
          this.awaitingReplay.delete(id);
          this.gapResyncSent.delete(id);
          this.unresolvedGaps.delete(id);
          this.gapExitReconnects.delete(id);
          // Explicit reset must beat a same-microtask remount with identical ids.
          if (this.announcedIds.has(id) && this.ws?.readyState === WS_OPEN) {
            try {
              this.ws.send(JSON.stringify({ kind: "unsub", id }));
              this.announcedIds.delete(id);
            } catch { /* reconnect resets server state */ }
          }
          this.scheduleSubSend();
        }
      }
    };
  }

  /** Session ids currently subscribed via `pty:data:<id>` topics. */
  private ptyDataIds(): string[] {
    const ids: string[] = [];
    for (const topic of this.topics.keys()) {
      if (topic.startsWith(PTY_DATA_PREFIX)) {
        ids.push(topic.slice(PTY_DATA_PREFIX.length));
      }
    }
    return ids;
  }

  private subMessage(): string {
    return JSON.stringify({ kind: "sub", ids: this.ptyDataIds(), flowVersion: 1 });
  }

  /** Coalesce multiple synchronous topic changes into one `sub` send. */
  private scheduleSubSend(): void {
    if (this.subFlushScheduled) return;
    this.subFlushScheduled = true;
    queueMicrotask(() => {
      this.subFlushScheduled = false;
      if (this.disposed) return;
      this.sendSubIfOpen();
    });
  }

  private sendSubIfOpen(): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    try {
      this.ws.send(this.subMessage());
      this.announcedIds.clear();
      this.ptyDataIds().forEach((id) => this.announcedIds.add(id));
    } catch {
      // drop — close/reconnect will resend on open
    }
  }

  sendAck(
    ack:
      | string
      | {
          id: string;
          end?: number;
          flowVersion?: number;
          generation?: string;
          subscription?: string;
        },
  ): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      if (typeof ack !== "string" && ack.flowVersion === 1) {
        return;
      }
      if (this.hasOpened) {
        return;
      }
    }

    if (typeof ack === "string") {
      this.sendFrame({ id: ack, kind: "ack" });
    } else if (
      ack.flowVersion === 1 &&
      typeof ack.end === "number" &&
      typeof ack.generation === "string" &&
      typeof ack.subscription === "string"
    ) {
      this.sendFrame({
        kind: "ack",
        id: ack.id,
        end: ack.end,
        flowVersion: 1,
        generation: ack.generation,
        subscription: ack.subscription,
      });
    } else {
      this.sendFrame({ id: ack.id, kind: "ack" });
    }
    // Route reconnects through backoff rather than immediate open thrash.
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      this.scheduleReconnect();
    }
  }

  /** Test seam — outbound queue length. */
  outboundLength(): number {
    return this.outbound.length;
  }

  /** Test seam — current backoff ms. */
  currentBackoff(): number {
    return this.backoff;
  }

  /** F-E: observe stream reopens (ownership revalidation). Never fires on first open. */
  addReconnectListener(cb: () => void): () => void {
    this.reconnectListeners.add(cb);
    return () => {
      this.reconnectListeners.delete(cb);
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.stableOpenTimer) clearTimeout(this.stableOpenTimer);
    this.stableOpenTimer = undefined;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
    this.ws = undefined;
  }

  private sendFrame(frame: Record<string, unknown>): void {
    const text = JSON.stringify(frame);
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.ws.send(text);
    } else {
      this.outbound.push(text);
      while (this.outbound.length > MAX_OUTBOUND_ACKS) {
        this.outbound.shift();
      }
    }
  }

  private ensureOpen(): void {
    if (this.disposed || this.connecting) return;
    if (this.ws && this.ws.readyState === WS_OPEN) return;
    this.open();
  }

  private open(): void {
    const Ctor = this.makeSocket();
    if (!Ctor) return; // no WebSocket available (non-browser) — subscriptions stay inert
    this.connecting = true;
    const failed = () => {
      this.connecting = false;
      this.scheduleReconnect();
    };
    let url: string | Promise<string>;
    try {
      url = this.urlProvider();
    } catch {
      failed();
      return;
    }
    if (typeof url === "string") this.connect(Ctor, url, failed);
    else void url.then((ready) => { if (!this.disposed) this.connect(Ctor, ready, failed); }, failed);
  }

  private connect(Ctor: WsCtor, url: string, failed: () => void): void {
    this.connectionIncarnation++;
    let ws: WsLike;
    try {
      ws = new Ctor(url);
    } catch {
      failed();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.connecting = false;
      this.ptyDataIds().forEach((id) => this.awaitingReplay.add(id));
      // Only reset backoff after the socket has stayed open long enough —
      // prevents 1 Hz connect/close churn when the daemon accepts then drops.
      if (this.stableOpenTimer) clearTimeout(this.stableOpenTimer);
      this.stableOpenTimer = setTimeout(() => {
        this.stableOpenTimer = undefined;
        if (this.ws === ws && this.ws.readyState === WS_OPEN) {
          this.backoff = this.baseReconnectMs;
          this.provenSocket = ws;
        }
      }, BACKOFF_STABLE_MS);
      // Subscription first (even empty) so daemon scopes attach replay —
      // BEFORE any queued acks.
      try {
        ws.send(this.subMessage());
        this.announcedIds.clear();
        this.ptyDataIds().forEach((id) => this.announcedIds.add(id));
      } catch {
        // drop — close will reconnect
      }
      const pending = this.outbound.splice(0, this.outbound.length);
      for (const frame of pending) {
        try {
          ws.send(frame);
        } catch {
          // drop — a failed send will surface as a close and reconnect
        }
      }
      // F-E: after a REOPEN (never the first open), tell tiles to revalidate
      // ownership. Resubscribe already went out above, so a racing owner
      // broadcast and the tile's owner round-trip order by epoch.
      if (this.hasOpened) {
        for (const cb of [...this.reconnectListeners]) {
          try {
            cb();
          } catch {
            // a listener must not break the socket
          }
        }
      }
      this.hasOpened = true;
    };
    ws.onmessage = (ev) => this.dispatch(ev.data);
    ws.onclose = (ev) => {
      this.connecting = false;
      if (this.stableOpenTimer) {
        clearTimeout(this.stableOpenTimer);
        this.stableOpenTimer = undefined;
      }
      if (this.ws === ws) this.ws = undefined;
      this.announcedIds.clear();
      // Drop any old ACKs queued before reconnect so they cannot become credit on a new connection.
      this.outbound.length = 0;
      // One quick reopen per socket that had proved itself. If it fails, that socket never becomes proven, so
      // its close takes the backoff from the first step, exactly as the drop itself did before the quick reopen.
      const proven = this.provenSocket === ws;
      if (ev?.code === WS_SESSION_ENDED && !this.disposed) this.onSessionEnded();
      if (proven) this.provenSocket = undefined;
      if (proven && this.isVisible()) {
        this.scheduleReconnect(QUICK_RECONNECT_MS + Math.floor(this.random() * QUICK_RECONNECT_JITTER_MS));
      } else {
        this.scheduleReconnect();
      }
    };
    ws.onerror = () => {
      // Let onclose drive reconnect; errors alone don't tear down state.
    };
  }

  /**
   * The person is back on the page: reopen a closed socket now. A phone or tablet cuts the socket while the
   * app is in the background, and the backoff that was running then would otherwise be waited out (up to its
   * cap) before the terminals come back.
   */
  wake(): void {
    if (this.disposed || this.connecting || this.ws) return;
    if (this.topics.size === 0 && this.outbound.length === 0) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.backoff = this.baseReconnectMs;
    this.ensureOpen();
  }

  /** `quickMs`: wait this long and leave the backoff where it is; without it, wait out the next backoff step. */
  private scheduleReconnect(quickMs?: number): void {
    if (this.disposed || this.reconnectTimer) return;
    // Only reconnect while something still cares about the stream.
    if (this.topics.size === 0 && this.outbound.length === 0) return;
    const delay = quickMs ?? this.backoff;
    if (quickMs === undefined) this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.ensureOpen();
    }, delay);
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== "string") return;
    // Cheap topic pre-check for unsubscribed pty data frames.
    if (
      trySkipUnsubscribedPtyData(raw, (topic) => this.topics.has(topic)) === "skip"
    ) {
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const kind = typeof frame.kind === "string" ? frame.kind : "";
    if (kind === "data") {
      const id = typeof frame.id === "string" ? frame.id : "";
      if (!this.topics.has(`pty:data:${id}`)) return;
      let b64 = typeof frame.b64 === "string" ? frame.b64 : "";
      const end = typeof frame.end === "number" && Number.isSafeInteger(frame.end) ? frame.end : undefined;
      const replay = frame.replay === true;
      const flowVersion = typeof frame.flowVersion === "number" ? frame.flowVersion : undefined;
      const generation = typeof frame.generation === "string" ? frame.generation : undefined;
      const subscription = typeof frame.subscription === "string" ? frame.subscription : undefined;

      if (generation !== undefined) {
        const lastGen = this.ptyGenerations.get(id);
        if (lastGen !== generation) {
          this.ptyGenerations.set(id, generation);
          this.ptyEnds.delete(id);
          this.awaitingReplay.delete(id);
          this.gapResyncSent.delete(id);
          this.unresolvedGaps.delete(id);
          this.gapExitReconnects.delete(id);
        }
      } else if (this.ptyGenerations.has(id)) {
        this.ptyGenerations.delete(id);
        this.ptyEnds.delete(id);
        this.awaitingReplay.delete(id);
        this.gapResyncSent.delete(id);
        this.unresolvedGaps.delete(id);
        this.gapExitReconnects.delete(id);
      }

      if (replay || end === undefined) {
        this.awaitingReplay.delete(id);
      } else if (this.awaitingReplay.has(id)) {
        return; // stale live frame ahead of this mount's replay boundary
      }
      if (end !== undefined) {
        let bytes: string;
        try {
          bytes = atob(b64);
        } catch {
          return;
        }
        const start = end - bytes.length;
        const seen = this.ptyEnds.get(id) ?? 0;
        if (end <= seen) return;
        if (start > seen) {
          // A replay past the cursor is the runtime saying the ring buffer
          // cannot cover the hole. Replace; do not append the tail. The
          // runtime also leads with RIS in a data frame that has no `end`
          // so an older client, which ignores kind "resync" and appends
          // every data frame, still clears the screen.
          if (replay && seen > 0) {
            this.ptyEnds.set(id, end);
            this.noteGapFilled(id);
            if (flowVersion === 1) {
              this.emit(`pty:data:${id}`, {
                id,
                b64: btoa(STREAM_RESET),
                replay,
                flowVersion,
                generation,
                subscription,
                isSynthetic: true,
              });
              this.emit(`pty:data:${id}`, {
                id,
                b64,
                end,
                replay,
                flowVersion,
                generation,
                subscription,
                isSynthetic: false,
              });
            } else {
              const reset = bytes.startsWith(STREAM_RESET) ? bytes : STREAM_RESET + bytes;
              this.emit(`pty:data:${id}`, {
                id,
                b64: btoa(reset),
                end,
                replay,
                flowVersion,
                generation,
                subscription,
                isSynthetic: true,
              });
            }
            return;
          }
          if (replay) {
            this.ptyEnds.set(id, end);
            this.noteGapFilled(id);
            this.emit(`pty:data:${id}`, {
              id,
              b64,
              end,
              replay,
              flowVersion,
              generation,
              subscription,
            });
            return;
          }
          this.unresolvedGaps.add(id);
          if (!this.gapResyncSent.has(id)) {
            this.gapResyncSent.add(id);
            this.sendFrame({ kind: "resync", id });
          } else {
            // A second live hole means resync was not honored. Reconnect.
            // Do not wait for that second hole when the next frame is exit.
            this.gapResyncSent.delete(id);
            try {
              this.ws?.close();
            } catch {
              // onclose reconnects
            }
          }
          return;
        }
        b64 = btoa(bytes.slice(Math.max(0, seen - start)));
        this.ptyEnds.set(id, end);
        this.noteGapFilled(id);
      }
      this.emit(`pty:data:${id}`, {
        id,
        b64,
        end,
        replay,
        flowVersion,
        generation,
        subscription,
      });
    } else if (kind === "resync") {
      // Explicit discontinuity marker. The following replay carries the bytes.
      // Older runtimes never send this kind; ignore it rather than moving the cursor.
      return;
    } else if (kind === "exit") {
      const id = typeof frame.id === "string" ? frame.id : "";
      if (id && this.unresolvedGaps.has(id)) {
        // Baseline runtimes ignore kind "resync". One gap followed by exit
        // never produces a second live hole, so reconnect now. Attach replay
        // fills the retained bytes and then repeats the exit.
        this.recoverUnresolvedExit(id);
        return;
      }
      this.emit(`pty:exit:${id}`, { id });
    } else if (kind === "event") {
      const event = typeof frame.event === "string" ? frame.event : "";
      if (!event) return;
      const payloadStr = typeof frame.payload === "string" ? frame.payload : "null";
      let payload: unknown = null;
      try {
        payload = JSON.parse(payloadStr);
      } catch {
        payload = null;
      }
      this.emit(event, payload);
    }
  }

  private noteGapFilled(id: string): void {
    this.gapResyncSent.delete(id);
    this.unresolvedGaps.delete(id);
    this.gapExitReconnects.delete(id);
  }

  /**
   * Recover a hole an older runtime left open. One reconnect uses attach
   * replay, which that runtime already sends. A second exit with the hole
   * still open is reported in the stream, then the exit is delivered.
   */
  private recoverUnresolvedExit(id: string): void {
    const attempts = this.gapExitReconnects.get(id) ?? 0;
    if (attempts < 1 && this.ws && this.ws.readyState === WS_OPEN) {
      this.gapExitReconnects.set(id, attempts + 1);
      this.gapResyncSent.delete(id);
      try {
        this.ws.close();
      } catch {
        // onclose reconnects
      }
      return;
    }
    this.unresolvedGaps.delete(id);
    this.gapResyncSent.delete(id);
    this.gapExitReconnects.delete(id);
    this.emit(`pty:data:${id}`, { id, b64: btoa(MISSING_OUTPUT) });
    this.emit(`pty:exit:${id}`, { id });
  }

  private emit(topic: string, payload: unknown): void {
    const set = this.topics.get(topic);
    if (!set) return;
    for (const cb of [...set]) cb(payload);
  }
}

// ---------------------------------------------------------------------------
// HttpTransport — browser implementation of the Transport seam.
// ---------------------------------------------------------------------------

export interface HttpTransportOptions {
  fetchImpl?: typeof fetch;
  WebSocketCtor?: WsCtor;
  endpoints?: TransportEndpoints;
  /** Initial reconnect backoff (ms); doubles up to a cap. */
  reconnectMs?: number;
  /** Where a socket's ticket comes from (tests). */
  requestTicket?: () => string | Promise<string>;
}

export class HttpTransport implements Transport {
  private readonly fetchImpl: typeof fetch;
  private readonly wsCtor: WsCtor | undefined;
  private readonly endpoints: TransportEndpoints;
  private readonly hub: WsHub;
  private readonly offResume: () => void;

  constructor(opts: HttpTransportOptions = {}) {
    const resolvedFetch =
      opts.fetchImpl ??
      (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
    if (!resolvedFetch) {
      // Bootstrap failure — getTransport() catches this and falls back to NullTransport.
      throw new Error("HttpTransport: no fetch implementation available");
    }
    this.fetchImpl = resolvedFetch;
    this.wsCtor =
      opts.WebSocketCtor ??
      ((globalThis as { WebSocket?: WsCtor }).WebSocket as WsCtor | undefined);

    this.endpoints = opts.endpoints ?? browserEndpoints();

    const requestTicket = opts.requestTicket ?? (() => requestWsTicket({ fetchImpl: this.fetchImpl }));
    const socketUrl = (ticket: string) =>
      `${this.endpoints.wsUrl}?${new URLSearchParams({ ticket, scoped: "1" })}`;
    this.hub = new WsHub(
      () => {
        const ticket = requestTicket();
        return typeof ticket === "string" ? socketUrl(ticket) : ticket.then(socketUrl);
      },
      () => this.wsCtor,
      opts.reconnectMs ?? 1000,
      undefined,
      undefined,
      () => void checkSession(this.fetchImpl),
    );
    this.offResume = onPageResume(() => this.hub.wake());
  }

  async call<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    // pty_ack rides the shared WS as a flow-control frame, not an HTTP call.
    if (name === "pty_ack") {
      const id = typeof args?.id === "string" ? args.id : "";
      if (id) {
        if (
          args?.flowVersion === 1 &&
          typeof args?.end === "number" &&
          typeof args?.generation === "string" &&
          typeof args?.subscription === "string"
        ) {
          this.hub.sendAck({
            id,
            end: args.end,
            flowVersion: 1,
            generation: args.generation,
            subscription: args.subscription,
          });
        } else {
          this.hub.sendAck(id);
        }
      }
      return undefined as T;
    }
    // termhost_mode has no HTTP twin: a browser is ALWAYS daemon-hosted (no LOCAL mode).
    if (name === "termhost_mode") {
      return { active: true } as T;
    }

    const route = HTTP_ROUTES[name];
    if (!route) {
      warnNoRoute(name, "no HTTP_ROUTES entry");
      throw new TransportUnavailableError(name);
    }

    // F-E: every viewer write carries this tab's identity plus the
    // negotiated protocol version, so the runtime can enforce the single
    // resize/input owner and refuse an un-negotiated writer. Explicit values
    // always win; PM scripts bypass this transport untouched.
    let effectiveArgs = args;
    if (VIEWER_WRITE_COMMANDS.has(name)) {
      effectiveArgs = { ...args };
      if (effectiveArgs.viewer === undefined) effectiveArgs.viewer = getViewerId();
      if (effectiveArgs.viewerVersion === undefined) {
        effectiveArgs.viewerVersion = VIEWER_PROTOCOL_VERSION;
      }
    }

    const url = this.buildUrl(route, effectiveArgs);
    const headers: Record<string, string> = {};
    if (route.method !== "GET") {
      headers["content-type"] = "application/json";
      headers["X-Meridian-Client"] = "cockpit";
    }
    const init = {
      method: route.method,
      headers,
      // A release sent from pagehide must outlive the unloading document, or
      // the reloaded page finds its own tiles still owned by the dead one.
      ...(name === "pty_release" ? { keepalive: true } : {}),
      ...(route.method !== "GET"
        ? {
            body: JSON.stringify(
              name === "pty_start"
                ? serializePtyStartArgs(effectiveArgs)
                : snakeArgs(effectiveArgs),
            ),
          }
        : {}),
    };

    let res: Response;
    try {
      res = await requestBridge(url, init, { fetchImpl: this.fetchImpl });
    } catch (error) {
      if (error instanceof HttpTransportError && error.status === 404) {
        warnNoRoute(name, `daemon 404 on ${route.method} ${route.path}`);
      }
      throw error;
    }
    if (route.void) return undefined as T;
    const body = (await res.json()) as unknown;
    return unwrapResponse(body, route.unwrap) as T;
  }

  async subscribe(topic: string, cb: (payload: unknown) => void): Promise<() => void> {
    return this.hub.subscribe(topic, cb);
  }

  /** F-E: observe stream reopens so the tile can revalidate ownership first. */
  addReconnectListener(cb: () => void): () => void {
    return this.hub.addReconnectListener(cb);
  }

  assetUrl(path: string): string {
    // TODO(stage-2): daemon asset route — for now the path passes through.
    return path;
  }

  /** Tear down the shared WS + snapshot poller (tests / hot-reload). Not part of the Transport interface. */
  dispose(): void {
    this.offResume();
    this.hub.dispose();
  }

  /** Test seam — underlying WsHub. */
  getHubForTesting(): WsHub {
    return this.hub;
  }

  private buildUrl(route: RouteSpec, args: Record<string, unknown>): string {
    const base = `${this.endpoints.httpBase}${route.path}`;
    if (route.method === "GET") {
      return `${base}${queryString(snakeArgs(args))}`;
    }
    return base;
  }
}
