import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startListPoll } from "./listPoll";

describe("the task list poll", () => {
  let visibilityState: DocumentVisibilityState;
  let listeners: Map<string, () => void>;
  let windowListeners: Map<string, Set<(event?: unknown) => void>>;
  /** Reads started and not yet settled, oldest first. */
  let reads: Array<{ signal: AbortSignal; finish: () => void }>;
  const read = vi.fn((signal: AbortSignal) => new Promise<void>((resolve) => {
    const entry = { signal, finish: resolve };
    reads.push(entry);
    signal.addEventListener("abort", () => resolve());
  }));
  const fireWindow = (name: string, event?: unknown) => {
    for (const cb of [...(windowListeners.get(name) ?? [])]) cb(event);
  };
  const hidePage = () => {
    visibilityState = "hidden";
    listeners.get("visibilitychange")?.();
  };
  const showPage = async () => {
    visibilityState = "visible";
    listeners.get("visibilitychange")?.();
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    visibilityState = "visible";
    listeners = new Map();
    windowListeners = new Map();
    reads = [];
    read.mockClear();
    vi.stubGlobal("document", {
      get visibilityState() { return visibilityState; },
      addEventListener: (name: string, cb: () => void) => listeners.set(name, cb),
      removeEventListener: (name: string) => listeners.delete(name),
    });
    vi.stubGlobal("window", {
      addEventListener: (name: string, cb: (event?: unknown) => void) => {
        if (!windowListeners.has(name)) windowListeners.set(name, new Set());
        windowListeners.get(name)!.add(cb);
      },
      removeEventListener: (name: string, cb: (event?: unknown) => void) => {
        windowListeners.get(name)?.delete(cb);
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads at once and then once a period", async () => {
    const stop = startListPoll({ read, pollMs: 4000 });
    expect(read).toHaveBeenCalledTimes(1);
    reads[0]!.finish();
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("never starts a read while the last one is still running, and carries on when it ends", async () => {
    const stop = startListPoll({ read, pollMs: 4000 });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(read).toHaveBeenCalledTimes(1);
    reads[0]!.finish();
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("gives up a read that hangs, so the next period reads again", async () => {
    const stop = startListPoll({ read, pollMs: 4000, timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads[0]!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(reads[1]!.signal.aborted).toBe(false);
    stop();
  });

  it("does not ask while the page is hidden, and asks at once when it is shown again", async () => {
    const stop = startListPoll({ read, pollMs: 4000 });
    reads[0]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    hidePage();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(1);
    await showPage();
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("keeps asking on a hidden page while something still listens there", async () => {
    let listening = true;
    const stop = startListPoll({ read, pollMs: 4000, whileHidden: () => listening });
    reads[0]!.finish();
    hidePage();
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(2);
    reads[1]!.finish();
    listening = false;
    await vi.advanceTimersByTimeAsync(8000);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("gives up the read in flight when the page comes back, and starts a new one", async () => {
    const stop = startListPoll({ read, pollMs: 4000 });
    hidePage();
    await showPage();
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(reads[1]!.signal.aborted).toBe(false);
    stop();
  });

  it("lets the opening read finish on an initial pageshow, and restarts on a restored page", async () => {
    const stop = startListPoll({ read, pollMs: 4000 });
    fireWindow("pageshow", { persisted: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[0]!.signal.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);

    fireWindow("pageshow", { persisted: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(reads[1]!.signal.aborted).toBe(false);
    stop();
  });

  it("aborts a stalled read and reads at once when the network comes back online", async () => {
    let listening = false;
    const stop = startListPoll({ read, pollMs: 4000, whileHidden: () => listening });
    // Stalled read on a visible page: `online` replaces it immediately instead of waiting for the 60 s timeout.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(reads[0]!.signal.aborted).toBe(false);
    fireWindow("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(reads[1]!.signal.aborted).toBe(false);

    // Hidden and idle: `online` stays quiet until the person comes back.
    reads[1]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    hidePage();
    fireWindow("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);

    // Hidden while watching work: `online` replaces a stalled background read immediately too.
    listening = true;
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(3);
    fireWindow("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[2]!.signal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
    expect(reads[3]!.signal.aborted).toBe(false);
    stop();
  });

  it("recovers on the next period after a dropped connection mid-poll with no retry storm", async () => {
    let fail = true;
    const flaky = vi.fn(async () => {
      if (fail) throw new TypeError("Failed to fetch");
    });
    const stop = startListPoll({ read: flaky, pollMs: 4000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(flaky).toHaveBeenCalledTimes(1);
    // No extra retries before the next 4 s period.
    await vi.advanceTimersByTimeAsync(3900);
    expect(flaky).toHaveBeenCalledTimes(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(flaky).toHaveBeenCalledTimes(2);
    stop();
  });

  it("reads at once on an external signal, queues one follow-up after an in-flight read without aborting it, and unsubscribes on stop", async () => {
    let nudge!: () => void;
    let unsubscribed = false;
    let listening = false;
    const stop = startListPoll({
      read,
      pollMs: 4000,
      whileHidden: () => listening,
      subscribe: (cb) => {
        nudge = cb;
        return () => { unsubscribed = true; };
      },
    });
    // Opening read is in flight: a burst of signals neither aborts it nor overlaps, and runs once right after it finishes.
    expect(read).toHaveBeenCalledTimes(1);
    nudge();
    nudge();
    nudge();
    expect(reads[0]!.signal.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    reads[0]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    reads[1]!.finish();
    await vi.advanceTimersByTimeAsync(0);

    // Hidden with nothing listening: signal is ignored.
    hidePage();
    nudge();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);

    // Hidden while listening (e.g. Needs you sound on): signal reads at once without waiting for the timer.
    listening = true;
    nudge();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);
    reads[2]!.finish();

    stop();
    expect(unsubscribed).toBe(true);
    nudge();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("stops: the read in flight is given up and no timer is left", async () => {
    const stop = startListPoll({ read, pollMs: 4000 });
    stop();
    expect(reads[0]!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
