import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPtyWriteCoalescer, DEFAULT_HIDDEN_FLUSH_MS, DEFAULT_MAX_BATCH_BYTES } from "./ptyWriteCoalescer";

describe("createPtyWriteCoalescer", () => {
  let writeMock: ReturnType<typeof vi.fn<(bytes: Uint8Array, cb?: () => void) => void>>;
  let activeRafs: Map<number, FrameRequestCallback>;
  let rafId: number;
  let activeTimers: Map<number, { fn: () => void; ms: number }>;
  let timerId: number;
  let visibility: DocumentVisibilityState;
  let visSubscribers: Set<() => void>;

  beforeEach(() => {
    writeMock = vi.fn<(bytes: Uint8Array, cb?: () => void) => void>((_bytes, cb) => {
      cb?.();
    });
    activeRafs = new Map();
    rafId = 0;
    activeTimers = new Map();
    timerId = 0;
    visibility = "visible";
    visSubscribers = new Set();
  });

  afterEach(() => {
    activeRafs.clear();
    activeTimers.clear();
    visSubscribers.clear();
  });

  function make(opts?: {
    maxBatchBytes?: number;
    hiddenFlushMs?: number;
    omitVisibilitySeam?: boolean;
  }) {
    return createPtyWriteCoalescer(writeMock, {
      raf: (cb) => {
        rafId += 1;
        activeRafs.set(rafId, cb);
        return rafId;
      },
      cancelRaf: (id) => {
        activeRafs.delete(id);
      },
      setTimeoutFn: (fn, ms) => {
        timerId += 1;
        activeTimers.set(timerId, { fn, ms });
        return timerId;
      },
      clearTimeoutFn: (id) => {
        activeTimers.delete(id as number);
      },
      getVisibility: () => visibility,
      hiddenFlushMs: opts?.hiddenFlushMs ?? DEFAULT_HIDDEN_FLUSH_MS,
      maxBatchBytes: opts?.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
      onVisibilityChange: opts?.omitVisibilitySeam
        ? undefined
        : (cb) => {
            visSubscribers.add(cb);
            return () => {
              visSubscribers.delete(cb);
            };
          },
    });
  }

  function setVisibility(next: DocumentVisibilityState) {
    visibility = next;
    for (const sub of [...visSubscribers]) {
      sub();
    }
  }

  function triggerRaf() {
    const entries = [...activeRafs.entries()];
    activeRafs.clear();
    for (const [, cb] of entries) {
      cb(0);
    }
  }

  function triggerTimers() {
    const entries = [...activeTimers.entries()];
    activeTimers.clear();
    for (const [, { fn }] of entries) {
      fn();
    }
  }

  it("flushes multiple queued chunks as one concatenated write", () => {
    const c = make();
    c.enqueue(new Uint8Array([1, 2]));
    c.enqueue(new Uint8Array([3]));
    c.enqueue(new Uint8Array([4, 5]));
    expect(writeMock).not.toHaveBeenCalled();

    expect(activeRafs.size).toBe(1);
    triggerRaf();

    expect(writeMock).toHaveBeenCalledTimes(1);
    const written = writeMock.mock.calls[0][0] as Uint8Array;
    expect(Array.from(written)).toEqual([1, 2, 3, 4, 5]);
  });

  it("fires the ack callback once with the batch total byte length", () => {
    const c = make();
    const acks: number[] = [];
    c.enqueue(new Uint8Array([1, 2, 3]), (n) => acks.push(n));
    c.enqueue(new Uint8Array([4, 5]), (n) => acks.push(n));
    triggerRaf();

    // One write -> one terminal write-cb -> coalescer reports total once via a single ack path.
    // First handler receives total, preserving first-handler batch ACK semantics.
    expect(acks).toEqual([5]);
  });

  it("uses the hidden-mode timer instead of rAF when document is hidden", () => {
    visibility = "hidden";
    const c = make();
    c.enqueue(new Uint8Array([9]));
    expect(activeRafs.size).toBe(0);
    expect(activeTimers.size).toBe(1);
    const timer = [...activeTimers.values()][0];
    expect(timer.ms).toBe(250);

    triggerTimers();
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([9]);
  });

  it("flush() writes pending bytes immediately without waiting for rAF", () => {
    const c = make();
    c.enqueue(new Uint8Array([7, 8]));
    expect(writeMock).not.toHaveBeenCalled();
    c.flush();
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([7, 8]);
    expect(activeRafs.size).toBe(0);
  });

  it("dispose flushes pending bytes then ignores further enqueues", () => {
    const c = make();
    c.enqueue(new Uint8Array([1]));
    c.dispose();
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([1]);

    writeMock.mockClear();
    c.enqueue(new Uint8Array([2]));
    expect(writeMock).not.toHaveBeenCalled();
    expect(activeRafs.size).toBe(0);
  });

  it("does not write when flushed with an empty queue", () => {
    const c = make();
    c.flush();
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("transitions from visible to hidden with outstanding rAF and no later enqueue", () => {
    const c = make();
    const acks: number[] = [];
    c.enqueue(new Uint8Array([10, 20, 30]), (total) => acks.push(total));

    expect(activeRafs.size).toBe(1);
    expect(activeTimers.size).toBe(0);
    expect(writeMock).not.toHaveBeenCalled();

    // Tab transitions to hidden without ANY new chunk arriving
    setVisibility("hidden");

    // Pending rAF must be cancelled; hidden fallback timer must be armed
    expect(activeRafs.size).toBe(0);
    expect(activeTimers.size).toBe(1);
    const timer = [...activeTimers.values()][0];
    expect(timer.ms).toBe(DEFAULT_HIDDEN_FLUSH_MS);

    // Fire the fallback timer
    triggerTimers();

    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([10, 20, 30]);
    expect(acks).toEqual([3]);
    expect(activeRafs.size).toBe(0);
    expect(activeTimers.size).toBe(0);
  });

  it("transitions from hidden to visible with outstanding timer", () => {
    visibility = "hidden";
    const c = make();
    const acks: number[] = [];
    c.enqueue(new Uint8Array([40, 50]), (total) => acks.push(total));

    expect(activeTimers.size).toBe(1);
    expect(activeRafs.size).toBe(0);

    // Transition back to visible before timer fires
    setVisibility("visible");

    // Hidden timer must be cancelled; rAF must be scheduled
    expect(activeTimers.size).toBe(0);
    expect(activeRafs.size).toBe(1);

    // Fire rAF
    triggerRaf();

    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([40, 50]);
    expect(acks).toEqual([2]);
  });

  it("handles rapid visibility transitions without duplicate schedules, writes, or ACKs", () => {
    const c = make();
    const acks: number[] = [];
    c.enqueue(new Uint8Array([1, 2, 3, 4]), (total) => acks.push(total));

    // Rapid transitions visible -> hidden -> visible -> hidden
    setVisibility("hidden");
    setVisibility("visible");
    setVisibility("hidden");

    // Only one schedule should be active: exactly 1 timer, 0 rAF
    expect(activeTimers.size).toBe(1);
    expect(activeRafs.size).toBe(0);

    triggerTimers();

    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(acks).toEqual([4]);

    // Subsequent trigger has nothing to fire
    triggerRaf();
    triggerTimers();
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(acks).toEqual([4]);
  });

  it("dispose cleans listeners and drains queued bytes with exact ACK", () => {
    const c = make();
    const acks: number[] = [];
    c.enqueue(new Uint8Array([99, 100]), (total) => acks.push(total));

    expect(visSubscribers.size).toBe(1);
    expect(activeRafs.size).toBe(1);

    c.dispose();

    // Cleaned listener seam
    expect(visSubscribers.size).toBe(0);
    // Cancelled active schedule
    expect(activeRafs.size).toBe(0);
    expect(activeTimers.size).toBe(0);

    // Synchronously drained queued bytes
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([99, 100]);
    expect(acks).toEqual([2]);

    // Further enqueues or visibility triggers are ignored
    c.enqueue(new Uint8Array([101]));
    setVisibility("hidden");
    expect(writeMock).toHaveBeenCalledTimes(1);
  });

  it("bounds pending batch size and flushes immediately when byte limit is reached", () => {
    const c = make({ maxBatchBytes: 10 });
    const acks: number[] = [];

    // Enqueue 6 bytes (less than limit) -> armed for rAF
    c.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6]), (total) => acks.push(total));
    expect(writeMock).not.toHaveBeenCalled();
    expect(activeRafs.size).toBe(1);

    // Enqueue 5 bytes (total 11 >= 10 limit) -> immediate synchronous flush
    c.enqueue(new Uint8Array([7, 8, 9, 10, 11]));
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(acks).toEqual([11]);

    // Active rAF was cancelled by flush so no duplicate write happens
    expect(activeRafs.size).toBe(0);
    triggerRaf();
    expect(writeMock).toHaveBeenCalledTimes(1);
  });

  it("flushes immediately when a single chunk equals or exceeds maxBatchBytes", () => {
    const c = make({ maxBatchBytes: 5 });
    const acks: number[] = [];
    c.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), (total) => acks.push(total));

    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(acks).toEqual([8]);
    expect(activeRafs.size).toBe(0);
  });

  it("preserves first-handler batch ACK semantics across multiple batches", () => {
    const c = make();
    const batch1Acks: number[] = [];
    const batch2Acks: number[] = [];

    // Batch 1
    c.enqueue(new Uint8Array([1, 2]), (total) => batch1Acks.push(total));
    c.enqueue(new Uint8Array([3, 4]), (total) => batch1Acks.push(total));
    triggerRaf();
    expect(batch1Acks).toEqual([4]);

    // Batch 2
    c.enqueue(new Uint8Array([5, 6, 7]), (total) => batch2Acks.push(total));
    triggerRaf();
    expect(batch2Acks).toEqual([3]);

    expect(writeMock).toHaveBeenCalledTimes(2);
  });

  it("handles empty chunk edge cases with immediate ACK when empty", () => {
    const c = make();
    const acks: number[] = [];

    c.enqueue(new Uint8Array(0), (total) => acks.push(total));
    expect(acks).toEqual([0]);
    expect(writeMock).not.toHaveBeenCalled();

    // When queue is not empty, empty chunk is ignored and doesn't pollute batch
    c.enqueue(new Uint8Array([1, 2]), (total) => acks.push(total));
    c.enqueue(new Uint8Array(0));
    triggerRaf();
    expect(Array.from(writeMock.mock.calls[0][0] as Uint8Array)).toEqual([1, 2]);
    expect(acks).toEqual([0, 2]);
  });

  it("registers and cleans up document visibilitychange listener when no seam is injected", () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();

    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener,
      removeEventListener,
    });

    try {
      const c = make({ omitVisibilitySeam: true });
      expect(addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

      c.dispose();
      expect(removeEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
