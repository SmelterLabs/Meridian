import { afterEach, expect, it, vi } from "vitest";
import {
  applyBridgeActivitySnapshot,
  dispatchWorkerActivity,
  getWorkerActivity,
  invalidateWorkerHandoff,
  taskReportFor,
  _resetWorkerActivityForTests,
} from "./workerActivity";
import {
  collectAttentionSessions,
  formatAttentionAge,
  selectAttentionSummary,
  type AttentionProjectInput,
  type AttentionSessionRow,
} from "./attentionSummaryModel";
import type { ActivityFreshness } from "../transport/workerActivity";

afterEach(() => {
  _resetWorkerActivityForTests();
  vi.useRealTimers();
});

const UNVERIFIED: ActivityFreshness = {
  observedAt: null,
  freshness: "unverified",
  ageMs: null,
};

function freshnessOf(rows: Record<string, Partial<ActivityFreshness>>) {
  return (executionId?: string): ActivityFreshness =>
    executionId && rows[executionId]
      ? { ...UNVERIFIED, ...rows[executionId] }
      : UNVERIFIED;
}

const PROJECTS: AttentionProjectInput[] = [
  {
    name: "Meridian",
    folder: "C:\\Projects\\Meridian",
    workers: [
      { id: "seat-6", folder: "C:\\Projects\\Meridian\\w6", label: "w6", number: 6 },
    ],
  },
  { name: "Atlas", folder: "C:\\Projects\\Atlas", workers: [] },
];

function sessions(
  rows: Record<string, AttentionSessionRow[]>,
): Map<string, AttentionSessionRow[]> {
  return new Map(Object.entries(rows));
}

const MERIDIAN = "c:\\projects\\meridian";
const ATLAS = "c:\\projects\\atlas";
const AT = "2026-10-10T12:00:00.000Z";
const NOW = () => Date.parse("2026-10-10T12:00:05.000Z");

it("splits mixed projects into the two sections with project and seat labels", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-need",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Credential required",
      reportedAt: AT,
    },
    {
      sessionId: "s-sub",
      taskId: "task-b",
      executionId: "exec-b",
      revision: 1,
      kind: "ready",
      evidence: "candidate 1; tests green",
      completedAt: AT,
      reportedAt: AT,
    },
    {
      sessionId: "s-ready",
      taskId: "task-c",
      executionId: "exec-c",
      revision: 1,
      kind: "ready",
      evidence: "candidate 2; tests green",
      confidence: "pm-confirmed",
      handoff: { evidence: "PM confirmed", at: AT },
      completedAt: AT,
      reportedAt: AT,
    },
    {
      sessionId: "s-work",
      taskId: "task-d",
      executionId: "exec-d",
      revision: 1,
      kind: "working",
      evidence: null,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [
        { id: "s-need", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
        { id: "s-sub", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
      ],
      [ATLAS]: [
        { id: "s-ready", folder: "C:\\Projects\\Atlas", status: "live" },
        { id: "s-work", folder: "C:\\Projects\\Atlas\\w1", status: "live" },
      ],
    }),
    now: NOW,
    freshnessOf: freshnessOf({
      "exec-c": { freshness: "fresh", revision: 1 },
    }),
  });
  expect(summary.needsInput).toHaveLength(1);
  expect(summary.needsInput[0]).toMatchObject({
    sessionId: "s-need",
    projectName: "Meridian",
    seatLabel: "w6",
    detail: "Credential required",
  });
  expect(summary.submitted).toHaveLength(2);
  const sub = summary.submitted.find((e) => e.sessionId === "s-sub")!;
  expect(sub).toMatchObject({
    unverifiedSubmission: true,
    pmConfirmed: false,
    currentReady: false,
    detail: "candidate 1; tests green",
  });
  const ready = summary.submitted.find((e) => e.sessionId === "s-ready")!;
  expect(ready).toMatchObject({
    pmConfirmed: true,
    currentReady: true,
    seatLabel: null,
    ageLabel: "5s",
  });
  expect(Object.keys(summary)).toEqual(["needsInput", "submitted"]);
});

