/** Default cadence for visibility-gated polls (roster, stale-bundle probe). */
export const VISIBLE_POLL_MS = 5_000;

export type SequencedTick = {
  /** Invalidate old results immediately; coalesce behind actual in-flight work. */
  run: () => void;
  /** Start work now only if no run from this sequencer is in flight. */
  runUnlessInflight: () => void;
  /** Invalidate results and drop queued work; does not invent network cancellation. */
  dispose: () => void;
};

/**
 * Generation + single-flight guard for async poll work, mirroring the
 * worker-activity poll: `work` receives `isLatest` and must consult it
 * before applying results, so a slow response can never overwrite newer
 * state. Scheduled ticks use `runUnlessInflight`; on-demand refreshes
 * (saved settings, visibility return) use `run` so they always win.
 * At most one underlying operation is active and one latest refresh is queued.
 * A never-settling operation keeps that slot until disposal; no timeout pretends
 * to cancel transport work. Dispose drops the queue and invalidates its result.
 */
export function createSequencedTick(
  work: (isLatest: () => boolean) => void | Promise<unknown>,
): SequencedTick {
  let generation = 0;
  let inFlight: number | null = null;
  let pending = false;
  let disposed = false;

  const start = (id: number) => {
    inFlight = id;
    let result: void | Promise<unknown>;
    try {
      result = work(() => !disposed && id === generation);
    } catch {
      result = undefined;
    }
    void Promise.resolve(result)
      .catch(() => {})
      .finally(() => {
        inFlight = null;
        if (pending && !disposed) {
          pending = false;
          start(generation);
        }
      });
  };

  return {
    run: () => {
      if (disposed) return;
      generation++;
      if (inFlight !== null) pending = true;
      else start(generation);
    },
    runUnlessInflight: () => {
      if (!disposed && inFlight === null) start(++generation);
    },
    dispose: () => { disposed = true; pending = false; generation++; },
  };
}

/**
 * Run `tick` immediately and then every `pollMs` while the document is
 * visible; stop while hidden and resume when the document becomes visible
 * again. The resume runs `onReturn` when given, else `tick`: a visibility
 * return is an on-demand refresh, so callers with a sequencer pass a fresh
 * generation there — a read that stayed pending across hide/show must go
 * stale instead of publishing its pre-hide data as current. At most one
 * interval is ever armed (every arm clears the previous one), and the
 * returned stop silences both the timer and the visibility callback.
 */
export function startVisiblePoll(opts: {
  tick: () => void;
  isVisible: () => boolean;
  onVisibilityChange: (cb: () => void) => () => void;
  pollMs?: number;
  /** Fresh-generation refresh for visibility return; defaults to `tick`. */
  onReturn?: () => void;
}): () => void {
  const pollMs = opts.pollMs ?? VISIBLE_POLL_MS;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopTimer = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const startTimer = () => {
    stopTimer();
    if (!opts.isVisible()) return;
    timer = setInterval(() => {
      if (opts.isVisible()) opts.tick();
    }, pollMs);
  };

  if (opts.isVisible()) opts.tick();
  startTimer();

  const onReturn = opts.onReturn ?? opts.tick;
  const unsub = opts.onVisibilityChange(() => {
    if (opts.isVisible()) {
      onReturn();
      startTimer();
    } else {
      stopTimer();
    }
  });

  return () => {
    unsub();
    stopTimer();
  };
}
