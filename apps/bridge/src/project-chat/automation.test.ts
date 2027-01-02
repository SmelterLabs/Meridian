import { describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS, resolveAutomation } from "../../../../shared/automation-settings.js";
import type { AutomationSettings, ResolvedAutomation, TaskAutomationPause } from "../../../../shared/contracts/automation.js";
import type { ProjectChatStatus } from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewFinding, TaskReviewRun, TaskReviewSnapshot } from "../../../../shared/contracts/review.js";
import { MAX_AUTOMATIC_CHECK_SENDS, recommendationStateForTask, recommendNextAction, unreliableChecksLine } from "../../../../shared/review-recommendation.js";
import { ProjectChatError, REVIEW_RUNNING } from "../project-chat.js";
import type { PullRequestChecks, PullRequestSeen } from "../sessions/worktree.js";
import {
  automaticStopIsOver, automaticStopIsSuperseded, automationNext, automationRecommendationInput, CHECKS_TIMEOUT_MS, chooseAutomaticAction, judgeChecks, MAX_AUTOMATIC_RESOLVES,
  MAX_AUTOMATIC_REVIEWS, TaskAutomation,
} from "./automation.js";
import type { TaskLastTurn } from "./store.js";

/** The rule for what automation may do, and the executor that does it, against a task whose state the
 *  test sets by hand. Every commit, review and reply here is invented. */

const HEAD = "aaaaaaa1111111111111111111111111111111111";
const OLD = "bbbbbbb2222222222222222222222222222222222";
const finished: TaskLastTurn = { outcome: "finished", at: "2026-12-01T10:00:00.000Z" };
const blocker: TaskReviewFinding = { severity: "blocker", file: "src/cart.ts", line: 4, title: "Totals are wrong for an empty cart", detail: "Returns NaN." };
const warning: TaskReviewFinding = { severity: "warning", file: "src/cart.ts", line: 9, title: "The threshold is a magic number", detail: "Read it from settings." };
const nit: TaskReviewFinding = { severity: "nit", title: "Rename the helper", detail: "Prefer total." };

function run(overrides: Partial<TaskReviewRun> = {}): TaskReviewRun {
  return {
    id: "r1", round: 1, commitSha: HEAD, model: "claude:reviewer", authorModel: "codex:author", status: "completed",
    verdict: "approve", summary: "Looked at it.", findings: [], screenshots: [], messages: [],
    startedAt: "2026-12-01T10:01:00.000Z", finishedAt: "2026-12-01T10:02:00.000Z", ...overrides,
  };
}

function snapshotOf(history: TaskReviewRun[], overrides: Partial<TaskReviewSnapshot> = {}): TaskReviewSnapshot {
  const latest = history[0] ?? null;
  const head = overrides.headSha === undefined ? HEAD : overrides.headSha;
  return {
    latest, history, suggestedModel: "claude:reviewer", authorModel: "codex:author", headSha: HEAD, uiFilesTouched: false,
    stale: Boolean(latest && latest.commitSha !== head), comparisonConfirmed: true, lane: "standard", ...overrides,
  };
}

type Detail = NonNullable<ProjectChatStatus["task"]>;
function detailOf(overrides: Partial<Detail> = {}): Detail {
  return {
    id: "task-1", title: "Cart totals", branch: "task/cart", folder: "/copies/cart", landed: false, pr: null, headSha: HEAD,
    commits: [], changedFiles: [], uncommitted: [], behindCount: 0, ...overrides,
  };
}

