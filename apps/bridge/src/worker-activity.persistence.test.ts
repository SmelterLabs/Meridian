import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createWorkerActivityStore,
  type ActivityRow,
  type WorkerActivityStore,
} from "./worker-activity.js";

const SCRATCH = (() => {
  const hermes = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
  return existsSync(hermes) ? hermes : tmpdir();
})();

describe("WorkerActivityStore persistence (slice R-K)", () => {
  let root: string;
  let stateFilePath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(SCRATCH, "worker-activity-test-"));
    stateFilePath = join(root, "worker-activity.json");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("restart round-trip preserves kind, task, execution, submission, history and revision continuity", () => {
    const t0 = new Date("2026-10-04T00:00:00Z");
    const store1 = createWorkerActivityStore({
      stateFilePath,
      now: () => t0,
    });

    const begun = store1.begin("session-1", {
      slice: { id: "R-K", title: "Persistence" },
      kind: "working",
    });
    expect(begun.status).toBe(200);
    const taskId = begun.body.taskId as string;
    const executionId = begun.body.executionId as string;

    const reported = store1.report({
      sessionId: "session-1",
      taskId,
      executionId,
      revision: 1,
      kind: "ready",
      evidence: "Candidate 1234567 passed all tests and gates cleanly",
    });
    expect(reported.status).toBe(200);

    const snap1 = store1.snapshot();
    expect(snap1.revision).toBe(2);
    expect(snap1.activities).toHaveLength(1);
    const act1 = snap1.activities[0]!;
    expect(act1.sessionId).toBe("session-1");
    expect(act1.taskId).toBe(taskId);
    expect(act1.executionId).toBe(executionId);
    expect(act1.kind).toBe("unknown"); // unconfirmed ready reports as unknown
    expect(act1.submission).toEqual({
      evidence: "Candidate 1234567 passed all tests and gates cleanly",
      at: t0.toISOString(),
      executionId,
    });

    // Simulate Bridge restart by creating a new store instance from the same state file
    const t1 = new Date("2026-10-04T00:00:05Z");
    const store2 = createWorkerActivityStore({
      stateFilePath,
      now: () => t1,
    });

    const snap2 = store2.snapshot();
    expect(snap2.revision).toBe(2); // revision continued, not reset to 0
    expect(snap2.activities).toHaveLength(1);
    const act2 = snap2.activities[0]!;
    expect(act2.sessionId).toBe("session-1");
    expect(act2.taskId).toBe(taskId);
    expect(act2.executionId).toBe(executionId);
    expect(act2.kind).toBe("unknown");
    expect(act2.submission).toEqual(act1.submission);
    expect(act2.slice).toEqual({ id: "R-K", title: "Persistence" });

    // Next mutation increments revision from previous revision
    const begun2 = store2.begin("session-2");
    expect(begun2.status).toBe(200);
    expect(begun2.body.revision).toBe(3);
    expect(store2.snapshot().revision).toBe(3);
  });

  it("corrupt or truncated file does not crash and is ignored safely", async () => {
    await writeFile(stateFilePath, '{"version": 2, "revision": 5, "rows": [{"sessionId":', "utf8");

    let store: WorkerActivityStore | undefined;
    expect(() => {
      store = createWorkerActivityStore({ stateFilePath });
    }).not.toThrow();

    expect(store).toBeDefined();
    const snap = store!.snapshot();
    expect(snap.activities).toEqual([]);
    expect(snap.revision).toBe(0);
  });

  it("one invalid row is dropped while valid rows load", async () => {
    const validRow: ActivityRow = {
      sessionId: "session-valid",
      taskId: "task-valid",
      executionId: "exec-valid",
      revision: 4,
      kind: "working",
      evidence: null,
      at: "2026-10-04T00:00:00.000Z",
      observedAt: "2026-10-04T00:00:00.000Z",
      reason: null,
      confidence: "unverified",
      slice: { id: "R-K", title: "Slice R-K" },
      submission: null,
      handoff: null,
      history: [],
    };

    const invalidRow = {
      sessionId: "bad session with spaces & illegal *! chars",
      taskId: "task-1",
      executionId: "exec-1",
      revision: 5,
      kind: "working",
      at: "not-a-date",
    };

    await writeFile(
      stateFilePath,
      JSON.stringify({
        version: 2,
        revision: 10,
        rows: [validRow, invalidRow],
      }),
      "utf8",
    );

    const store = createWorkerActivityStore({ stateFilePath });
    const snap = store.snapshot();
    expect(snap.activities).toHaveLength(1);
    expect(snap.activities[0]!.sessionId).toBe("session-valid");
    expect(snap.revision).toBe(10);
  });

  it("failed rename keeps the previous file and logs a fixed message", () => {
    const store = createWorkerActivityStore({ stateFilePath });
    store.begin("session-1");
    expect(existsSync(stateFilePath)).toBe(true);
    const contentBefore = readFileSync(stateFilePath, "utf8");

    const logMessages: string[] = [];
    const storeWithFailingRename = createWorkerActivityStore({
      stateFilePath,
      log: (msg) => logMessages.push(msg),
      fs: {
        renameSync: () => {
          throw new Error("EPERM: operation not permitted");
        },
      } as any,
    });

    storeWithFailingRename.begin("session-2");

    // The file on disk was not corrupted or overwritten with session-2
    const contentAfter = readFileSync(stateFilePath, "utf8");
    expect(contentAfter).toBe(contentBefore);
    expect(contentAfter).toContain("session-1");
    expect(contentAfter).not.toContain("session-2");

    // Short fixed log message emitted
    expect(logMessages.some((msg) => msg.includes("failed to persist state"))).toBe(true);
  });

  it("loaded rows report stale, never fresh", () => {
    const t0 = new Date("2026-10-04T00:00:00Z");
    const store1 = createWorkerActivityStore({
      stateFilePath,
      now: () => t0,
    });
    store1.begin("session-1");
    // Initially in the active store, row is fresh
    expect(store1.snapshot().activities[0]!.freshness).toBe("fresh");

    // Reconstructed store immediately (100ms later)
    const t1 = new Date("2026-10-04T00:00:00.100Z");
    const store2 = createWorkerActivityStore({
      stateFilePath,
      now: () => t1,
    });

    const loadedAct = store2.snapshot().activities[0]!;
    // Must report stale, never fresh!
    expect(loadedAct.freshness).toBe("stale");
    // Preserves original timestamps
    expect(loadedAct.at).toBe(t0.toISOString());
    expect(loadedAct.observedAt).toBe(t0.toISOString());
  });

  it("prune removes persisted rows for dead sessions", () => {
    const store1 = createWorkerActivityStore({ stateFilePath });
    store1.begin("session-live");
    store1.begin("session-dead");
    expect(store1.snapshot().activities).toHaveLength(2);

    // Restart store
    const store2 = createWorkerActivityStore({ stateFilePath });
    expect(store2.snapshot().activities).toHaveLength(2);

    // Prune dead session
    store2.prune(new Set(["session-live"]));
    expect(store2.snapshot().activities).toHaveLength(1);
    expect(store2.snapshot().activities[0]!.sessionId).toBe("session-live");

    // Restart again to verify dead session was pruned from persisted file
    const store3 = createWorkerActivityStore({ stateFilePath });
    expect(store3.snapshot().activities).toHaveLength(1);
    expect(store3.snapshot().activities[0]!.sessionId).toBe("session-live");
  });

  it("load applies maxSessions, keeps newest rows by at, and rejects overflow", async () => {
    const rowOld: ActivityRow = {
      sessionId: "session-old",
      taskId: "task-1",
      executionId: "exec-1",
      revision: 1,
      kind: "working",
      evidence: null,
      at: "2026-10-04T00:00:00.000Z",
      observedAt: "2026-10-04T00:00:00.000Z",
      reason: null,
      confidence: "unverified",
      slice: null,
      submission: null,
      handoff: null,
      history: [],
    };
    const rowNew: ActivityRow = {
      sessionId: "session-new",
      taskId: "task-2",
      executionId: "exec-2",
      revision: 2,
      kind: "working",
      evidence: null,
      at: "2026-10-04T00:01:00.000Z",
      observedAt: "2026-10-04T00:01:00.000Z",
      reason: null,
      confidence: "unverified",
      slice: null,
      submission: null,
      handoff: null,
      history: [],
    };

    await writeFile(
      stateFilePath,
      JSON.stringify({ version: 2, revision: 2, rows: [rowOld, rowNew] }),
      "utf8",
    );

    const store = createWorkerActivityStore({ stateFilePath, maxSessions: 1 });
    const snap = store.snapshot();
    expect(snap.activities).toHaveLength(1);
    expect(snap.activities[0]!.sessionId).toBe("session-new");

    // begin on a new session fails with 429 just like in a fresh store capped at 1
    const resNew = store.begin("session-3");
    expect(resNew.status).toBe(429);

    // Deliberately replacing the existing active session succeeds even at the cap.
    const resExisting = store.begin("session-new", { force: true });
    expect(resExisting.status).toBe(200);
  });

  it("refuses to load state file exceeding byte cap and bounds loaded history to 8 entries", async () => {
    const logMessages: string[] = [];

    // 1. Oversized state file (> 1 MiB) is ignored with fixed log message
    const hugeBlob = "x".repeat(1024 * 1024 + 100);
    await writeFile(
      stateFilePath,
      JSON.stringify({ version: 2, revision: 10, huge: hugeBlob, rows: [] }),
      "utf8",
    );

    const storeOversized = createWorkerActivityStore({
      stateFilePath,
      log: (msg) => logMessages.push(msg),
    });
    expect(storeOversized.snapshot().activities).toHaveLength(0);
    expect(storeOversized.snapshot().revision).toBe(0);
    expect(logMessages.some((m) => m.includes("state file exceeds maximum size"))).toBe(true);

    // 2. 5,000-entry history file is bounded to 8 entries on load, keeping the next write small
    const hugeHistory = Array.from({ length: 5000 }, (_, i) => ({
      taskId: `task-${i}`,
      executionId: `exec-${i}`,
      evidence: `Evidence ${i} commit abc1234`,
      at: "2026-10-04T00:00:00.000Z",
    }));

    const rowWithHugeHistory: ActivityRow = {
      sessionId: "session-hist",
      taskId: "task-hist",
      executionId: "exec-hist",
      revision: 1,
      kind: "working",
      evidence: null,
      at: "2026-10-04T00:00:00.000Z",
      observedAt: "2026-10-04T00:00:00.000Z",
      reason: null,
      confidence: "unverified",
      slice: null,
      submission: null,
      handoff: null,
      history: hugeHistory,
    };

    await writeFile(
      stateFilePath,
      JSON.stringify({ version: 2, revision: 1, rows: [rowWithHugeHistory] }),
      "utf8",
    );

    const storeHist = createWorkerActivityStore({ stateFilePath });
    const snapHist = storeHist.snapshot();
    expect(snapHist.activities).toHaveLength(1);
    expect(snapHist.activities[0]!.history.length).toBeLessThanOrEqual(8);

    // After mutation, the written file is small (not 1.8 MB)
    expect(storeHist.begin("session-hist", { kind: "working", force: true }).status).toBe(200);
    const writtenText = readFileSync(stateFilePath, "utf8");
    expect(Buffer.byteLength(writtenText)).toBeLessThan(10 * 1024);
  });

  it("recognizes an identical Ready report after reloading its persisted submission", () => {
    const store = createWorkerActivityStore({ stateFilePath });
    const begun = store.begin("session-1").body;
    const ready = { ...begun, kind: "ready", evidence: "abc1234 gates passed" };
    const submitted = store.report(ready);
    const reloaded = createWorkerActivityStore({ stateFilePath });
    expect(reloaded.report(ready)).toMatchObject({ status: 200, body: { revision: submitted.body.revision } });
    expect(reloaded.report({ ...ready, evidence: "def1234 changed candidate" }).status).toBe(409);
  });

  it("drops rows missing required ActivityRow fields", async () => {
    // Reviewer's minimal row missing evidence, reason, confidence, submission, handoff, history
    const minimalRow = {
      sessionId: "session-minimal",
      taskId: "task-minimal",
      executionId: "exec-minimal",
      revision: 1,
      kind: "working",
      at: "2026-10-04T00:00:00.000Z",
    };

    await writeFile(
      stateFilePath,
      JSON.stringify({ version: 2, revision: 1, rows: [minimalRow] }),
      "utf8",
    );

    const store = createWorkerActivityStore({ stateFilePath });
    expect(store.snapshot().activities).toHaveLength(0);
  });

  it("throwing logger does not throw out of begin and row is stored in memory", () => {
    const throwingLog = () => {
      throw new Error("simulated logger crash");
    };

    const store = createWorkerActivityStore({
      stateFilePath,
      log: throwingLog,
      fs: {
        renameSync: () => {
          throw new Error("EPERM: rename locked");
        },
      } as any,
    });

    let res: any;
    expect(() => {
      res = store.begin("session-logger-test");
    }).not.toThrow();

    expect(res.status).toBe(200);
    expect(store.snapshot().activities).toHaveLength(1);
    expect(store.snapshot().activities[0]!.sessionId).toBe("session-logger-test");
  });
});