it("a needs-input reason survives a stale observation; the state is shown, never hidden", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-old",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Pick one: red or blue",
      reportedAt: "2026-10-10T10:00:00.000Z",
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-old", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: () => Date.parse("2026-10-10T10:15:00.000Z"),
    // The observation is only 30s old; the report itself is 15 minutes old.
    freshnessOf: freshnessOf({ "exec-a": { freshness: "stale", ageMs: 30000 } }),
  });
  expect(summary.needsInput[0]).toMatchObject({
    detail: "Pick one: red or blue",
    ageLabel: "15m",
  });
});

it("reported age uses the report timestamp, not a freshly observed observation age", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-age",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "ready",
      evidence: "candidate; tests green",
      confidence: "pm-confirmed",
      handoff: { evidence: "PM confirmed", at: "2026-10-10T11:50:00.000Z" },
      completedAt: "2026-10-10T11:50:00.000Z",
      reportedAt: "2026-10-10T11:50:00.000Z",
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-age", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: () => Date.parse("2026-10-10T12:00:00.000Z"),
    // Freshly observed (ageMs 0) must not turn a ten-minute-old report into
    // "reported 0s ago".
    freshnessOf: freshnessOf({ "exec-a": { freshness: "fresh", ageMs: 0, revision: 1 } }),
  });
  expect(summary.submitted[0].ageLabel).toBe("10m");
  // No report timestamp at all: no invented age.
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-noage",
      taskId: "task-b",
      executionId: "exec-b",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "No clock on me",
    },
  ]);
  const noAge = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-noage", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({ "exec-b": { freshness: "fresh", ageMs: 1000 } }),
  });
  expect(noAge.needsInput[0].ageSeconds).toBeNull();
  expect(noAge.needsInput[0].ageLabel).toBeNull();
});

it("an observation revision newer than the report cannot green it (ahead mismatch)", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-ahead",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "ready",
      evidence: "candidate; tests green",
      confidence: "pm-confirmed",
      handoff: { evidence: "PM confirmed", at: AT },
      completedAt: AT,
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-ahead", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({ "exec-a": { freshness: "fresh", revision: 5 } }),
  });
  expect(summary.submitted[0]).toMatchObject({
    pmConfirmed: true,
    currentReady: false,
  });
});

it("an observation revision older than the report cannot green it (behind mismatch)", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-behind",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 3,
      kind: "ready",
      evidence: "candidate; tests green",
      confidence: "pm-confirmed",
      handoff: { evidence: "PM confirmed", at: AT },
      completedAt: AT,
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-behind", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({ "exec-a": { freshness: "fresh", revision: 1 } }),
  });
  expect(summary.submitted[0].pmConfirmed).toBe(true);
  expect(summary.submitted[0].currentReady).toBe(false);
});

it("a matching revision observation greens the confirmed report", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-match",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 4,
      kind: "ready",
      evidence: "candidate; tests green",
      confidence: "pm-confirmed",
      handoff: { evidence: "PM confirmed", at: AT },
      completedAt: AT,
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-match", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({ "exec-a": { freshness: "fresh", revision: 4 } }),
  });
  expect(summary.submitted[0].currentReady).toBe(true);
});

it("stale or unverified freshness strips the green from a confirmed Ready", () => {
  const row = {
    sessionId: "s-ready",
    taskId: "task-c",
    executionId: "exec-c",
    revision: 1,
    kind: "ready" as const,
    evidence: "candidate; tests green",
    confidence: "pm-confirmed",
    handoff: { evidence: "PM confirmed", at: AT },
    completedAt: AT,
    reportedAt: AT,
  };
  applyBridgeActivitySnapshot([row]);
  const sessionsMap = sessions({
    [MERIDIAN]: [{ id: "s-ready", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
  });
  const stale = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessionsMap,
    now: NOW,
    freshnessOf: freshnessOf({ "exec-c": { freshness: "stale", revision: 1 } }),
  });
  expect(stale.submitted[0]).toMatchObject({
    pmConfirmed: true,
    currentReady: false,
  });
  applyBridgeActivitySnapshot([{ ...row, revision: 2 }]);
  const unverified = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessionsMap,
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(unverified.submitted[0].currentReady).toBe(false);
});

it("a disconnected live session is not a submission and leaves the panel", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-dead",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 4,
      kind: "ready",
      evidence: "candidate; tests green",
      completedAt: AT,
      reportedAt: AT,
    },
  ]);
  dispatchWorkerActivity("s-dead", { type: "process-dead" });
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-dead", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  // The tile pill shows the disconnect; the panel lists only what the maintainer acts on.
  expect(summary).toEqual({ needsInput: [], submitted: [] });
});