const on = (overrides: Partial<AutomationSettings>): AutomationSettings => ({ ...AUTOMATION_DEFAULTS, ...overrides });
const ALL_ON = on({ autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on" });

/** What automation would do for a task in this state. */
function choose(opts: {
  settings: AutomationSettings; history?: TaskReviewRun[]; snapshot?: Partial<TaskReviewSnapshot>; detail?: Partial<Detail>;
  lastTurn?: TaskLastTurn | undefined; hasPlan?: boolean; resolves?: number; commits?: number;
}) {
  const snapshot = snapshotOf(opts.history ?? [], opts.snapshot);
  const detail = detailOf(opts.detail);
  const state = recommendationStateForTask(automationRecommendationInput(
    { commits: opts.commits ?? 2, running: false, latestReview: snapshot.latest }, detail, snapshot,
  ));
  const recommendation = recommendNextAction(state);
  return {
    recommendation: recommendation?.action ?? null,
    choice: chooseAutomaticAction({
      settings: opts.settings, recommendation, state, snapshot, head: detail.headSha!,
      lastTurn: "lastTurn" in opts ? opts.lastTurn : finished, hasPlan: Boolean(opts.hasPlan), resolves: opts.resolves ?? 0,
    }),
  };
}

describe("chooseAutomaticAction: every setting off", () => {
  it("does nothing in any state", () => {
    const states: Parameters<typeof choose>[0][] = [
      { settings: AUTOMATION_DEFAULTS },
      { settings: AUTOMATION_DEFAULTS, history: [run({ verdict: "changes_requested", findings: [blocker] })] },
      { settings: AUTOMATION_DEFAULTS, history: [run({ findings: [warning] })] },
      { settings: AUTOMATION_DEFAULTS, history: [run({ commitSha: OLD })] },
      { settings: AUTOMATION_DEFAULTS, history: [run({ status: "failed", verdict: null, error: "Timed out" })] },
      { settings: AUTOMATION_DEFAULTS, history: [run()], detail: { pr: { number: 7, url: "https://example.test/pull/7", state: "open", conflicted: true } } },
      // Automatic merging alone does not review, send or resolve anything.
      { settings: on({ autoMerge: "on", holdUiChanges: "off" }), history: [run({ verdict: "changes_requested", findings: [blocker] })] },
      { settings: on({ autoMerge: "on" }) },
      // An approval, with every setting off: no notice either.
      { settings: AUTOMATION_DEFAULTS, history: [run()] },
    ];
    for (const state of states) expect(choose(state).choice).toBeNull();
  });
});

describe("chooseAutomaticAction: a review whose copy changed while it ran", () => {
  const EVERYTHING = on({ autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on", autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off" });
  const outOfDate = { stale: true, comparisonConfirmed: false };

  it("never merges on its approval, on the commit it covered or on a newer one", () => {
    for (const by of ["task", "files"] as const) {
      // Still on the reviewed commit: nothing is committed to review, so nothing at all is done.
      expect(choose({ settings: EVERYTHING, history: [run({ changedDuring: by })], snapshot: outOfDate }))
        .toEqual({ recommendation: "re_review", choice: null });
      // The task has moved on: its new commit is reviewed like any unreviewed work, and nothing is merged.
      expect(choose({ settings: EVERYTHING, history: [run({ commitSha: OLD, changedDuring: by })], snapshot: outOfDate }))
        .toEqual({ recommendation: "re_review", choice: { kind: "review", key: `review:${HEAD}`, retry: false } });
    }
    // The same approval without the mark is what merges.
    expect(choose({ settings: EVERYTHING, history: [run()] }).choice).toEqual({ kind: "merge", key: `merge:${HEAD}` });
  });

  it("never sends its findings back", () => {
    const found = { verdict: "changes_requested" as const, findings: [blocker, warning] };
    expect(choose({ settings: EVERYTHING, history: [run({ ...found, changedDuring: "task" })], snapshot: outOfDate }))
      .toEqual({ recommendation: "re_review", choice: null });
    expect(choose({ settings: EVERYTHING, history: [run({ ...found, commitSha: OLD, changedDuring: "task" })], snapshot: outOfDate }).choice)
      .toMatchObject({ kind: "review" });
    // The same findings without the mark are what gets sent.
    expect(choose({ settings: EVERYTHING, history: [run(found)] }).choice).toMatchObject({ kind: "send" });
  });

  it("waits for the task's turn to end before reviewing the newer commit", () => {
    const history = [run({ commitSha: OLD, changedDuring: "task" })];
    expect(choose({ settings: EVERYTHING, history, snapshot: outOfDate, lastTurn: { ...finished, outcome: "stopped" } }).choice).toBeNull();
    expect(choose({ settings: EVERYTHING, history, snapshot: outOfDate, lastTurn: { ...finished, waiting: "Which currency?" } }).choice).toBeNull();
  });
});

describe("chooseAutomaticAction: automatic review", () => {
  const settings = on({ autoReview: "on" });

  it("reviews work whose turn ended by itself, and again after new commits", () => {
    expect(choose({ settings })).toEqual({ recommendation: "run_review", choice: { kind: "review", key: `review:${HEAD}`, retry: false } });
    expect(choose({ settings, history: [run({ commitSha: OLD })] }))
      .toEqual({ recommendation: "re_review", choice: { kind: "review", key: `review:${HEAD}`, retry: false } });
  });

  it("does not review a reply that asked a question, said it was blocked, was stopped or failed", () => {
    expect(choose({ settings, lastTurn: { ...finished, waiting: "Which currency should totals use?" } }).choice).toBeNull();
    expect(choose({ settings, lastTurn: { ...finished, outcome: "stopped" } }).choice).toBeNull();
    expect(choose({ settings, lastTurn: { ...finished, outcome: "failed" } }).choice).toBeNull();
    // A row from before turns were recorded says nothing about how its last turn ended.
    expect(choose({ settings, lastTurn: undefined }).choice).toBeNull();
  });

  it("reviews a completed plan, whose steps have no turn record of their own", () => {
    expect(choose({ settings, lastTurn: undefined, hasPlan: true }).choice).toMatchObject({ kind: "review" });
  });

  it("reviews a Fast-lane task too, although a person would be told to ship it", () => {
    const fast = { settings, snapshot: { lane: "fast" as const } };
    expect(choose(fast)).toEqual({ recommendation: "ship_merge", choice: { kind: "review", key: `review:${HEAD}`, retry: false } });
    expect(choose({ ...fast, lastTurn: { ...finished, waiting: "A question." } }).choice).toBeNull();
    expect(choose({ settings: on({ autoSendFindings: "blockers_and_warnings" }), snapshot: { lane: "fast" } }).choice).toBeNull();
  });

  it("runs a failed review once more, on the fallback model when one is offered, and never treats it as a pass", () => {
    const failed = run({ status: "failed", verdict: null, error: "The reviewer process exited with code 1" });
    expect(choose({ settings, history: [failed] }))
      .toEqual({ recommendation: "re_review", choice: { kind: "review", key: `review-retry:${HEAD}`, retry: true } });
    expect(choose({ settings, history: [failed], snapshot: { nextFallbackModel: "codex:fallback" } }).choice)
      .toEqual({ kind: "review", key: `review-retry:${HEAD}`, retry: true, model: "codex:fallback" });
    // A usage limit with nothing to fall back to is a person's, with the reason.
    const capped = run({ status: "failed", verdict: null, error: "You've hit your usage limit for this account." });
    expect(choose({ settings, history: [capped] }).choice).toMatchObject({ kind: "stop", reason: expect.stringContaining("usage limit") });
    expect(choose({ settings, history: [capped], snapshot: { nextFallbackModel: "codex:fallback" } }).choice).toMatchObject({ kind: "review", model: "codex:fallback" });
  });

  it("stops on a cancelled review, a review with no verdict and a reply without a commit", () => {
    expect(choose({ settings, history: [run({ status: "canceled", verdict: null })] }).choice)
      .toEqual({ kind: "stop", reason: "The review was cancelled before it finished." });
    expect(choose({ settings, history: [run({ verdict: null, resultIssue: "No verdict block." })] }).choice)
      .toEqual({ kind: "stop", reason: "The review ended without a verdict." });
    expect(choose({ settings, history: [run({ verdict: "comment" })] }).choice).toMatchObject({ kind: "stop" });
    const sent = run({ verdict: "changes_requested", findings: [blocker], sentBackAt: "2026-12-01T10:03:00.000Z" });
    expect(choose({ settings, history: [sent], snapshot: { repliedAfterSendBack: true } }))
      .toEqual({ recommendation: "re_review", choice: { kind: "stop", reason: "The task answered the findings without a new commit." } });
    // Sent and not answered yet: the task's move, and nothing to do.
    expect(choose({ settings, history: [sent] })).toEqual({ recommendation: null, choice: null });
  });

  it("never sends findings a second time: a hand-off that was not worked on is a stop with its reason", () => {
    const sendOn = on({ autoReview: "on", autoSendFindings: "blockers_and_warnings" });
    const at = "2026-12-01T10:03:00.000Z";
    const sent = run({ verdict: "changes_requested", findings: [blocker], sentBackAt: at });
    // The turn that carried the findings failed: a person is told to send them again, automation stops.
    expect(choose({
      settings: sendOn, history: [sent], lastTurn: { outcome: "failed", at },
      snapshot: { sendBack: { state: "stopped", at, how: "failed", cause: "The CLI went away" } },
    })).toEqual({
      recommendation: "send_findings",
      choice: { kind: "stop", reason: "The task stopped before it worked on the findings: The CLI went away." },
    });
    // At rest with no commit and no reply: a stop that says so, not "ended without a verdict".
    expect(choose({ settings: sendOn, history: [sent], snapshot: { sendBack: { state: "idle", at } } })).toEqual({
      recommendation: "re_review",
      choice: { kind: "stop", reason: "The task stopped working on the findings without a new commit." },
    });
    // Still working: nothing.
    expect(choose({ settings: sendOn, history: [sent], snapshot: { sendBack: { state: "working", at } } }))
      .toEqual({ recommendation: null, choice: null });
    // With the settings off nothing is done in any of these states.
    for (const sendBack of [{ state: "stopped" as const, at, how: "failed" as const }, { state: "idle" as const, at }]) {
      expect(choose({ settings: AUTOMATION_DEFAULTS, history: [sent], snapshot: { sendBack } }).choice).toBeNull();
    }
  });

  it("leaves a task with uncommitted files, a copy off its branch or no reviewer to a person", () => {
    expect(choose({ settings, detail: { uncommitted: [" M src/cart.ts"] } })).toEqual({ recommendation: "check_work", choice: null });
    expect(choose({ settings, detail: { offBranch: { on: "main" } } })).toEqual({ recommendation: "check_work", choice: null });
    expect(choose({ settings, snapshot: { suggestedModel: null } })).toEqual({ recommendation: "run_review", choice: null });
  });

  it("pauses with the account named when the task's turn ran into a usage limit", () => {
    const capped: TaskLastTurn = { outcome: "failed", at: finished.at, usageLimit: "Account “Work” reached its usage limit." };
    expect(choose({ settings, lastTurn: capped }).choice).toEqual({ kind: "stop", reason: "Account “Work” reached its usage limit." });
  });
});

describe("chooseAutomaticAction: automatic send-back", () => {
  const blockersOnly = on({ autoSendFindings: "blockers" });
  const both = on({ autoSendFindings: "blockers_and_warnings" });
  const withBlocker = run({ verdict: "changes_requested", findings: [blocker, warning, nit] });
  const approvedWithWarnings = (round: number) => run({ id: `r${round}`, round, verdict: "approve", findings: [warning, nit] });

  it("sends a review with a blocker under either mode, once per review", () => {
    expect(choose({ settings: blockersOnly, history: [withBlocker] }))
      .toEqual({ recommendation: "send_findings", choice: { kind: "send", key: "send:r1", reviewId: "r1" } });
    expect(choose({ settings: both, history: [withBlocker] }).choice).toEqual({ kind: "send", key: "send:r1", reviewId: "r1" });
    expect(choose({ settings: on({ autoReview: "on" }), history: [withBlocker] }).choice).toBeNull();
  });

  it("sends warnings alone only under blockers and warnings, including on an approved review", () => {
    for (const round of [1, 2]) {
      // Nothing is sent or merged: the approval stands, and only its pull request's checks are looked at.
      expect(choose({ settings: blockersOnly, history: [approvedWithWarnings(round)] }))
        .toEqual({ recommendation: "ship_merge", choice: { kind: "approved" } });
      expect(choose({ settings: both, history: [approvedWithWarnings(round)] }))
        .toEqual({ recommendation: "ship_merge", choice: { kind: "send", key: `send:r${round}`, reviewId: `r${round}` } });
    }
    // A review that did not approve and lists only warnings.
    const comment = run({ verdict: "comment", findings: [warning] });
    expect(choose({ settings: blockersOnly, history: [comment] })).toEqual({ recommendation: "send_findings", choice: null });
    expect(choose({ settings: both, history: [comment] }).choice).toMatchObject({ kind: "send" });
    // Nits never send anything.
    expect(choose({ settings: both, history: [run({ findings: [nit] })] }).choice).toEqual({ kind: "approved" });
  });

  it("stops sending warnings at the third review: approved with warnings stands", () => {
    expect(choose({ settings: both, history: [approvedWithWarnings(3)] })).toEqual({ recommendation: "ship_merge", choice: { kind: "approved" } });
    expect(choose({ settings: both, history: [approvedWithWarnings(4)] }).choice).toEqual({ kind: "approved" });
  });

  it("does not send the same warnings twice", () => {
    const sent = { ...approvedWithWarnings(1), sentBackAt: "2026-12-01T10:03:00.000Z" };
    expect(choose({ settings: both, history: [sent] })).toEqual({ recommendation: "ship_merge", choice: { kind: "approved" } });
  });

  it("stops at the round cap, and on a repeat at the cap, a dispute, with the decision card", () => {
    const r1 = run({ id: "r1", round: 1, commitSha: "c1", verdict: "changes_requested", findings: [blocker], sentBackAt: "t" });
    const r2 = run({ id: "r2", round: 2, commitSha: "c2", verdict: "changes_requested", findings: [blocker], sentBackAt: "t" });
    const r3 = run({ id: "r3", round: 3, commitSha: HEAD, verdict: "changes_requested", findings: [blocker] });
    expect(choose({ settings: ALL_ON, history: [r3, r2, r1] })).toEqual({ recommendation: "decide", choice: null });
    // A different blocker at the third review is still the cap.
    const other = { ...blocker, title: "Shipping is charged twice", file: "src/shipping.ts" };
    expect(choose({ settings: ALL_ON, history: [{ ...r3, findings: [other] }, { ...r2, verdict: "approve", findings: [] }, r1] }))
      .toEqual({ recommendation: "decide", choice: null });
    // Repeated at the second review: sent once more, as a person would be told to.
    const { sentBackAt: _sent, ...unsent } = r2;
    const second: TaskReviewRun = { ...unsent, commitSha: HEAD };
    expect(choose({ settings: ALL_ON, history: [second, r1] })).toMatchObject({ recommendation: "send_findings", choice: { kind: "send", key: "send:r2" } });
    // Disputed at the second review: a person decides, at once.
    const disputed = { ...second, coderReply: "I disagree: totals are wrong for an empty cart is by design." };
    expect(choose({ settings: ALL_ON, history: [disputed, r1] })).toEqual({ recommendation: "decide", choice: null });
  });
});

describe("chooseAutomaticAction: automatic conflict resolution", () => {
  const settings = on({ autoResolveConflicts: "on" });
  const conflicted = { pr: { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main", conflicted: true } };

  it("starts the resolve turn for an open, conflicted pull request", () => {
    expect(choose({ settings, history: [run()], detail: conflicted }))
      .toEqual({ recommendation: "resolve_conflicts", choice: { kind: "resolve", key: `resolve:${HEAD}` } });
    expect(choose({ settings: on({ autoReview: "on" }), history: [run()], detail: conflicted }).choice).toBeNull();
  });

  it("sends open findings before resolving, as the recommendation orders them", () => {
    const withBlocker = run({ verdict: "changes_requested", findings: [blocker] });
    expect(choose({ settings: ALL_ON, history: [withBlocker], detail: conflicted }))
      .toEqual({ recommendation: "send_findings", choice: { kind: "send", key: "send:r1", reviewId: "r1" } });
  });

  it("leaves conflicts in the task's own copy, with no pull request, to the task and a person", () => {
    expect(choose({ settings, history: [run()], detail: { conflictingFiles: ["src/cart.ts"] } }))
      .toEqual({ recommendation: "resolve_conflicts", choice: null });
  });

  it("stops after two attempts", () => {
    expect(choose({ settings, history: [run()], detail: conflicted, resolves: MAX_AUTOMATIC_RESOLVES - 1 }).choice).toMatchObject({ kind: "resolve" });
    expect(choose({ settings, history: [run()], detail: conflicted, resolves: MAX_AUTOMATIC_RESOLVES }).choice)
      .toEqual({ kind: "stop", conflict: true, reason: "The pull request still conflicts after 2 automatic attempts to resolve it." });
  });
});

const MERGE_OFF = "Ready to merge. Not merged automatically: “Merge automatically” is off in the general settings.";

/** A task whose state the test moves by hand, behind the calls the executor makes. */
function world(settings: AutomationSettings, opts: { recheckMs?: number } = {}) {
  const calls: string[] = [];
  const notices: string[] = [];
  let history: TaskReviewRun[] = [];
  /** A review was started here and has not ended: it shows as running until the test says how it went. */
  let reviewing = false;
  const task = {
    get history() { return history; },
    set history(now: TaskReviewRun[]) { reviewing = false; history = now; },
    settings, detail: detailOf(), lastTurn: finished as TaskLastTurn | undefined, acted: [] as string[],
    resolves: 0, paused: undefined as TaskAutomationPause | undefined, running: false, activeRuns: 0, startFails: "" as string,
    planUnfinished: false,
    /** Settings by where they were saved, in place of `settings`. */
    levels: undefined as Parameters<typeof resolveAutomation>[0] | undefined,
    /** A person's message reaches the task after automation looked at it and before its next call. */
    messageFirst: false,
    /** The person starts a review just before automation does. */
    reviewFirst: false,
    checks: { state: "passed", headSha: HEAD, total: 2, failed: [] } as PullRequestChecks,
    wait: undefined as { head: string; since: string; rerun?: { at: string; runs: number; times?: number; checks?: string[] } } | undefined,
    /** What GitHub does when asked to run failed checks again: nothing can be run again, it takes the
     *  rerun, or it refuses. */
    rerun: "none" as "none" | "accept" | "refuse",
    /** What the checks say of the base branch; null when that cannot be read. */
    base: null as { base: string; headSha: string; failed: string[]; recent?: string[]; newerRunning?: boolean } | null,
    baseReads: 0,
    /** What GitHub does when asked to run the base's failed checks again. */
    baseRerun: "none" as "none" | "accept",
    /** Times the base was brought into this pull request because the base passed again. */
    baseUpdates: 0,
    /** Reruns GitHub took for this pull request, over all its commits. */
    rerunsTaken: 0,
    /** The checks this project is known to have seen fail and then pass on one commit. */
    knownUnreliable: [] as string[],
    /** What was recorded as unreliable here. */
    unreliable: [] as string[],
    clock: Date.parse("2026-12-01T12:00:00.000Z"),
    /** Heads whose approval a clean sync carried over. */
    synced: [] as string[],
    /** The commit the merge's own sync with the base produces, when the branch is behind. */
    syncTo: "",
    conflictOnMerge: false,
    mergeRefused: "",
    merged: false,
    /** Runs inside the merge lock, before the guard: something changing while the merge waited its turn. */
    inLock: undefined as (() => void) | undefined,
    uiFilesTouched: false,
    /** The branch already has a pull request made outside: Open PR records it and starts no turn. */
    adoptsOutsidePr: false,
    lane: "standard" as "fast" | "standard" | "deep",
    /** What the task’s screen is told automation is doing. */
    activity: null as { state: string; detail?: string; setting?: string } | null,
    /** Every state it was told, in order. */
    said: [] as string[],
    /** What GitHub answers when asked afresh about the pull request. Unset: its head is the copy's, it is
     *  mergeable unless the task's row says it conflicts, and its checks are `checks`. */
    evidence: undefined as PullRequestSeen | null | undefined,
    /** How many times GitHub was asked afresh. */
    evidenceReads: 0,
    /** Runs while GitHub is being asked: something a person does while the answer is on its way. */
    duringEvidence: undefined as (() => void) | undefined,
    pauses: 0,
    /** A merge the person asked for (Merge when checks pass). */
    ship: undefined as { since: string; head?: string } | undefined,
    /** Refused or held commit waiting on the task. */
    refusedCommit: undefined as { failure: Record<string, unknown>; next: "send" | "person" | "cap" | "same"; sent: number } | undefined,
    /** What Send failed checks to task answers with instead of sending: a refusal with its code, or a fault. */
    checksSendFails: undefined as Error | undefined,
  };
  const resolved = (): ResolvedAutomation => task.levels ? resolveAutomation(task.levels) : ({
    values: task.settings,
    sources: { autoReview: "global", autoSendFindings: "project", autoResolveConflicts: "task", autoMerge: "global", autoStartDrafts: "global", holdUiChanges: "global", holdDeepLane: "global", mergeWithoutChecks: "global" },
  });
  const statusReads: unknown[][] = [];
  /** What each service call does when the task has started working: it refuses, as busy, and does nothing. */
  const messageFirst = () => {
    if (!task.messageFirst) return;
    task.messageFirst = false;
    task.running = true;
    throw Object.assign(new Error("Project chat is busy."), { detail: { busy: true } });
  };
  const chat = {
    automationTask: () => task.merged ? null : ({
      root: { key: "proj", folder: "/work/proj" },
      summary: { id: "task-1", commits: 2, running: task.running, latestReview: task.history[0] ?? null, pr: task.detail.pr } as never,
      overrides: undefined, paused: task.paused, lastTurn: task.lastTurn, acted: task.acted, resolves: task.resolves, planUnfinished: task.planUnfinished,
      ship: task.ship,
      refusedCommit: task.refusedCommit,
      wait: task.wait,
    }),
    cancelMergeWhenChecksPass: (_p: string, _s: string, why: string) => {
      if (!task.ship) return false;
      task.ship = undefined;
      notices.push(`Merge cancelled: ${why}`);
      return true;
    },
    settleMergeWhenChecksPassHead: (_p: string, _s: string, head: string) => {
      if (!task.ship || task.ship.head || !head) return false;
      task.ship = { ...task.ship, head };
      return true;
    },
    automationTasks: () => [{ project: "proj", session: "task-1" }],
    automationFor: async () => resolved(),
    claimAutomationAction: (_p: string, _s: string, key: string, extra: { resolve?: boolean } = {}) => {
      if (task.acted.includes(key)) return false;
      task.acted.push(key);
      if (extra.resolve) task.resolves += 1;
      return true;
    },
    releaseAutomationAction: (_p: string, _s: string, key: string, extra: { resolve?: boolean } = {}) => {
      if (extra.resolve && task.acted.includes(key)) task.resolves -= 1;
      task.acted = task.acted.filter((item) => item !== key);
    },
    automationWaitSince: (_p: string, _s: string, head: string, now: Date) => {
      if (task.wait?.head !== head) task.wait = { head, since: now.toISOString() };
      return task.wait.since;
    },
    taskPullRequestChecks: async () => task.checks,
    // As the service does: once per commit, recorded with the wait, which a rerun GitHub took starts again.
    rerunFailedChecks: async (_p: string, _s: string, head: string, now: Date, opts: { again?: boolean } = {}) => {
      const asked = task.wait?.head === head && task.wait.rerun ? task.wait.rerun.times ?? 1 : 0;
      if (asked >= (opts.again ? 2 : 1)) return { outcome: "done" as const };
      if (task.checks.state !== "failed" || task.checks.headSha !== head) return { outcome: "moved" as const };
      const at = now.toISOString();
      // As the service does: past the pull request's limit nothing is run again.
      const mode = task.rerunsTaken >= 6 ? "none" : task.rerun;
      const runs = mode === "accept" ? 1 : 0;
      task.wait = {
        head, since: runs || task.wait?.head !== head ? at : task.wait.since,
        rerun: { at, runs, ...(asked ? { times: asked + 1 } : {}), ...(runs ? { checks: [...task.checks.failed] } : {}) },
      };
      if (mode !== "none") calls.push(`rerun ${head.slice(0, 7)}`);
      if (mode === "accept") { task.rerunsTaken += 1; return { outcome: "rerun" as const, checks: [...task.checks.failed], runs }; }
      return { outcome: mode === "refuse" ? "refused" as const : "none" as const };
    },
    taskBaseChecks: async () => { task.baseReads += 1; return task.base; },
    // As the service does: the wait keeps the time it began, a mark that it is overdue stays, and an empty
    // list removes the record.
    recordChecksOnBase: (_p: string, _s: string, head: string, base: string, failed: readonly string[], wait: "waiting" | "passed" | "none" = "none", opts: { now?: Date; overdue?: boolean } = {}) => {
      const pr = task.detail.pr!;
      const before = pr.checksOnBase?.headSha === head ? pr.checksOnBase : undefined;
      const { checksOnBase: _old, ...rest } = pr;
      task.detail = { ...task.detail, pr: {
        ...rest,
        ...(failed.length ? { checksOnBase: {
          headSha: head, base, failed: [...failed],
          ...(wait === "waiting" ? { waiting: before?.waiting ?? (opts.now ?? new Date(task.clock)).toISOString() } : {}),
          ...(wait === "waiting" && (opts.overdue || before?.overdue) ? { overdue: true as const } : {}),
          ...(wait === "passed" ? { basePassed: true as const } : {}),
          ...(before?.rerunBase ? { rerunBase: before.rerunBase } : {}),
        } } : {}),
      } };
    },
    // Once per base commit, written on the record before GitHub is asked.
    rerunBaseChecks: async () => {
      const pr = task.detail.pr;
      if (!pr?.checksOnBase?.waiting || !task.base) return { outcome: "moved" as const };
      if (pr.checksOnBase.rerunBase === task.base.headSha) return { outcome: "done" as const };
      task.detail = { ...task.detail, pr: { ...pr, checksOnBase: { ...pr.checksOnBase, rerunBase: task.base.headSha } } };
      if (task.baseRerun !== "accept") return { outcome: "none" as const };
      calls.push(`rerun base ${task.base.headSha}`);
      return { outcome: "rerun" as const, checks: [...pr.checksOnBase.failed] };
    },
    countBaseUpdate: () => {
      if (task.baseUpdates >= 3) return false;
      task.baseUpdates += 1;
      return true;
    },
    noteUnreliableChecks: (_p: string, _s: string, head: string, names: readonly string[]) => {
      if (task.acted.includes(`unreliable:${head}`)) return false;
      task.acted.push(`unreliable:${head}`);
      task.unreliable.push(...names);
      notices.push(unreliableChecksLine(names));
      return true;
    },
    knownUnreliableChecks: () => task.knownUnreliable,
    automationNotice: (_p: string, _s: string, text: string) => { notices.push(text); },
    setAutomationActivity: (_p: string, _s: string, status: { state: string; detail?: string } | null) => { task.activity = status; if (status) task.said.push(status.state); },
    // As the service does: what automation is already at keeps its words, unless that is what just ended.
    oweAutomationLook: (_p: string, _s: string, over?: "always" | "held") => {
      const now = task.activity?.state;
      if (!now || now === "stalled" || over === "always" || (now === "held" && (over === "held" || task.activity?.setting === "autoMerge"))) task.activity = { state: "looking" };
    },
    beginAutomationLook: () => {},
    endAutomationLook: (_p: string, _s: string, then: { state: string; detail?: string } | null) => { if (task.activity?.state === "looking") task.activity = then; },
    setTaskAutomationPaused: async (_p: string, _s: string, pause: { reason?: unknown; by?: "person" | "automation"; cause?: TaskAutomationPause["cause"] } | null) => {
      // As the service does: the first pause is kept, except that a person's replaces a stop that lifts itself.
      const takesOver = pause && pause.by !== "automation" && task.paused?.by === "automation" && task.paused.cause;
      if (pause && (!task.paused || takesOver)) {
        task.paused = {
          reason: String(pause.reason), at: new Date(task.clock + ++task.pauses).toISOString(),
          ...(pause.by === "automation" ? { by: pause.by, ...(pause.cause ? { cause: pause.cause } : {}) } : {}),
        };
      }
      if (!pause) task.paused = undefined;
      return { ok: true as const, overrides: {}, automation: resolved(), automationPaused: task.paused ?? null };
    },
    taskPullRequestEvidence: async (): Promise<PullRequestSeen | null> => {
      task.evidenceReads += 1;
      task.duringEvidence?.();
      if (task.evidence !== undefined) return task.evidence;
      const pr = task.detail.pr;
      if (!pr || pr.state !== "open" || !task.detail.headSha) return null;
      return {
        number: pr.number, url: pr.url, state: "open", base: "main", headSha: task.detail.headSha,
        mergeable: pr.conflicted ? "CONFLICTING" : "MERGEABLE", checks: task.checks,
      };
    },
    liftAutomaticStop: (_p: string, _s: string, expected: TaskAutomationPause, notice: string) => {
      const now = task.paused;
      if (!now || now.by !== "automation" || !now.cause || now.at !== expected.at || JSON.stringify(now.cause) !== JSON.stringify(expected.cause)) return false;
      task.paused = undefined;
      notices.push(notice);
      return true;
    },
    projectStatus: async (...asked: unknown[]) => { statusReads.push(asked); return { project: {} as never, task: task.detail }; },
    sessionFolder: async () => "/copies/cart",
    sendReviewFindings: async (_project: unknown, text: string, _files: unknown, reviewId: string) => { messageFirst(); calls.push(`send ${reviewId}: ${text.split("\n")[0]}`); },
    // What the button's own call does once GitHub confirmed the failure: records the hand-over and starts a turn.
    sendFailedChecks: async (_project: unknown, opts: { by?: string; expectedHead?: string; onBase?: { base: string; failed: string[] } } = {}) => {
      if (task.checksSendFails) throw task.checksSendFails;
      const head = opts.expectedHead ?? "";
      const failed = (task.checks.state === "failed" ? task.checks.failed : []).filter((name) => !opts.onBase?.failed.includes(name));
      calls.push(`send checks ${head.slice(0, 7)} by ${opts.by}${opts.onBase ? ` without ${opts.onBase.failed.join(", ")} (fails on ${opts.onBase.base})` : ""}`);
      const sent = [...(task.detail.pr?.checksSent ?? []), { headSha: head, at: "2026-12-01T12:00:00.000Z", failed, by: "automation" as const, delivered: true as const }];
      task.detail = { ...task.detail, pr: { ...task.detail.pr!, checksSent: sent } };
      task.running = true;
      return { pr: 7, head, failed, sends: sent.length };
    },
    openPr: async (_project: unknown, opts: { merge?: boolean; resolveConflicts?: boolean; expectedHead?: string; beforeMerge?: (seen: { headMoved: boolean }) => Promise<void> }) => {
      messageFirst();
      if (opts.resolveConflicts) { calls.push(`resolve ${JSON.stringify(opts)}`); return; }
      if (!opts.merge) {
        calls.push("open pull request");
        // Open PR starts a turn that writes the pull request, unless the branch already had one to adopt.
        task.running = !task.adoptsOutsidePr;
        task.detail = { ...task.detail, pr: { number: 7, url: "https://example.test/pull/7", state: "open", base: "main" } };
        return;
      }
      // What Merge PR does under the project's merge lock: sync with the base, then merge.
      let headMoved = false;
      if (task.conflictOnMerge) {
        task.detail = { ...task.detail, pr: { ...task.detail.pr!, conflicted: true } };
        throw new Error("Pull request #7 has merge conflicts. Use Resolve conflicts to fix them.");
      }
      if (task.syncTo) {
        task.synced.push(task.syncTo);
        task.detail = { ...task.detail, headSha: task.syncTo, behindCount: 0 };
        task.checks = { state: "pending", headSha: task.syncTo, total: 2, failed: [] };
        task.syncTo = "";
        headMoved = true;
      }
      task.inLock?.();
      await opts.beforeMerge?.({ headMoved });
      if (task.mergeRefused) throw new Error(task.mergeRefused);
      // An automatic merge always names the commit that was approved, so nothing pushed since can ride along.
      if (opts.expectedHead !== task.detail.headSha) throw new Error("merged without naming the approved commit");
      calls.push(`merge ${task.detail.headSha?.slice(0, 7)}`);
      task.merged = true;
    },
  };
  const reviews = {
    snapshot: async () => snapshotOf(reviewing ? [run({ id: "live", status: "running", verdict: null }), ...history] : history, {
      headSha: task.detail.headSha ?? null, uiFilesTouched: task.uiFilesTouched, lane: task.lane,
      ...(task.synced.includes(task.detail.headSha ?? "") ? { stale: false, syncedWithBase: true } : {}),
    }),
    start: async (_p: string, _s: string, opts: { model?: string } = {}) => {
      messageFirst();
      if (task.startFails) throw new Error(task.startFails);
      if (task.reviewFirst) reviewing = true;
      if (reviewing) throw new ProjectChatError(409, "A review is already running for this task.", REVIEW_RUNNING);
      calls.push(`review ${task.detail.headSha?.slice(0, 7)}${opts.model ? ` on ${opts.model}` : ""}`);
      reviewing = true;
      return { ok: true as const, reviewId: "x", model: opts.model ?? "claude:reviewer" };
    },
    get activeRuns() { return task.activeRuns; },
  };
  // The re-read a waiting merge asks for is made by the test, when it moves the clock.
  const automation = new TaskAutomation(chat as never, reviews as never, { now: () => task.clock, recheckMs: opts.recheckMs ?? 3_600_000, settleMs: 60_000 });
  const settle = async () => { automation.notify("proj", "task-1"); await automation.idle(); };
  return { task, calls, notices, automation, settle, statusReads, paused: () => task.paused };
}

describe("TaskAutomation: acting once per state", () => {
  it("reads nothing and does nothing with every setting off", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.notices).toEqual([]);
    expect(w.task.acted).toEqual([]);
  });

  it("reads the task's status the way that waits for GitHub, never the Details panel's background way", async () => {
    // The panel's read answers a pull request's state from the task's row and has GitHub asked behind it.
    // Automation acts on what it reads, so it must get GitHub's answer in the read: it names no such option.
    const w = world(ALL_ON);
    await w.settle();
    expect(w.statusReads.length).toBeGreaterThan(0);
    for (const asked of w.statusReads) expect(asked).toEqual([{ key: "proj", folder: "/work/proj" }, "task-1"]);
  });

  it("starts one review however many times it is told about the task, and says which setting did it", async () => {
    const w = world(on({ autoReview: "on" }));
    // Two windows and a poll all report the same turn ending.
    w.automation.notify("proj", "task-1");
    w.automation.notify("proj", "task-1");
    w.automation.notifyAll();
    await w.automation.idle();
    await w.settle();
    expect(w.calls).toEqual(["review aaaaaaa"]);
    expect(w.notices).toEqual(["Automation: started a review of aaaaaaa (“Review automatically” is on)."]);
    expect(w.task.said).toEqual(["reviewing"]);
    // A second executor over the same saved keys, as after a restart that lost the review, does not start it
    // again, and says why the next step is the person's.
    w.task.history = [];
    const again = new TaskAutomation({ ...(w.automation as unknown as { chat: object }).chat } as never, (w.automation as unknown as { reviews: object }).reviews as never);
    again.notifyAll();
    await again.idle();
    expect(w.calls).toEqual(["review aaaaaaa"]);
    expect(w.task.activity).toEqual({ state: "stalled", brief: "Review gave no result", detail: "Meridian already started a review of aaaaaaa, and there is no result of it. Start one yourself." });
  });

  it("walks a task from review to findings to the fix to a second review, each once", async () => {
    const w = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    await w.settle();
    w.task.history = [run({ verdict: "changes_requested", findings: [blocker, warning] })];
    await w.settle();
    await w.settle();
    expect(w.calls).toEqual(["review aaaaaaa", "send r1: Please address the findings from the automated PR review (Changes requested, commit aaaaaaa):"]);
    expect(w.notices.at(-1)).toBe("Automation: sent 1 blocker and 1 warning back to the task (“Send findings automatically: blockers” is on for this project).");
    // The findings are out, and the task commits a fix.
    const next = "ccccccc3333333333333333333333333333333333";
    w.task.history = [{ ...w.task.history[0]!, sentBackAt: "2026-12-01T10:05:00.000Z" }];
    w.task.detail = detailOf({ headSha: next });
    await w.settle();
    expect(w.calls.at(-1)).toBe("review ccccccc");
    w.task.history = [run({ id: "r2", round: 2, commitSha: next, verdict: "approve" }), ...w.task.history];
    await w.settle();
    expect(w.calls).toHaveLength(3);
  });

  it("retries a failed review once, then pauses with the reason, and stays quiet when resumed with nothing changed", async () => {
    const w = world(on({ autoReview: "on" }));
    await w.settle();
    w.task.history = [run({ status: "failed", verdict: null, error: "The reviewer process exited with code 1" })];
    await w.settle();
    expect(w.calls).toEqual(["review aaaaaaa", "review aaaaaaa"]);
    expect(w.notices.at(-1)).toContain("failed, so it is being run once more");
    w.task.history = [run({ id: "r2", round: 2, status: "failed", verdict: null, error: "The reviewer process exited with code 1" }), ...w.task.history];
    await w.settle();
    expect(w.calls).toHaveLength(2);
    expect(w.task.paused).toMatchObject({ reason: "The review failed twice.", by: "automation" });
    expect(w.notices.at(-1)).toBe("Automation paused for this task: The review failed twice. Resume it when you have looked.");
    const said = w.notices.length;
    w.task.paused = undefined;
    await w.settle();
    expect(w.calls).toHaveLength(2);
    expect(w.task.paused).toBeUndefined();
    expect(w.notices).toHaveLength(said);
    // Quiet in the transcript, and the row still says why nothing goes on.
    expect(w.task.activity).toEqual({ state: "stalled", detail: "The review failed twice." });
  });

  it("does nothing while paused, while the task is working, or when a review could not be started", async () => {
    const w = world(on({ autoReview: "on" }));
    w.task.paused = { reason: "You stopped the task.", at: "now" };
    await w.settle();
    w.task.paused = undefined;
    w.task.running = true;
    await w.settle();
    expect(w.calls).toEqual([]);
    w.task.running = false;
    w.task.startFails = "No reviewer model is available.";
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.paused()?.reason).toBe("Could not start the review: No reviewer model is available.");
  });

  it("leaves a review the person started first alone: it runs once, and nothing is paused", async () => {
    const w = world(on({ autoReview: "on" }));
    // Run Review was pressed after automation read the task and before its own start.
    w.task.reviewFirst = true;
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.paused()).toBeUndefined();
    expect(w.task.activity).toBeNull();
    expect(w.notices.filter((line) => /paused|Could not/.test(line))).toEqual([]);
  });

  it("steps aside, with nothing counted as tried, when a message reaches the task between the look and the action", async () => {
    const next = "ccccccc3333333333333333333333333333333333";
    const aside = (what: string) => `Automation: did not ${what}: the task started working on a message first. It is looked at again when that reply ends.`;
    // A review: the reply ends with a new commit, and that is the commit reviewed.
    const review = world(on({ autoReview: "on" }));
    review.task.messageFirst = true;
    await review.settle();
    expect(review.calls).toEqual([]);
    expect(review.paused()).toBeUndefined();
    expect(review.task.acted).toEqual([]);
    expect(review.task.activity).toBeNull();
    expect(review.notices.at(-1)).toBe(aside("start the review"));
    review.task.running = false;
    review.task.detail = detailOf({ headSha: next });
    await review.settle();
    expect(review.calls).toEqual(["review ccccccc"]);

    // Findings: not sent, and not counted as sent. The reply ended without a commit, so they go then.
    const send = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    send.task.history = [run({ verdict: "changes_requested", findings: [blocker] })];
    send.task.messageFirst = true;
    await send.settle();
    expect(send.calls).toEqual([]);
    expect(send.task.acted).toEqual([]);
    expect(send.paused()).toBeUndefined();
    expect(send.notices.at(-1)).toBe(aside("send the findings to the task"));
    send.task.running = false;
    await send.settle();
    expect(send.calls).toEqual(["send r1: Please address the findings from the automated PR review (Changes requested, commit aaaaaaa):"]);

    // A conflict resolution: the attempt is not used up.
    const resolve = world(on({ autoResolveConflicts: "on" }));
    resolve.task.history = [run()];
    resolve.task.detail = detailOf({ pr: { number: 7, url: "https://example.test/pull/7", state: "open", base: "main", conflicted: true } });
    resolve.task.messageFirst = true;
    await resolve.settle();
    expect(resolve.calls).toEqual([]);
    expect(resolve.task.resolves).toBe(0);
    expect(resolve.task.acted).toEqual([]);
    expect(resolve.paused()).toBeUndefined();
    resolve.task.running = false;
    await resolve.settle();
    expect(resolve.calls).toHaveLength(1);
    expect(resolve.task.resolves).toBe(1);

    // The same refusal with the task at rest is not a message: it is a fault, and a person looks.
    const fault = world(on({ autoReview: "on" }));
    fault.task.startFails = "Project chat is busy.";
    await fault.settle();
    expect(fault.paused()?.reason).toBe("Could not start the review: Project chat is busy.");
  });

  it("leaves a plan with a failed or blocked step, and a merge that was refused, to a person", async () => {
    const w = world(ALL_ON);
    // A step its own session declared blocked leaves the plan unfinished: nothing is reviewed.
    w.task.planUnfinished = true;
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.paused()).toBeUndefined();
    w.task.planUnfinished = false;
    w.task.detail = detailOf({ pr: { number: 7, url: "https://example.test/pull/7", state: "open", base: "main", mergeError: "A required check is failing." } });
    await w.settle();
    expect(w.calls).toEqual([]);
    // The plan settled and the pull request is fine again: the review starts.
    w.task.detail = detailOf();
    await w.settle();
    expect(w.calls).toEqual(["review aaaaaaa"]);
  });

  it("holds a review back while two are running and looks again when one ends", async () => {
    const w = world(on({ autoReview: "on" }));
    w.task.activeRuns = MAX_AUTOMATIC_REVIEWS;
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.task.acted).toEqual([]);
    w.task.activeRuns = MAX_AUTOMATIC_REVIEWS - 1;
    w.automation.reviewFinished("proj", "another-task");
    await w.automation.idle();
    expect(w.calls).toEqual(["review aaaaaaa"]);
  });

  it("resolves a conflict, then reviews the result, and stops when two attempts leave it conflicted", async () => {
    const w = world(on({ autoReview: "on", autoResolveConflicts: "on" }));
    const pr = { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main" };
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: { ...pr, conflicted: true } });
    await w.settle();
    expect(w.calls).toEqual(['resolve {"merge":true,"resolveConflicts":true}']);
    expect(w.notices.at(-1)).toBe("Automation: asked the task to resolve the pull request's conflicts (“Resolve conflicts automatically” is on for this task; attempt 1 of 2).");
    // Resolved: a merge commit, the approval is out of date, and the conflict check follows.
    const merged = "ddddddd4444444444444444444444444444444444";
    w.task.detail = detailOf({ pr, headSha: merged });
    await w.settle();
    expect(w.calls.at(-1)).toBe("review ddddddd");
    w.task.history = [run({ id: "cc", kind: "conflict_check", commitSha: merged }), ...w.task.history];
    await w.settle();
    expect(w.calls).toHaveLength(2);

    // The base moves again and the next attempt leaves the pull request conflicted.
    w.task.detail = detailOf({ pr: { ...pr, conflicted: true }, headSha: merged });
    await w.settle();
    expect(w.calls.filter((call) => call.startsWith("resolve"))).toHaveLength(2);
    const still = "eeeeeee5555555555555555555555555555555555";
    w.task.history = [run({ id: "cc2", kind: "conflict_check", commitSha: still }), ...w.task.history];
    w.task.detail = detailOf({ pr: { ...pr, conflicted: true }, headSha: still });
    await w.settle();
    expect(w.calls.filter((call) => call.startsWith("resolve"))).toHaveLength(2);
    expect(w.task.paused?.reason).toBe("The pull request still conflicts after 2 automatic attempts to resolve it.");
  });

  it("does not start a second resolve turn for a conflict the first one left on the same commit", async () => {
    const w = world(on({ autoResolveConflicts: "on" }));
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: { number: 7, url: "https://example.test/pull/7", state: "open", base: "main", conflicted: true } });
    await w.settle();
    await w.settle();
    expect(w.calls).toHaveLength(1);
  });
});

