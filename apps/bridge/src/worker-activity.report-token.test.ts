import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkerActivityStore } from "./worker-activity.js";

const SCRATCH = (() => {
  const hermes = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
  return existsSync(hermes) ? hermes : tmpdir();
})();

describe("report tokens", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("reports only its own execution, dies on ack, begin and session close, and is stored as a hash", async () => {
    const root = await mkdtemp(join(SCRATCH, "report-token-"));
    roots.push(root);
    const stateFilePath = join(root, "worker-activity.json");
    const store = createWorkerActivityStore({ stateFilePath });
    const first = store.begin("seat-a").body;
    const token = first.reportToken as string;
    const other = store.begin("seat-b").body;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(other.reportToken).not.toBe(token);
    expect(JSON.stringify(store.snapshot())).not.toContain(token);
    expect(JSON.stringify(first.activity)).not.toContain(token);

    const own = { sessionId: "seat-a", taskId: first.taskId, executionId: first.executionId, revision: first.revision };
    const working = store.report({ ...own, kind: "working" }, { reportToken: token });
    expect(working.status).toBe(200);
    expect(store.report({
      ...own, revision: working.body.revision, kind: "needs-input", reason: "Which file?",
    }, { reportToken: token }).status).toBe(200);
    const submitted = store.report({
      sessionId: "seat-a", taskId: first.taskId, executionId: first.executionId,
      revision: store.snapshot().activities.find((row) => row.sessionId === "seat-a")!.revision,
      kind: "ready", evidence: "abcdef1; token gates",
    }, { reportToken: token });
    expect(submitted.status).toBe(200);

    const foreign = { sessionId: "seat-b", taskId: other.taskId, executionId: other.executionId, revision: other.revision };
    expect(store.report({ ...foreign, kind: "ready", evidence: "abcdef1 stolen" }, { reportToken: token }).status).toBe(401);
    const submittedRevision = store.snapshot().activities.find((row) => row.sessionId === "seat-a")!.revision;
    expect(store.report({ ...own, revision: submittedRevision, kind: "confirm", evidence: "self" }, { reportToken: token }).status).toBe(403);
    expect(store.report({ ...own, revision: submittedRevision, kind: "ack" }, { reportToken: token }).status).toBe(403);
    expect(store.report({ ...own, revision: submittedRevision, kind: "reviewing" }, { reportToken: token }).status).toBe(403);

    const persisted = readFileSync(stateFilePath, "utf8");
    expect(persisted).not.toContain(token);
    expect(persisted).toContain("reportTokenHash");

    const reloaded = createWorkerActivityStore({ stateFilePath });
    const current = reloaded.snapshot().activities.find((row) => row.sessionId === "seat-a")!;
    expect(reloaded.report({
      sessionId: "seat-a", taskId: current.taskId, executionId: current.executionId, revision: current.revision,
      kind: "needs-input", reason: "Still blocked",
    }, { reportToken: token }).status).toBe(200);

    const acked = reloaded.report({
      sessionId: "seat-a", taskId: current.taskId, executionId: current.executionId,
      revision: reloaded.snapshot().activities.find((row) => row.sessionId === "seat-a")!.revision,
      kind: "ack",
    }, { pmAuthorized: true });
    expect(acked.status).toBe(200);
    expect(reloaded.report({
      sessionId: "seat-a", taskId: current.taskId, executionId: current.executionId, revision: acked.body.revision,
      kind: "working",
    }, { reportToken: token }).status).toBe(401);

    const again = reloaded.begin("seat-a").body;
    expect(reloaded.report({
      sessionId: "seat-a", taskId: again.taskId, executionId: again.executionId, revision: again.revision, kind: "working",
    }, { reportToken: token }).status).toBe(401);
    expect(reloaded.report({
      sessionId: "seat-a", taskId: again.taskId, executionId: again.executionId, revision: again.revision, kind: "working",
    }, { reportToken: again.reportToken as string }).status).toBe(200);

    reloaded.prune(new Set(["seat-a"]));
    const closed = readFileSync(stateFilePath, "utf8");
    expect(closed).not.toContain(again.reportToken as string);
    const respawned = reloaded.begin("seat-b").body;
    expect(reloaded.report({
      sessionId: "seat-b", taskId: respawned.taskId, executionId: respawned.executionId, revision: respawned.revision, kind: "working",
    }, { reportToken: other.reportToken as string }).status).toBe(401);
  });

  it("loads a row written before report tokens existed", async () => {
    const root = await mkdtemp(join(SCRATCH, "report-token-old-"));
    roots.push(root);
    const stateFilePath = join(root, "worker-activity.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(stateFilePath, JSON.stringify({
      version: 2, revision: 3,
      rows: [{
        sessionId: "old", taskId: "task-old", executionId: "exec-old", revision: 3, kind: "working",
        evidence: null, at: "2026-10-04T00:00:00.000Z", reason: null, confidence: "unverified",
        slice: null, submission: null, handoff: null, history: [],
      }],
    }), "utf8");
    const store = createWorkerActivityStore({ stateFilePath });
    expect(store.snapshot().activities[0]).toMatchObject({ sessionId: "old", taskId: "task-old" });
    expect(store.report({
      sessionId: "old", taskId: "task-old", executionId: "exec-old", revision: 3, kind: "working",
    }, { reportToken: "deadbeef" }).status).toBe(401);
  });

  it("refuses review and ack without the PM credential", () => {
    const store = createWorkerActivityStore();
    const begun = store.begin("s").body;
    const id = { sessionId: "s", taskId: begun.taskId, executionId: begun.executionId, revision: begun.revision };
    store.report({ ...id, kind: "ready", evidence: "abcdef1; tests" });
    const revision = store.snapshot().activities[0]!.revision;
    expect(store.report({ ...id, revision, kind: "reviewing" }).status).toBe(403);
    expect(store.report({ ...id, revision, kind: "ack" }).status).toBe(403);
    expect(store.snapshot().activities[0]!.kind).toBe("unknown");
  });
});