it("dead sessions are omitted before dedup, so a dead duplicate cannot shadow the live row", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-dup",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Live row wins",
      reportedAt: AT,
    },
  ]);
  // The dead duplicate comes FIRST (Meridian) and must not consume the id.
  const collected = collectAttentionSessions(
    PROJECTS,
    sessions({
      [MERIDIAN]: [{ id: "s-dup", folder: "C:\\Projects\\Meridian\\w6", status: "dead" }],
      [ATLAS]: [{ id: "s-dup", folder: "C:\\Projects\\Atlas", status: "live" }],
    }),
  );
  expect(collected).toHaveLength(1);
  expect(collected[0].projectName).toBe("Atlas");
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-dup", folder: "C:\\Projects\\Meridian\\w6", status: "dead" }],
      [ATLAS]: [{ id: "s-dup", folder: "C:\\Projects\\Atlas", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary.needsInput).toHaveLength(1);
  expect(summary.needsInput[0].projectName).toBe("Atlas");

  // Dead-only: omitted entirely, current-ready or not.
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-only",
      taskId: "task-b",
      executionId: "exec-b",
      revision: 1,
      kind: "ready",
      evidence: "candidate; tests green",
      confidence: "pm-confirmed",
      handoff: { evidence: "PM confirmed", at: AT },
      completedAt: AT,
      reportedAt: AT,
    },
  ]);
  const deadOnly = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-only", folder: "C:\\Projects\\Meridian\\w6", status: "dead" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({ "exec-b": { freshness: "fresh", revision: 1 } }),
  });
  expect(deadOnly).toEqual({ needsInput: [], submitted: [] });
});

it("a replacement task/execution invalidates the old submission", () => {
  const submitted = Object.assign(
    [
      {
        sessionId: "s-re",
        taskId: "task-1",
        executionId: "exec-1",
        revision: 3,
        kind: "ready" as const,
        evidence: "old candidate",
        completedAt: AT,
        reportedAt: AT,
      },
    ],
    { epoch: "epoch", snapshotRevision: 3 },
  );
  applyBridgeActivitySnapshot(submitted);
  const sessionsMap = sessions({
    [MERIDIAN]: [{ id: "s-re", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
  });
  const before = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessionsMap,
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(before.submitted[0]).toMatchObject({ unverifiedSubmission: true, detail: "old candidate" });

  // Same seat, new task and execution at revision 1: the old evidence must
  // not ride along as the new task's submission.
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-re",
      taskId: "task-2",
      executionId: "exec-2",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Which database?",
      reportedAt: AT,
    },
  ]);
  const after = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessionsMap,
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(after.submitted).toHaveLength(0);
  expect(after.needsInput[0]).toMatchObject({ detail: "Which database?" });
});

it("an invalidated submission (candidate changed) takes the row out of Submitted for review", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-commit",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 2,
      kind: "ready",
      evidence: "candidate; tests green",
      completedAt: AT,
      reportedAt: AT,
    },
  ]);
  invalidateWorkerHandoff("s-commit", "Candidate changed after submission");
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-commit", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary).toEqual({ needsInput: [], submitted: [] });
});