describe("chooseAutomaticAction: automatic merge", () => {
  const merge = on({ autoMerge: "on" });
  const yes = { kind: "merge", key: `merge:${HEAD}` };

  it("merges a commit that a finished review approved", () => {
    expect(choose({ settings: merge, history: [run()] })).toEqual({ recommendation: "ship_merge", choice: yes });
    // Nits never matter, and an approval with advisory warnings merges unless warnings are being sent back.
    expect(choose({ settings: merge, history: [run({ findings: [nit] })] }).choice).toEqual(yes);
    expect(choose({ settings: merge, history: [run({ findings: [warning] })] }).choice).toEqual(yes);
    expect(choose({ settings: on({ autoMerge: "on", autoSendFindings: "blockers" }), history: [run({ findings: [warning] })] }).choice).toEqual(yes);
    // A conflict check that approved this commit, and a clean sync that carried the approval over.
    expect(choose({ settings: merge, history: [run({ id: "cc", kind: "conflict_check" }), run({ commitSha: OLD })] }).choice).toEqual(yes);
    expect(choose({ settings: merge, history: [run({ commitSha: OLD })], snapshot: { stale: false, syncedWithBase: true } }).choice).toEqual(yes);
  });

  it("does not merge when any one condition fails", () => {
    const blocked: [string, Parameters<typeof choose>[0]][] = [
      ["no review at all", { settings: merge }],
      ["the Fast lane's review optional", { settings: merge, snapshot: { lane: "fast" } }],
      ["an approval for an older commit", { settings: merge, history: [run({ commitSha: OLD })] }],
      ["a review that asked for changes", { settings: merge, history: [run({ verdict: "changes_requested", findings: [blocker] })] }],
      ["a blocker under an approval", { settings: merge, history: [run({ findings: [blocker] })] }],
      ["a review with no verdict", { settings: merge, history: [run({ verdict: null })] }],
      ["a comment", { settings: merge, history: [run({ verdict: "comment" })] }],
      ["a failed review", { settings: merge, history: [run({ status: "failed", verdict: null })] }],
      ["a cancelled review", { settings: merge, history: [run({ status: "canceled", verdict: null })] }],
      ["a review still running", { settings: merge, history: [run({ status: "running", verdict: null, finishedAt: null })] }],
      ["uncommitted files", { settings: merge, history: [run()], detail: { uncommitted: [" M src/cart.ts"] } }],
      ["a copy off its branch", { settings: merge, history: [run()], detail: { offBranch: { on: "main" } } }],
      ["a copy that could not be read", { settings: merge, history: [run()], detail: { headSha: null } }],
      ["a conflicted pull request", { settings: merge, history: [run()], detail: { pr: { number: 7, url: "u", state: "open", conflicted: true } } }],
      ["conflicts in the copy", { settings: merge, history: [run()], detail: { conflictingFiles: ["src/cart.ts"] } }],
      ["automatic merge off", { settings: on({ autoResolveConflicts: "on" }), history: [run()] }],
    ];
    for (const [name, state] of blocked) {
      const head = state.detail && "headSha" in state.detail ? null : HEAD;
      const result = head ? choose(state) : { choice: null };
      expect(result.choice?.kind === "merge", name).toBe(false);
    }
  });

  it("leaves the merge to a person when origin did not confirm what the review was compared with", () => {
    for (const comparisonConfirmed of [false, undefined]) {
      expect(choose({ settings: merge, history: [run()], snapshot: { comparisonConfirmed } as never }).choice)
        .toMatchObject({ kind: "ready", key: `ready:${HEAD}:base`, held: "Comparison not confirmed" });
    }
  });

  it("reviews the same commit once more when its review was compared with something else", () => {
    const wrong = { history: [run()], snapshot: { stale: true, comparisonConfirmed: false } };
    expect(choose({ settings: merge, ...wrong })).toEqual({ recommendation: "re_review", choice: null });
    // Not the key of the commit's first review, which is used up.
    expect(choose({ settings: on({ autoReview: "on", autoMerge: "on" }), ...wrong }).choice)
      .toEqual({ kind: "review", key: `review-compared:${HEAD}`, retry: false });
  });

  it("holds an approval with warnings for the send-back setting", () => {
    const both = on({ autoMerge: "on", autoSendFindings: "blockers_and_warnings" });
    const warned = (round: number, extra: Partial<TaskReviewRun> = {}) => run({ id: `r${round}`, round, findings: [warning], ...extra });
    // Below the cap the warnings are sent back first.
    expect(choose({ settings: both, history: [warned(1)] }).choice).toMatchObject({ kind: "send" });
    // Sent and still open, with no new commit: not merged, and said once.
    expect(choose({ settings: both, history: [warned(2, { sentBackAt: "2026-12-01T10:03:00.000Z" })] }).choice)
      .toMatchObject({ kind: "ready", text: expect.stringContaining("the review's warnings were sent back and are still open") });
    // At the cap the approval stands with its warnings.
    expect(choose({ settings: both, history: [warned(3)] }).choice).toEqual(yes);
  });

  it("stops at ready to merge for UI changes and the Deep lane while their holds are on", () => {
    expect(choose({ settings: merge, history: [run()], snapshot: { uiFilesTouched: true } }).choice)
      .toEqual({ kind: "ready", key: `ready:${HEAD}:ui`, setting: "holdUiChanges", held: "UI files changed, and “Hold UI changes” is on in the general settings", text: "Ready to merge. Not merged automatically: this task changes UI files (“Hold UI changes” is on in the general settings)." });
    expect(choose({ settings: merge, history: [run()], snapshot: { lane: "deep" } }).choice)
      .toEqual({ kind: "ready", key: `ready:${HEAD}:deep`, setting: "holdDeepLane", held: "Deep review lane, and “Hold Deep-lane tasks” is on in the general settings", text: "Ready to merge. Not merged automatically: this task is on the Deep review lane (“Hold Deep-lane tasks” is on in the general settings)." });
    expect(choose({ settings: on({ autoMerge: "on", holdUiChanges: "off" }), history: [run()], snapshot: { uiFilesTouched: true } }).choice).toEqual(yes);
    expect(choose({ settings: on({ autoMerge: "on", holdDeepLane: "off" }), history: [run()], snapshot: { lane: "deep" } }).choice).toEqual(yes);
    // The other hold still applies.
    expect(choose({ settings: on({ autoMerge: "on", holdUiChanges: "off" }), history: [run()], snapshot: { uiFilesTouched: true, lane: "deep" } }).choice)
      .toMatchObject({ kind: "ready", key: `ready:${HEAD}:deep` });
  });

  it("leaves the merge of a project that is not on GitHub to the person, and still reviews and sends before it", () => {
    const nowhere = (settings: AutomationSettings, over: Partial<Parameters<typeof chooseAutomaticAction>[0]> = {}) => {
      const state = { commits: 1, noRemote: true, review: { status: "completed" as const, verdict: "approve" as const, blockerCount: 0, warningCount: 0, nitCount: 0, stale: false, sentBack: false } };
      return chooseAutomaticAction({
        settings, state, recommendation: recommendNextAction(state), head: HEAD, hasPlan: false, resolves: 0,
        lastTurn: { outcome: "finished", at: "2026-12-01T10:00:00.000Z" },
        snapshot: { latest: { id: "r1", status: "completed", verdict: "approve", commitSha: HEAD, findings: [] }, stale: false, comparisonConfirmed: false } as never,
        ...over,
      });
    };
    expect(nowhere(on({ autoMerge: "on" }))).toMatchObject({ kind: "ready", key: `ready:${HEAD}:remote`, held: "the project is not on GitHub yet" });
    // A Fast-lane task nobody reviewed still gets the review that was asked for.
    const fast = { commits: 1, lane: "fast" as const, noRemote: true, review: null };
    expect(nowhere(on({ autoReview: "on", autoMerge: "on" }), {
      state: fast, recommendation: recommendNextAction(fast), snapshot: { latest: null, stale: false, comparisonConfirmed: false } as never,
    })).toMatchObject({ kind: "review" });
  });

  it("says what it would have done when the review is automatic and the merge is not", () => {
    expect(choose({ settings: on({ autoReview: "on" }), history: [run()] }).choice)
      .toEqual({ kind: "ready", key: `ready:${HEAD}:off`, setting: "autoMerge", held: "“Merge automatically” is off in the general settings", text: MERGE_OFF });
    // Not for an approval that could not have merged anyway.
    expect(choose({ settings: on({ autoReview: "on" }), history: [run({ commitSha: OLD })] }).choice).toMatchObject({ kind: "review" });
    // With only sending back on there is nothing to say; the approval is still one whose checks are looked at.
    expect(choose({ settings: on({ autoSendFindings: "blockers" }), history: [run()] }).choice).toEqual({ kind: "approved" });
    expect(choose({ settings: on({ autoResolveConflicts: "on" }), history: [run()] }).choice).toBeNull();
  });
});

describe("judgeChecks", () => {
  const checks = (state: "none" | "passed" | "pending" | "failed", extra: Partial<{ headSha: string; failed: string[] }> = {}): PullRequestChecks =>
    ({ state, headSha: HEAD, total: state === "none" ? 0 : 2, failed: [], ...extra });

  it("goes only on checks that all finished and passed, on exactly this commit", () => {
    expect(judgeChecks(checks("passed"), HEAD, 0, 7)).toEqual({ go: true, none: false });
    expect(judgeChecks(checks("passed", { headSha: OLD }), HEAD, 0, 7)).toMatchObject({ go: false, wait: true });
    expect(judgeChecks(checks("pending"), HEAD, 0, 7)).toEqual({ go: false, wait: true, why: "its checks are still running" });
    expect(judgeChecks({ state: "unreadable" }, HEAD, 0, 7)).toMatchObject({ go: false, wait: true });
  });

  it("stops on a failed or cancelled check at once, naming it", () => {
    expect(judgeChecks(checks("failed", { failed: ["unit tests", "lint"] }), HEAD, 0, 7))
      .toEqual({ go: false, wait: false, reason: "Checks failed on pull request #7: unit tests, lint.", failed: ["unit tests", "lint"] });
  });

  it("never takes no checks at all for a yes, and gives slow ones three minutes to appear before it says so", () => {
    for (const waited of [0, 61_000, 179_000]) {
      expect(judgeChecks(checks("none"), HEAD, waited, 7)).toEqual({ go: false, wait: true, why: "its checks have not been reported yet" });
    }
    for (const waited of [180_000, CHECKS_TIMEOUT_MS + 1]) {
      expect(judgeChecks(checks("none"), HEAD, waited, 7))
        .toEqual({ go: false, wait: false, reason: "No checks ran on pull request #7, so Meridian did not merge it.", noChecks: true });
    }
  });

  it("allows no checks where the project does, once the commit has been on GitHub long enough for them to appear", () => {
    expect(judgeChecks(checks("none"), HEAD, 5_000, 7, undefined, true)).toMatchObject({ go: false, wait: true });
    expect(judgeChecks(checks("none"), HEAD, 61_000, 7, undefined, true)).toEqual({ go: true, none: true });
    // What it allows is their absence, and nothing about checks that are there.
    expect(judgeChecks(checks("failed", { failed: ["lint"] }), HEAD, 61_000, 7, undefined, true)).toMatchObject({ go: false, wait: false });
    expect(judgeChecks(checks("pending"), HEAD, 61_000, 7, undefined, true)).toMatchObject({ go: false, wait: true });
    expect(judgeChecks({ state: "unreadable" }, HEAD, 61_000, 7, undefined, true)).toMatchObject({ go: false, wait: true });
  });

  it("gives up after thirty minutes of checks that are running, unreadable or of another commit", () => {
    const late = CHECKS_TIMEOUT_MS + 1;
    expect(judgeChecks(checks("pending"), HEAD, late, 7)).toEqual({ go: false, wait: false, reason: "The checks of pull request #7 had not finished after 30 minutes.", timedOut: true });
    expect(judgeChecks({ state: "unreadable" }, HEAD, late, 7)).toEqual({ go: false, wait: false, reason: "The checks of pull request #7 could not be read." });
    expect(judgeChecks(checks("passed", { headSha: OLD }), HEAD, late, 7)).toMatchObject({ go: false, wait: false });
    // Checks that passed are still a yes however long they took.
    expect(judgeChecks(checks("passed"), HEAD, late, 7)).toEqual({ go: true, none: false });
  });
});

