import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBridgeActivitySnapshot, getWorkerActivity, _resetWorkerActivityForTests } from "./workerActivity";
import { _resetWorkerActivityPollForTests, startWorkerActivityPoll } from "./workerActivityPoll";

describe("shared worker activity poll", () => {
  it("pauses hidden polling and ignores an old read across hide/show", async () => {
    vi.useFakeTimers();
    let hidden = false;
    let changed = () => {};
    let late: (rows: any[]) => void = () => {};
    const fetchSnapshot = vi.fn().mockImplementationOnce(() => new Promise<any[]>((resolve) => { late = resolve; }))
      .mockResolvedValue([{ sessionId: "visible", taskId: "new", executionId: "new", revision: 2, kind: "fixing", reportedAt: new Date().toISOString() }]);
    const stop = startWorkerActivityPoll({ fetchSnapshot, visibility: {
      hidden: () => hidden, subscribe: (listener: () => void) => { changed = listener; return () => {}; },
    } });
    hidden = true; changed();
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    hidden = false; changed();
    await Promise.resolve(); await Promise.resolve();
    expect(getWorkerActivity("visible").taskId).toBe("new");
    late([{ sessionId: "visible", taskId: "old", kind: "needs-input" }]);
    await Promise.resolve(); await Promise.resolve();
    expect(getWorkerActivity("visible").taskId).toBe("new");
    stop();
  });
  it("invalidates a confirmed handoff on failed or stale polls while retaining evidence", async () => {
    vi.useFakeTimers();
    const seed = () => applyBridgeActivitySnapshot([{ sessionId: "confirmed", taskId: "t", executionId: "e",
      revision: 1, kind: "ready", reportedAt: new Date().toISOString(), evidence: "candidate",
      confidence: "pm-confirmed", submission: { evidence: "candidate", at: new Date().toISOString(), executionId: "e" },
      handoff: { evidence: "PM observed handoff", at: new Date().toISOString() } }]);
    seed();
    expect(getWorkerActivity("confirmed").phase).toBe("ready");
    const stopFailed = startWorkerActivityPoll({ fetchSnapshot: async () => { throw new Error("offline"); } });
    await Promise.resolve();
    expect(getWorkerActivity("confirmed").phase).toBe("unknown");
    expect(getWorkerActivity("confirmed").readyEvidence).toBe("candidate");
    stopFailed();
    seed();
    const stopStale = startWorkerActivityPoll({ fetchSnapshot: () => new Promise<[]>(() => {}) });
    await vi.advanceTimersByTimeAsync(8000);
    expect(getWorkerActivity("confirmed").phase).toBe("unknown");
    expect(getWorkerActivity("confirmed").reason).toContain("stale");
    stopStale();
  });
  it("does not overlap slow requests", async () => {
    vi.useFakeTimers();
    const fetchSnapshot = vi.fn(() => new Promise<[]>(() => {}));
    const stop = startWorkerActivityPoll({ fetchSnapshot });
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    stop();
  });
  afterEach(() => {
    _resetWorkerActivityPollForTests();
    _resetWorkerActivityForTests();
    vi.useRealTimers();
  });

  it("shares polling, treats legacy ready as unverified, and ignores a late body after stop", async () => {
    vi.useFakeTimers();
    const late: { resolve: (rows: { sessionId: string; taskId: string; kind: "ready"; evidence: string }[]) => void } = {
      resolve: () => {},
    };
    const fetchSnapshot = vi.fn(() => new Promise<{ sessionId: string; taskId: string; kind: "ready"; evidence: string }[]>((resolve) => {
      late.resolve = resolve;
    }));

    const stopA = startWorkerActivityPoll({ fetchSnapshot, intervalMs: 2000 });
    const stopB = startWorkerActivityPoll();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);

    late.resolve([{ sessionId: "pty-1", taskId: "t1", kind: "ready", evidence: "slice landed" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(getWorkerActivity("pty-1").phase).toBe("unknown");

    stopA();
    stopB();
    const calls = fetchSnapshot.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(fetchSnapshot.mock.calls.length).toBe(calls);

    let resolveAfter: (rows: { sessionId: string; taskId: string; kind: "ready"; evidence: string }[]) => void = () => {};
    fetchSnapshot.mockImplementationOnce(() => new Promise((resolve) => {
      resolveAfter = resolve;
    }));
    const stopC = startWorkerActivityPoll({ fetchSnapshot, intervalMs: 2000 });
    stopC();
    resolveAfter([{ sessionId: "pty-late", taskId: "t2", kind: "ready", evidence: "too late" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(getWorkerActivity("pty-late").phase).toBe("idle");
  });
});
