export type TermResizeCoalescer = {
  /** Schedule a resize; multiple calls in one frame collapse to the last geometry. */
  request(cols: number, rows: number): void;
  /** Apply any pending resize immediately (dispose / tests). */
  flush(): void;
  dispose(): void;
};

export type TermResizeCoalescerOpts = {
  raf?: (cb: FrameRequestCallback) => number;
  cancelRaf?: (id: number) => void;
};

/**
 * Coalesce term.resize behind requestAnimationFrame.
 * Never calls resize with unchanged cols+rows.
 */
export function createTermResizeCoalescer(
  resize: (cols: number, rows: number) => void,
  opts?: TermResizeCoalescerOpts,
): TermResizeCoalescer {
  const raf =
    opts?.raf ??
    ((cb: FrameRequestCallback) => {
      if (typeof globalThis.requestAnimationFrame === "function") {
        return globalThis.requestAnimationFrame(cb);
      }
      // Node / tests without rAF: 0-delay timer so fake timers still flush.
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

  let lastApplied: { cols: number; rows: number } | null = null;
  let pending: { cols: number; rows: number } | null = null;
  let rafHandle: number | null = null;
  let disposed = false;

  function cancelSchedule() {
    if (rafHandle != null) {
      cancelRaf(rafHandle);
      rafHandle = null;
    }
  }

  function applyPending() {
    rafHandle = null;
    if (!pending) return;
    const { cols, rows } = pending;
    pending = null;
    if (lastApplied && lastApplied.cols === cols && lastApplied.rows === rows) {
      return;
    }
    lastApplied = { cols, rows };
    resize(cols, rows);
  }

  return {
    request(cols, rows) {
      if (disposed) return;
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
      if (lastApplied && lastApplied.cols === cols && lastApplied.rows === rows && !pending) {
        return;
      }
      pending = { cols, rows };
      if (rafHandle == null) {
        rafHandle = raf(() => applyPending());
      }
    },
    flush() {
      if (disposed) return;
      cancelSchedule();
      applyPending();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelSchedule();
      pending = null;
    },
  };
}