describe("TaskAutomation: merging", () => {
  const settings = on({ autoMerge: "on" });
  const approved = (w: ReturnType<typeof world>, pr = true) => {
    w.task.history = [run()];
    if (pr) w.task.detail = detailOf({ pr: { number: 7, url: "https://example.test/pull/7", state: "open", base: "main" } });
  };
  const merges = (w: ReturnType<typeof world>) => w.calls.filter((call) => call.startsWith("merge"));

  it("opens the pull request first, then merges once its checks have passed, and says both", async () => {
    const w = world(settings);
    approved(w, false);
    await w.settle();
    expect(w.calls).toEqual(["open pull request"]);
    expect(w.notices).toEqual(["Automation: opening a pull request for aaaaaaa. It is merged once its checks have passed (“Merge automatically” is on)."]);
    expect(w.task.activity).toEqual({ state: "opening_pr" });
    // The turn that wrote the pull request ends.
    w.task.running = false;
    w.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual([]);
    // The task’s screen is told what it is waiting for.
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its checks are still running" });
    w.task.checks = { state: "passed", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
    expect(w.notices.at(-1)).toBe("Automation: merging pull request #7 at aaaaaaa. The review approved it and its checks passed (“Merge automatically” is on).");
  });

  it("goes on to the checks when Open PR only adopts a pull request made outside, starting no turn", async () => {
    const w = world(settings);
    approved(w, false);
    // The branch already has a pull request: Open PR records it and nothing runs, so no turn will end.
    w.task.adoptsOutsidePr = true;
    await w.settle();
    expect(w.calls).toEqual(["open pull request", "merge aaaaaaa"]);
    expect(w.task.said).toEqual(["opening_pr", "merging"]);
  });

  it("merges once however many times it is told, and never again for that commit after a refusal", async () => {
    const w = world(settings);
    approved(w);
    w.automation.notify("proj", "task-1");
    w.automation.notify("proj", "task-1");
    w.automation.notifyAll();
    await w.automation.idle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);

    const refused = world(settings);
    approved(refused);
    refused.task.mergeRefused = "Could not merge pull request #7: the base branch requires a review approval.";
    await refused.settle();
    expect(merges(refused)).toEqual([]);
    expect(refused.paused()?.reason).toContain("Could not merge pull request #7");
    // Resumed, with the protection lifted: the refusal was final for this commit.
    refused.task.paused = undefined;
    refused.task.mergeRefused = "";
    await refused.settle();
    expect(merges(refused)).toEqual([]);
    expect(refused.paused()).toBeUndefined();
  });

  it("waits for checks, stops on a failed one, and stops after thirty minutes of waiting", async () => {
    const w = world(settings);
    approved(w);
    w.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    w.task.clock += 10 * 60_000;
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toBeUndefined();
    w.task.clock += 21 * 60_000;
    await w.settle();
    expect(w.paused()?.reason).toBe("The checks of pull request #7 had not finished after 30 minutes.");

    const failed = world(settings);
    approved(failed);
    failed.task.checks = { state: "failed", headSha: HEAD, total: 2, failed: ["unit tests"] };
    await failed.settle();
    expect(merges(failed)).toEqual([]);
    expect(failed.calls).toEqual([]);
    expect(failed.paused()?.reason).toBe("Checks failed on pull request #7: unit tests.");
  });

  it("does not merge on checks it cannot read, or on checks of another commit", async () => {
    const w = world(settings);
    approved(w);
    w.task.checks = { state: "unreadable" };
    await w.settle();
    w.task.checks = { state: "passed", headSha: OLD, total: 2, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toBeUndefined();
    w.task.clock += 31 * 60_000;
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()?.reason).toBe("Pull request #7 on GitHub is not at the task's latest commit.");
  });

  const NO_CHECKS: PullRequestChecks = { state: "none", headSha: HEAD, total: 0, failed: [] };
  const NO_CHECKS_REASON = "No checks ran on pull request #7, so Meridian did not merge it.";

  it("stops for a person when no checks ran, says so once, and does not merge however often it looks", async () => {
    const w = world(settings);
    approved(w);
    w.task.checks = NO_CHECKS;
    await w.settle();
    w.task.clock += 61_000;
    await w.settle();
    // A minute is not long enough to call it an answer.
    expect(w.paused()).toBeUndefined();
    w.task.clock += 120_000;
    await w.settle();
    expect(w.paused()).toMatchObject({ by: "automation", reason: NO_CHECKS_REASON, cause: { kind: "no_checks", pr: 7, head: HEAD } });
    expect(w.notices.at(-1)).toBe(`Automation paused for this task: ${NO_CHECKS_REASON} Press Merge PR if you want it merged. It carries on by itself if checks appear, or if you turn on “Merge when no checks run” in this project's automation settings.`);
    const said = w.notices.length;
    w.task.clock += 31 * 60_000;
    await w.settle();
    expect(w.notices).toHaveLength(said);
    expect(merges(w)).toEqual([]);
  });

  it("does not stop a project whose checks are slow to appear, and merges when they pass", async () => {
    const w = world(settings);
    approved(w);
    w.task.checks = NO_CHECKS;
    await w.settle();
    w.task.clock += 150_000;
    await w.settle();
    w.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    w.task.clock += 60_000;
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(merges(w)).toEqual([]);
    w.task.checks = { state: "passed", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("carries on by itself when checks appear after all, and judges them like any others", async () => {
    for (const late of ["passed", "failed"] as const) {
      const w = world(settings);
      approved(w);
      w.task.checks = NO_CHECKS;
      await w.settle();
      w.task.clock += 181_000;
      await w.settle();
      expect(w.paused()?.cause?.kind).toBe("no_checks");
      w.task.checks = { state: late, headSha: HEAD, total: 1, failed: late === "failed" ? ["lint"] : [] };
      await w.settle();
      expect(w.notices).toContain("Automation resumed for this task: GitHub now shows checks on pull request #7 at aaaaaaa.");
      expect(merges(w), late).toEqual(late === "passed" ? ["merge aaaaaaa"] : []);
      if (late === "failed") expect(w.paused()?.reason).toContain("Checks failed on pull request #7: lint.");
    }
  });

  it("carries on when the project comes to allow a merge without checks", async () => {
    const w = world(settings);
    approved(w);
    w.task.checks = NO_CHECKS;
    await w.settle();
    w.task.clock += 181_000;
    await w.settle();
    expect(w.paused()?.cause?.kind).toBe("no_checks");
    w.task.settings = { ...w.task.settings, mergeWithoutChecks: "on" };
    await w.settle();
    expect(w.notices).toContain("Automation resumed for this task: “Merge when no checks run” is now on for this project.");
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("does not count no checks as passed for a merge a person asked for, with every setting off", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    approved(w);
    w.task.ship = { since: new Date(w.task.clock).toISOString(), head: HEAD };
    w.task.checks = NO_CHECKS;
    await w.settle();
    w.task.clock += 181_000;
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toMatchObject({ by: "automation", reason: NO_CHECKS_REASON, cause: { kind: "no_checks" } });
    // Still what the person asked for: checks that turn up and pass make it.
    expect(w.task.ship).toBeDefined();
    w.task.checks = { state: "passed", headSha: HEAD, total: 1, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("where the project allows it, merges a pull request with no checks once that is settled, and says so", async () => {
    const w = world({ ...settings, mergeWithoutChecks: "on" });
    approved(w);
    w.task.checks = { state: "none", headSha: HEAD, total: 0, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual([]);
    w.task.clock += 61_000;
    await w.settle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
    expect(w.notices.at(-1)).toBe("Automation: merging pull request #7 at aaaaaaa. The review approved it and GitHub reports no checks for it, which this project allows (“Merge automatically” is on).");
  });

  it("waits for the checks of the new head when the merge's sync brought the base in", async () => {
    const w = world(settings);
    approved(w);
    const synced = "fffffff6666666666666666666666666666666666";
    w.task.detail = { ...w.task.detail, behindCount: 2 };
    w.task.syncTo = synced;
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.notices.at(-1)).toBe("Automation: brought the base into the task's branch before merging. Pull request #7 is merged once the checks of the new commit have passed.");
    expect(w.task.acted).not.toContain(`merge:${HEAD}`);
    // The checks of the new commit are still running.
    await w.settle();
    expect(merges(w)).toEqual([]);
    w.task.checks = { state: "passed", headSha: synced, total: 2, failed: [] };
    await w.settle();
    expect(merges(w)).toEqual(["merge fffffff"]);
  });

  it("checks everything again inside the merge lock, and does not merge what changed while it waited its turn", async () => {
    const paused = world(settings);
    approved(paused);
    paused.task.inLock = () => { paused.task.paused = { reason: "You stopped the task.", at: "now" }; };
    await paused.settle();
    expect(merges(paused)).toEqual([]);

    // A message reached the task while the merge waited its turn: nothing merges under a working task, the
    // merge is not counted as tried, and nobody is asked to look. The reply ends and the merge is made.
    for (const when of ["in the lock", "in the lock, after a sync that moved the head", "before the call"] as const) {
      const message = world(settings);
      approved(message);
      if (when !== "before the call") {
        message.task.inLock = () => { message.task.running = true; message.task.inLock = undefined; };
        // The branch was behind: the merge's own sync adds a commit before the guard is reached.
        if (when !== "in the lock") message.task.syncTo = "fffffff6666666666666666666666666666666666";
      } else {
        // The pull request is open, so the next call automation makes is the merge itself.
        message.task.messageFirst = true;
      }
      await message.settle();
      expect(merges(message), when).toEqual([]);
      expect(message.paused(), when).toBeUndefined();
      expect(message.task.acted, when).not.toContain(`merge:${HEAD}`);
      expect(message.task.acted, when).not.toContain(`merge-held:${HEAD}`);
      expect(message.notices.at(-1), when).toBe("Automation: did not merge pull request #7: the task started working on a message first. It is looked at again when that reply ends.");
      expect(message.task.activity, when).toBeNull();
      expect(message.task.said, when).not.toContain("waiting_checks");
      message.task.running = false;
      await message.settle();
      if (when === "in the lock, after a sync that moved the head") {
        // The new head's checks decide, as after any sync.
        expect(merges(message), when).toEqual([]);
        message.task.checks = { state: "passed", headSha: "fffffff6666666666666666666666666666666666", total: 2, failed: [] };
        await message.settle();
        expect(merges(message), when).toEqual(["merge fffffff"]);
      } else expect(merges(message), when).toEqual(["merge aaaaaaa"]);
    }

    const checks = world(settings);
    approved(checks);
    checks.task.inLock = () => { checks.task.checks = { state: "failed", headSha: HEAD, total: 2, failed: ["unit tests"] }; };
    await checks.settle();
    expect(merges(checks)).toEqual([]);
    expect(checks.notices.some((text) => text.includes("something changed while the merge was waiting its turn"))).toBe(true);
    // Read again outside the lock, the failed check is what the person is told.
    checks.task.inLock = undefined;
    await checks.settle();
    expect(checks.paused()?.reason).toBe("Checks failed on pull request #7: unit tests.");

    // Held back a second time on the same commit, it stops going round and asks a person.
    const loop = world(settings);
    approved(loop);
    let flips = 0;
    loop.task.inLock = () => { loop.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] }; flips += 1; };
    await loop.settle();
    loop.task.checks = { state: "passed", headSha: HEAD, total: 2, failed: [] };
    await loop.settle();
    expect(flips).toBe(2);
    expect(merges(loop)).toEqual([]);
    expect(loop.paused()?.reason).toBe("Pull request #7 was not merged: the task kept changing while the merge waited its turn.");

    const review = world(settings);
    approved(review);
    review.task.inLock = () => { review.task.history = [run({ id: "r2", round: 2, verdict: "changes_requested", findings: [blocker] }), ...review.task.history]; };
    await review.settle();
    expect(merges(review)).toEqual([]);
  });

  it("sends a merge that turns out to conflict through resolution and a conflict check, not around them", async () => {
    const w = world(on({ autoMerge: "on", autoReview: "on", autoResolveConflicts: "on" }));
    approved(w);
    w.task.conflictOnMerge = true;
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toBeUndefined();
    expect(w.notices).toContain("Automation: pull request #7 now conflicts with its base and was not merged.");
    expect(w.calls.at(-1)).toBe('resolve {"merge":true,"resolveConflicts":true}');
    // Resolved: a new commit, the approval out of date, and the conflict check before any merge.
    const resolved = "ddddddd4444444444444444444444444444444444";
    w.task.conflictOnMerge = false;
    w.task.detail = detailOf({ pr: { number: 7, url: "https://example.test/pull/7", state: "open", base: "main" }, headSha: resolved });
    w.task.checks = { state: "passed", headSha: resolved, total: 2, failed: [] };
    await w.settle();
    expect(w.calls.at(-1)).toBe("review ddddddd");
    expect(merges(w)).toEqual([]);
    w.task.history = [run({ id: "cc", kind: "conflict_check", commitSha: resolved }), ...w.task.history];
    await w.settle();
    expect(merges(w)).toEqual(["merge ddddddd"]);
  });

  it("looks at the project's other tasks again after a merge", async () => {
    const w = world(settings);
    approved(w);
    let all = 0;
    const chat = (w.automation as unknown as { chat: { automationTasks: () => unknown[] } }).chat;
    const tasks = chat.automationTasks;
    chat.automationTasks = () => { all += 1; return tasks(); };
    await w.settle();
    expect(merges(w)).toHaveLength(1);
    expect(all).toBe(1);
  });

  it("leaves the merge to a person for a held task, saying so once, and with the merge switched off", async () => {
    const held = world(settings);
    approved(held);
    held.task.uiFilesTouched = true;
    await held.settle();
    await held.settle();
    expect(held.calls).toEqual([]);
    expect(held.notices).toEqual(["Ready to merge. Not merged automatically: this task changes UI files (“Hold UI changes” is on in the general settings)."]);
    expect(held.task.activity).toEqual({ state: "held", detail: "UI files changed, and “Hold UI changes” is on in the general settings", setting: "holdUiChanges" });
    expect(held.paused()).toBeUndefined();

    const off = world(on({ autoReview: "on" }));
    approved(off);
    await off.settle();
    await off.settle();
    expect(off.calls).toEqual([]);
    expect(off.notices).toEqual([MERGE_OFF]);
  });

  describe("names where the setting that left the merge was made", () => {
    const MERGES = { ...AUTOMATION_DEFAULTS, autoReview: "on", autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off" };
    const ALONE = { ...AUTOMATION_DEFAULTS, autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off" };
    const CASES = [
      ["holdUiChanges", "on", "UI files changed, and “Hold UI changes” is on", "this task changes UI files (“Hold UI changes” is on", ")"],
      ["holdDeepLane", "on", "Deep review lane, and “Hold Deep-lane tasks” is on", "this task is on the Deep review lane (“Hold Deep-lane tasks” is on", ")"],
      ["autoMerge", "off", "“Merge automatically” is off", "“Merge automatically” is off", ""],
    ] as const;
    const look = async (levels: Parameters<typeof resolveAutomation>[0], setting: string) => {
      const w = world(settings);
      approved(w);
      w.task.levels = levels;
      w.task.uiFilesTouched = setting === "holdUiChanges";
      w.task.lane = setting === "holdDeepLane" ? "deep" : "standard";
      await w.settle();
      await w.settle();
      expect(w.calls).toEqual([]);
      return w;
    };

    it.each(CASES)("%s", async (setting, value, held, said, end) => {
      const own = { [setting]: value };
      for (const [where, levels] of [
        ["for this task only", { global: MERGES, task: own }],
        ["for this task only", { global: AUTOMATION_DEFAULTS, project: MERGES, task: own }],
        // The task would be held without its own choice as well: "only" would not be true.
        ["for this task", { global: MERGES, project: own, task: own }],
        ["for this project", { global: MERGES, project: own }],
        ["in the general settings", { global: { ...MERGES, ...own } }],
      ] as const) {
        const w = await look(levels, setting);
        expect(w.task.activity).toEqual({ state: "held", detail: `${held} ${where}`, setting });
        expect(w.notices).toEqual([`Ready to merge. Not merged automatically: ${said} ${where}${end}.`]);
      }
    });

    it("says it too when merging was the only thing automatic, and does nothing else for such a task", async () => {
      const off = await look({ project: ALONE, task: { autoMerge: "off" } }, "autoMerge");
      expect(off.notices).toEqual(["Ready to merge. Not merged automatically: “Merge automatically” is off for this task only."]);
      // Everything off at every level, or an approval that is for an older commit: nothing is said.
      expect((await look({ global: AUTOMATION_DEFAULTS, task: { autoMerge: "off" } }, "autoMerge")).notices).toEqual([]);
      const old = world(settings);
      old.task.levels = { project: ALONE, task: { autoMerge: "off" } };
      old.task.history = [run({ commitSha: OLD })];
      old.task.lastTurn = { ...finished, usageLimit: "No account is left." } as TaskLastTurn;
      await old.settle();
      expect([old.calls, old.notices, old.task.activity, old.paused()]).toEqual([[], [], null, undefined]);
    });
  });
});

describe("checks that failed at the last status read", () => {
  const pr = { number: 7, url: "https://example.test/pull/7", state: "open" as const, checks: { state: "failed" as const, headSha: HEAD, failed: ["unit tests"] } };

  it("turn a person's advice into looking at the checks, and leave automation's own gate as it was", () => {
    const snapshot = snapshotOf([run()]);
    const detail = detailOf({ pr });
    // What the cockpit builds from the same read: the checks are in it.
    expect(recommendNextAction(recommendationStateForTask({ commits: 2, pr: detail.pr, headSha: HEAD, review: null }))?.action).toBe("run_review");
    const input = automationRecommendationInput({ commits: 2, running: false, latestReview: snapshot.latest }, detail, snapshot);
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: detail.pr, headSha: HEAD }))?.action).toBe("inspect_checks");
    // Automation is given the pull request without that reading: it goes to its merge, where the checks
    // are asked for again and a failure stops it with their names (`judgeChecks`).
    expect(input.pr).toEqual({ number: 7, url: "https://example.test/pull/7", state: "open" });
    expect(choose({ settings: on({ autoReview: "on", autoMerge: "on", holdUiChanges: "off" }), history: [run()], detail: { pr } }))
      .toEqual({ recommendation: "ship_merge", choice: { kind: "merge", key: `merge:${HEAD}` } });
    expect(judgeChecks({ state: "failed", headSha: HEAD, total: 2, failed: ["unit tests"] }, HEAD, 0, 7))
      .toEqual({ go: false, wait: false, reason: "Checks failed on pull request #7: unit tests.", failed: ["unit tests"] });
  });
});

describe("automaticStopIsOver", () => {
  const NEXT = "ccccccc3333333333333333333333333333333333";
  const seen = (overrides: Partial<PullRequestSeen> = {}): PullRequestSeen => ({
    number: 7, url: "https://example.test/pull/7", state: "open", base: "main", headSha: HEAD, mergeable: "MERGEABLE",
    checks: { state: "passed", headSha: HEAD, total: 2, failed: [], succeeded: ["unit tests", "lint"] }, ...overrides,
  });
  const checks = { kind: "checks_failed" as const, pr: 7, head: HEAD, failed: ["unit tests"] };
  const conflict = { kind: "conflict" as const, pr: 7, head: HEAD };

  it("is yes for failed checks only when each one finished and succeeded, on this pull request at this commit", () => {
    expect(automaticStopIsOver(checks, seen(), HEAD)).toBe(true);
    // A new commit whose checks passed is evidence too: what counts is the commit the task is on now.
    expect(automaticStopIsOver(checks, seen({ headSha: NEXT, checks: { state: "passed", headSha: NEXT, total: 1, failed: [], succeeded: ["unit tests"] } }), NEXT)).toBe(true);
    const no: [string, PullRequestSeen | null, string?][] = [
      ["GitHub did not answer", null],
      ["checks still running", seen({ checks: { state: "pending", headSha: HEAD, total: 2, failed: [], succeeded: ["unit tests"] } })],
      ["no checks reported", seen({ checks: { state: "none", headSha: HEAD, total: 0, failed: [], succeeded: [] } })],
      ["checks that still fail", seen({ checks: { state: "failed", headSha: HEAD, total: 2, failed: ["unit tests"], succeeded: ["lint"] } })],
      ["checks that could not be read", seen({ checks: { state: "unreadable" } })],
      ["no checks in the answer", (() => { const { checks: _checks, ...rest } = seen(); return rest; })()],
      ["the failed check skipped this time", seen({ checks: { state: "passed", headSha: HEAD, total: 2, failed: [], succeeded: ["lint"] } })],
      ["every check skipped", seen({ checks: { state: "passed", headSha: HEAD, total: 2, failed: [], succeeded: [] } })],
      ["a reading that does not say which succeeded", seen({ checks: { state: "passed", headSha: HEAD, total: 2, failed: [] } })],
      ["checks of another commit", seen({ checks: { state: "passed", headSha: OLD, total: 2, failed: [], succeeded: ["unit tests"] } })],
      ["GitHub on an older commit than the copy", seen(), NEXT],
      ["GitHub on a newer commit than the copy", seen({ headSha: NEXT, checks: { state: "passed", headSha: NEXT, total: 2, failed: [], succeeded: ["unit tests"] } })],
      ["another pull request", seen({ number: 8 })],
      ["a pull request that was closed", seen({ state: "closed" })],
      ["a pull request that was merged", seen({ state: "merged" })],
    ];
    for (const [name, answer, head] of no) expect(automaticStopIsOver(checks, answer, head ?? HEAD), name).toBe(false);
    expect(automaticStopIsOver(checks, seen(), "")).toBe(false);
  });

  it("is yes for a conflict only when GitHub says the pull request is mergeable at this commit", () => {
    expect(automaticStopIsOver(conflict, seen({ checks: { state: "failed", headSha: HEAD, total: 1, failed: ["unit tests"] } }), HEAD)).toBe(true);
    for (const mergeable of ["UNKNOWN", "CONFLICTING", undefined]) {
      const { mergeable: _mergeable, ...rest } = seen();
      expect(automaticStopIsOver(conflict, mergeable ? { ...rest, mergeable } : rest, HEAD), String(mergeable)).toBe(false);
    }
    expect(automaticStopIsOver(conflict, seen(), NEXT)).toBe(false);
    expect(automaticStopIsOver(conflict, seen({ number: 8 }), HEAD)).toBe(false);
    expect(automaticStopIsOver(conflict, seen({ state: "closed" }), HEAD)).toBe(false);
    expect(automaticStopIsOver(conflict, null, HEAD)).toBe(false);
  });

  it("is yes for a checks timeout only when every check has finished and passed on this pull request at this commit", () => {
    const timeout = { kind: "checks_timeout" as const, pr: 7, head: HEAD };
    expect(automaticStopIsOver(timeout, seen(), HEAD)).toBe(true);
    expect(automaticStopIsOver(timeout, seen({ headSha: NEXT, checks: { state: "passed", headSha: NEXT, total: 1, failed: [], succeeded: ["unit tests"] } }), NEXT)).toBe(true);
    const no: [string, PullRequestSeen | null, string?][] = [
      ["GitHub did not answer", null],
      ["checks still pending", seen({ checks: { state: "pending", headSha: HEAD, total: 2, failed: [] } })],
      ["no checks reported", seen({ checks: { state: "none", headSha: HEAD, total: 0, failed: [] } })],
      ["checks failed", seen({ checks: { state: "failed", headSha: HEAD, total: 2, failed: ["unit tests"], succeeded: ["lint"] } })],
      ["checks unreadable", seen({ checks: { state: "unreadable" } })],
      ["no checks in answer", (() => { const { checks: _checks, ...rest } = seen(); return rest; })()],
      ["checks of another commit", seen({ checks: { state: "passed", headSha: OLD, total: 2, failed: [], succeeded: ["unit tests"] } })],
      ["GitHub on another commit than the copy", seen(), NEXT],
      ["another pull request", seen({ number: 8 })],
      ["closed pull request", seen({ state: "closed" })],
      ["merged pull request", seen({ state: "merged" })],
    ];
    for (const [name, answer, head] of no) expect(automaticStopIsOver(timeout, answer, head ?? HEAD), name).toBe(false);
    expect(automaticStopIsOver(timeout, seen(), "")).toBe(false);
  });

  it("is yes for a stop because no checks ran as soon as any check shows at this commit, and not before", () => {
    const none = { kind: "no_checks" as const, pr: 7, head: HEAD };
    for (const state of ["passed", "pending", "failed"] as const) {
      expect(automaticStopIsOver(none, seen({ checks: { state, headSha: HEAD, total: 1, failed: state === "failed" ? ["lint"] : [] } }), HEAD), state).toBe(true);
    }
    const no: [string, PullRequestSeen | null, string?][] = [
      ["GitHub did not answer", null],
      ["still none", seen({ checks: { state: "none", headSha: HEAD, total: 0, failed: [] } })],
      ["unreadable", seen({ checks: { state: "unreadable" } })],
      ["no checks in the answer", (() => { const { checks: _checks, ...rest } = seen(); return rest; })()],
      ["checks of another commit", seen({ checks: { state: "passed", headSha: OLD, total: 1, failed: [] } })],
      ["GitHub on another commit than the copy", seen(), NEXT],
      ["another pull request", seen({ number: 8 })],
      ["closed pull request", seen({ state: "closed" })],
    ];
    for (const [name, answer, head] of no) expect(automaticStopIsOver(none, answer, head ?? HEAD), name).toBe(false);
  });
});

describe("TaskAutomation: a stop whose cause is over", () => {
  const NEXT = "ccccccc3333333333333333333333333333333333";
  const pr = { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main" };
  const merge = on({ autoMerge: "on" });
  const failed = (head = HEAD): PullRequestChecks => ({ state: "failed", headSha: head, total: 2, failed: ["unit tests"], succeeded: ["lint"] });
  const passed = (head = HEAD): PullRequestChecks => ({ state: "passed", headSha: head, total: 2, failed: [], succeeded: ["unit tests", "lint"] });
  const merges = (w: ReturnType<typeof world>) => w.calls.filter((call) => call.startsWith("merge"));
  const RESUMED_CHECKS = "Automation resumed for this task: the checks that had failed on pull request #7 have passed at aaaaaaa.";
  const STOPPED_CHECKS = "Automation paused for this task: Checks failed on pull request #7: unit tests. It carries on by itself once Meridian sees those checks pass on the pull request's latest commit, or when you resume it.";
  /** An approved task with an open pull request whose checks failed: automation has stopped itself. */
  const stoppedOnChecks = async (settings = merge) => {
    const w = world(settings);
    w.task.history = [run()];
    w.task.detail = detailOf({ pr });
    w.task.checks = failed();
    await w.settle();
    expect(w.paused()).toMatchObject({
      reason: "Checks failed on pull request #7: unit tests.", by: "automation",
      cause: { kind: "checks_failed", pr: 7, head: HEAD, failed: ["unit tests"] },
    });
    expect(w.notices.at(-1)).toBe(STOPPED_CHECKS);
    return w;
  };
  /** A task whose pull request still conflicted after both automatic attempts. */
  const stoppedOnConflict = async (settings: AutomationSettings) => {
    const w = world(settings);
    w.task.history = [run()];
    w.task.resolves = MAX_AUTOMATIC_RESOLVES;
    w.task.detail = detailOf({ pr: { ...pr, conflicted: true } });
    await w.settle();
    expect(w.paused()).toMatchObject({
      reason: "The pull request still conflicts after 2 automatic attempts to resolve it.", by: "automation",
      cause: { kind: "conflict", pr: 7, head: HEAD },
    });
    expect(w.notices.at(-1)).toBe("Automation paused for this task: The pull request still conflicts after 2 automatic attempts to resolve it. " +
      "It carries on by itself once Meridian sees GitHub report the pull request free of conflicts at its latest commit, or when you resume it.");
    return w;
  };

  it("lifts a stop for failed checks when they pass on a rerun of the same commit, and merges through the ordinary gate", async () => {
    const w = await stoppedOnChecks();
    // Told about the task again with nothing changed: GitHub is asked, and the stop stays.
    await w.settle();
    expect(w.task.evidenceReads).toBe(1);
    expect(w.paused()?.by).toBe("automation");
    expect(merges(w)).toEqual([]);
    // The failed check is run again and passes, on the same commit.
    w.task.checks = passed();
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(w.notices.slice(-2)).toEqual([
      RESUMED_CHECKS,
      "Automation: merging pull request #7 at aaaaaaa. The review approved it and its checks passed (“Merge automatically” is on).",
    ]);
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("lifts the stop and nothing more: the merge gate reads the checks for itself, and a new failure stops again", async () => {
    const w = await stoppedOnChecks();
    // GitHub answers "passed" to the question about the stop, and "failed" a moment later at the merge gate.
    w.task.evidence = { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: passed() };
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.notices.slice(-2)).toEqual([RESUMED_CHECKS, STOPPED_CHECKS]);
    expect(w.paused()?.cause).toEqual({ kind: "checks_failed", pr: 7, head: HEAD, failed: ["unit tests"] });
  });

  it("lifts it for a new commit whose checks passed, and that commit is reviewed before anything merges", async () => {
    const w = await stoppedOnChecks(on({ autoReview: "on", autoMerge: "on" }));
    // The copy moved on and GitHub has not caught up: its passing checks are of the older commit.
    w.task.detail = detailOf({ pr, headSha: NEXT });
    w.task.evidence = { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: passed() };
    await w.settle();
    expect(w.paused()?.by).toBe("automation");
    // GitHub is at the copy's commit, but the checks in the answer are still the older commit's.
    w.task.evidence = { ...pr, headSha: NEXT, mergeable: "MERGEABLE", checks: passed() };
    await w.settle();
    expect(w.paused()?.by).toBe("automation");
    expect(w.calls).toEqual([]);
    // The checks of the new commit pass.
    w.task.evidence = undefined;
    w.task.checks = passed(NEXT);
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(w.notices.at(-2)).toBe("Automation resumed for this task: the checks that had failed on pull request #7 have passed at ccccccc.");
    // The approval was of the older commit: the new one is reviewed, and nothing is merged on the lift.
    expect(w.calls).toEqual(["review ccccccc"]);
  });

  it("never lifts it on checks that are missing, running, skipped, unreadable, or of another commit or pull request", async () => {
    const answers: [string, PullRequestSeen | null][] = [
      ["no answer", null],
      ["running", { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: { state: "pending", headSha: HEAD, total: 2, failed: [], succeeded: ["unit tests"] } }],
      ["none", { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: { state: "none", headSha: HEAD, total: 0, failed: [], succeeded: [] } }],
      ["skipped", { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: { state: "passed", headSha: HEAD, total: 2, failed: [], succeeded: ["lint"] } }],
      ["unreadable", { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: { state: "unreadable" } }],
      ["another commit", { ...pr, headSha: OLD, mergeable: "MERGEABLE", checks: passed(OLD) }],
      ["another pull request", { ...pr, number: 8, headSha: HEAD, mergeable: "MERGEABLE", checks: passed() }],
      ["closed", { ...pr, state: "closed", headSha: HEAD, mergeable: "MERGEABLE", checks: passed() }],
    ];
    for (const [name, answer] of answers) {
      const w = await stoppedOnChecks();
      const said = w.notices.length;
      w.task.evidence = answer;
      await w.settle();
      expect(w.task.evidenceReads, name).toBe(1);
      expect(w.paused()?.reason, name).toBe("Checks failed on pull request #7: unit tests.");
      expect(w.notices, name).toHaveLength(said);
      expect(w.calls, name).toEqual([]);
    }
  });

  it("lifts a stop for a conflict that was not resolved once GitHub says the pull request is mergeable, keeping the attempts used", async () => {
    const w = await stoppedOnConflict(on({ autoResolveConflicts: "on", autoMerge: "on" }));
    // GitHub is still working it out: no answer is not "no conflict".
    w.task.evidence = { ...pr, headSha: HEAD, mergeable: "UNKNOWN" };
    await w.settle();
    expect(w.paused()?.by).toBe("automation");
    w.task.evidence = { ...pr, headSha: HEAD, mergeable: "CONFLICTING" };
    await w.settle();
    expect(w.paused()?.by).toBe("automation");
    // The base moved and the conflict is gone.
    w.task.evidence = undefined;
    w.task.detail = detailOf({ pr });
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(w.notices.at(-2)).toBe("Automation resumed for this task: GitHub now reports that pull request #7 has no conflicts with its base at aaaaaaa.");
    expect(w.task.resolves).toBe(MAX_AUTOMATIC_RESOLVES);
    // The approved commit goes on through the ordinary merge, with its checks read at the gate.
    expect(w.calls).toEqual(["merge aaaaaaa"]);
  });

  it("stops again, with the reason said again, when the conflict comes back, and starts no third attempt", async () => {
    const w = await stoppedOnConflict(on({ autoResolveConflicts: "on" }));
    w.task.detail = detailOf({ pr });
    await w.settle();
    expect(w.paused()).toBeUndefined();
    const said = w.notices.length;
    w.task.detail = detailOf({ pr: { ...pr, conflicted: true } });
    await w.settle();
    expect(w.paused()?.cause).toEqual({ kind: "conflict", pr: 7, head: HEAD });
    expect(w.notices).toHaveLength(said + 1);
    expect(w.calls).toEqual([]);
    // Conflicts still in the copy itself are a person's, whatever GitHub says of the pull request.
    w.task.detail = detailOf({ pr, conflictingFiles: ["src/cart.ts"] });
    await w.settle();
    expect(w.paused()?.by).toBe("automation");
  });

  it("leaves every other pause alone: a person's, another failure, and a stop saved without its cause", async () => {
    const others: TaskAutomationPause[] = [
      { reason: "You stopped the task.", at: "t" },
      { reason: "Paused by you.", at: "t", by: "person" },
      { reason: "The review failed twice.", at: "t", by: "automation" },
      // The same words as a stop for failed checks, saved before causes were: nothing is read into them.
      { reason: "Checks failed on pull request #7: unit tests.", at: "t", by: "automation" },
      { reason: "The pull request still conflicts after 2 automatic attempts to resolve it.", at: "t", by: "automation" },
    ];
    for (const pause of others) {
      const w = world(on({ autoReview: "on", autoResolveConflicts: "on", autoMerge: "on" }));
      w.task.history = [run()];
      w.task.detail = detailOf({ pr });
      w.task.checks = passed();
      w.task.paused = pause;
      await w.settle();
      w.automation.notifyAll();
      await w.automation.idle();
      expect(w.paused(), pause.reason).toEqual(pause);
      expect(w.task.evidenceReads, pause.reason).toBe(0);
      expect(w.statusReads, pause.reason).toEqual([]);
      expect(w.calls, pause.reason).toEqual([]);
    }
  });

  it("lifts it once however many things report the task at once", async () => {
    const w = await stoppedOnChecks();
    w.task.checks = passed();
    w.automation.notify("proj", "task-1");
    w.automation.notify("proj", "task-1");
    w.automation.reviewFinished("proj", "task-1");
    w.automation.notifyAll();
    await w.automation.idle();
    expect(w.notices.filter((text) => text === RESUMED_CHECKS)).toHaveLength(1);
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("gives way to a person who steps in while GitHub is being asked", async () => {
    // They paused it, or pressed Stop: the pause is theirs now, and it is not the one that was read.
    const paused = await stoppedOnChecks();
    paused.task.checks = passed();
    paused.task.duringEvidence = () => { paused.task.paused = { reason: "You stopped the task.", at: "later" }; };
    await paused.settle();
    expect(paused.paused()).toEqual({ reason: "You stopped the task.", at: "later" });
    expect(merges(paused)).toEqual([]);
    expect(paused.notices).not.toContain(RESUMED_CHECKS);

    // They resumed it and automation stopped again for the same thing: a later stop than the one read.
    const again = await stoppedOnChecks();
    again.task.checks = passed();
    again.task.duringEvidence = () => { again.task.paused = { ...again.task.paused!, at: "later" }; again.task.duringEvidence = undefined; };
    await again.settle();
    expect(again.paused()?.at).toBe("later");
    expect(merges(again)).toEqual([]);

    // The task started working on a message: the stop is not lifted under a working task. It is read again
    // when the reply ends, and lifted then if GitHub still shows the cause gone at the task's commit.
    const working = await stoppedOnChecks();
    working.task.checks = passed();
    working.task.duringEvidence = () => { working.task.running = true; };
    await working.settle();
    expect(working.paused()?.by).toBe("automation");
    expect(merges(working)).toEqual([]);
  });

  it("reads nothing with every setting off, while the task is working, or after a merge GitHub refused", async () => {
    const off = await stoppedOnChecks();
    off.task.checks = passed();
    const reads = off.statusReads.length;
    off.task.settings = { ...AUTOMATION_DEFAULTS };
    await off.settle();
    expect(off.statusReads).toHaveLength(reads);
    expect(off.task.evidenceReads).toBe(0);
    expect(off.paused()?.by).toBe("automation");

    const working = await stoppedOnChecks();
    working.task.checks = passed();
    working.task.running = true;
    await working.settle();
    expect(working.task.evidenceReads).toBe(0);
    expect(working.paused()?.by).toBe("automation");

    // A person tried the merge and GitHub refused it: that refusal is theirs to look at.
    const refused = await stoppedOnChecks();
    refused.task.checks = passed();
    refused.task.detail = detailOf({ pr: { ...pr, mergeError: "The base branch requires a review approval." } });
    await refused.settle();
    expect(refused.task.evidenceReads).toBe(0);
    expect(refused.paused()?.by).toBe("automation");
    expect(merges(refused)).toEqual([]);
  });

  it("saves a liftable checks_timeout cause when pending checks time out, lifts when they pass, and never leaves a pending task silently stranded", async () => {
    const w = world(merge);
    w.task.history = [run()];
    w.task.detail = detailOf({ pr });
    w.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    w.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await w.settle();
    expect(w.paused()).toMatchObject({
      reason: "The checks of pull request #7 had not finished after 30 minutes.",
      by: "automation",
      cause: { kind: "checks_timeout", pr: 7, head: HEAD },
    });
    expect(w.notices.at(-1)).toBe("Automation paused for this task: The checks of pull request #7 had not finished after 30 minutes. It carries on by itself once Meridian sees the checks pass on the pull request's latest commit, or when you resume it.");

    // Still pending, failed, or unreadable: never lifts.
    for (const checkState of [
      { state: "pending", headSha: HEAD, total: 2, failed: [] } as PullRequestChecks,
      failed(),
      { state: "unreadable" } as PullRequestChecks,
    ]) {
      w.task.checks = checkState;
      await w.settle();
      expect(w.paused()?.cause).toEqual({ kind: "checks_timeout", pr: 7, head: HEAD });
      expect(merges(w)).toEqual([]);
    }

    // Checks pass later without anyone pressing Resume: stop lifts itself and merges.
    w.task.checks = passed();
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
    expect(w.notices).toContain("Automation resumed for this task: the checks on pull request #7 have passed at aaaaaaa.");

    // If a human takes over the timeout pause, passing checks never lift it.
    const human = world(merge);
    human.task.history = [run()];
    human.task.detail = detailOf({ pr });
    human.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await human.settle();
    human.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await human.settle();
    human.task.paused = { reason: "Paused by you.", at: new Date(human.task.clock + 1000).toISOString() };
    human.task.checks = passed();
    await human.settle();
    expect(human.paused()?.reason).toBe("Paused by you.");
    expect(merges(human)).toEqual([]);

    // Defensive non-zombie guard: even if the timeout stopKey is already claimed when checks are still
    // pending and unpaused, merge keeps watching (waiting_checks + recheckLater) instead of going silent.
    const zombie = world(merge, { recheckMs: 15 });
    zombie.task.history = [run()];
    zombie.task.detail = detailOf({ pr });
    zombie.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await zombie.settle();
    zombie.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await zombie.settle();
    expect(zombie.paused()?.cause).toEqual({ kind: "checks_timeout", pr: 7, head: HEAD });
    // Clear paused WITHOUT clearing wait clock or stopKey (simulating the pre-fix zombie state).
    zombie.task.paused = undefined;
    zombie.task.activity = null;
    zombie.automation.notify("proj", "task-1");
    await zombie.automation.idle();
    expect(zombie.task.activity).toEqual({ state: "waiting_checks", detail: "its checks are still running" });
    // Because recheckLater was scheduled, once checks flip to passed it wakes and merges by itself.
    zombie.task.checks = passed();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await zombie.automation.idle();
    expect(merges(zombie)).toEqual(["merge aaaaaaa"]);
    await zombie.automation.stop();
  });

  it("also lifts a checks_timeout stop when the task's own finished reply moves the pull request to a new commit", async () => {
    const w = world(on({ autoReview: "on", autoMerge: "on" }));
    w.task.history = [run()];
    w.task.detail = detailOf({ pr });
    w.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    w.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await w.settle();
    expect(w.paused()?.cause).toEqual({ kind: "checks_timeout", pr: 7, head: HEAD });

    w.task.detail = detailOf({ pr, headSha: NEXT });
    w.task.checks = { state: "pending", headSha: NEXT, total: 2, failed: [] };
    w.task.lastTurn = { outcome: "finished", at: new Date(w.task.clock + 5_000).toISOString(), commit: NEXT };
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(w.notices).toContain(
      "Automation resumed for this task: it stopped when checks did not finish at aaaaaaa, and the task has since finished a reply that moved pull request #7 to a new commit, ccccccc. That commit is looked at from the start.",
    );
    expect(w.calls).toEqual(["review ccccccc"]);
  });

  it("for a person's merge-when-checks-pass (ship) with every setting off, pauses with checks_timeout instead of cancelling and merges once checks pass", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    w.task.detail = detailOf({ pr });
    w.task.ship = { since: new Date(w.task.clock).toISOString(), head: HEAD };
    w.task.checks = { state: "pending", headSha: HEAD, total: 2, failed: [] };
    await w.settle();
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its checks are still running" });
    expect(w.paused()).toBeUndefined();

    // After 30 minutes of pending checks, the stop carries checks_timeout and keeps the person's merge request.
    w.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await w.settle();
    expect(w.paused()).toMatchObject({
      reason: "The checks of pull request #7 had not finished after 30 minutes.",
      by: "automation",
      cause: { kind: "checks_timeout", pr: 7, head: HEAD },
    });
    expect(w.task.ship).toEqual({ since: "2026-12-01T12:00:00.000Z", head: HEAD });
    expect(merges(w)).toEqual([]);

    // Still pending or failed: stays paused and keeps the request.
    w.task.checks = failed();
    await w.settle();
    expect(w.paused()?.cause).toEqual({ kind: "checks_timeout", pr: 7, head: HEAD });
    expect(merges(w)).toEqual([]);

    // Once checks pass on the same PR and head, recover lifts the stop and ship merges without needing any setting on.
    w.task.checks = passed();
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
    expect(w.notices).toContain("Automation resumed for this task: the checks on pull request #7 have passed at aaaaaaa.");

    // Unreadable checks past the limit have no liftable cause, so ship still cancels those for the person.
    const unreadable = world(AUTOMATION_DEFAULTS);
    unreadable.task.detail = detailOf({ pr });
    unreadable.task.ship = { since: new Date(unreadable.task.clock).toISOString(), head: HEAD };
    unreadable.task.checks = { state: "unreadable" };
    await unreadable.settle();
    unreadable.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await unreadable.settle();
    expect(unreadable.task.ship).toBeUndefined();
    expect(unreadable.paused()).toBeUndefined();
  });

  it("saves no cause for a stop it could not later prove over: other reasons, and more failed checks than it keeps", async () => {
    const unreadable = world(merge);
    unreadable.task.history = [run()];
    unreadable.task.detail = detailOf({ pr });
    unreadable.task.checks = { state: "unreadable" };
    await unreadable.settle();
    unreadable.task.clock += CHECKS_TIMEOUT_MS + 60_000;
    await unreadable.settle();
    expect(unreadable.paused()).toMatchObject({ reason: "The checks of pull request #7 could not be read.", by: "automation" });
    expect(unreadable.paused()?.cause).toBeUndefined();
    expect(unreadable.notices.at(-1)).toBe("Automation paused for this task: The checks of pull request #7 could not be read. Resume it when you have looked.");

    const many = world(merge);
    many.task.history = [run()];
    many.task.detail = detailOf({ pr });
    many.task.checks = { state: "failed", headSha: HEAD, total: 60, failed: Array.from({ length: 51 }, (_, i) => `job ${i}`) };
    await many.settle();
    expect(many.paused()?.by).toBe("automation");
    expect(many.paused()?.cause).toBeUndefined();
  });

  describe("and a stop for failed checks at a commit the task has since gone past", () => {
    const everything = on({ autoReview: "on", autoMerge: "on" });
    /** The task answered a message after the stop, and its reply ended by itself on a new commit. */
    const movedOn = (head = NEXT): TaskLastTurn => ({ outcome: "finished", at: "2026-12-01T12:05:00.000Z", commit: head });
    const CARRIED_ON = "Automation resumed for this task: it stopped for failed checks at aaaaaaa, and the task has since finished a reply " +
      "that moved pull request #7 to a new commit, ccccccc. That commit is looked at from the start.";
    const benchFailed: PullRequestChecks = { state: "failed", headSha: NEXT, total: 2, failed: ["bench"], succeeded: ["unit tests"] };
    /** The copy and the pull request are on the new commit, where another check failed. */
    const onNext = (w: ReturnType<typeof world>, checks: PullRequestChecks = benchFailed) => {
      w.task.detail = detailOf({ pr: w.task.detail.pr, headSha: NEXT });
      w.task.checks = checks;
    };

    it("ends when the task's own finished reply moved the pull request to a new commit, says why in one line, and starts on that commit from the review", async () => {
      const w = await stoppedOnChecks(everything);
      const said = w.notices.length;
      // The checks that failed at the older commit can never be seen to pass: another check fails on the new one.
      onNext(w);
      w.task.lastTurn = movedOn();
      await w.settle();
      expect(w.notices.slice(said)).toEqual([CARRIED_ON, "Automation: started a review of ccccccc (“Review automatically” is on)."]);
      expect(w.paused()).toBeUndefined();
      // From the start: the new commit is reviewed, and nothing merges on the approval of the older one.
      expect(w.calls).toEqual(["review ccccccc"]);

      // Approved, its checks are read at the gate like any commit's. A failed one is never merged over: it
      // stops the task again, for the new commit, and says so.
      w.task.history = [run({ id: "r2", round: 2, commitSha: NEXT }), ...w.task.history];
      await w.settle();
      expect(merges(w)).toEqual([]);
      expect(w.paused()).toMatchObject({ by: "automation", cause: { kind: "checks_failed", pr: 7, head: NEXT, failed: ["bench"] } });
      expect(w.notices.at(-1)).toContain("Automation paused for this task: Checks failed on pull request #7: bench.");
      expect(w.notices.filter((text) => text === CARRIED_ON)).toHaveLength(1);
      // Told again with nothing changed, the new stop stays: the reply that made this commit ended before it.
      await w.settle();
      expect(w.paused()?.cause).toMatchObject({ head: NEXT });
      expect(merges(w)).toEqual([]);
      // The check passes, and only then does it merge.
      w.task.checks = { state: "passed", headSha: NEXT, total: 2, failed: [], succeeded: ["unit tests", "bench"] };
      await w.settle();
      expect(merges(w)).toEqual(["merge ccccccc"]);
    });

    it("says so once however many things report the task at once", async () => {
      const w = await stoppedOnChecks(everything);
      onNext(w);
      w.task.lastTurn = movedOn();
      w.automation.notify("proj", "task-1");
      w.automation.notify("proj", "task-1");
      w.automation.reviewFinished("proj", "task-1");
      w.automation.notifyAll();
      await w.automation.idle();
      expect(w.notices.filter((text) => text === CARRIED_ON)).toHaveLength(1);
      expect(w.calls).toEqual(["review ccccccc"]);
    });

    it("lifts nothing for a reply that failed, was stopped, ended with the waiting line, ran out of accounts, or did not make this commit", async () => {
      const turns: [string, TaskLastTurn | undefined][] = [
        ["no turn on record", undefined],
        ["stopped", { ...movedOn(), outcome: "stopped" }],
        ["failed", { ...movedOn(), outcome: "failed" }],
        ["waiting", { ...movedOn(), waiting: "Which benchmark is the one that matters?" }],
        ["no account left", { ...movedOn(), usageLimit: "Account “Work” reached its usage limit." }],
        ["a reply that left the commit where it was", { outcome: "finished", at: "2026-12-01T12:05:00.000Z" }],
        ["a commit the reply did not make", movedOn(OLD)],
        ["a reply that ended before the stop", { ...movedOn(), at: "2026-12-01T11:59:00.000Z" }],
        ["a reply with no readable time", { ...movedOn(), at: "" }],
      ];
      for (const [name, lastTurn] of turns) {
        const w = await stoppedOnChecks(everything);
        const said = w.notices.length;
        onNext(w);
        w.task.lastTurn = lastTurn;
        await w.settle();
        expect(w.paused()?.cause, name).toEqual({ kind: "checks_failed", pr: 7, head: HEAD, failed: ["unit tests"] });
        expect(w.notices, name).toHaveLength(said);
        expect(w.calls, name).toEqual([]);
      }
    });

    it("lifts nothing for a commit GitHub does not have, another commit than the copy's, or another pull request", async () => {
      const answers: [string, PullRequestSeen | null][] = [
        ["no answer", null],
        ["not pushed: GitHub is on the older commit", { ...pr, headSha: HEAD, mergeable: "MERGEABLE", checks: failed() }],
        ["GitHub on some other commit", { ...pr, headSha: OLD, mergeable: "MERGEABLE", checks: failed(OLD) }],
        ["another pull request", { ...pr, number: 8, headSha: NEXT, mergeable: "MERGEABLE", checks: benchFailed }],
        ["closed", { ...pr, state: "closed", headSha: NEXT, mergeable: "MERGEABLE", checks: benchFailed }],
      ];
      for (const [name, answer] of answers) {
        const w = await stoppedOnChecks(everything);
        const said = w.notices.length;
        onNext(w);
        w.task.lastTurn = movedOn();
        w.task.evidence = answer;
        await w.settle();
        expect(w.paused()?.reason, name).toBe("Checks failed on pull request #7: unit tests.");
        expect(w.notices, name).toHaveLength(said);
        expect(w.calls, name).toEqual([]);
      }
      // The copy went on to a commit made by hand after the reply: the reply's commit is not what would merge.
      const byHand = await stoppedOnChecks(everything);
      byHand.task.detail = detailOf({ pr, headSha: OLD });
      byHand.task.checks = failed(OLD);
      byHand.task.lastTurn = movedOn();
      await byHand.settle();
      expect(byHand.paused()?.by).toBe("automation");
      expect(byHand.calls).toEqual([]);
    });

    it("never lifts a person's Pause or Stop, a stop with no saved cause, or anything with every setting off or the task working", async () => {
      const others: TaskAutomationPause[] = [
        { reason: "You stopped the task.", at: "2026-12-01T12:00:00.000Z" },
        { reason: "Paused by you.", at: "2026-12-01T12:00:00.000Z", by: "person" },
        // A person's pause that carries a cause all the same: whose pause it is decides, not what is on it.
        { reason: "Paused by you.", at: "2026-12-01T12:00:00.000Z", by: "person", cause: { kind: "checks_failed", pr: 7, head: HEAD, failed: ["unit tests"] } },
        { reason: "Checks failed on pull request #7: unit tests.", at: "2026-12-01T12:00:00.000Z", by: "automation" },
        { reason: "The review failed twice.", at: "2026-12-01T12:00:00.000Z", by: "automation" },
      ];
      for (const pause of others) {
        const w = world(everything);
        w.task.history = [run()];
        w.task.detail = detailOf({ pr, headSha: NEXT });
        w.task.checks = benchFailed;
        w.task.lastTurn = movedOn();
        w.task.paused = pause;
        await w.settle();
        expect(w.paused(), pause.reason).toEqual(pause);
        expect(w.task.evidenceReads, pause.reason).toBe(0);
        expect(w.calls, pause.reason).toEqual([]);
        expect(w.notices, pause.reason).toEqual([]);
      }

      // They pressed Stop while GitHub was being asked: the pause that was read is no longer there.
      const stepped = await stoppedOnChecks(everything);
      onNext(stepped);
      stepped.task.lastTurn = movedOn();
      stepped.task.duringEvidence = () => { stepped.task.paused = { reason: "You stopped the task.", at: "later" }; };
      await stepped.settle();
      expect(stepped.paused()).toEqual({ reason: "You stopped the task.", at: "later" });
      expect(stepped.notices).not.toContain(CARRIED_ON);
      expect(stepped.calls).toEqual([]);

      const off = await stoppedOnChecks(everything);
      onNext(off);
      off.task.lastTurn = movedOn();
      off.task.settings = { ...AUTOMATION_DEFAULTS };
      await off.settle();
      expect(off.task.evidenceReads).toBe(0);
      expect(off.paused()?.by).toBe("automation");

      // A reply under way lifts nothing, whatever the one before it did.
      const working = await stoppedOnChecks(everything);
      onNext(working);
      working.task.lastTurn = movedOn();
      working.task.running = true;
      await working.settle();
      expect(working.task.evidenceReads).toBe(0);
      expect(working.paused()?.by).toBe("automation");
      const began = await stoppedOnChecks(everything);
      onNext(began);
      began.task.lastTurn = movedOn();
      began.task.duringEvidence = () => { began.task.running = true; };
      await began.settle();
      expect(began.paused()?.by).toBe("automation");
      expect(began.calls).toEqual([]);
    });

    it("does not give the task its send-backs again: a pull request that used them up is stopped again on the new commit, and nothing is sent", async () => {
      const w = world(on({ autoMerge: "on", autoSendFindings: "blockers" }));
      const used = ["d1", "d2"].map((headSha) => ({ headSha, at: "2026-12-01T11:00:00.000Z", failed: ["unit tests"], by: "automation" as const, delivered: true as const }));
      expect(used).toHaveLength(MAX_AUTOMATIC_CHECK_SENDS);
      w.task.history = [run()];
      w.task.detail = detailOf({ pr: { ...pr, checksSent: used } });
      w.task.checks = failed();
      await w.settle();
      expect(w.paused()).toMatchObject({ by: "automation", cause: { kind: "checks_failed", pr: 7, head: HEAD, failed: ["unit tests"] } });
      expect(w.paused()?.reason).toContain("after the task tried to fix it twice");
      // The person asked the task for another try. Its new commit ends that stop and is approved, and its
      // checks fail again.
      w.task.detail = { ...w.task.detail, headSha: NEXT };
      w.task.history = [run({ id: "r2", round: 2, commitSha: NEXT })];
      w.task.checks = failed(NEXT);
      w.task.lastTurn = movedOn();
      await w.settle();
      expect(w.notices).toContain(CARRIED_ON);
      // The count stands, so the same question is asked of the person, for the new commit, and that is all.
      expect(w.calls).toEqual([]);
      expect(w.paused()).toMatchObject({ by: "automation", cause: { kind: "checks_failed", pr: 7, head: NEXT, failed: ["unit tests"] } });
      expect(w.paused()?.reason).toContain("after the task tried to fix it twice");
      await w.settle();
      await w.settle();
      expect(w.calls).toEqual([]);
      expect(w.notices.filter((text) => text === CARRIED_ON)).toHaveLength(1);
    });

    it("leaves a stop for a conflict to GitHub's own answer: a new commit that still conflicts lifts nothing and starts no third attempt", async () => {
      const w = await stoppedOnConflict(on({ autoResolveConflicts: "on", autoMerge: "on" }));
      const said = w.notices.length;
      w.task.detail = detailOf({ pr: { ...pr, conflicted: true }, headSha: NEXT });
      w.task.lastTurn = movedOn();
      await w.settle();
      expect(w.paused()?.cause).toEqual({ kind: "conflict", pr: 7, head: HEAD });
      expect(w.task.resolves).toBe(MAX_AUTOMATIC_RESOLVES);
      expect(w.notices).toHaveLength(said);
      expect(w.calls).toEqual([]);
      // The same commit free of conflicts is lifted as before, by what GitHub says, with the attempts still used.
      w.task.detail = detailOf({ pr, headSha: NEXT });
      await w.settle();
      expect(w.paused()).toBeUndefined();
      expect(w.notices.at(said)).toBe("Automation resumed for this task: GitHub now reports that pull request #7 has no conflicts with its base at ccccccc.");
      expect(w.task.resolves).toBe(MAX_AUTOMATIC_RESOLVES);
    });
  });
});

describe("automaticStopIsSuperseded", () => {
  const NEXT = "ccccccc3333333333333333333333333333333333";
  const stop: TaskAutomationPause = {
    reason: "Checks failed on pull request #7: web.", at: "2026-12-01T12:00:00.000Z", by: "automation",
    cause: { kind: "checks_failed", pr: 7, head: HEAD, failed: ["web"] },
  };
  const turn: TaskLastTurn = { outcome: "finished", at: "2026-12-01T12:05:00.000Z", commit: NEXT };
  const seen = (overrides: Partial<PullRequestSeen> = {}): PullRequestSeen => ({
    number: 7, url: "https://example.test/pull/7", state: "open", base: "main", headSha: NEXT, mergeable: "MERGEABLE",
    checks: { state: "failed", headSha: NEXT, total: 2, failed: ["bench"], succeeded: ["web"] }, ...overrides,
  });

  it("is yes only for a stop for failed checks whose commit the task's own finished reply has moved the pull request past", () => {
    // Whatever the checks of the new commit say: they are read by the look that follows, not here.
    expect(automaticStopIsSuperseded(stop, seen(), NEXT, turn)).toBe(true);
    expect(automaticStopIsSuperseded(stop, seen({ checks: { state: "pending", headSha: NEXT, total: 2, failed: [] } }), NEXT, turn)).toBe(true);
    const { checks: _checks, ...unread } = seen();
    expect(automaticStopIsSuperseded(stop, unread, NEXT, turn)).toBe(true);

    const no: [string, boolean][] = [
      ["the commit the stop was for", automaticStopIsSuperseded(stop, seen({ headSha: HEAD }), HEAD, { ...turn, commit: HEAD })],
      ["no commit read from the copy", automaticStopIsSuperseded(stop, seen(), "", turn)],
      ["a person's pause", automaticStopIsSuperseded({ ...stop, by: "person" }, seen(), NEXT, turn)],
      ["a pause that does not say whose it is", automaticStopIsSuperseded({ at: stop.at, cause: stop.cause! }, seen(), NEXT, turn)],
      ["a stop with no cause", automaticStopIsSuperseded({ at: stop.at, by: "automation" }, seen(), NEXT, turn)],
      ["a stop for a conflict", automaticStopIsSuperseded({ ...stop, cause: { kind: "conflict", pr: 7, head: HEAD } }, seen(), NEXT, turn)],
      ["GitHub did not answer", automaticStopIsSuperseded(stop, null, NEXT, turn)],
      ["GitHub on the older commit", automaticStopIsSuperseded(stop, seen({ headSha: HEAD }), NEXT, turn)],
      ["another pull request", automaticStopIsSuperseded(stop, seen({ number: 8 }), NEXT, turn)],
      ["a pull request that was closed", automaticStopIsSuperseded(stop, seen({ state: "closed" }), NEXT, turn)],
      ["a pull request that was merged", automaticStopIsSuperseded(stop, seen({ state: "merged" }), NEXT, turn)],
      ["no turn", automaticStopIsSuperseded(stop, seen(), NEXT, undefined)],
      ["a stopped turn", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, outcome: "stopped" })],
      ["a failed turn", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, outcome: "failed" })],
      ["a turn that is waiting", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, waiting: "Which one?" })],
      ["a turn no account could serve", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, usageLimit: "No account left." })],
      ["a turn that made no commit", automaticStopIsSuperseded(stop, seen(), NEXT, { outcome: "finished", at: turn.at })],
      ["a turn that made another commit", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, commit: OLD })],
      ["a turn that ended before the stop", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, at: "2026-12-01T11:59:59.000Z" })],
      ["a turn that ended as the stop was made", automaticStopIsSuperseded(stop, seen(), NEXT, { ...turn, at: stop.at })],
      ["times that cannot be read", automaticStopIsSuperseded({ ...stop, at: "t" }, seen(), NEXT, { ...turn, at: "later" })],
    ];
    for (const [name, answer] of no) expect(answer, name).toBe(false);
  });
});

