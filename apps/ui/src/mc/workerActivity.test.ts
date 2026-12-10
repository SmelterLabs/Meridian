import { afterEach, describe, expect, it } from "vitest";
import {
  IDLE_WORKER_ACTIVITY,
  applyBridgeActivitySnapshot,
  _resetWorkerActivityForTests,
  clearWorkerActivity,
  dispatchWorkerActivity,
  formatReadyStamp,
  getWorkerActivity,
  reduceWorkerActivity,
  subscribeWorkerActivity,
  type WorkerActivitySnapshot,
} from "./workerActivity";


function run(
  events: Parameters<typeof reduceWorkerActivity>[1][],
  start: WorkerActivitySnapshot = IDLE_WORKER_ACTIVITY,
): WorkerActivitySnapshot {
  return events.reduce(reduceWorkerActivity, start);
}

describe("worker activity transitions", () => {
  afterEach(() => {
    _resetWorkerActivityForTests();
  });

  it("goes idle → working on output, and silence returns to idle without completing", () => {
    const working = run([{ type: "output" }]);
    expect(working.phase).toBe("unknown");
    expect(working.outputActive).toBe(true);

    const quiet = run([{ type: "output" }, { type: "silence" }]);
    expect(quiet).toEqual(IDLE_WORKER_ACTIVITY);
    expect(quiet.phase).not.toBe("ready");
    expect(quiet.readyEvidence).toBeNull();
  });

  it("keeps ready only from a Bridge report, and bytes do not cover or clear it", () => {
    applyBridgeActivitySnapshot([
      { sessionId: "pty-r", taskId: "t", kind: "ready", evidence: "slice: tile edge" },
    ]);
    const reported = getWorkerActivity("pty-r");
    expect(reported.phase).toBe("unknown");
    expect(reported.readyEvidence).toBe("slice: tile edge");

    dispatchWorkerActivity("pty-r", { type: "output" });
    expect(getWorkerActivity("pty-r").phase).toBe("unknown");
    expect(getWorkerActivity("pty-r").outputActive).toBe(true);

    dispatchWorkerActivity("pty-r", { type: "silence" });
    const stillReady = getWorkerActivity("pty-r");
    expect(stillReady.phase).toBe("unknown");
    expect(stillReady.readyEvidence).toBe("slice: tile edge");

    // A Bridge acknowledgement row (kind null) is what clears the report.
    applyBridgeActivitySnapshot([
      { sessionId: "pty-r", taskId: "t", kind: null, evidence: null },
    ]);
    expect(getWorkerActivity("pty-r").readyEvidence).toBeNull();
  });

  it("shows needs-input only from a Bridge report, and spinner bytes do not cover it", () => {
    applyBridgeActivitySnapshot([
      { sessionId: "pty-n", taskId: "t", kind: "needs-input", evidence: null },
    ]);
    dispatchWorkerActivity("pty-n", { type: "output" });
    const asking = getWorkerActivity("pty-n");
    expect(asking.phase).toBe("needs-input");
    expect(asking.outputActive).toBe(true);

    dispatchWorkerActivity("pty-n", { type: "silence" });
    const stillAsking = getWorkerActivity("pty-n");
    expect(stillAsking.phase).toBe("needs-input");
    expect(stillAsking.readyEvidence).toBeNull();

    applyBridgeActivitySnapshot([
      { sessionId: "pty-n", taskId: "t", kind: "working", evidence: null },
    ]);
    expect(getWorkerActivity("pty-n").phase).toBe("working");
  });

  it("a new Bridge task clears an explicit report and lets bytes mean working again", () => {
    applyBridgeActivitySnapshot([
      { sessionId: "pty-t", taskId: "t1", kind: "ready", evidence: "slice: tile edge" },
    ]);
    expect(getWorkerActivity("pty-t").phase).toBe("unknown");

    applyBridgeActivitySnapshot([
      { sessionId: "pty-t", taskId: "t2", kind: "working", evidence: null },
    ]);
    const restarted = getWorkerActivity("pty-t");
    expect(restarted.phase).toBe("working");
    expect(restarted.readyEvidence).toBeNull();
    expect(restarted.needsInput).toBe(false);

    dispatchWorkerActivity("pty-t", { type: "silence" });
    expect(getWorkerActivity("pty-t").phase).toBe("working");
  });

  it("does not treat silence or process death as completion", () => {
    const working = run([{ type: "output" }]);

    expect(reduceWorkerActivity(working, { type: "silence" }).phase).toBe("idle");
    expect(reduceWorkerActivity(working, { type: "process-dead" }).phase).toBe("idle");

    applyBridgeActivitySnapshot([
      { sessionId: "pty-d", taskId: "t", kind: "ready", evidence: "PM accepted the diff" },
    ]);
    const ready = getWorkerActivity("pty-d");
    expect(ready.phase).toBe("unknown");
    expect(reduceWorkerActivity(ready, { type: "process-dead" }).phase).toBe("unknown");
  });

  it("a Bridge needs-input report outranks a finished slice", () => {
    applyBridgeActivitySnapshot([
      { sessionId: "pty-b", taskId: "t", kind: "ready", evidence: "slice done" },
    ]);
    applyBridgeActivitySnapshot([
      { sessionId: "pty-b", taskId: "t", kind: "needs-input", evidence: null },
    ]);
    expect(getWorkerActivity("pty-b").phase).toBe("needs-input");
  });
});

