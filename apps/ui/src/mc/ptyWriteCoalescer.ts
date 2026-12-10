export type PtyWriteFn = (bytes: Uint8Array, onComplete?: () => void) => void;

export type PtyWriteCoalescer = {
  /** Queue a decoded chunk. Optional ack receives the flushed batch's total byte length once. */
  enqueue(bytes: Uint8Array, onAck?: (totalBytes: number) => void): void;
  /** Synchronously write any pending bytes (also used by dispose). */
  flush(): void;
  dispose(): void;
};

export const DEFAULT_HIDDEN_FLUSH_MS = 250;
export const DEFAULT_MAX_BATCH_BYTES = 64 * 1024; // 64 KiB conservative batch limit

export type PtyWriteCoalescerOpts = {
  raf?: (cb: FrameRequestCallback) => number;
  cancelRaf?: (id: number) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (id: unknown) => void;
  /** Flush interval when document is hidden (rAF does not fire). Default 250. */
  hiddenFlushMs?: number;
  getVisibility?: () => DocumentVisibilityState | string;
  /**
   * Visibility change subscription seam for testing or lifecycle integration without browser globals.
   * Returns an unsubscribe function.
   */
  onVisibilityChange?: (cb: () => void) => () => void;
  /**
   * Conservative byte bound per batch before immediate synchronous flush. Default 64 KiB (65,536).
   * Note: Bounding the batch size bounds the unwritten byte accumulation queued in this coalescer
   * before calling term.write; this does not claim to bound xterm's internal parser/rendering backlog.
   */
  maxBatchBytes?: number;
};

/**
 * Coalesce many pty data chunks into one term.write per animation frame.
 * Falls back to a timer when the document is hidden so acks never stall.
 * Transitions between visible and hidden states preserve pending work without
 * duplicate schedules, dropped bytes, or duplicate ACKs.
 */
export function createPtyWriteCoalescer(
  write: PtyWriteFn,
  opts?: PtyWriteCoalescerOpts,
): PtyWriteCoalescer {
  const raf =
    opts?.raf ??
    ((cb: FrameRequestCallback) => {
      if (typeof globalThis.requestAnimationFrame === "function") {
        return globalThis.requestAnimationFrame(cb);
      }
      return globalThis.setTimeout(() => cb(0), 0) as unknown as number;
    });
  const cancelRaf =
    opts?.cancelRaf ??
    ((id: number) => {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(id);
      } else {
        globalThis.clearTimeout(id);
      }
    });
  const setT = opts?.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts?.clearTimeoutFn ?? ((id) => clearTimeout(id as any));
  const hiddenFlushMs = opts?.hiddenFlushMs ?? DEFAULT_HIDDEN_FLUSH_MS;
  const maxBatchBytes = opts?.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const getVisibility =
    opts?.getVisibility ??
    (() =>
      typeof document !== "undefined" && document.visibilityState
        ? document.visibilityState
        : "visible");

  const subVisibility =
    opts?.onVisibilityChange ??
    (opts as { subVisibility?: (cb: () => void) => () => void } | undefined)?.subVisibility;

  const chunks: Uint8Array[] = [];
  let queuedBytes = 0;
  let ackHandlers: Array<(totalBytes: number) => void> = [];
  let rafHandle: number | null = null;
  let timerHandle: unknown | null = null;
  let disposed = false;

  function cancelSchedule() {
    if (rafHandle != null) {
      cancelRaf(rafHandle);
      rafHandle = null;
    }
    if (timerHandle != null) {
      clearT(timerHandle);
      timerHandle = null;
    }
  }

  function schedule() {
    if (disposed || chunks.length === 0) return;
    const isHidden = getVisibility() === "hidden";
    if (isHidden) {
      // Transitioning to or currently hidden: cancel any pending RAF so work isn't stranded.
      if (rafHandle != null) {
        cancelRaf(rafHandle);
        rafHandle = null;
      }
      // Ensure one hidden fallback timer is active.
      if (timerHandle == null) {
        timerHandle = setT(() => {
          timerHandle = null;
          flush();
        }, hiddenFlushMs);
      }
    } else {
      // Transitioning to or currently visible: cancel any pending fallback timer.
      if (timerHandle != null) {
        clearT(timerHandle);
        timerHandle = null;
      }
      // Ensure one animation frame callback is active.
      if (rafHandle == null) {
        rafHandle = raf(() => {
          rafHandle = null;
          flush();
        });
      }
    }
  }

  const handleVisibilityTransition = () => {
    if (disposed) return;
    schedule();
  };

  let unsubVisibility: (() => void) | null = null;
  if (typeof subVisibility === "function") {
    unsubVisibility = subVisibility(handleVisibilityTransition);
  } else if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", handleVisibilityTransition);
    unsubVisibility = () => {
      document.removeEventListener("visibilitychange", handleVisibilityTransition);
    };
  }

  function flush() {
    cancelSchedule();
    if (chunks.length === 0) return;

    let total = 0;
    for (const c of chunks) total += c.length;

    let merged: Uint8Array;
    if (chunks.length === 1) {
      merged = chunks[0];
    } else {
      merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
    }
    chunks.length = 0;
    queuedBytes = 0;

    const handlers = ackHandlers;
    ackHandlers = [];

    write(merged, () => {
      // One ack path for the batch: first registered handler (if any) gets the total.
      // All handlers would double-count if each called pty_ack; only the first fires.
      if (handlers.length > 0) {
        handlers[0](total);
      }
    });
  }

  return {
    enqueue(bytes, onAck) {
      if (disposed) return;
      if (!bytes || bytes.length === 0) {
        // Empty chunk still counts as a received frame for flow-control if acked —
        // but a zero-length write is pointless; only record ack intent if non-empty queue.
        if (onAck && chunks.length === 0) {
          // Nothing to flush with; ack immediately with 0 so callers aren't stuck.
          onAck(0);
        }
        return;
      }
      chunks.push(bytes);
      queuedBytes += bytes.length;
      if (onAck) {
        // Only keep the first ack handler for the batch — one ack covers total bytes.
        if (ackHandlers.length === 0) ackHandlers.push(onAck);
      }
      if (queuedBytes >= maxBatchBytes) {
        flush();
      } else {
        schedule();
      }
    },
    flush,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (unsubVisibility) {
        unsubVisibility();
        unsubVisibility = null;
      }
      flush();
      cancelSchedule();
      chunks.length = 0;
      queuedBytes = 0;
      ackHandlers = [];
    },
  };
}