describe("TaskAutomation: failed checks go back to the task", () => {
  const NEXT = "ccccccc3333333333333333333333333333333333";
  const settings = on({ autoMerge: "on", autoSendFindings: "blockers" });
  const PR = { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main" };
  /** Approved at its head, with an open pull request whose checks failed there. */
  const failing = (w: ReturnType<typeof world>, failed = ["Semgrep"]) => {
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: PR });
    w.task.checks = { state: "failed", headSha: HEAD, total: 3, failed };
  };
  const sends = (w: ReturnType<typeof world>) => w.calls.filter((call) => call.startsWith("send checks"));
  const sentFor = (...heads: string[]) => heads.map((headSha) => ({ headSha, at: "2026-12-01T11:00:00.000Z", failed: ["Semgrep"], by: "automation" as const, delivered: true as const }));
  const refusal = (code: string, message: string) => Object.assign(new Error(message), { detail: { checksSend: code } });

  it("sends them once, says so, does not pause, and merges only after the fix was reviewed and its checks passed", async () => {
    const w = world(settings);
    failing(w);
    w.automation.notify("proj", "task-1");
    w.automation.notify("proj", "task-1");
    w.automation.notifyAll();
    await w.automation.idle();
    expect(w.calls).toEqual(["send checks aaaaaaa by automation"]);
    expect(w.paused()).toBeUndefined();
    expect(w.task.said).toEqual(["sending_checks"]);
    expect(w.notices).toEqual([
      "Automation: sent the failed checks of pull request #7 at aaaaaaa back to the task (Semgrep; “Send findings automatically: blockers” is on for this project; commit 1 of 2).",
    ]);
    // While the task works on them nothing else is done, however often automation is told.
    await w.settle();
    expect(w.calls).toHaveLength(1);

    // The task committed a fix. It is not merged on the strength of the old approval: it is reviewed.
    w.task.running = false;
    w.task.detail = { ...w.task.detail, headSha: NEXT };
    w.task.checks = { state: "pending", headSha: NEXT, total: 3, failed: [] };
    await w.settle();
    expect(w.calls).toEqual(["send checks aaaaaaa by automation"]);
    // Review is not automated in these settings, so the new commit waits for one. Once it is approved and
    // its checks pass, it merges.
    w.task.history = [run({ id: "r2", round: 2, commitSha: NEXT })];
    await w.settle();
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its checks are still running" });
    w.task.checks = { state: "passed", headSha: NEXT, total: 3, failed: [] };
    await w.settle();
    expect(w.calls).toEqual(["send checks aaaaaaa by automation", "merge ccccccc"]);
    expect(w.paused()).toBeUndefined();
  });

  it("is switched off with sending findings back: the failure is reported and the task waits, as before", async () => {
    const w = world(on({ autoMerge: "on" }));
    failing(w);
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.paused()).toMatchObject({ by: "automation", reason: "Checks failed on pull request #7: Semgrep." });
  });

  it("sends nothing over a pause, whoever made it, or while the task is busy", async () => {
    const held = world(settings);
    failing(held);
    held.task.paused = { reason: "You stopped the task.", at: "2026-12-01T11:00:00.000Z" };
    await held.settle();
    expect(held.calls).toEqual([]);
    expect(held.notices).toEqual([]);
    // Resumed by the person, it goes.
    held.task.paused = undefined;
    await held.settle();
    expect(sends(held)).toHaveLength(1);

    const stopped = world(settings);
    failing(stopped);
    stopped.task.paused = { reason: "The review failed twice.", at: "2026-12-01T11:00:00.000Z", by: "automation" };
    await stopped.settle();
    expect(stopped.calls).toEqual([]);

    const busy = world(settings);
    failing(busy);
    busy.task.running = true;
    await busy.settle();
    expect(busy.calls).toEqual([]);
    expect(busy.paused()).toBeUndefined();
  });

  it("leaves a task whose last turn was stopped, failed or ended with a question to the person", async () => {
    for (const lastTurn of [
      { outcome: "stopped", at: "2026-12-01T10:00:00.000Z" },
      { outcome: "failed", at: "2026-12-01T10:00:00.000Z" },
      { outcome: "finished", at: "2026-12-01T10:00:00.000Z", waiting: "Which currency?" },
    ] as TaskLastTurn[]) {
      const w = world(settings);
      failing(w);
      w.task.lastTurn = lastTurn;
      await w.settle();
      expect(w.calls).toEqual([]);
      expect(w.paused()?.reason).toBe("Checks failed on pull request #7: Semgrep.");
    }
  });

  it("stops, with the reason, when the commit it sent still fails and the task made no new commit", async () => {
    const w = world(settings);
    failing(w);
    await w.settle();
    expect(sends(w)).toHaveLength(1);
    // The reply ended without a commit and the checks still fail on the same commit.
    w.task.running = false;
    await w.settle();
    await w.settle();
    expect(sends(w)).toHaveLength(1);
    expect(w.paused()).toMatchObject({ by: "automation", reason: "Checks failed on pull request #7: Semgrep. They were sent to the task for this commit and it made no new commit." });
    // The stop keeps what it was for, so it is lifted by itself once GitHub shows that check passed.
    expect(w.paused()?.cause).toEqual({ kind: "checks_failed", pr: 7, head: HEAD, failed: ["Semgrep"] });
    // Resumed with nothing changed, it is neither sent again nor paused again.
    w.task.paused = undefined;
    await w.settle();
    expect(sends(w)).toHaveLength(1);
    expect(w.paused()).toBeUndefined();

    // The task said what it needs: that is the reason given.
    const asked = world(settings);
    failing(asked);
    await asked.settle();
    asked.task.running = false;
    asked.task.lastTurn = { outcome: "finished", at: "2026-12-01T12:05:00.000Z", waiting: "The scanner needs a token I do not have." };
    await asked.settle();
    expect(sends(asked)).toHaveLength(1);
    expect(asked.paused()?.reason).toBe("Checks failed on pull request #7: Semgrep. They were sent to the task, which is waiting for you: The scanner needs a token I do not have.");

    // The turn that carried them was stopped or failed.
    const cut = world(settings);
    failing(cut);
    cut.task.detail = { ...cut.task.detail, pr: { ...PR, checksSent: sentFor(HEAD) } };
    cut.task.lastTurn = { outcome: "failed", at: "2026-12-01T12:05:00.000Z" };
    await cut.settle();
    expect(cut.calls).toEqual([]);
    expect(cut.paused()?.reason).toBe("Checks failed on pull request #7: Semgrep. They were sent to the task, and its reply failed before it fixed them.");
  });

  it("sends back at most two failing commits in a row, then stops and asks the person one plain question", async () => {
    expect(MAX_AUTOMATIC_CHECK_SENDS).toBe(2);
    const w = world(settings);
    failing(w);
    w.task.detail = { ...w.task.detail, pr: { ...PR, checksSent: sentFor("d1") } };
    await w.settle();
    // The second failing commit is sent...
    expect(w.calls).toEqual(["send checks aaaaaaa by automation"]);
    expect(w.notices.at(-1)).toContain("commit 2 of 2");
    // ...and a third that fails is a question for the person: what failed, and the three things they can do.
    w.task.running = false;
    w.task.detail = { ...w.task.detail, headSha: NEXT };
    w.task.history = [run({ id: "r4", round: 4, commitSha: NEXT })];
    w.task.checks = { state: "failed", headSha: NEXT, total: 3, failed: ["Semgrep", "unit tests"] };
    await w.settle();
    await w.settle();
    expect(sends(w)).toHaveLength(1);
    expect(w.paused()).toMatchObject({
      by: "automation",
      reason: "The checks “Semgrep” and “unit tests” still fail on pull request #7 after the task tried to fix them twice. Let it try again, merge anyway, or leave it?",
      // The stop lifts itself if the checks come to pass.
      cause: { kind: "checks_failed", pr: 7, head: NEXT, failed: ["Semgrep", "unit tests"] },
    });
    expect(w.notices.at(-1)).toBe("Automation paused for this task: The checks “Semgrep” and “unit tests” still fail on pull request #7 after the task tried to fix them twice. Let it try again, merge anyway, or leave it? " +
      "To let the task try again, press Send failed checks to task. To merge anyway, press Merge PR and choose Merge anyway. To leave it, do nothing. " +
      "It also carries on by itself once Meridian sees those checks pass on the pull request's latest commit.");
    // Asked once: resumed with nothing changed, the task is neither sent to nor asked again.
    w.task.paused = undefined;
    await w.settle();
    expect(sends(w)).toHaveLength(1);
    expect(w.paused()).toBeUndefined();
  });

  it("stops with what GitHub said when nothing that failed is a failure of the work", async () => {
    const w = world(settings);
    failing(w, ["build"]);
    w.task.checksSendFails = refusal("not_fixable", "Checks failed on pull request #7: build. None of them is a failure of the task's work: build (cancelled). Run them again on GitHub or look at the pull request.");
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.notices.filter((text) => text.includes("sent the failed checks"))).toEqual([]);
    expect(w.paused()?.reason).toContain("None of them is a failure of the task's work: build (cancelled).");
  });

  it.each(["not_failed", "head_mismatch", "unreadable", "not_open", "busy", "changed"])(
    "neither sends nor stops when the second look at GitHub or the task says %s", async (code) => {
      const w = world(settings);
      failing(w);
      w.task.checksSendFails = refusal(code, "Nothing was sent.");
      await w.settle();
      expect(w.calls).toEqual([]);
      expect(w.notices).toEqual([]);
      expect(w.paused()).toBeUndefined();
      // It is read again in a minute, so the step is still Meridian's.
      expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "GitHub is asked again in a moment" });
    });

  it("pauses and says the message did not go when it could not be delivered, and never says it was sent", async () => {
    const w = world(settings);
    failing(w);
    w.task.checksSendFails = new Error("The failed checks did not reach the task: its session could not be started.");
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.notices.some((text) => text.startsWith("Automation: sent"))).toBe(false);
    expect(w.paused()).toMatchObject({
      by: "automation",
      reason: "Could not send the failed checks of pull request #7 to the task: The failed checks did not reach the task: its session could not be started.",
    });
  });

  it.each(["cancelled", "timed_out", "stale"])("leaves a manual merge alone when the only check is %s", async conclusion => {
    const w = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    failing(w, ["build"]);
    w.task.checks = { state: "failed", headSha: HEAD, total: 1, failed: ["build"],
      details: [{ name: "build", conclusion, codeFailure: false }] };
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.notices).toEqual([MERGE_OFF]);
    expect(w.paused()).toBeUndefined();
  });

  it("preserves a merge hold or quiet approval when the second read finds nothing fixable", async () => {
    for (const held of [true, false]) {
      const w = world(held ? settings : on({ autoSendFindings: "blockers" }));
      failing(w);
      w.task.uiFilesTouched = held;
      w.task.checksSendFails = refusal("not_fixable", "The check was cancelled.");
      await w.settle();
      expect(w.calls).toEqual([]);
      expect(w.paused()).toBeUndefined();
      expect(w.task.activity).toEqual(held ? { state: "held", detail: "UI files changed, and “Hold UI changes” is on in the general settings", setting: "holdUiChanges" } : null);
      expect(w.notices).toEqual(held ? ["Ready to merge. Not merged automatically: this task changes UI files (“Hold UI changes” is on in the general settings)."] : []);
    }
  });

  it("sends them for an approved task that automation does not merge, and says nothing when the checks are fine", async () => {
    // The review is automatic and the merge is not: the failure is still the task's to fix.
    const ready = world(on({ autoReview: "on", autoSendFindings: "blockers_and_warnings" }));
    failing(ready);
    await ready.settle();
    expect(ready.calls).toEqual(["send checks aaaaaaa by automation"]);
    expect(ready.notices.some((text) => text.startsWith("Ready to merge"))).toBe(false);

    // Only sending back is on.
    const only = world(on({ autoSendFindings: "blockers" }));
    failing(only);
    await only.settle();
    expect(only.calls).toEqual(["send checks aaaaaaa by automation"]);

    // Passing, running and unread checks, and checks of another commit, send nothing.
    for (const checks of [
      { state: "passed", headSha: HEAD, total: 3, failed: [] },
      { state: "pending", headSha: HEAD, total: 3, failed: [] },
      { state: "unreadable" },
      { state: "failed", headSha: OLD, total: 3, failed: ["Semgrep"] },
    ] as PullRequestChecks[]) {
      const fine = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
      failing(fine);
      fine.task.checks = checks;
      await fine.settle();
      expect(fine.calls).toEqual([]);
      expect(fine.notices).toEqual([MERGE_OFF]);
      expect(fine.paused()).toBeUndefined();
    }

    // A hold on the merge does not hold the fix back.
    const heldUi = world(on({ autoMerge: "on", autoSendFindings: "blockers" }));
    failing(heldUi);
    heldUi.task.uiFilesTouched = true;
    await heldUi.settle();
    expect(heldUi.calls).toEqual(["send checks aaaaaaa by automation"]);
  });

  it("never sends for a pull request GitHub refused to merge, or a task with a plan unfinished", async () => {
    const refused = world(settings);
    failing(refused);
    refused.task.detail = { ...refused.task.detail, pr: { ...PR, mergeError: "The base branch requires a review approval." } };
    await refused.settle();
    expect(refused.calls).toEqual([]);

    const plan = world(settings);
    failing(plan);
    plan.task.planUnfinished = true;
    await plan.settle();
    expect(plan.calls).toEqual([]);
  });
});

