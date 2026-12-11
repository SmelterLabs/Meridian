import { isDocumentVisible, onPageResume, type PageResume } from "../visibility";
import { HttpTransportError } from "./types";

/** Wait before each automatic reopen after a drop; the last delay repeats. */
export const RECONNECT_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000, 10_000];
/** The Bridge writes a keep-alive line on every live stream this often (`STREAM_HEARTBEAT_MS` in the Bridge). */
export const STREAM_HEARTBEAT_MS = 5_000;
/** A stream that should carry keep-alives and has been silent this long is dead, however open it looks. */
export const STREAM_STALE_MS = 12_000;
/** A stream must stay up this long before the next drop starts again from the shortest delay. */
export const STREAM_STABLE_MS = 5_000;

/**
 * The sentence the Bridge itself gave for refusing a stream (the CLI could not be started, the task is gone,
 * too many streams), or "" when the failure is the network: a cut connection, a Bridge that is not answering,
 * or a gateway's own error page. Asking again after a refusal gets the same answer, so only the network is
 * retried by timer.
 */
export function bridgeRefusal(failure: unknown): string {
  if (!(failure instanceof HttpTransportError) || (failure.status ?? 0) < 400) return "";
  if (Object.keys(failure.body).length === 0 || failure.message.startsWith("Daemon HTTP")) return "";
  return failure.message.trim();
}

export type LiveStreamAttempt =
  /** The first open after `start()`. */
  | "start"
  /** A timed reopen after a drop. */
  | "retry"
  /** The person came back to the page while the stream was down. */
  | "resume"
  /** The stream looked open but had gone silent: it is replaced without ever having reported a drop. */
  | "stale";

export interface LiveStreamHandlers {
  /** Opens one stream and settles when it ends. Call `beat` for every chunk read, with `true` when the chunk
   *  held a keep-alive line. */
  open(signal: AbortSignal, beat: (keepAlive: boolean) => void): Promise<void>;
  /** A stream ended or failed without being stopped on purpose. Return `false` to stop reopening by timer
   *  (a refusal that says why); the person coming back to the page still tries once more. */
  onDrop(failure: unknown): boolean;
  /** An open is about to start. */
  onAttempt?(kind: LiveStreamAttempt): void;
}

export interface LiveStreamEnv {
  isVisible(): boolean;
  onResume(cb: (resume: PageResume) => void): () => void;
}

const browserEnv: LiveStreamEnv = { isVisible: isDocumentVisible, onResume: onPageResume };

/**
 * Keeps one long-lived Bridge stream open. Phones and tablets freeze a backgrounded page and drop its
 * connections, so a stream reopens by itself: after a drop with capped backoff, at once when the person
 * returns to the page, and when a stream that still looks open has stopped carrying keep-alives. Nothing
 * is retried while the page is hidden. Every stream the Bridge serves starts with a full snapshot, so
 * reopening one never loses anything.
 */
export class LiveStream {
  private attempt: AbortController | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private staleTimer: ReturnType<typeof setTimeout> | undefined;
  private offResume: (() => void) | undefined;
  private running = false;
  private delayIndex = 0;
  private liveSince: number | null = null;
  private lastByteAt = 0;
  /** Sticky: once this Bridge has shown it sends keep-alives, silence means a dead stream. */
  private keepAlives = false;

  constructor(
    private readonly handlers: LiveStreamHandlers,
    private readonly env: LiveStreamEnv = browserEnv,
  ) {}

  /** True while the current stream has delivered bytes and has not ended. */
  get live(): boolean {
    return this.liveSince !== null;
  }

  start(): void {
    this.stop();
    this.running = true;
    this.delayIndex = 0;
    this.offResume = this.env.onResume((resume) => this.resume(resume));
    this.begin("start");
  }

  stop(): void {
    this.running = false;
    this.offResume?.();
    this.offResume = undefined;
    this.clearTimers();
    this.abortAttempt();
  }

  private clearTimers(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    if (this.staleTimer !== undefined) clearTimeout(this.staleTimer);
    this.retryTimer = undefined;
    this.staleTimer = undefined;
  }

  private abortAttempt(): void {
    this.attempt?.abort();
    this.attempt = undefined;
    this.liveSince = null;
  }

  private begin(kind: LiveStreamAttempt): void {
    this.clearTimers();
    this.abortAttempt();
    const attempt = this.attempt = new AbortController();
    this.handlers.onAttempt?.(kind);
    // `onAttempt` may have stopped or restarted the stream.
    if (this.attempt !== attempt) return;
    const beat = (keepAlive: boolean) => {
      if (this.attempt !== attempt) return;
      this.lastByteAt = Date.now();
      if (this.liveSince === null) {
        this.liveSince = this.lastByteAt;
        this.watch();
      }
      if (keepAlive && !this.keepAlives) {
        this.keepAlives = true;
        this.watch();
      }
    };
    const ended = (failure?: unknown) => {
      if (this.attempt !== attempt || attempt.signal.aborted) return;
      this.dropped(failure);
    };
    let opening: Promise<void>;
    try {
      opening = this.handlers.open(attempt.signal, beat);
    } catch (failure) {
      opening = Promise.reject(failure);
    }
    void opening.then(() => ended(), ended);
  }

  private dropped(failure: unknown): void {
    const stable = this.liveSince !== null && Date.now() - this.liveSince >= STREAM_STABLE_MS;
    this.clearTimers();
    this.attempt = undefined;
    this.liveSince = null;
    if (stable) this.delayIndex = 0;
    const retry = this.handlers.onDrop(failure);
    // `onDrop` may have stopped or restarted the stream.
    if (!this.running || this.attempt) return;
    // Refused, or nobody is looking: no timer. The return to the page reopens (`resume`).
    if (!retry || !this.env.isVisible()) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this.delayIndex, RECONNECT_DELAYS_MS.length - 1)]!;
    this.delayIndex++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.running) return;
      // The page was hidden while this waited: the return reopens, not a timer nobody is watching.
      if (this.env.isVisible()) this.begin("retry");
    }, delay);
  }

  /** Arms the silence check for the current stream, once the Bridge is known to send keep-alives. */
  private watch(): void {
    if (this.staleTimer !== undefined) clearTimeout(this.staleTimer);
    this.staleTimer = undefined;
    if (!this.keepAlives || this.liveSince === null) return;
    const wait = Math.max(0, this.lastByteAt + STREAM_STALE_MS - Date.now());
    this.staleTimer = setTimeout(() => {
      this.staleTimer = undefined;
      if (!this.running || this.liveSince === null) return;
      // Hidden: timers and the network may both be frozen, so silence proves nothing. The return checks.
      if (!this.env.isVisible()) return;
      if (Date.now() - this.lastByteAt >= STREAM_STALE_MS) this.begin("stale");
      else this.watch();
    }, wait);
  }

  private resume({ persisted, wasHidden }: PageResume): void {
    if (!this.running || !this.env.isVisible()) return;
    if (this.liveSince !== null) {
      // A frozen connection can look open after the page wakes. Silence longer than the keep-alives allow,
      // or a page restored from the back/forward cache (its connections were cut), means a new stream.
      if (persisted || Date.now() - this.lastByteAt >= STREAM_STALE_MS) this.begin("stale");
      else this.watch();
      return;
    }
    // An open that began while the page stayed in view is still good (the page's first `pageshow`, the
    // network returning mid-request): leave it.
    if (this.attempt && !wasHidden && !persisted) return;
    // Down, or an open still in flight from before the page was hidden: start again now, from the top.
    this.delayIndex = 0;
    this.begin("resume");
  }
}
