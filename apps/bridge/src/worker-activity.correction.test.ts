import { expect, it } from "vitest";
import { createWorkerActivityStore } from "./worker-activity.js";

it("worker confirmation cannot mint PM authority", () => {
  const store = createWorkerActivityStore();
  const begun = store.begin("s").body;
  const id = { sessionId: "s", taskId: begun.taskId, executionId: begun.executionId };
  store.report({ ...id, revision: begun.revision, kind: "ready", evidence: "abcdef1; tests" });
  const confirm = { ...id, revision: store.snapshot().activities[0]!.revision, kind: "confirm", evidence: "PM observed stop" };
  expect(store.report(confirm).status).toBe(403);
  expect(store.snapshot().activities[0]).toMatchObject({ kind: "unknown", confidence: "unverified" });
});

it("requires current revision even for duplicate and delayed worker reports", () => {
  const store = createWorkerActivityStore();
  const begun = store.begin("s").body;
  const id = { sessionId: "s", taskId: begun.taskId, executionId: begun.executionId };
  for (const kind of ["working", "ready", "needs-input", "ack", "confirm"]) {
    expect(store.report({ ...id, kind, evidence: "abcdef1", reason: "Blocked" }).status).toBe(409);
  }
  store.report({ ...id, revision: begun.revision, kind: "unknown", reason: "PM note queued" });
  expect(store.report({ ...id, revision: begun.revision, kind: "ready", evidence: "abcdef1" }).status).toBe(409);
  expect(store.snapshot().activities[0]!.reason).toBe("PM note queued");
});

it("needs-input requires and preserves bounded reason", () => {
  const store = createWorkerActivityStore();
  const begun = store.begin("s").body;
  const id = { sessionId: "s", taskId: begun.taskId, executionId: begun.executionId, revision: begun.revision, kind: "needs-input" };
  expect(store.report(id).status).toBe(400);
  expect(store.report({ ...id, reason: "x".repeat(281) }).status).toBe(400);
  expect(store.report({ ...id, reason: "Credential required" }).body).toMatchObject({ activity: { reason: "Credential required" } });
});

it("rejects runnable placeholder and evidence without a commit token", () => {
  const store = createWorkerActivityStore();
  const begun = store.begin("s").body;
  const id = { sessionId: "s", taskId: begun.taskId, executionId: begun.executionId, revision: begun.revision, kind: "ready" };
  for (const evidence of ["<commit and gate summary>", "tests passed", "xabcdef1x"]) expect(store.report({ ...id, evidence }).status).toBe(400);
  expect(store.report({ ...id, evidence: "abcdef1; tests passed" }).status).toBe(200);
});
