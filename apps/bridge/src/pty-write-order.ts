/**
 * Puts a terminal's writes back in the order they were typed.
 *
 * The page sends each key as its own `POST /pty/write` and does not wait for the one before, so a key is not
 * held back by the round trip of the last. A browser spreads those requests over several connections, and on a
 * link whose delay varies a later one can arrive first. The page therefore numbers the writes of one mounted
 * terminal (`order_stream`, `order_seq`) and names the oldest one it has no answer to yet (`order_base`); this
 * is where they are lined up again. A write is forwarded once every write from `order_base` up to it has been,
 * and one at a time, so the Runtime sees them in that order too.
 *
 * A numbered write that arrives twice is forwarded once: a browser sends a request again by itself when its
 * connection is cut before the answer, and the keys in it would otherwise be typed twice.
 *
 * A write that carries no numbers (an older page, a script) is forwarded as it arrives, as before.
 */

/** How long a write waits for one typed before it that has not arrived. See `docs/terminals.md`, "Input and ownership". */
export const WRITE_ORDER_HOLD_MS = 2_000;
/** A stream's place is forgotten after this long without a write; its next write starts again from its own `order_base`. */
export const WRITE_ORDER_IDLE_MS = 60_000;
/** Writes of one stream held at once; one more forwards them all, in order. */
export const WRITE_ORDER_MAX_HELD = 64;
/** Numbers of one stream remembered, to know a write that arrives a second time. */
export const WRITE_ORDER_REMEMBERED = 512;
/** Streams remembered before idle ones are dropped. */
const SWEEP_ABOVE_STREAMS = 64;
const MAX_STREAM_NAME = 64;

export interface WriteOrderStamp {
  readonly stream: string;
  readonly seq: number;
  readonly base: number;
}

/** The numbers on a write, or null when it has none it can be ordered by. */
export function readWriteOrder(body: Buffer): WriteOrderStamp | null {
  if (!body.includes('"order_stream"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const { order_stream: stream, order_seq: seq, order_base: base } = parsed as Record<string, unknown>;
  if (typeof stream !== "string" || !stream || stream.length > MAX_STREAM_NAME) return null;
  if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(base)) return null;
  if ((base as number) < 0 || (base as number) > (seq as number)) return null;
  return { stream, seq: seq as number, base: base as number };
}

interface Held {
  readonly go: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** A write that arrived, shared by every copy of it. */
interface Arrival {
  /** Whether the Runtime took it, for the latest time it was forwarded. */
  taken: Promise<boolean>;
}

interface Stream {
  /** The lowest number not yet forwarded or given up on. */
  next: number;
  readonly held: Map<number, Held>;
  /** The latest writes that arrived, by number. Oldest first. */
  readonly seen: Map<number, Arrival>;
  /** Forwards run one after another. */
  tail: Promise<unknown>;
  lastUsed: number;
}

/** `repeat`: this write had already arrived and the Runtime took it, so it was not forwarded a second time. */
export type WriteOutcome = "forwarded" | "repeat";

export interface PtyWriteOrder {
  /**
   * Runs `forward` in this write's turn and settles when it has; a write without numbers runs at once.
   * `forward` answers whether the Runtime took the write.
   */
  run(stamp: WriteOrderStamp | null, forward: () => Promise<boolean>): Promise<WriteOutcome>;
}

export function createPtyWriteOrder(options: { holdMs?: number; now?: () => number } = {}): PtyWriteOrder {
  const holdMs = options.holdMs ?? WRITE_ORDER_HOLD_MS;
  const now = options.now ?? Date.now;
  const streams = new Map<string, Stream>();

  const sweep = (): void => {
    if (streams.size <= SWEEP_ABOVE_STREAMS) return;
    const cutoff = now() - WRITE_ORDER_IDLE_MS;
    for (const [name, stream] of streams) {
      if (stream.held.size === 0 && stream.lastUsed < cutoff) streams.delete(name);
    }
  };

  /** Stop waiting for anything below `until`: forward the held writes below it in order, then those that follow without a gap. */
  const release = (stream: Stream, until: number): void => {
    stream.next = Math.max(stream.next, until);
    for (const seq of [...stream.held.keys()].sort((a, b) => a - b)) {
      if (seq > stream.next) break;
      const held = stream.held.get(seq)!;
      stream.held.delete(seq);
      clearTimeout(held.timer);
      stream.next = Math.max(stream.next, seq + 1);
      held.go();
    }
  };

  const remember = (stream: Stream, seq: number, arrival: Arrival, taken: Promise<boolean>): void => {
    arrival.taken = taken.catch(() => false);
    stream.seen.delete(seq);
    stream.seen.set(seq, arrival);
    if (stream.seen.size > WRITE_ORDER_REMEMBERED) stream.seen.delete(stream.seen.keys().next().value!);
  };

  return {
    async run(stamp, forward) {
      if (!stamp) {
        await forward();
        return "forwarded";
      }
      sweep();
      let stream = streams.get(stamp.stream);
      if (!stream) {
        stream = { next: stamp.base, held: new Map(), seen: new Map(), tail: Promise.resolve(), lastUsed: now() };
        streams.set(stamp.stream, stream);
      }
      const current = stream;
      current.lastUsed = now();
      const inTurn = (): Promise<boolean> => {
        const done = current.tail.then(forward);
        current.tail = done.then(() => {}, () => {});
        return done;
      };

      // The same write a second time: a browser sends a request again by itself when its connection is cut
      // before the answer. Forwarding both would type the keys twice.
      const earlier = current.seen.get(stamp.seq);
      if (earlier) {
        // After a failure one waiting copy is forwarded, and the others wait for what becomes of that one.
        let attempt: Promise<boolean>;
        do {
          attempt = earlier.taken;
          if (await attempt) return "repeat";
        } while (earlier.taken !== attempt);
        const again = inTurn();
        remember(current, stamp.seq, earlier, again);
        await again;
        return "forwarded";
      }

      const taken = new Promise<boolean>((resolve, reject) => {
        const go = (): void => { inTurn().then(resolve, reject); };
        // Everything below the page's oldest unanswered write has been answered or has failed there.
        if (stamp.base > current.next) release(current, stamp.base);
        if (stamp.seq > current.next && current.held.size >= WRITE_ORDER_MAX_HELD) release(current, stamp.seq);
        if (stamp.seq <= current.next) {
          // Its turn, or later than its turn (it was given up on): nothing to wait for.
          if (stamp.seq === current.next) current.next = stamp.seq + 1;
          go();
          release(current, current.next);
          return;
        }
        const timer = setTimeout(() => release(current, stamp.seq + 1), holdMs);
        current.held.set(stamp.seq, { go, timer });
      });
      remember(current, stamp.seq, { taken }, taken);
      await taken;
      return "forwarded";
    },
  };
}