describe("TaskAutomation: a failed check is judged before it is sent back", () => {
  const NEXT = "ccccccc3333333333333333333333333333333333";
  const settings = on({ autoMerge: "on", autoSendFindings: "blockers" });
  const PR = { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main" };
  const failure = (name: string, conclusion = "failure") => ({ name, conclusion, codeFailure: conclusion === "failure" });
  const failedOn = (headSha: string, ...names: string[]): PullRequestChecks =>
    ({ state: "failed", headSha, total: 3, failed: names, details: names.map((name) => failure(name)) });
  /** Approved at its head, with an open pull request whose checks failed the code there. */
  const failing = (w: ReturnType<typeof world>, ...names: string[]) => {
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: PR });
    w.task.checks = failedOn(HEAD, ...(names.length ? names : ["unit tests"]));
  };
  const sends = (w: ReturnType<typeof world>) => w.calls.filter((call) => call.startsWith("send checks"));
  const reruns = (w: ReturnType<typeof world>) => w.calls.filter((call) => call.startsWith("rerun"));
  const minutes = (count: number) => count * 60_000;

  it("runs the failed check once more on GitHub, says so in one line, and merges when it then passes: no turn is used", async () => {
    const w = world(settings);
    failing(w);
    w.task.rerun = "accept";
    w.automation.notify("proj", "task-1");
    w.automation.notify("proj", "task-1");
    await w.automation.idle();
    expect(w.calls).toEqual(["rerun aaaaaaa"]);
    expect(w.notices).toEqual(["Automation: The check “unit tests” failed on pull request #7 at aaaaaaa. Running it once more on GitHub before anything else is done."]);
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its failed checks are running once more" });
    expect(w.paused()).toBeUndefined();
    // Nothing was held against the base and nothing was sent: the rerun comes first.
    expect(w.task.baseReads).toBe(0);

    // GitHub shows the rerun running, then passed.
    w.task.clock += minutes(2);
    w.task.checks = { state: "pending", headSha: HEAD, total: 3, failed: [] };
    await w.settle();
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its checks are still running" });
    w.task.checks = { state: "passed", headSha: HEAD, total: 3, failed: [], succeeded: ["unit tests"] };
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa", "merge aaaaaaa"]);
    expect(sends(w)).toEqual([]);
    expect(w.paused()).toBeUndefined();
  });

  it("gives the rerun a full waiting time of its own, however long the commit had waited before", async () => {
    const w = world(settings);
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: PR });
    // The first run of the checks took most of the wait.
    w.task.checks = { state: "pending", headSha: HEAD, total: 3, failed: [] };
    await w.settle();
    w.task.clock += minutes(28);
    failing(w);
    w.task.rerun = "accept";
    await w.settle();
    expect(reruns(w)).toHaveLength(1);
    expect(w.task.wait).toEqual({ head: HEAD, since: new Date(w.task.clock).toISOString(), rerun: { at: new Date(w.task.clock).toISOString(), runs: 1, checks: ["unit tests"] } });
    // Twenty-nine minutes into the rerun it is still waited for...
    w.task.checks = { state: "pending", headSha: HEAD, total: 3, failed: [] };
    w.task.clock += minutes(29);
    await w.settle();
    expect(w.paused()).toBeUndefined();
    // ...and only a rerun that itself never finishes is given up on.
    w.task.clock += minutes(2);
    await w.settle();
    expect(w.paused()?.reason).toBe("The checks of pull request #7 had not finished after 30 minutes.");
  });

  it("waits for GitHub to show the rerun, then runs nothing again: a check that still fails goes to the task", async () => {
    const w = world(settings);
    failing(w);
    w.task.rerun = "accept";
    await w.settle();
    // A moment later GitHub still shows the old result. That is not a second failure.
    w.task.clock += 5_000;
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa"]);
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its failed checks are running once more" });
    expect(w.task.baseReads).toBe(0);
    // The rerun ran and failed too.
    w.task.clock += minutes(3);
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa", "send checks aaaaaaa by automation"]);
    expect(w.task.baseReads).toBe(1);
    // The task's fix fails as well: that commit gets a rerun of its own, once.
    w.task.running = false;
    w.task.detail = { ...w.task.detail, headSha: NEXT };
    w.task.history = [run({ id: "r2", round: 2, commitSha: NEXT })];
    w.task.checks = failedOn(NEXT, "unit tests");
    await w.settle();
    await w.settle();
    expect(reruns(w)).toEqual(["rerun aaaaaaa", "rerun ccccccc"]);
  });

  it("goes straight on when GitHub refuses the rerun, and when the check is not a run that can be run again", async () => {
    for (const rerun of ["refuse", "none"] as const) {
      const w = world(settings);
      failing(w);
      w.task.rerun = rerun;
      await w.settle();
      // In the same look: held against the base, found to be the task's own, and sent.
      expect(w.calls).toEqual([...(rerun === "refuse" ? ["rerun aaaaaaa"] : []), "send checks aaaaaaa by automation"]);
      expect(w.task.baseReads).toBe(1);
      expect(w.notices.some((text) => text.includes("once more"))).toBe(false);
      // It is on the row for the commit, so nothing asks again.
      expect(w.task.wait?.rerun).toMatchObject({ runs: 0 });
    }
  });

  it("does not blame the task for a check that already fails on the base branch: it waits for the base and asks nobody", async () => {
    const w = world(settings);
    failing(w);
    w.task.base = { base: "main", headSha: "base1", failed: ["unit tests", "something else"] };
    await w.settle();
    await w.settle();
    // No turn, no pause, no question: one line, said once.
    expect(w.calls).toEqual([]);
    expect(w.task.pauses).toBe(0);
    expect(w.paused()).toBeUndefined();
    expect(w.notices).toEqual([
      "Automation: The check “unit tests” failed on pull request #7 and already fails on main, so the task was not asked to fix it. " +
      "Nothing is needed from you: Meridian watches main and carries on when its checks pass. To merge now, press Merge PR and choose Merge anyway.",
    ]);
    // The task's screen is told which checks, and that the base is being watched for it.
    expect(w.task.detail.pr?.checksOnBase).toEqual({ headSha: HEAD, base: "main", failed: ["unit tests"], waiting: "2026-12-01T12:00:00.000Z", rerunBase: "base1" });
    expect(w.task.activity).toEqual({ state: "waiting_base", detail: "main" });

    // The check passing for the task's commit ends the wait like any other pass, and the merge goes on.
    w.task.checks = { state: "passed", headSha: HEAD, total: 3, failed: [], succeeded: ["unit tests"] };
    await w.settle();
    expect(w.paused()).toBeUndefined();
    expect(w.calls).toEqual(["merge aaaaaaa"]);
  });

  it("sends the task only what is its own when another failed check fails on the base branch too", async () => {
    const w = world(settings);
    failing(w, "unit tests", "Semgrep");
    w.task.base = { base: "main", headSha: "base1", failed: ["Semgrep"] };
    await w.settle();
    expect(w.calls).toEqual(["send checks aaaaaaa by automation without Semgrep (fails on main)"]);
    expect(w.paused()).toBeUndefined();
    expect(w.task.detail.pr?.checksOnBase).toMatchObject({ base: "main", failed: ["Semgrep"] });
  });

  it("treats the failure as the task's own when the base branch cannot be read, or the check passes or is absent there", async () => {
    for (const base of [null, { base: "main", headSha: "base1", failed: [] }, { base: "main", headSha: "base1", failed: ["another check"] }]) {
      const w = world(settings);
      failing(w);
      w.task.base = base;
      await w.settle();
      expect(w.calls).toEqual(["send checks aaaaaaa by automation"]);
      expect(w.task.detail.pr?.checksOnBase).toBeUndefined();
    }
  });

  it("judges the failure whether or not findings are sent back: the rerun and the base come first, then the stop as before", async () => {
    const off = on({ autoMerge: "on" });
    const flaky = world(off);
    failing(flaky);
    flaky.task.rerun = "accept";
    await flaky.settle();
    expect(flaky.calls).toEqual(["rerun aaaaaaa"]);
    expect(flaky.paused()).toBeUndefined();

    const onBase = world(off);
    failing(onBase);
    onBase.task.base = { base: "main", headSha: "base1", failed: ["unit tests"] };
    await onBase.settle();
    expect(onBase.paused()).toBeUndefined();
    expect(onBase.task.detail.pr?.checksOnBase).toMatchObject({ base: "main", failed: ["unit tests"], waiting: expect.any(String) });
    expect(onBase.notices.at(-1)).toContain("already fails on main");

    // The task's own, with sending back off: reported, with the cause that lifts it, and nothing is sent.
    const own = world(off);
    failing(own);
    await own.settle();
    expect(own.calls).toEqual([]);
    expect(own.paused()).toMatchObject({ reason: "Checks failed on pull request #7: unit tests.", cause: { kind: "checks_failed", failed: ["unit tests"] } });
  });

  it("never runs again, looks up or sends a check that was cancelled or timed out: it is not a failure of the code", async () => {
    const w = world(settings);
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: PR });
    w.task.checks = { state: "failed", headSha: HEAD, total: 3, failed: ["build", "deploy"], details: [failure("build", "cancelled"), failure("deploy", "timed_out")] };
    w.task.rerun = "accept";
    w.task.base = { base: "main", headSha: "base1", failed: ["build", "deploy"] };
    w.task.checksSendFails = Object.assign(new Error("Checks failed on pull request #7: build, deploy. None of them is a failure of the task's work: build (cancelled), deploy (timed out). Run them again on GitHub or look at the pull request."), { detail: { checksSend: "not_fixable" } });
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.task.baseReads).toBe(0);
    expect(w.paused()?.reason).toContain("None of them is a failure of the task's work");
  });

  it("judges it for an approved task automation does not merge as well, before anything is sent", async () => {
    const w = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    failing(w);
    w.task.rerun = "accept";
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa"]);
    // It passed: nothing was sent, and the task is ready for the person to merge.
    w.task.clock += minutes(2);
    w.task.checks = { state: "passed", headSha: HEAD, total: 3, failed: [] };
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa"]);
    expect(w.notices.at(-1)).toBe(MERGE_OFF);

    // A rerun that is still running at the next look is followed until it ends: a second failure of the
    // same commit is otherwise news to nobody, and would never be judged or sent.
    const slow = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    const timers = (slow.automation as unknown as { rechecks: Map<string, ReturnType<typeof setTimeout>> }).rechecks;
    const following = () => timers.size;
    failing(slow);
    slow.task.rerun = "accept";
    await slow.settle();
    expect(slow.calls).toEqual(["rerun aaaaaaa"]);
    for (const later of [2, 10]) {
      slow.task.clock += minutes(later);
      slow.task.checks = { state: "pending", headSha: HEAD, total: 3, failed: [] };
      // As when the timer set at the last look has fired.
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      expect(following()).toBe(0);
      await slow.settle();
      expect(slow.task.activity).toEqual({ state: "waiting_checks", detail: "its failed checks are running once more" });
      expect(following()).toBe(1);
      expect(slow.notices).not.toContain(MERGE_OFF);
    }
    slow.task.clock += minutes(1);
    slow.task.checks = failedOn(HEAD, "unit tests");
    await slow.settle();
    expect(slow.calls).toEqual(["rerun aaaaaaa", "send checks aaaaaaa by automation"]);

    // One that never ends is followed for as long as a merge would wait, and no longer.
    const stuck = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    failing(stuck);
    stuck.task.rerun = "accept";
    await stuck.settle();
    stuck.task.clock += minutes(31);
    stuck.task.checks = { state: "pending", headSha: HEAD, total: 3, failed: [] };
    await stuck.settle();
    expect(stuck.task.activity).toMatchObject({ state: "held", setting: "autoMerge" });
    expect(stuck.notices.at(-1)).toBe(MERGE_OFF);

    const base = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    failing(base);
    base.task.base = { base: "main", headSha: "base1", failed: ["unit tests"] };
    await base.settle();
    expect(base.calls).toEqual([]);
    expect(base.paused()).toBeUndefined();
    expect(base.task.detail.pr?.checksOnBase).toMatchObject({ base: "main", failed: ["unit tests"], waiting: expect.any(String) });
    expect(base.task.activity).toEqual({ state: "waiting_base", detail: "main" });
  });
});

