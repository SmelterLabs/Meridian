import { describe, expect, it, vi } from "vitest";

import { createSequencedTick, startVisiblePoll } from "./visiblePoll";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createSequencedTick (R08)", () => {
  it("visibility/account bursts retain one timer and cleanup silences pending work", async () => {
    vi.useFakeTimers();
    let visible = true, listener: (() => void) | undefined, settle!: () => void;
    const work = vi.fn(() => new Promise<void>((resolve) => settle = resolve));
    const sequenced = createSequencedTick(work);
    const stop = startVisiblePoll({ tick: sequenced.runUnlessInflight, onReturn: sequenced.run,
      isVisible: () => visible, onVisibilityChange: (cb) => { listener = cb; return () => listener = undefined; }, pollMs: 100 });
    try {
      for (let i = 0; i < 20; i++) { sequenced.run(); visible = false; listener?.(); visible = true; listener?.(); }
      await vi.advanceTimersByTimeAsync(1000);
      expect(work).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(1);
      stop(); sequenced.dispose(); settle(); await vi.advanceTimersByTimeAsync(0);
      expect(work).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0); expect(listener).toBeUndefined();
    } finally { stop(); sequenced.dispose(); vi.useRealTimers(); }
  });
  it("coalesces 20 on-demand events and scheduled ticks into one latest pending refresh", async () => {
    const resolve: (() => void)[] = []; const applied: number[] = [];
    let active = 0, maxActive = 0;
    const sequenced = createSequencedTick(async (latest) => {
      const id = resolve.length;
      active++; maxActive = Math.max(maxActive, active);
      await new Promise<void>((done) => resolve.push(done));
      active--; if (latest()) applied.push(id);
    });
    sequenced.run();
    for (let i = 0; i < 20; i++) { sequenced.run(); sequenced.runUnlessInflight(); }
    expect(resolve).toHaveLength(1);
    resolve[0](); await flush();
    expect(applied).toEqual([]); expect(resolve).toHaveLength(2);
    resolve[1](); await flush(); expect(applied).toEqual([1]);
    expect(maxActive).toBe(1); expect(resolve).toHaveLength(2); sequenced.dispose();
  });

  it("dispose invalidates the active operation and prevents a queued refresh or later calls", async () => {
    let settle!: () => void; const applied = vi.fn();
    const work = vi.fn(async (latest: () => boolean) => { await new Promise<void>((done) => settle = done); if (latest()) applied(); });
    const sequenced = createSequencedTick(work);
    sequenced.run(); sequenced.run(); sequenced.dispose();
    settle(); await flush(); sequenced.run(); sequenced.runUnlessInflight();
    expect(work).toHaveBeenCalledTimes(1); expect(applied).not.toHaveBeenCalled();
  });

  it("a rejected active operation still starts the newest queued refresh", async () => {
    let reject!: (error: Error) => void;
    const work = vi.fn().mockImplementationOnce(() => new Promise((_resolve, fail) => reject = fail)).mockResolvedValue(undefined);
    const sequenced = createSequencedTick(work);
    sequenced.run(); sequenced.run(); reject(new Error("fixture rejection")); await flush();
    expect(work).toHaveBeenCalledTimes(2);
    sequenced.runUnlessInflight(); await flush(); expect(work).toHaveBeenCalledTimes(3); sequenced.dispose();
  });
  it("discards an older run that resolves after a newer one", async () => {
    const applied: string[] = [];
    const gates: Array<(value: string) => void> = [];
    const sequenced = createSequencedTick((isLatest) => {
      const tag = `run-${gates.length}`;
      return new Promise<string>((resolve) => gates.push(resolve)).then((value) => {
        if (isLatest()) applied.push(`${tag}:${value}`);
      });
    });

    sequenced.run();
    sequenced.run();
    expect(gates).toHaveLength(1);
    gates[0]("old");
    await flush();
    expect(applied).toEqual([]);
    expect(gates).toHaveLength(2);
    gates[1]("new");
    await flush();
    expect(applied).toEqual(["run-1:new"]);
  });

  it("skips scheduled ticks while work is in flight, then runs again", async () => {
    const work = vi.fn((_isLatest: () => boolean) => new Promise<never>(() => {}));
    const sequenced = createSequencedTick(work);

    sequenced.runUnlessInflight();
    sequenced.runUnlessInflight();
    sequenced.runUnlessInflight();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("an on-demand run invalidates immediately then queues behind actual work", async () => {
    const applied: string[] = [];
    const gates: Array<(value: string) => void> = [];
    const sequenced = createSequencedTick((isLatest) =>
      new Promise<string>((resolve) => gates.push(resolve)).then((value) => {
        if (isLatest()) applied.push(value);
      }),
    );

    sequenced.runUnlessInflight();
    sequenced.run();
    expect(gates).toHaveLength(1);
    gates[0]("stale-poll");
    await flush();
    expect(applied).toEqual([]);
    expect(gates).toHaveLength(2);
    gates[1]("save-refresh");
    await flush();
    expect(applied).toEqual(["save-refresh"]);
  });

  it("synchronous work and failures never wedge the sequencer", async () => {
    const calls: string[] = [];
    const sequenced = createSequencedTick((isLatest) => {
      calls.push(isLatest() ? "latest" : "stale");
    });
    sequenced.runUnlessInflight();
    await flush();
    sequenced.runUnlessInflight();
    await flush();
    expect(calls).toEqual(["latest", "latest"]);

    let attempt = 0;
    const failing = createSequencedTick(() => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("boom"));
      return undefined;
    });
    failing.runUnlessInflight();
    await flush();
    failing.runUnlessInflight();
    await flush();
    expect(attempt).toBe(2);
  });

  it("a visibility-return tick never applies over a newer on-demand refresh", async () => {
    const applied: string[] = [];
    const gates: Array<(value: string) => void> = [];
    const sequenced = createSequencedTick((isLatest) =>
      new Promise<string>((resolve) => gates.push(resolve)).then((value) => {
        if (isLatest()) applied.push(value);
      }),
    );

    let visible = true;
    let visibilityListener: (() => void) | undefined;
    const stop = startVisiblePoll({
      tick: () => sequenced.runUnlessInflight(),
      isVisible: () => visible,
      onVisibilityChange: (cb) => {
        visibilityListener = cb;
        return () => {
          visibilityListener = undefined;
        };
      },
      pollMs: 5_000,
    });
    try {
      expect(gates).toHaveLength(1);
      // Hide, then return while the first read is still unresolved: the
      // scheduled retry is skipped, not stacked.
      visible = false;
      visibilityListener?.();
      visible = true;
      visibilityListener?.();
      expect(gates).toHaveLength(1);
      // An on-demand refresh always runs and wins.
      sequenced.run();
      expect(gates).toHaveLength(1);
      gates[0]("stale");
      await flush();
      expect(applied).toEqual([]);
      expect(gates).toHaveLength(2);
      gates[1]("refresh");
      await flush();
      expect(applied).toEqual(["refresh"]);
    } finally {
      stop();
    }
  });

  it("a visibility return starts a fresh generation while a read is in flight", async () => {
    const applied: string[] = [];
    const gates: Array<(value: string) => void> = [];
    const sequenced = createSequencedTick((isLatest) =>
      new Promise<string>((resolve) => gates.push(resolve)).then((value) => {
        if (isLatest()) applied.push(value);
      }),
    );

    let visible = true;
    let visibilityListener: (() => void) | undefined;
    const stop = startVisiblePoll({
      tick: () => sequenced.runUnlessInflight(),
      onReturn: () => sequenced.run(),
      isVisible: () => visible,
      onVisibilityChange: (cb) => {
        visibilityListener = cb;
        return () => {
          visibilityListener = undefined;
        };
      },
      pollMs: 5_000,
    });
    try {
      expect(gates).toHaveLength(1);
      visible = false;
      visibilityListener?.();
      visible = true;
      visibilityListener?.();
      // The return starts a NEW generation even though the first read is
      // still pending; the pre-hide response then goes stale.
      expect(gates).toHaveLength(1);
      gates[0]("pre-hide");
      await flush();
      expect(applied).toEqual([]);
      expect(gates).toHaveLength(2);
      gates[1]("fresh");
      await flush();
      expect(applied).toEqual(["fresh"]);
    } finally {
      stop();
    }
  });

  it("visibility return defaults to tick when onReturn is omitted", () => {
    let ticks = 0;
    let visible = true;
    let listener: (() => void) | undefined;
    const stop = startVisiblePoll({
      tick: () => {
        ticks += 1;
      },
      isVisible: () => visible,
      onVisibilityChange: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      pollMs: 5_000,
    });
    try {
      expect(ticks).toBe(1);
      visible = false;
      listener?.();
      visible = true;
      listener?.();
      expect(ticks).toBe(2);
    } finally {
      stop();
    }
  });

  it("never stacks intervals across rapid hide/show cycles", () => {
    vi.useFakeTimers();
    try {
      let ticks = 0;
      let visible = true;
      let listener: (() => void) | undefined;
      const stop = startVisiblePoll({
        tick: () => {
          ticks += 1;
        },
        isVisible: () => visible,
        onVisibilityChange: (cb) => {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
        pollMs: 1_000,
      });
      try {
        expect(ticks).toBe(1);
        for (let i = 0; i < 3; i += 1) {
          visible = false;
          listener?.();
          visible = true;
          listener?.();
        }
        expect(ticks).toBe(4);
        // Exactly one interval is armed no matter how often the tab returned.
        vi.advanceTimersByTime(1_000);
        expect(ticks).toBe(5);
        vi.advanceTimersByTime(1_000);
        expect(ticks).toBe(6);
      } finally {
        stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop silences the timer and unsubscribes the visibility callback", () => {
    vi.useFakeTimers();
    try {
      let ticks = 0;
      let returns = 0;
      let visible = true;
      let listener: (() => void) | undefined;
      let unsubscribed = false;
      const stop = startVisiblePoll({
        tick: () => {
          ticks += 1;
        },
        onReturn: () => {
          returns += 1;
        },
        isVisible: () => visible,
        onVisibilityChange: (cb) => {
          listener = cb;
          return () => {
            listener = undefined;
            unsubscribed = true;
          };
        },
        pollMs: 1_000,
      });
      expect(ticks).toBe(1);
      stop();
      expect(unsubscribed).toBe(true);
      visible = false;
      listener?.();
      visible = true;
      listener?.();
      vi.advanceTimersByTime(10_000);
      expect(ticks).toBe(1);
      expect(returns).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
