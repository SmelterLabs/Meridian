/**
 * What one mounted terminal sends to its program, in the order it was typed.
 *
 * Each write leaves at once, without waiting for the answer to the one before: waiting would add a round trip
 * to every key on a slow link. The writes travel as separate requests, which can overtake each other, so each
 * carries this terminal's stream name, its number, and the number of the oldest write still unanswered; the
 * Bridge forwards them in that order (`apps/bridge/src/pty-write-order.ts`). The rules and their reasons are in
 * `docs/terminals.md`, "Input and ownership".
 */

/**
 * Writes sent and not yet answered at one time. It is the number of connections a browser opens to one host:
 * past it the browser would queue the requests itself, one per key, and a held key then runs seconds behind.
 * What is typed meanwhile is joined and leaves as one write when an answer comes back.
 */
export const MAX_OPEN_WRITES = 6;
/**
 * A write unanswered this long is no longer waited for: it frees its place, and later writes stop naming it as
 * the one to be forwarded first. Its own answer, when it comes, is still reported.
 */
export const WRITE_ANSWER_WAIT_MS = 5_000;
/** Waiting text is joined into one write up to this length; a paste longer than this is sent as it is. */
const MAX_JOINED_LENGTH = 16 * 1024;

export interface PtyWriteOrder {
  orderStream: string;
  orderSeq: number;
  orderBase: number;
}

export interface PtyWriteQueue {
  write(data: string): void;
  /** Forgets the text that has not been sent: this tile no longer controls the terminal. */
  dropWaiting(): void;
  /** Nothing waiting is sent after this. */
  dispose(): void;
}

function newStreamName(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createPtyWriteQueue(options: {
  /** Sends one write; rejects when it failed. */
  send: (data: string, order: PtyWriteOrder) => Promise<unknown>;
  onError: (error: unknown) => void;
  /** Asked before text that had to wait is sent: when false, the waiting text is dropped. */
  maySend: () => boolean;
}): PtyWriteQueue {
  const stream = newStreamName();
  /** Sent and unanswered, oldest first. */
  const open = new Map<number, ReturnType<typeof setTimeout>>();
  let waiting: string[] = [];
  let nextSeq = 0;
  let disposed = false;

  const settle = (seq: number): void => {
    const timer = open.get(seq);
    if (timer === undefined) return;
    clearTimeout(timer);
    open.delete(seq);
    if (waiting.length === 0) return;
    // Typed while this tile could write. Sending it after a take-over, a lost connection or a close would
    // put old keys in front of a program that has moved on.
    if (disposed || !options.maySend()) {
      waiting = [];
      return;
    }
    while (waiting.length > 0 && open.size < MAX_OPEN_WRITES) sendNow(waiting.shift()!);
  };

  const sendNow = (data: string): void => {
    const seq = nextSeq++;
    const oldest = open.keys().next();
    const order = { orderStream: stream, orderSeq: seq, orderBase: oldest.done ? seq : oldest.value };
    open.set(seq, setTimeout(() => settle(seq), WRITE_ANSWER_WAIT_MS));
    options.send(data, order).then(
      () => settle(seq),
      (error: unknown) => {
        // Reported first: a refusal because another viewer took the terminal makes this tile read-only,
        // and the text still waiting must then be dropped, not sent.
        try {
          options.onError(error);
        } finally {
          settle(seq);
        }
      },
    );
  };

  return {
    write(data) {
      if (disposed) return;
      if (waiting.length === 0 && open.size < MAX_OPEN_WRITES) {
        sendNow(data);
        return;
      }
      const last = waiting.length - 1;
      if (last >= 0 && waiting[last]!.length + data.length <= MAX_JOINED_LENGTH) waiting[last] += data;
      else waiting.push(data);
    },
    dropWaiting() {
      waiting = [];
    },
    dispose() {
      disposed = true;
      waiting = [];
      for (const timer of open.values()) clearTimeout(timer);
      open.clear();
    },
  };
}
