import { describe, expect, it } from "vitest";
import { createWorkerActivityStore, MAX_ACTIVITY_EVIDENCE_CHARS, MAX_ACTIVITY_SESSIONS, sessionIdsFromList, validActivityId } from "./worker-activity.js";

describe("worker activity bounds and lifecycle", () => {
  it("bounds ids, evidence, kind and session count", () => {
    const store = createWorkerActivityStore({ maxSessions: 2 });
    expect(validActivityId("bad id")).toBe(false);
    expect(store.begin("bad id").status).toBe(400);
    const first = store.begin("pty").body;
    store.begin("second");
    expect(store.begin("third").status).toBe(429);
    const identity = { sessionId: "pty", taskId: first.taskId, executionId: first.executionId, revision: first.revision };
    for (const evidence of ["", " ", "x".repeat(MAX_ACTIVITY_EVIDENCE_CHARS + 1)]) {
      expect(store.report({ ...identity, kind: "ready", evidence }).status).toBe(400);
    }
    expect(store.report({ ...identity, kind: "commit" }).status).toBe(400);
    expect(MAX_ACTIVITY_SESSIONS).toBe(64);
  });
  it("new tasks and respawns never inherit the preceding ready authority", () => {
    const store = createWorkerActivityStore();
    const first = store.begin("pty").body;
    const identity = { sessionId: "pty", taskId: first.taskId, executionId: first.executionId, revision: first.revision };
    store.report({ ...identity, kind: "ready", evidence: "abcdef1 candidate" });
    const second = store.begin("pty", { force: true }).body;
    expect(second.taskId).not.toBe(first.taskId);
    expect(store.snapshot().activities[0]).toMatchObject({ kind: "working", submission: null });
    expect(store.report({ ...identity, kind: "ready", evidence: "late" }).status).toBe(409);
    store.prune(new Set());
    store.begin("respawn");
    expect(store.report({ ...identity, kind: "needs-input" }).status).toBe(409);
    expect(store.snapshot().activities.every((row) => row.kind === "working")).toBe(true);
  });
  it("keeps current needs-input explicit and duplicate reports idempotent", () => {
    const store = createWorkerActivityStore();
    const first = store.begin("pty").body;
    const input = { sessionId: "pty", taskId: first.taskId, executionId: first.executionId, revision: first.revision, kind: "needs-input", reason: "Credential required" };
    expect(store.report(input).status).toBe(200);
    const revision = store.snapshot().revision;
    expect(store.report(input).status).toBe(200);
    expect(store.report({ ...input, reason: "Different reason" }).status).toBe(409);
    expect(store.snapshot().revision).toBe(revision);
    expect(store.snapshot().activities[0]?.kind).toBe("needs-input");
  });
  it("guards active and unacknowledged seats while allowing a correction, ack or explicit override", () => {
    const store = createWorkerActivityStore();
    const first = store.begin("pty").body;
    expect(store.begin("pty", { force: "true" }).status).toBe(409);
    expect(store.snapshot().revision).toBe(first.revision);
    const fixed = store.begin("pty", { ...first, kind: "fixing" }).body;
    expect(fixed.taskId).toBe(first.taskId);
    expect(fixed.executionId).not.toBe(first.executionId);
    expect(store.begin("pty").status).toBe(409);
    const request = { ...fixed, kind: "ready", evidence: "abcdef1 candidate" };
    const submitted = store.report(request);
    expect(store.report(request)).toEqual(submitted);
    expect(store.begin("pty").status).toBe(409);
    const reviewing = store.report({ ...submitted.body, kind: "reviewing" }, { pmAuthorized: true });
    expect(store.begin("pty").status).toBe(409);
    expect(store.report({ ...reviewing.body, kind: "ack" }, { pmAuthorized: true }).status).toBe(200);
    expect(store.begin("pty").status).toBe(200);
    expect(store.begin("pty", { force: true }).status).toBe(200);
    expect(store.report(request).status).toBe(409);
  });
  it("retains PM confirmation and the submitted evidence as observations age", () => {
    let clock = new Date("2026-10-03T12:00:00Z");
    const store = createWorkerActivityStore({ now: () => clock });
    const first = store.begin("pty").body;
    const identity = { sessionId: "pty", taskId: first.taskId, executionId: first.executionId, revision: first.revision };
    store.report({ ...identity, kind: "ready", evidence: "abcdef1 candidate" });
    store.report({ ...identity, kind: "confirm", revision: store.snapshot().activities[0]!.revision, evidence: "PM checked handoff" }, { pmAuthorized: true });
    expect(store.snapshot().activities[0]?.kind).toBe("ready");
    clock = new Date("2026-10-03T12:00:31Z");
    expect(store.snapshot().activities[0]).toMatchObject({ kind: "ready", submission: { evidence: "abcdef1 candidate" } });
    expect(createWorkerActivityStore().snapshot().epoch).not.toBe(store.snapshot().epoch);
  });
  it("reads either live session list shape and ignores malformed rows", () => {
    expect(sessionIdsFromList([{ id: "a" }, null, {}])).toEqual(["a"]);
    expect(sessionIdsFromList({ sessions: [{ id: "b" }] })).toEqual(["b"]);
    expect(sessionIdsFromList({ ok: true })).toEqual([]);
  });
});