it("acked and closed sessions are omitted", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-ack",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Gone after ack",
      reportedAt: AT,
    },
    {
      sessionId: "s-live",
      taskId: "task-b",
      executionId: "exec-b",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Still here",
      reportedAt: AT,
    },
  ]);
  // The Bridge acknowledgement arrives as a kind-null row for the acked
  // session; the still-waiting session's row is re-sent with it.
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-ack",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 2,
      kind: null,
      evidence: null,
      reportedAt: AT,
    },
    {
      sessionId: "s-live",
      taskId: "task-b",
      executionId: "exec-b",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Still here",
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [
        { id: "s-ack", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
        { id: "s-live", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
      ],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary.needsInput.map((e) => e.sessionId)).toEqual(["s-live"]);
  const empty = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({ [MERIDIAN]: [] }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(empty).toEqual({ needsInput: [], submitted: [] });
});

it("a Bridge-acknowledged row (kind null, submission kept) is cleared and never listed", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-acked",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 5,
      kind: null,
      evidence: "candidate; tests green",
      reason: null,
      confidence: "unverified",
      submission: { evidence: "candidate; tests green", at: AT, executionId: "exec-a" },
      reportedAt: AT,
    },
    {
      sessionId: "s-waiting",
      taskId: "task-b",
      executionId: "exec-b",
      revision: 2,
      kind: "unknown",
      evidence: "candidate 2; tests green",
      reason: "Submitted · activity unverified",
      confidence: "unverified",
      submission: { evidence: "candidate 2; tests green", at: AT, executionId: "exec-b" },
      reportedAt: AT,
    },
    {
      sessionId: "s-asks",
      taskId: "task-c",
      executionId: "exec-c",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Which port?",
      reportedAt: AT,
    },
  ]);
  expect(getWorkerActivity("s-acked").readyEvidence).toBeNull();
  expect(taskReportFor(getWorkerActivity("s-acked"))).toEqual({ kind: "none" });
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [
        { id: "s-acked", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
        { id: "s-waiting", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
        { id: "s-asks", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
      ],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary.submitted.map((e) => e.sessionId)).toEqual(["s-waiting"]);
  expect(summary.needsInput.map((e) => e.sessionId)).toEqual(["s-asks"]);
});

it("an Unknown row with no submission (unconfirmed dispatch paste) is the PM's, not listed", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-paste",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 2,
      kind: "unknown",
      evidence: null,
      reason: "Instruction not confirmed submitted",
      confidence: "unverified",
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-paste", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary).toEqual({ needsInput: [], submitted: [] });
});

it("duplicate live session ids dedup to the first project", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-dup",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: "Once only",
      reportedAt: AT,
    },
  ]);
  const collected = collectAttentionSessions(
    PROJECTS,
    sessions({
      [MERIDIAN]: [{ id: "s-dup", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
      [ATLAS]: [{ id: "s-dup", folder: "C:\\Projects\\Atlas", status: "live" }],
    }),
  );
  expect(collected).toHaveLength(1);
  expect(collected[0].projectName).toBe("Meridian");
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-dup", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
      [ATLAS]: [{ id: "s-dup", folder: "C:\\Projects\\Atlas", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary.needsInput).toHaveLength(1);
});

it("workspace rows without a registered project keep their basename identity", () => {
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-loose",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      "c:\\projects\\sampleapp": [{ id: "s-loose", folder: "C:\\Projects\\SampleApp\\w1", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary.needsInput[0]).toMatchObject({
    projectName: "sampleapp",
    seatLabel: "w1",
    detail: null,
  });
});

it("terminal output alone is never a task submission and is not listed", () => {
  dispatchWorkerActivity("s-local", { type: "output" });
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-local", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: NOW,
    freshnessOf: freshnessOf({}),
  });
  expect(summary).toEqual({ needsInput: [], submitted: [] });
});

it("bounds the detail line and formats ages at the unit walls", () => {
  expect(formatAttentionAge(null)).toBeNull();
  expect(formatAttentionAge(-5)).toBeNull();
  expect(formatAttentionAge(45)).toBe("45s");
  expect(formatAttentionAge(59.9)).toBe("59s");
  expect(formatAttentionAge(7200)).toBe("2h");
  expect(formatAttentionAge(2 * 86400)).toBe("2d");
  const long = "x".repeat(200);
  applyBridgeActivitySnapshot([
    {
      sessionId: "s-long",
      taskId: "task-a",
      executionId: "exec-a",
      revision: 1,
      kind: "needs-input",
      evidence: null,
      reason: long,
      reportedAt: AT,
    },
  ]);
  const summary = selectAttentionSummary({
    projects: PROJECTS,
    sessionsByWorkspace: sessions({
      [MERIDIAN]: [{ id: "s-long", folder: "C:\\Projects\\Meridian\\w6", status: "live" }],
    }),
    now: () => Date.parse("2026-10-10T12:04:00.000Z"),
    freshnessOf: freshnessOf({}),
  });
  expect(summary.needsInput[0].detail?.length).toBeLessThanOrEqual(120);
  expect(summary.needsInput[0].detailFull).toBe(long);
  expect(summary.needsInput[0].ageLabel).toBe("4m");
});