describe("TaskAutomation: an unreliable test or a failing base branch needs no person", () => {
  const NEXT = "ccccccc3333333333333333333333333333333333";
  const settings = on({ autoMerge: "on", autoSendFindings: "blockers" });
  const PR = { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main" };
  const failure = (name: string) => ({ name, conclusion: "failure", codeFailure: true });
  const failedOn = (headSha: string, ...names: string[]): PullRequestChecks =>
    ({ state: "failed", headSha, total: 3, failed: names, details: names.map((name) => failure(name)) });
  const passedOn = (headSha: string, ...names: string[]): PullRequestChecks => ({ state: "passed", headSha, total: 3, failed: [], succeeded: names });
  const failing = (w: ReturnType<typeof world>, ...names: string[]) => {
    w.task.history = [run()];
    w.task.detail = detailOf({ pr: PR });
    w.task.checks = failedOn(HEAD, ...(names.length ? names : ["test"]));
  };
  const redBase = (...failed: string[]) => ({ base: "main", headSha: "base1", failed });
  const greenBase = (sha = "base2") => ({ base: "main", headSha: sha, failed: [] as string[] });
  const minutes = (count: number) => count * 60_000;
  /** What the task's row would advise a person, from the same rule the cockpit uses. */
  const advice = (w: ReturnType<typeof world>) => recommendNextAction(recommendationStateForTask({
    commits: 2, headSha: w.task.detail.headSha, review: { status: "completed", verdict: "approve", findingCount: 0, stale: false },
    pr: { ...w.task.detail.pr!, checks: w.task.checks.state === "unreadable" ? undefined : { ...w.task.checks, fixable: w.task.checks.failed } },
  } as never));
  /** Waiting on a base that fails "test". */
  const waiting = async (s = settings) => {
    const w = world(s);
    failing(w);
    w.task.base = redBase("test");
    await w.settle();
    expect(w.task.detail.pr?.checksOnBase?.waiting).toBeDefined();
    return w;
  };

  it("1: a failure the base has too makes the task wait, not ask, and Merge anyway stays a choice", async () => {
    const w = await waiting();
    expect(w.paused()).toBeUndefined();
    expect(w.task.pauses).toBe(0);
    expect(w.calls).toEqual([]);
    expect(w.task.activity).toEqual({ state: "waiting_base", detail: "main" });
    // The shared rule says it is waiting on the base: nothing to press, so the row is not in Needs you.
    const said = advice(w);
    expect(said).toMatchObject({ action: "wait_for_checks", waits: "base" });
    expect(said?.reason).toBe(
      "Checks failed on pull request #7: test. The same failure is on main, so it is not this change. " +
      "Nothing is needed from you: Meridian watches main and carries on when its checks pass. To merge now, press Merge PR and choose Merge anyway.");
    // However often it is looked at while the base still fails: one line, no pause, nothing sent.
    for (let look = 0; look < 3; look++) { w.task.clock += minutes(5); await w.settle(); }
    expect(w.notices).toHaveLength(1);
    expect(w.paused()).toBeUndefined();
    expect(w.calls).toEqual([]);
  });

  it("1: is the same for a merge left to a person, and for every other failing check that is the task's own", async () => {
    const mine = world(settings);
    failing(mine, "test", "lint");
    mine.task.base = redBase("test");
    await mine.settle();
    // Only what is not the base's goes to the task; nothing waits.
    expect(mine.calls).toEqual(["send checks aaaaaaa by automation without test (fails on main)"]);
    expect(mine.task.detail.pr?.checksOnBase?.waiting).toBeUndefined();
  });

  it("2: carries on by itself when the base passes: brings the base in, waits for the new commit's checks and merges", async () => {
    const w = await waiting();
    w.task.clock += minutes(5);
    w.task.base = greenBase();
    w.task.syncTo = NEXT;
    await w.settle();
    // The Merge PR call synced the branch and was held back: nothing merged over the failed check.
    expect(w.calls).toEqual([]);
    expect(w.task.detail.headSha).toBe(NEXT);
    expect(w.task.baseUpdates).toBe(1);
    expect(w.notices.at(-1)).toBe("Automation: the checks of main pass again, so main is being brought into the task's branch. Pull request #7 is merged once the checks of the new commit have passed.");
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "the checks of the new commit" });
    // The new commit is not merged before its own checks have passed.
    w.task.clock += minutes(1);
    await w.settle();
    expect(w.calls).toEqual([]);
    expect(w.task.activity).toEqual({ state: "waiting_checks", detail: "its checks are still running" });
    w.task.checks = passedOn(NEXT, "test");
    w.task.clock += minutes(1);
    await w.settle();
    expect(w.calls).toEqual(["merge ccccccc"]);
    expect(w.paused()).toBeUndefined();
    expect(w.task.pauses).toBe(0);
  });

  it("2: a new commit brought in from the base is reviewed again when the sync was not a clean one", async () => {
    const w = await waiting(on({ autoMerge: "on", autoSendFindings: "blockers", autoReview: "on" }));
    w.task.base = greenBase();
    w.task.syncTo = NEXT;
    await w.settle();
    // The approval does not carry to a commit the sync could not vouch for: it is reviewed, not merged.
    w.task.synced = [];
    w.task.checks = passedOn(NEXT, "test");
    await w.settle();
    expect(w.calls).toEqual(["review ccccccc"]);
  });

  it("2: an answer about the base that cannot be read, or a newer base commit still being checked, is neither pass nor fail", async () => {
    const unreadable = await waiting();
    unreadable.task.base = null;
    unreadable.task.clock += minutes(5);
    await unreadable.settle();
    expect(unreadable.calls).toEqual([]);
    expect(unreadable.task.detail.pr?.checksOnBase?.waiting).toBeDefined();
    expect(unreadable.task.activity).toEqual({ state: "waiting_base", detail: "main" });

    const running = await waiting();
    running.task.base = { ...greenBase("base0"), newerRunning: true };
    running.task.syncTo = NEXT;
    await running.settle();
    expect(running.task.detail.headSha).toBe(HEAD);
    expect(running.task.detail.pr?.checksOnBase?.waiting).toBeDefined();
  });

  it("2: a person's Pause wins over a base that passes", async () => {
    const w = await waiting();
    w.task.paused = { reason: "Paused by you.", at: "t" };
    w.task.base = greenBase();
    w.task.syncTo = NEXT;
    await w.settle();
    expect(w.task.detail.headSha).toBe(HEAD);
    expect(w.calls).toEqual([]);
    expect(w.task.baseUpdates).toBe(0);
  });

  it("2: where the merge is a person's, the base passing again is said once and the branch is not touched", async () => {
    const w = await waiting(on({ autoReview: "on", autoSendFindings: "blockers" }));
    w.task.base = greenBase();
    w.task.syncTo = NEXT;
    await w.settle();
    await w.settle();
    expect(w.task.detail.headSha).toBe(HEAD);
    expect(w.calls).toEqual([]);
    expect(w.task.detail.pr?.checksOnBase).toMatchObject({ basePassed: true });
    expect(w.task.detail.pr?.checksOnBase?.waiting).toBeUndefined();
    expect(w.notices.filter((text) => text.includes("pass again"))).toEqual([
      "Automation: the checks of main pass again. Press Merge PR for pull request #7: main is brought into the task's branch and the pull request merges once the checks of the new commit pass.",
    ]);
    // It is the person's now, with the one press named.
    expect(advice(w)).toMatchObject({ action: "inspect_checks" });
    expect(advice(w)?.reason).toContain("Press Merge PR: Meridian brings main in and merges once the checks of the new commit pass.");
  });

  it("2 and 4: a branch that already has the passing base is judged as the commit's own, and a real failure reaches the task", async () => {
    const w = world(settings);
    failing(w);
    w.task.rerun = "accept";
    await w.settle();
    w.task.clock += minutes(2);
    w.task.base = redBase("test");
    await w.settle();
    expect(w.task.detail.pr?.checksOnBase?.waiting).toBeDefined();
    // The base passes and there is nothing to bring in: the check failed here with a passing base.
    w.task.base = greenBase();
    await w.settle();
    await w.settle();
    expect(w.task.detail.headSha).toBe(HEAD);
    expect(w.task.detail.pr?.checksOnBase).toBeUndefined();
    // It had been failing on the base, so it is run a second time before anyone is blamed...
    expect(w.calls).toEqual(["rerun aaaaaaa", "rerun aaaaaaa"]);
    expect(w.notices.at(-1)).toBe("Automation: The check “test” still fails on pull request #7 at aaaaaaa and has been failing on main too, so it is being run a second time before the task is asked to fix it.");
    // ...and when it fails again it is the task's, and is never merged over.
    w.task.clock += minutes(2);
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa", "rerun aaaaaaa", "send checks aaaaaaa by automation"]);
    expect(w.calls.some((call) => call.startsWith("merge"))).toBe(false);
  });

  it("2: brings the base in at most three times for one pull request, then stops with what to do", async () => {
    const w = await waiting();
    w.task.baseUpdates = 3;
    w.task.base = greenBase();
    w.task.syncTo = NEXT;
    await w.settle();
    expect(w.task.detail.headSha).toBe(HEAD);
    expect(w.paused()).toMatchObject({
      by: "automation",
      reason: "The check “test” still fails on pull request #7 after main was brought in 3 times, although main passes. Look at the check, then merge anyway or tell the task what to do.",
      cause: { kind: "checks_failed", pr: 7, head: HEAD, failed: ["test"] },
    });
  });

  it("3: a check that fails and then passes on the same commit is recorded as unreliable, said in one line, and the merge goes ahead", async () => {
    const w = world(settings);
    failing(w, "web");
    w.task.rerun = "accept";
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa"]);
    w.task.clock += minutes(3);
    w.task.checks = passedOn(HEAD, "web", "lint");
    await w.settle();
    await w.settle();
    expect(w.task.unreliable).toEqual(["web"]);
    expect(w.notices.filter((text) => text.includes("unreliable"))).toEqual(["web failed once and passed when run again, so the test is unreliable, not this change."]);
    expect(w.calls).toEqual(["rerun aaaaaaa", "merge aaaaaaa"]);
    expect(w.paused()).toBeUndefined();
  });

  it("3: says the same for a task whose merge is left to a person, and nothing when the check is not there again as passed", async () => {
    const mine = world(on({ autoReview: "on", autoSendFindings: "blockers" }));
    failing(mine, "web");
    mine.task.rerun = "accept";
    await mine.settle();
    mine.task.clock += minutes(3);
    mine.task.checks = passedOn(HEAD, "web");
    await mine.settle();
    expect(mine.task.unreliable).toEqual(["web"]);
    expect(mine.notices).toContain("web failed once and passed when run again, so the test is unreliable, not this change.");

    // Skipped the second time: that is not a pass, and proves nothing about the test.
    const skipped = world(settings);
    failing(skipped, "web");
    skipped.task.rerun = "accept";
    await skipped.settle();
    skipped.task.clock += minutes(3);
    skipped.task.checks = passedOn(HEAD, "lint");
    await skipped.settle();
    expect(skipped.task.unreliable).toEqual([]);
  });

  it("4: a check known to be unreliable is run a second time before it is sent, and a real failure still reaches the task", async () => {
    const w = world(settings);
    failing(w, "web");
    w.task.rerun = "accept";
    w.task.knownUnreliable = ["web"];
    w.task.base = greenBase();
    await w.settle();
    w.task.clock += minutes(2);
    await w.settle();
    // Failed twice: not sent yet, run once more.
    expect(w.calls).toEqual(["rerun aaaaaaa", "rerun aaaaaaa"]);
    expect(w.notices.at(-1)).toBe("Automation: The check “web” still fails on pull request #7 at aaaaaaa and is known to be unreliable in this project, so it is being run a second time before the task is asked to fix it.");
    expect(w.task.wait?.rerun).toMatchObject({ times: 2 });
    // Failed a third time: it is real, and goes to the task. Never a third rerun, never a merge.
    w.task.clock += minutes(2);
    await w.settle();
    w.task.running = false;
    await w.settle();
    expect(w.calls).toEqual(["rerun aaaaaaa", "rerun aaaaaaa", "send checks aaaaaaa by automation"]);
  });

  it("4: the second run is also for a check that failed on a recent base commit, and not for any other check", async () => {
    const lately = world(settings);
    failing(lately, "web");
    lately.task.rerun = "accept";
    lately.task.base = { ...greenBase(), recent: ["web"] };
    await lately.settle();
    lately.task.clock += minutes(2);
    await lately.settle();
    expect(lately.calls).toEqual(["rerun aaaaaaa", "rerun aaaaaaa"]);

    const plain = world(settings);
    failing(plain, "web");
    plain.task.rerun = "accept";
    plain.task.knownUnreliable = ["another check"];
    plain.task.base = { ...greenBase(), recent: ["another check"] };
    await plain.settle();
    plain.task.clock += minutes(2);
    await plain.settle();
    expect(plain.calls).toEqual(["rerun aaaaaaa", "send checks aaaaaaa by automation"]);
  });

  it("4: one pull request gets six reruns in all, however many commits it has", async () => {
    const w = world(settings);
    failing(w, "web");
    w.task.rerun = "accept";
    w.task.rerunsTaken = 6;
    await w.settle();
    // Judged as it stands, in the same look: nothing is run again.
    expect(w.calls).toEqual(["send checks aaaaaaa by automation"]);
  });

  it("5: a base that stays broken is marked once it has outlasted the limit, and its failed run is asked to run again once", async () => {
    const w = world(settings);
    failing(w);
    w.task.base = redBase("test");
    w.task.baseRerun = "accept";
    await w.settle();
    expect(w.calls).toEqual(["rerun base base1"]);
    expect(w.notices.at(-1)).toBe("Automation: asked GitHub to run the check “test” once more on main, in case it failed there for no reason of the code's.");
    expect(w.task.detail.pr?.checksOnBase?.overdue).toBeUndefined();
    w.task.clock += minutes(29);
    await w.settle();
    expect(w.task.detail.pr?.checksOnBase?.overdue).toBeUndefined();
    w.task.clock += minutes(2);
    await w.settle();
    expect(w.task.detail.pr?.checksOnBase).toMatchObject({ overdue: true, waiting: "2026-12-01T12:00:00.000Z" });
    // Still one rerun of that base commit, still no pause and no word to the task.
    expect(w.calls).toEqual(["rerun base base1"]);
    expect(w.paused()).toBeUndefined();
    // A newer base commit that fails too is run again once as well.
    w.task.base = { base: "main", headSha: "base2", failed: ["test"] };
    w.task.clock += minutes(5);
    await w.settle();
    await w.settle();
    expect(w.calls).toEqual(["rerun base base1", "rerun base base2"]);
  });

  it("ends the wait when nothing would carry the task on: every setting switched off", async () => {
    const w = await waiting();
    w.task.settings = AUTOMATION_DEFAULTS;
    await w.settle();
    expect(w.task.detail.pr?.checksOnBase).toEqual({ headSha: HEAD, base: "main", failed: ["test"], rerunBase: "base1" });
    expect(advice(w)).toMatchObject({ action: "inspect_checks" });
  });

  it("an answer about the pull request that cannot be read, long into a wait for the base, is neither a pass nor a failure", async () => {
    for (const s of [settings, on({ autoSendFindings: "blockers" })]) {
      const w = await waiting(s);
      // Longer than a wait for checks may last: the time limit is not what ends a wait for the base.
      w.task.clock += CHECKS_TIMEOUT_MS + minutes(15);
      w.task.checks = { state: "unreadable" };
      await w.settle();
      expect(w.paused()).toBeUndefined();
      expect(w.task.pauses).toBe(0);
      expect(w.calls).toEqual([]);
      expect(w.task.detail.pr?.checksOnBase?.waiting).toBeDefined();
      expect(w.notices.some((text) => text.includes("could not be read"))).toBe(false);
    }
    // The next answer that can be read is acted on: the base passes, so the work carries on.
    const w = await waiting();
    w.task.clock += CHECKS_TIMEOUT_MS + minutes(15);
    w.task.checks = { state: "unreadable" };
    await w.settle();
    expect(w.task.activity).toEqual({ state: "waiting_base", detail: "main" });
    w.task.clock += minutes(5);
    w.task.checks = failedOn(HEAD, "test");
    w.task.base = greenBase();
    w.task.syncTo = NEXT;
    await w.settle();
    expect(w.task.detail.headSha).toBe(NEXT);
    expect(w.paused()).toBeUndefined();
  });

  it("a paused task found waiting for the base stops saying so, and keeps where the check fails", async () => {
    const w = await waiting();
    w.task.paused = { reason: "Paused by you.", at: new Date(w.task.clock).toISOString() };
    w.task.clock += minutes(5);
    await w.settle();
    const record = w.task.detail.pr?.checksOnBase;
    expect(record).toMatchObject({ headSha: HEAD, base: "main", failed: ["test"] });
    expect(record?.waiting).toBeUndefined();
    expect(record?.overdue).toBeUndefined();
    // The row no longer waits on anything: the failed check is the person's to look at.
    expect(advice(w)).toMatchObject({ action: "inspect_checks" });
    expect(advice(w)?.waits).toBeUndefined();
    expect(w.calls).toEqual([]);
    // Resumed while the base still fails, the wait is taken up again, with nothing said twice.
    const said = w.notices.length;
    w.task.paused = undefined;
    w.task.clock += minutes(5);
    await w.settle();
    expect(w.task.detail.pr?.checksOnBase?.waiting).toBeDefined();
    expect(advice(w)).toMatchObject({ action: "wait_for_checks", waits: "base" });
    expect(w.notices).toHaveLength(said);
    expect(w.calls).toEqual([]);
  });
});

