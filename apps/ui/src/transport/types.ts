export interface Transport {
  call<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  subscribe(topic: string, cb: (payload: unknown) => void): Promise<() => void>;
  assetUrl(path: string): string;
  /**
   * F-E: fired after the event stream reopens (not on first open) so tiles
   * can revalidate ownership before allowing input. Absent on transports
   * without a reconnecting stream.
   */
  addReconnectListener?(cb: () => void): () => void;
}

/**
 * Thrown when a transport has no route for a command (e.g. HttpTransport asked
 * for a command with no daemon HTTP/WS twin, or NullTransport used at all).
 * Typed + catchable so callers can distinguish "no route" from a real daemon error.
 * Lives here (not index.ts) so HttpTransport can import it without a circular dep.
 */
export class TransportUnavailableError extends Error {
  constructor(readonly command: string) {
    super(`Transport is unavailable for command: ${command}`);
    this.name = "TransportUnavailableError";
  }
}

/**
 * Thrown for a non-OK daemon HTTP response. `message` is the response's
 * `error` field (or the raw body / status line), and `body` is the parsed
 * JSON error envelope when the daemon sent one — callers read typed fields
 * (e.g. the Bridge's fail-closed /projects diagnostic) off it instead of
 * re-parsing the message.
 */
export class HttpTransportError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "HttpTransportError";
  }
}
