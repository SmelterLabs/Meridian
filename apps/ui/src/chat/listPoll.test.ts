import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startListPoll } from "./listPoll";

describe("the task list poll", () => {
  let visibilityState: DocumentVisibilityState;
  let listeners: Map<string, () => void>;
  let windowListeners: Map<string, (event?: unknown) => void>;
  /** Reads started and not yet settled, oldest first. */
  let reads: Array<{ signal: AbortSignal; finish: () => void }>;
  const read = vi.fn((signal: AbortSignal) => new Promise<void>((resolve) => {
    const entry = { signal, finish: resolve };
    reads.push(entry);
    signal.addEventListener("abort", () => resolve());
  }));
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
      addEventListener: (name: string, cb: (event?: unknown) => void) => windowListeners.set(name, cb),
      removeEventListener: (name: string) => windowListeners.delete(name),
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
    windowListeners.get("pageshow")?.({ persisted: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[0]!.signal.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);

    windowListeners.get("pageshow")?.({ persisted: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(reads[1]!.signal.aborted).toBe(false);
    stop();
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