describe("a requested merge (ship) holds when the reply after it did not end cleanly", () => {
  const pr = { number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main" };
  const passed = (headSha = HEAD): PullRequestChecks => ({ state: "passed", headSha, total: 2, failed: [], succeeded: ["tests", "lint"] });
  const merges = (w: ReturnType<typeof world>) => w.calls.filter((c) => c.startsWith("merge "));

  it("never merges after a reply that failed or was stopped, even when checks pass, and pauses without a liftable cause", async () => {
    for (const [kind, lastTurn, expectedPart] of [
      ["failed with reason", { outcome: "failed", at: "2026-12-01T12:05:00.000Z", failure: "Model crashed" }, "The task's last reply failed before it finished: Model crashed"],
      ["failed without reason", { outcome: "failed", at: "2026-12-01T12:05:00.000Z" }, "The task's last reply failed before it finished"],
      ["stopped", { outcome: "stopped", at: "2026-12-01T12:05:00.000Z" }, "The task's last reply was stopped before it finished"],
    ] as [string, TaskLastTurn, string][]) {
      const w = world(AUTOMATION_DEFAULTS);
      w.task.detail = detailOf({ pr });
      w.task.ship = { since: "2026-12-01T12:00:00.000Z", head: HEAD };
      w.task.checks = passed();
      w.task.lastTurn = lastTurn;
      await w.settle();
      expect(merges(w), kind).toEqual([]);
      expect(w.paused(), kind).toMatchObject({ by: "automation" });
      expect(w.paused()?.reason, kind).toContain(expectedPart);
      expect(w.paused()?.cause, kind).toBeUndefined();
      // The merge stays remembered while the person looks; checks passing never auto-lift this stop.
      expect(w.task.ship, kind).toEqual({ since: "2026-12-01T12:00:00.000Z", head: HEAD });
      await w.settle();
      expect(merges(w), kind).toEqual([]);
    }
  });

  it("never merges while a reply after the request is waiting for the person's answer, and leaves the Question card unpaused", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    w.task.detail = detailOf({ pr });
    w.task.ship = { since: "2026-12-01T12:00:00.000Z", head: HEAD };
    w.task.checks = passed();
    w.task.lastTurn = { outcome: "finished", at: "2026-12-01T12:05:00.000Z", waiting: "Should we keep the fallback?" };
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toBeUndefined();
    expect(w.task.activity).toBeNull();
    expect(w.task.ship).toEqual({ since: "2026-12-01T12:00:00.000Z", head: HEAD });

    // Once the person answers and the reply finishes cleanly without changing the commit, the merge goes on.
    w.task.lastTurn = { outcome: "finished", at: "2026-12-01T12:06:00.000Z" };
    await w.settle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("stops with the existing No account left card when a reply after the request ran out of accounts", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    w.task.detail = detailOf({ pr });
    w.task.ship = { since: "2026-12-01T12:00:00.000Z", head: HEAD };
    w.task.checks = passed();
    w.task.lastTurn = { outcome: "failed", at: "2026-12-01T12:05:00.000Z", usageLimit: "No account is left for this request. Fix one in Settings → Accounts." };
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toMatchObject({ by: "automation", reason: "No account is left for this request. Fix one in Settings → Accounts." });
    expect(w.paused()?.cause).toBeUndefined();
  });

  it("never merges while a refused or held commit is waiting on the task", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    w.task.detail = detailOf({ pr });
    w.task.ship = { since: "2026-12-01T12:00:00.000Z", head: HEAD };
    w.task.checks = passed();
    w.task.refusedCommit = {
      failure: { at: "2026-12-01T12:05:00.000Z", reason: "Changed commit check", step: "checks_changed", files: 1, changedChecks: { files: [".githooks/pre-commit"], stamp: "a".repeat(64) } },
      next: "person",
      sent: 0,
    };
    await w.settle();
    expect(merges(w)).toEqual([]);
    expect(w.paused()).toBeUndefined();
    expect(w.task.activity).toBeNull();
  });

  it("still merges when a failed turn happened before the person asked for the merge", async () => {
    const w = world(AUTOMATION_DEFAULTS);
    w.task.detail = detailOf({ pr });
    w.task.ship = { since: "2026-12-01T12:00:00.000Z", head: HEAD };
    w.task.checks = passed();
    w.task.lastTurn = { outcome: "failed", at: "2026-12-01T11:55:00.000Z", failure: "Earlier transient error" };
    await w.settle();
    expect(merges(w)).toEqual(["merge aaaaaaa"]);
  });

  it("holds instead of starting another conflict resolution when the previous reply failed, was stopped, or asked a question", async () => {
    const settings = on({ autoResolveConflicts: "on" });
    const conflicted = { pr: { ...pr, conflicted: true } };
    for (const lastTurn of [
      { outcome: "failed", at: "2026-12-01T12:05:00.000Z", failure: "Conflict tool error" },
      { outcome: "stopped", at: "2026-12-01T12:05:00.000Z" },
      { outcome: "finished", at: "2026-12-01T12:05:00.000Z", waiting: "Keep base or task?" },
    ] as TaskLastTurn[]) {
      expect(choose({ settings, history: [run()], detail: conflicted, lastTurn }).choice).toBeNull();
      const w = world(settings);
      w.task.detail = detailOf(conflicted);
      w.task.ship = { since: "2026-12-01T12:00:00.000Z", head: HEAD };
      w.task.lastTurn = lastTurn;
      await w.settle();
      expect(w.calls).toEqual([]);
    }
  });

  it("automationNext reports stop or null (never merge) when a reply after the request ended badly or asked a question", () => {
    const baseRow = {
      id: "task-1", title: "Task", model: "m", provider: "claude", kind: "task", branch: "task/a", folder: "/w",
      running: false, commits: 2, pr: { ...pr, checks: { state: "passed", headSha: HEAD, total: 1, failed: [] } },
      landed: false, messageCount: 2, lastAssistantMessageId: "a1", createdAt: null, updatedAt: null, lastTurnAt: null, completedAt: null,
      mergeWhenChecksPass: { since: "2026-12-01T12:00:00.000Z", head: HEAD },
    } as never;
    const base = { row: baseRow, settings: AUTOMATION_DEFAULTS, resolves: 0, refusedCommit: undefined };
    expect(automationNext({ ...base, lastTurn: { outcome: "failed", at: "2026-12-01T12:05:00.000Z" } })).toBe("stop");
    expect(automationNext({ ...base, lastTurn: { outcome: "stopped", at: "2026-12-01T12:05:00.000Z" } })).toBe("stop");
    expect(automationNext({ ...base, lastTurn: { outcome: "failed", at: "2026-12-01T12:05:00.000Z", usageLimit: "No account is left." } })).toBe("stop");
    expect(automationNext({ ...base, lastTurn: { outcome: "finished", at: "2026-12-01T12:05:00.000Z", waiting: "Which one?" } })).toBeNull();
    // Clean repair or failure before the request still shows merge.
    expect(automationNext({ ...base, lastTurn: { outcome: "finished", at: "2026-12-01T12:05:00.000Z" } })).toBe("merge");
    expect(automationNext({ ...base, lastTurn: { outcome: "failed", at: "2026-12-01T11:55:00.000Z" } })).toBe("merge");
  });
});

describe("judgeChecks: all-skipped or all-neutral checks count as no checks ran", () => {
  it("never treats zero succeeded checks as passed when mergeWithoutChecks is off, and follows allowNone when on", () => {
    const skippedOnly: PullRequestChecks = { state: "passed", headSha: HEAD, total: 2, failed: [], succeeded: [] };
    expect(judgeChecks(skippedOnly, HEAD, 0, 7, 60_000, false)).toEqual({
      go: false, wait: true, why: "its checks have not been reported yet",
    });
    expect(judgeChecks(skippedOnly, HEAD, 3 * 60_000, 7, 60_000, false)).toEqual({
      go: false, wait: false, reason: "No checks ran on pull request #7, so Meridian did not merge it.", noChecks: true,
    });
    expect(judgeChecks(skippedOnly, HEAD, 60_000, 7, 60_000, true)).toEqual({ go: true, none: true });

    const withOneSuccess: PullRequestChecks = { state: "passed", headSha: HEAD, total: 2, failed: [], succeeded: ["tests"] };
    expect(judgeChecks(withOneSuccess, HEAD, 0, 7, 60_000, false)).toEqual({ go: true, none: false });
    // All-skipped/neutral never lifts a no_checks or checks_timeout stop.
    const prSeen = (c: PullRequestChecks): PullRequestSeen => ({
      number: 7, url: "https://example.test/pull/7", state: "open", base: "main", headSha: HEAD, mergeable: "MERGEABLE", checks: c,
    });
    expect(automaticStopIsOver({ kind: "no_checks", pr: 7, head: HEAD }, prSeen(skippedOnly), HEAD)).toBe(false);
    expect(automaticStopIsOver({ kind: "checks_timeout", pr: 7, head: HEAD }, prSeen(skippedOnly), HEAD)).toBe(false);
    expect(automaticStopIsOver({ kind: "no_checks", pr: 7, head: HEAD }, prSeen(withOneSuccess), HEAD)).toBe(true);
  });
});
