import { expectBridgeRetry } from "./auth.fixture";
import { describe, expect, it, vi } from "vitest";
import { getActivityFreshness, getWorkerActivitySnapshot, parseActivitySnapshot, publishActivityFreshness } from "./workerActivity";

describe("worker activity snapshot", () => {
  it("maps validated slice metadata and rejects malformed or reordered slice data", () => {
    const snapshot = (slice: unknown, revision: number) => parseActivitySnapshot({ bridgeTime: new Date().toISOString(), activities: [{
      sessionId: "slice", taskId: "task", executionId: "slice-exec", kind: "fixing", slice, revision, observedAt: new Date().toISOString(), freshness: "fresh" }] });
    publishActivityFreshness(snapshot({ id: "F-S", title: "Slice strip" }, 2));
    publishActivityFreshness(snapshot({ id: "OLD", title: "Older slice" }, 1));
    expect(getActivityFreshness("slice-exec").slice).toEqual({ id: "F-S", title: "Slice strip" });
    publishActivityFreshness(snapshot({ id: "F-S", title: "bad\ntext" }, 3));
    expect(getActivityFreshness("slice-exec").slice).toBeNull();
  });
  it("keeps observed time and Bridge-clock age separate from execution evidence", () => {
    const rows = parseActivitySnapshot({ bridgeTime: "2026-10-03T12:01:00Z", activities: [{ sessionId: "s", taskId: "t", executionId: "e",
      kind: "unknown", evidence: null, observedAt: "2026-10-03T12:00:00Z", freshness: "stale" }] });
    publishActivityFreshness(rows);
    expect(getActivityFreshness("e")).toEqual({ observedAt: "2026-10-03T12:00:00Z", freshness: "stale", ageMs: 60000 });
  });
  it("keeps explicit rows and drops a ready report that has no evidence", () => {
    expect(parseActivitySnapshot({
      activities: [
        { sessionId: "pty-1", taskId: "t1", kind: "ready", evidence: "  slice landed  " },
        { sessionId: "pty-2", taskId: "t2", kind: "ready", evidence: "  " },
        { sessionId: "pty-3", taskId: "t3", kind: "needs-input", evidence: null },
        { sessionId: "pty-4", taskId: "t4", kind: null, evidence: null },
        { sessionId: "pty-5", taskId: "t5", kind: "commit" },
      ],
    })).toEqual([
      { sessionId: "pty-1", taskId: "t1", kind: "ready", evidence: "slice landed" },
      { sessionId: "pty-3", taskId: "t3", kind: "needs-input", evidence: null },
      { sessionId: "pty-4", taskId: "t4", kind: null, evidence: null },
    ]);
    expect(parseActivitySnapshot(null)).toEqual([]);
  });

  it("GETs /worker-activity with the daemon bearer token", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      activities: [{ sessionId: "pty-1", taskId: "t1", kind: "working", evidence: null }],
    }), { status: 200 }));
    const rows = await getWorkerActivitySnapshot({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token: "daemon-token",
      baseUrl: "http://127.0.0.1:8740",
    });
    expect(rows).toEqual([{ sessionId: "pty-1", taskId: "t1", kind: "working", evidence: null }]);
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:8740/worker-activity", {
      method: "GET",
      headers: { Authorization: "Bearer daemon-token" },
      signal: expect.any(AbortSignal),
    });
  });

  it("keeps a ready row's Bridge at and drops a clock that does not parse", () => {
    expect(parseActivitySnapshot({
      activities: [
        { sessionId: "pty-1", taskId: "t1", kind: "ready", evidence: "done", at: "2026-09-26T13:07:00.000Z" },
        { sessionId: "pty-2", taskId: "t2", kind: "ready", evidence: "done", at: "not-a-time" },
        { sessionId: "pty-3", taskId: "t3", kind: "ready", evidence: "done" },
      ],
    })).toEqual([
      { sessionId: "pty-1", taskId: "t1", kind: "ready", evidence: "done", completedAt: "2026-09-26T13:07:00.000Z" },
      { sessionId: "pty-2", taskId: "t2", kind: "ready", evidence: "done" },
      { sessionId: "pty-3", taskId: "t3", kind: "ready", evidence: "done" },
    ]);
  });
});

it("retries workerActivity with the refreshed browser token", async () => {
  await expectBridgeRetry({ activities: [] }, getWorkerActivitySnapshot, []);
});
