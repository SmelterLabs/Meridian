import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBridgeActivitySnapshot, dispatchWorkerActivity, getWorkerActivity, invalidateWorkerHandoff, taskReportFor, _resetWorkerActivityForTests, type BridgeActivityRow, type ActivityRows } from "./workerActivity";

function rows(kind: BridgeActivityRow["kind"], revision = 1, executionId = "exec", epoch = "epoch"): ActivityRows {
  const at = new Date().toISOString();
  return Object.assign([{ sessionId: "seat", taskId: "task", executionId, revision, kind,
    evidence: "candidate; tests", reportedAt: at, completedAt: at, confidence: "pm-confirmed",
    submission: { evidence: "candidate; tests", at, executionId }, handoff: { evidence: "PM verified handoff", at } }],
    { epoch, snapshotRevision: revision });
}
afterEach(() => { _resetWorkerActivityForTests(); vi.useRealTimers(); });
describe("status truth across observation boundaries", () => {
  it("keeps final chatter harmless but rejects input-conflicting and reordered green snapshots", () => {
    applyBridgeActivitySnapshot(rows("ready", 2));
    expect(getWorkerActivity("seat").phase).toBe("ready");
    dispatchWorkerActivity("seat", { type: "output" });
    dispatchWorkerActivity("seat", { type: "silence" });
    expect(getWorkerActivity("seat").phase).toBe("ready");
    invalidateWorkerHandoff("seat", "Input submitted; activity unverified");
    applyBridgeActivitySnapshot(rows("ready", 2));
    expect(getWorkerActivity("seat").phase).toBe("unknown");
    applyBridgeActivitySnapshot(rows("fixing", 3, "new-exec"));
    applyBridgeActivitySnapshot(rows("ready", 2));
    expect(getWorkerActivity("seat")).toMatchObject({ phase: "fixing", executionId: "new-exec" });
  });
  it("shows review, new task, disconnected and missing assignment separately", () => {
    applyBridgeActivitySnapshot(rows("reviewing"));
    expect(getWorkerActivity("seat").phase).toBe("reviewing");
    applyBridgeActivitySnapshot(rows("working", 2, "new-task"));
    expect(getWorkerActivity("seat").phase).toBe("working");
    applyBridgeActivitySnapshot(rows("ready", 3, "new-task"));
    dispatchWorkerActivity("seat", { type: "process-dead" });
    applyBridgeActivitySnapshot(rows("ready", 3, "new-task"));
    expect(getWorkerActivity("seat").phase).toBe("unknown");
    applyBridgeActivitySnapshot(Object.assign([], { epoch: "epoch", snapshotRevision: 4 }));
    expect(getWorkerActivity("seat").reason).toContain("missing");
  });
  it("does not resurrect a retired Bridge epoch and accepts new epoch revisions", () => {
    applyBridgeActivitySnapshot(rows("ready", 10));
    applyBridgeActivitySnapshot(rows("fixing", 1, "next", "restarted"));
    expect(getWorkerActivity("seat").phase).toBe("fixing");
    applyBridgeActivitySnapshot(rows("ready", 11));
    expect(getWorkerActivity("seat").phase).toBe("fixing");
  });
  it("keeps a PM-confirmed Ready as its last state until a real transition; age does not expire it", () => {
    // the maintainer, 2026-10-03: Ready may sit as the last state with its timestamp;
    // only a real workflow transition (review start, new task, correction)
    // changes it. Provenance stays explicit: it is pm-confirmed, not a native
    // completion detector.
    vi.useFakeTimers();
    const snapshot = rows("ready");
    applyBridgeActivitySnapshot(snapshot);
    expect(getWorkerActivity("seat").phase).toBe("ready");
    vi.advanceTimersByTime(31000);
    applyBridgeActivitySnapshot(snapshot);
    expect(getWorkerActivity("seat")).toMatchObject({ phase: "ready", readyEvidence: "candidate; tests", confidence: "pm-confirmed" });
    vi.advanceTimersByTime(60 * 60_000);
    applyBridgeActivitySnapshot(snapshot);
    expect(getWorkerActivity("seat").phase).toBe("ready");
  });
  it("rejects confirmation with a malformed transition timestamp", () => {
    const snapshot = rows("ready");
    snapshot[0].reportedAt = "invalid";
    applyBridgeActivitySnapshot(snapshot);
    expect(getWorkerActivity("seat").phase).toBe("unknown");
  });
  it("never trusts unversioned legacy Ready as a confirmed handoff", () => {
    applyBridgeActivitySnapshot([{ sessionId: "old", taskId: "old-task", kind: "ready", evidence: "old report" }]);
    expect(getWorkerActivity("old")).toMatchObject({ phase: "unknown", reason: "Submitted · activity unverified" });
  });
});

