export type ApplyResize = (cols: number, rows: number) => void;

export type ResizeDebouncer = {
  request(cols: number, rows: number, visible: boolean): void;
  flush(): void;
  invalidate(): void;
  forceApply(cols: number, rows: number): void;
  dispose(): void;
};

export function createResizeDebouncer(
  apply: ApplyResize,
  opts?: {
    colsDelayMs?: number;
    setTimeoutFn?: (fn: () => void, ms: number) => unknown;
    clearTimeoutFn?: (id: unknown) => void;
  },
): ResizeDebouncer {
  const colsDelayMs = opts?.colsDelayMs ?? 100;
  const setT = opts?.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts?.clearTimeoutFn ?? ((id) => clearTimeout(id as any));

  let lastApplied: { cols: number; rows: number } | null = null;
  let pending: { cols: number; rows: number } | null = null;
  let timer: unknown | null = null;
  let disposed = false;

  function cancelTimer() {
    clearT(timer);
    timer = null;
  }

  function applyNow(c: number, r: number) {
    lastApplied = { cols: c, rows: r };
    pending = null;
    cancelTimer();
    apply(c, r);
  }

  function scheduleIfNeeded() {
    if (timer == null) {
      timer = setT(() => {
        timer = null;
        if (pending) {
          const p = pending;
          pending = null;
          lastApplied = p;
          apply(p.cols, p.rows);
        }
      }, colsDelayMs);
    }
  }

  return {
    request(cols: number, rows: number, visible: boolean): void {
      if (disposed) return;
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;

      const sameAsApplied =
        lastApplied !== null && lastApplied.cols === cols && lastApplied.rows === rows;
      if (sameAsApplied) {
        cancelTimer();
        pending = null;
        return;
      }

      if (!visible) {
        pending = { cols, rows };
        return;
      }

      // visible and different from applied
      if (lastApplied === null) {
        // first time: always apply immediately
        applyNow(cols, rows);
        return;
      }

      const colsDiffer = lastApplied.cols !== cols;
      if (!colsDiffer) {
        // only rows differ (or first after base) — immediate (cheap)
        applyNow(cols, rows);
      } else {
        // cols differ: trailing delay, latest wins, single timer (no restart)
        pending = { cols, rows };
        scheduleIfNeeded();
      }
    },

    flush(): void {
      if (disposed) return;
      if (timer != null) {
        clearT(timer);
        timer = null;
      }
      if (pending) {
        const p = pending;
        pending = null;
        lastApplied = p;
        apply(p.cols, p.rows);
      }
    },

    invalidate(): void {
      if (disposed) return;
      lastApplied = null;
    },

    forceApply(cols: number, rows: number): void {
      if (disposed) return;
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
      applyNow(cols, rows);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      cancelTimer();
      pending = null;
      // lastApplied left as-is; further calls no-op per contract
    },
  };
}