describe("worker activity store", () => {
  afterEach(() => {
    _resetWorkerActivityForTests();
  });

  it("starts empty, so a cold load cannot show ready", () => {
    expect(getWorkerActivity("pty-cold")).toEqual(IDLE_WORKER_ACTIVITY);
  });

  it("cleanup drops the session and a later silence cannot bring ready back", () => {
    const seen: string[] = [];
    const unsub = subscribeWorkerActivity(() => {
      seen.push(getWorkerActivity("pty-1").phase);
    });

    applyBridgeActivitySnapshot([
      { sessionId: "pty-1", taskId: "t", kind: "ready", evidence: "wrote the badge" },
    ]);
    expect(getWorkerActivity("pty-1").phase).toBe("unknown");

    clearWorkerActivity("pty-1");
    expect(getWorkerActivity("pty-1")).toEqual(IDLE_WORKER_ACTIVITY);

    dispatchWorkerActivity("pty-1", { type: "silence" });
    expect(getWorkerActivity("pty-1").phase).toBe("idle");
    expect(getWorkerActivity("pty-1").readyEvidence).toBeNull();

    unsub();
    dispatchWorkerActivity("pty-1", { type: "output" });
    expect(seen).toEqual(["unknown", "idle"]);
  });

  it("restores an explicit report from a snapshot and does not let bytes or a blank row invent ready", () => {
    dispatchWorkerActivity("pty-bytes", { type: "output" });
    applyBridgeActivitySnapshot([
      { sessionId: "pty-bytes", taskId: "t", kind: null, evidence: null },
      { sessionId: "pty-ready", taskId: "t2", kind: "ready", evidence: "slice landed" },
      { sessionId: "pty-blank", taskId: "t3", kind: "ready", evidence: "   " },
    ]);
    expect(getWorkerActivity("pty-bytes")).toMatchObject({ phase: "idle", readyEvidence: null, outputActive: true });
    expect(getWorkerActivity("pty-ready")).toMatchObject({ phase: "unknown", readyEvidence: "slice landed", outputActive: false });
    expect(getWorkerActivity("pty-blank").phase).toBe("idle");

    dispatchWorkerActivity("pty-ready", { type: "output" });
    expect(getWorkerActivity("pty-ready").phase).toBe("unknown");

    applyBridgeActivitySnapshot([
      { sessionId: "pty-ready", taskId: "t2", kind: "working", evidence: null, reportedAt: new Date().toISOString() },
    ]);
    expect(getWorkerActivity("pty-ready")).toMatchObject({ phase: "working", explicitWorking: true });
    dispatchWorkerActivity("pty-ready", { type: "silence" });
    expect(getWorkerActivity("pty-ready").phase).toBe("working");

    applyBridgeActivitySnapshot([]);
    expect(getWorkerActivity("pty-ready")).toMatchObject({ phase: "unknown", explicitWorking: false });
  });

  it("shows the Bridge completion time, keeps it across another poll, and clears it on a Bridge ack or a new task", () => {
    const at = "2026-09-26T13:07:00.000Z";
    applyBridgeActivitySnapshot([
      { sessionId: "pty-done", taskId: "t", kind: "ready", evidence: "slice landed", completedAt: at },
    ]);
    const first = getWorkerActivity("pty-done");
    expect(first.completedAt).toBe(at);
    expect(first.phase).toBe("unknown");

    dispatchWorkerActivity("pty-done", { type: "output" });
    expect(getWorkerActivity("pty-done").completedAt).toBe(at);
    expect(getWorkerActivity("pty-done").phase).toBe("unknown");

    applyBridgeActivitySnapshot([
      { sessionId: "pty-done", taskId: "t", kind: "ready", evidence: "slice landed", completedAt: at },
    ]);
    expect(getWorkerActivity("pty-done")).toBe(getWorkerActivity("pty-done"));
    const stable = getWorkerActivity("pty-done");
    applyBridgeActivitySnapshot([
      { sessionId: "pty-done", taskId: "t", kind: "ready", evidence: "slice landed", completedAt: at },
    ]);
    expect(getWorkerActivity("pty-done")).toBe(stable);

    applyBridgeActivitySnapshot([
      { sessionId: "pty-done", taskId: "t", kind: null, evidence: null },
    ]);
    expect(getWorkerActivity("pty-done").completedAt).toBeNull();
    expect(getWorkerActivity("pty-done").phase).not.toBe("ready");

    applyBridgeActivitySnapshot([
      { sessionId: "pty-next", taskId: "t2", kind: "ready", evidence: "again", completedAt: at },
    ]);
    applyBridgeActivitySnapshot([
      { sessionId: "pty-next", taskId: "t3", kind: "working", evidence: null },
    ]);
    expect(getWorkerActivity("pty-next").completedAt).toBeNull();
    expect(getWorkerActivity("pty-next").readyEvidence).toBeNull();
  });

  it("omits a completion clock that is missing or not a time, and does not use the render clock", () => {
    applyBridgeActivitySnapshot([
      { sessionId: "pty-none", taskId: "t", kind: "ready", evidence: "done" },
      { sessionId: "pty-bad", taskId: "t2", kind: "ready", evidence: "done", completedAt: "yesterday" },
    ]);
    expect(getWorkerActivity("pty-none")).toMatchObject({ phase: "unknown", completedAt: null });
    expect(getWorkerActivity("pty-bad")).toMatchObject({ phase: "unknown", completedAt: null });
    expect(JSON.stringify(getWorkerActivity("pty-none"))).not.toMatch(/Date\.now|T\d{2}:/);
  });

  it("formats month, day, and local time, with the year only in the tooltip", () => {
    const at = "2026-09-26T13:07:00.000Z";
    const chicago = formatReadyStamp(at, "en-US", "America/Chicago");
    expect(chicago.label).toBe("Sep 26, 8:07 AM");
    expect(chicago.tooltip).toContain("2026");
    expect(chicago.tooltip).toContain("Sep");
    expect(chicago.tooltip).toContain("26");

    const london = formatReadyStamp(at, "en-GB", "Europe/London");
    expect(london.label).toContain("26");
    expect(london.label).toMatch(/Sep/);
    expect(london.tooltip).toContain("2026");

    const tokyo = formatReadyStamp(at, "en-US", "Asia/Tokyo");
    expect(tokyo.label).toBe("Sep 26, 10:07 PM");
    expect(tokyo.tooltip).toContain("2026");

    expect(formatReadyStamp(null).label).toBeNull();
    expect(formatReadyStamp("not-a-time").tooltip).toBeNull();
  });

  it("ignores a Bridge completion report that has no evidence", () => {
    applyBridgeActivitySnapshot([
      { sessionId: "pty-1", taskId: "t", kind: "ready", evidence: "  " },
    ]);
    expect(getWorkerActivity("pty-1")).toEqual(IDLE_WORKER_ACTIVITY);
  });
});