describe("task-bound submission reports", () => {
  it("reports a PM-confirmed ready with evidence, time and binding", () => {
    applyBridgeActivitySnapshot(rows("ready", 2));
    expect(taskReportFor(getWorkerActivity("seat"))).toEqual({
      kind: "ready",
      origin: "pm-confirmed",
      evidence: "candidate; tests",
      at: expect.any(String),
      confirmedAt: expect.any(String),
      taskId: "task",
      executionId: "exec",
      revision: 2,
    });
  });

  it("carries both submission and confirmation times on a PM-confirmed report", () => {
    const submitted = "2026-10-03T12:00:00Z";
    const confirmed = "2026-10-03T12:05:00Z";
    const snapshot = rows("ready", 1);
    snapshot[0].submission = { evidence: "candidate; tests", at: submitted, executionId: "exec" };
    snapshot[0].handoff = { evidence: "PM verified handoff", at: confirmed };
    snapshot[0].reportedAt = submitted;
    snapshot[0].completedAt = submitted;
    applyBridgeActivitySnapshot(snapshot);
    expect(taskReportFor(getWorkerActivity("seat"))).toMatchObject({
      kind: "ready",
      origin: "pm-confirmed",
      at: submitted,
      confirmedAt: confirmed,
    });
  });

  it("reports an unconfirmed ready as a worker submission, never acceptance", () => {
    const snapshot = rows("ready", 1);
    delete snapshot[0].confidence;
    delete snapshot[0].handoff;
    applyBridgeActivitySnapshot(snapshot);
    expect(getWorkerActivity("seat").phase).toBe("unknown");
    expect(taskReportFor(getWorkerActivity("seat"))).toMatchObject({
      kind: "ready",
      origin: "worker-submission",
      evidence: "candidate; tests",
      taskId: "task",
      executionId: "exec",
    });
  });

  it("drops old evidence when a new execution begins", () => {
    applyBridgeActivitySnapshot(rows("ready", 1));
    expect(taskReportFor(getWorkerActivity("seat")).kind).toBe("ready");
    // Bridge begin nulls the submission on a new execution; the old
    // evidence moves to history, never onto the new row.
    const next = rows("working", 2, "exec-next");
    delete next[0].submission;
    applyBridgeActivitySnapshot(next);
    expect(getWorkerActivity("seat").readyEvidence).toBeNull();
    expect(taskReportFor(getWorkerActivity("seat"))).toEqual({ kind: "none" });
  });

  it("ignores submission evidence bound to a different execution", () => {
    const row = rows("ready", 1);
    row[0].evidence = "row words";
    row[0].submission = { evidence: "foreign words", at: new Date().toISOString(), executionId: "other-exec" };
    applyBridgeActivitySnapshot(row);
    expect(getWorkerActivity("seat").readyEvidence).toBe("row words");
    expect(taskReportFor(getWorkerActivity("seat"))).toMatchObject({ kind: "ready", evidence: "row words" });
  });

  it("terminal bytes never replace a Bridge report or its task binding", () => {
    applyBridgeActivitySnapshot(rows("ready", 1));
    expect(taskReportFor(getWorkerActivity("seat")).kind).toBe("ready");
    dispatchWorkerActivity("seat", { type: "output" });
    const state = getWorkerActivity("seat");
    expect(state.readyEvidence).toBe("candidate; tests");
    expect(state.taskId).toBe("task");
    expect(state.phase).toBe("ready");
    expect(taskReportFor(state).kind).toBe("ready");
  });

  it("terminal bytes alone never create a task report", () => {
    dispatchWorkerActivity("adhoc", { type: "output" });
    expect(getWorkerActivity("adhoc").readyEvidence).toBeNull();
    expect(taskReportFor(getWorkerActivity("adhoc"))).toEqual({ kind: "none" });
    applyBridgeActivitySnapshot([
      { sessionId: "blank", taskId: "task", kind: "ready", evidence: "   " },
    ]);
    expect(taskReportFor(getWorkerActivity("blank"))).toEqual({ kind: "none" });
  });

  it("reports a bound needs-input reason with its transition time", () => {
    const snapshot = rows("needs-input", 3, "exec-need");
    snapshot[0].reason = "Credential required";
    applyBridgeActivitySnapshot(snapshot);
    const report = taskReportFor(getWorkerActivity("seat"));
    expect(report).toMatchObject({
      kind: "needs-input",
      reason: "Credential required",
      taskId: "task",
      executionId: "exec-need",
      revision: 3,
    });
    expect((report as { at?: unknown }).at).toEqual(expect.any(String));
  });
});
