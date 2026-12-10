import { describe, expect, it } from "vitest";
import { createWorkerActivityStore } from "./worker-activity.js";

describe("truthful execution lifecycle", () => {
  it("requires a current execution, retains submission, and defaults to unverified", () => {
    const store = createWorkerActivityStore();
    const first = store.begin("session").body;
    expect(first.executionId).toBeTruthy();
    expect(store.report({ sessionId: "session", taskId: first.taskId, kind: "ready", evidence: "commit; tests" } as any).status).toBe(409);
    const report = { sessionId: "session", taskId: first.taskId, executionId: first.executionId, revision: first.revision, kind: "ready", evidence: "abcdef1; tests" };
    expect(store.report(report as any).body).toMatchObject({ activity: { kind: "unknown", reason: "Submitted · activity unverified", submission: { evidence: "abcdef1; tests" } } });
    const revision = store.snapshot().activities[0]!.revision;
    store.report(report as any);
    expect(store.snapshot().activities[0]!.revision).toBe(revision);
  });
  it("guards PM confirmation, review and fixing; rejects delayed prior reports", () => {
    const store = createWorkerActivityStore();
    const first = store.begin("session").body;
    const identity = { sessionId: "session", taskId: first.taskId, executionId: first.executionId, revision: first.revision };
    store.report({ ...identity, kind: "ready", evidence: "abcdef1 candidate" } as any);
    expect(store.report({ ...identity, kind: "confirm", revision: store.snapshot().activities[0]!.revision, evidence: "PM verified worker handoff" } as any, { pmAuthorized: true }).body).toMatchObject({ activity: { kind: "ready", confidence: "pm-confirmed" } });
    const revision = store.snapshot().activities[0]!.revision;
    expect(store.report({ ...identity, kind: "reviewing", revision } as any, { pmAuthorized: true }).status).toBe(200);
    const current = store.snapshot().activities[0]!;
    const fix = store.begin("session", { taskId: first.taskId, executionId: first.executionId, revision: current.revision, kind: "fixing" } as any).body;
    expect(fix.taskId).toBe(first.taskId);
    expect(fix.executionId).not.toBe(first.executionId);
    expect(store.snapshot().activities[0]!.kind).toBe("fixing");
    expect(store.report({ ...identity, kind: "ready", evidence: "late" } as any).status).toBe(409);
  });
  it("candidate mutation invalidates confirmed ready while preserving the report", () => {
    const store = createWorkerActivityStore();
    const begun = store.begin("session").body;
    const identity = { sessionId: "session", taskId: begun.taskId, executionId: begun.executionId, revision: begun.revision };
    store.report({ ...identity, kind: "ready", evidence: "abcdef1 candidate" } as any);
    store.report({ ...identity, kind: "confirm", revision: store.snapshot().activities[0]!.revision, evidence: "PM checked" } as any, { pmAuthorized: true });
    const revision = store.snapshot().activities[0]!.revision;
    store.report({ ...identity, kind: "unknown", reason: "Candidate changed after submission", revision } as any);
    expect(store.snapshot().activities[0]!).toMatchObject({ kind: "unknown", submission: { evidence: "abcdef1 candidate" } });
    expect(store.report({ ...identity, kind: "confirm", evidence: "reordered confirmation", revision } as any).status).toBe(409);
  });
});
