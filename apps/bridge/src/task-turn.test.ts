import { describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { AutomationSettings, TaskAutomationStatus } from "../../../shared/contracts/automation.js";
import type { ProjectChatSessionSummary } from "../../../shared/contracts/project-chat.js";
import type { TaskReviewSummary } from "../../../shared/contracts/review.js";
import { taskTurn } from "../../../shared/task-turn.js";
import { automationNext, type RestingTask } from "./project-chat/automation.js";

/** Whose turn a task is, and whether a look at it could end with automation acting. */

const HEAD = "aaaaaaa1111111111111111111111111111111111";
const review = (over: Partial<TaskReviewSummary> = {}): TaskReviewSummary => ({
  id: "r1", headSha: HEAD, commitSha: HEAD, model: "claude:reviewer", status: "completed", verdict: "approve",
  findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, stale: false, finishedAt: "2026-12-01T10:00:00.000Z", ...over,
});
const blockers = review({ verdict: "changes_requested", findingCount: 1, blockerCount: 1 });
const pr = (over: object = {}) => ({ number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main", ...over });
const row = (over: Partial<ProjectChatSessionSummary> = {}): ProjectChatSessionSummary => ({
  id: "task-1", title: "Cart totals", model: "claude:author", provider: "claude", kind: "task", branch: "task/cart", folder: "/copies/cart",
  running: false, commits: 1, pr: null, landed: false, createdAt: null, updatedAt: null, ...over,
} as ProjectChatSessionSummary);
const settings = (over: Partial<AutomationSettings> = {}): AutomationSettings => ({ ...AUTOMATION_DEFAULTS, ...over });
const resolved = (over: Partial<AutomationSettings> = {}) => ({ values: settings(over), sources: {} }) as never;
const status = (state: TaskAutomationStatus["state"], over: Partial<TaskAutomationStatus> = {}): TaskAutomationStatus => ({ state, ...over });
/** Everything automatic, and no hold. */
const ALL: Partial<AutomationSettings> = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off" };
const failed = { state: "failed" as const, headSha: HEAD, failed: ["build"], fixable: ["build"] };
const pending = { state: "pending" as const, headSha: HEAD, failed: [] };

describe("taskTurn", () => {
  it("is Meridian's in every state automation can be in, and says what comes next", () => {
    for (const state of ["looking", "review_queue", "reviewing", "sending", "sending_checks", "sending_commit", "resolving", "opening_pr", "waiting_checks", "waiting_base", "merging"] as const) {
      const turn = taskTurn(row({ automationStatus: status(state) }));
      expect(turn.who, state).toBe("meridian");
      // What is done and what is being done, as whole sentences, and the same in the few words of a row.
      expect(turn.says, state).toMatch(/^[A-Z].*\. [A-Z].*\.$/);
      expect(turn.label.length, state).toBeGreaterThan(5);
      expect(turn.label.length, state).toBeLessThanOrEqual(34);
    }
  });

  it("says a task's place in the line for reviews", () => {
    const says = [0, 1, 2].map((ahead) => taskTurn(row({ automation: resolved(ALL), automationStatus: status("review_queue", { ahead }) })));
    expect(says.map(({ label }) => label)).toEqual(["Next: review", "Next: review (1 ahead)", "Next: review (2 ahead)"]);
    expect(says.map((turn) => turn.says)).toEqual([
      "Built. In line for review. Then checks, then merge.", "Built. In line for review, 1 ahead. Then checks, then merge.",
      "Built. In line for review, 2 ahead. Then checks, then merge.",
    ]);
  });

  it("names the step a look is about to take, and says nothing of one it cannot tell", () => {
    const looking = (next: TaskAutomationStatus["next"], over: Partial<ProjectChatSessionSummary> = {}) =>
      taskTurn(row({ automation: resolved(ALL), automationStatus: status("looking", next ? { next } : {}), ...over })).label;
    expect(looking("review")).toBe("Next: review");
    expect(looking("send", { latestReview: blockers })).toBe("Next: send findings back");
    expect(looking("send_commit")).toBe("Fixing the commit");
    expect(looking("resolve")).toBe("Next: resolve conflicts");
    expect(looking("checks")).toBe("Looking into failed checks");
    expect(looking("merge", { latestReview: review() })).toBe("Next: open pull request");
    expect(looking("merge", { latestReview: review(), pr: pr() })).toBe("Next: merge");
    expect(looking(undefined)).toBe("Working out the next step");
  });

  /** The path of a task in line for its first review, under these settings. */
  const path = (on: Partial<AutomationSettings>, over: Partial<ProjectChatSessionSummary> = {}) =>
    taskTurn(row({ automation: resolved(on), automationStatus: status("review_queue"), ...over })).says;

  it("promises only the steps the settings take, and names the first one that is the person's as theirs", () => {
    expect(path(ALL)).toBe("Built. In line for review. Then checks, then merge.");
    expect(path({ ...ALL, autoMerge: "off" })).toBe("Built. In line for review. Then you merge.");
    expect(path({ autoReview: "on" })).toBe("Built. In line for review. Then you act on what it finds.");
    expect(path({ autoReview: "on", autoMerge: "on", holdUiChanges: "off" })).toBe("Built. In line for review. If it approves, checks, then merge.");
    // The holds are on unless someone turns them off, and a hold is never passed over in silence.
    expect(path({ autoReview: "on", autoSendFindings: "blockers", autoMerge: "on" })).toBe("Built. In line for review. Then checks, then merge unless UI files changed.");
    expect(path({ ...ALL, holdDeepLane: "on" }, { suggestedLane: "deep" })).toBe("Built. In line for review. Then you merge.");
    expect(path({ ...ALL, holdDeepLane: "on" }, { suggestedLane: "deep", reviewLaneOverride: "standard" })).toBe("Built. In line for review. Then checks, then merge.");
  });

  it("says after a hand-back what happens to the fix", () => {
    const sending = (on: Partial<AutomationSettings>, over: Partial<ProjectChatSessionSummary> = {}) =>
      taskTurn(row({ latestReview: blockers, automation: resolved(on), automationStatus: status("sending"), ...over })).says;
    expect(sending(ALL)).toBe("Built and reviewed. Sending the findings back. Then the fix, then review, then checks, then merge.");
    expect(sending({ ...ALL, autoMerge: "off" })).toBe("Built and reviewed. Sending the findings back. Then the fix, then review, then you merge.");
    expect(sending({ autoSendFindings: "blockers" })).toBe("Built and reviewed. Sending the findings back. Then the fix, then you review.");
    // A refused commit of a plan's step holds up the steps after it.
    const plan = { state: "failed", currentStepIndex: 0, steps: [{ title: "One", prompt: "p", status: "failed", commitRefused: true }, { title: "Two", prompt: "p", status: "pending" }] } as never;
    expect(sending(ALL, { plan, latestReview: null, commitFailure: { at: "t", step: "pre-commit", reason: "no", files: 1 }, automationStatus: status("sending_commit") }))
      .toBe("Built, but its commit was refused. Sending the refused commit back to the task. Then the fix, then the rest of the plan.");
  });

  it("promises a merge after the checks only where Meridian makes it", () => {
    const waiting = { latestReview: review(), pr: pr({ checks: pending }), automationStatus: status("waiting_checks") };
    expect(taskTurn(row({ ...waiting, automation: resolved({ autoMerge: "on" }) }))).toEqual({ who: "meridian", label: "Waiting for checks, then merges", says: "Built and approved. Waiting for checks. Then merge." });
    expect(taskTurn(row({ ...waiting, automation: resolved({ autoSendFindings: "blockers" }) }))).toEqual({ who: "meridian", label: "Waiting for checks", says: "Built and approved. Waiting for checks. Then you merge." });
    expect(taskTurn(row({ ...waiting, mergeWhenChecksPass: { since: "t", head: HEAD } })).says).toBe("Built and approved. Waiting for checks. Then merge.");
    // Nothing is promised of a merge in any state while merging is the person's.
    for (const state of ["looking", "review_queue", "reviewing", "sending", "sending_checks", "resolving", "waiting_checks", "waiting_base"] as const) {
      expect(taskTurn(row({ automation: resolved({ ...ALL, autoMerge: "off" }), automationStatus: status(state) })).says.replace(/you merge/g, ""), state).not.toMatch(/merge/);
    }
  });

  it("is the person's, with the reason, when a step was held or came to a stop", () => {
    expect(taskTurn(row({ automationStatus: status("stalled", { brief: "Review did not start", detail: "Meridian got no further." }) }))).toEqual({ who: "person", label: "Review did not start", says: "Meridian got no further." });
    expect(taskTurn(row({ latestReview: review(), automationStatus: status("held", { detail: "UI files changed" }) })))
      .toEqual({ who: "person", label: "", says: "Meridian left the merge to you: UI files changed." });
  });

  it("is the person's while automation says nothing and the work needs a step", () => {
    const cases: [string, Partial<ProjectChatSessionSummary>][] = [
      ["unreviewed", {}], ["findings", { latestReview: blockers }], ["approved", { latestReview: review() }],
      ["conflict", { pr: pr({ conflicted: true }) }], ["checks failed", { latestReview: review(), pr: pr({ checks: failed }) }],
      ["a refused commit nobody has in hand", { commitFailure: { at: "t", step: "pre-commit", reason: "no", files: 1, automatic: true } }],
      ["a paused plan", { plan: { state: "paused", currentStepIndex: 0, steps: [{ title: "One", prompt: "p", status: "pending" }] } as never }],
      ["off its branch", { offBranch: { on: "main" } }], ["checks overdue", { latestReview: review(), pr: pr({ checks: { ...pending, overdue: true } }) }],
    ];
    for (const [name, over] of cases) expect(taskTurn(row(over)).who, name).toBe("person");
  });

  it("puts what runs and what is asked before what automation says", () => {
    const looking = { automationStatus: status("looking") };
    expect(taskTurn(row({ ...looking, running: true })).who).toBe("agent");
    expect(taskTurn(row({ ...looking, running: true, needsAttention: true })).who).toBe("person");
    expect(taskTurn(row({ ...looking, waitingFor: "Which currency?" }))).toEqual({ who: "person", label: "", says: "Which currency?" });
    expect(taskTurn(row({ latestReview: review({ status: "running", verdict: null }) })).who).toBe("meridian");
    // A pause is the person's or automation's own stop: whatever was said before it no longer counts.
    expect(taskTurn(row({ ...looking, automationPaused: { reason: "You stopped the task.", at: "2026-12-01T10:00:00.000Z" } })).who).toBe("person");
  });

  it("owes nobody anything for a draft, a finished task and a chat at rest", () => {
    for (const over of [{ draft: true }, { done: true }, { landed: true }, { commits: 0 }, { kind: "project-chat" as const, id: "chat" }]) {
      expect(taskTurn(row(over)).who, JSON.stringify(over)).toBeNull();
    }
    expect(taskTurn(row({ commits: 0 }), { unread: true }).who).toBe("person");
  });

  it("is the person's for a draft Meridian could not start, Meridian's for one it is starting, and nobody's for the other waiting drafts", () => {
    const start = { able: true, hold: false, holdBy: "title" as const, state: "ready" as const };
    const draft = (over: object) => taskTurn(row({ draft: true, commits: 0, draftStart: { ...start, ...over }, automation: { values: { autoStartDrafts: "on" } } as never }));
    const at = "2026-12-01T10:00:00.000Z";
    expect(draft({ stayed: { why: "failed", at, reason: "No account is left." } }))
      .toEqual({ who: "person", says: "No account is left.", label: "Could not start" });
    expect(draft({ state: "starting" })).toMatchObject({ who: "meridian", label: "Starting" });
    for (const over of [{ state: "waiting" }, { state: "waiting", hold: true }, { state: "starting", hold: true }, {}, { stayed: { why: "held", at } }, { stayed: { why: "edited", at } }]) {
      expect(draft(over).who, JSON.stringify(over)).toBeNull();
    }
  });

  it("leaves a wait for checks or for the base branch with Meridian when nothing is to be pressed", () => {
    expect(taskTurn(row({ latestReview: review(), pr: pr({ checks: pending }) })).who).toBe("meridian");
    expect(taskTurn(row({ pr: pr({ checks: pending }), mergeWhenChecksPass: { since: "t", head: HEAD } })).who).toBe("meridian");
    const onBase = pr({ checks: failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["build"], waiting: "2026-12-01T10:00:00.000Z" } });
    expect(taskTurn(row({ latestReview: review(), pr: onBase }))).toMatchObject({ who: "meridian", says: expect.stringContaining("waits for main to pass"), label: "Waiting on main" });
  });
});

describe("automationNext", () => {
  const finished = { outcome: "finished" as const, at: "2026-12-01T10:00:00.000Z" };
  const next = (over: Partial<ProjectChatSessionSummary>, on: Partial<AutomationSettings>, more: Partial<RestingTask> = {}) =>
    automationNext({ row: row(over), settings: settings(on), lastTurn: finished, resolves: 0, refusedCommit: undefined, ...more });
  const may = (...args: Parameters<typeof next>) => next(...args) !== null;

  /** Each state of a task at rest, and which single setting makes it Meridian's. */
  const states: [string, Partial<ProjectChatSessionSummary>, (keyof AutomationSettings)[]][] = [
    ["never reviewed", {}, ["autoReview"]],
    ["changed since its review", { latestReview: review({ stale: true, commitSha: "bbbbbbb" }) }, ["autoReview"]],
    ["open findings", { latestReview: blockers }, ["autoSendFindings"]],
    ["conflicting", { latestReview: review(), pr: pr({ conflicted: true }) }, ["autoResolveConflicts"]],
    ["approved", { latestReview: review() }, ["autoMerge"]],
    ["approved, checks failed", { latestReview: review(), pr: pr({ checks: failed }) }, ["autoSendFindings", "autoMerge"]],
    ["no work", { commits: 0 }, []],
    ["edits not committed", { hasUncommitted: true }, []],
    ["off its branch", { offBranch: { on: null } }, []],
    ["at the round cap", { latestReview: { ...blockers, round: 3 } }, []],
    ["a refused merge", { latestReview: review(), pr: pr({ mergeError: "no" }) }, []],
    ["a question", { waitingFor: "Which one?" }, []],
  ];
  const values = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on" } as const;

  it("answers for every setting switched on alone", () => {
    for (const [name, over, by] of states) {
      for (const key of Object.keys(values) as (keyof typeof values)[]) {
        expect(may(over, { [key]: values[key] }), `${name}, only ${key}`).toBe(by.includes(key));
      }
      expect(may(over, {}), `${name}, automation off`).toBe(false);
    }
  });

  it("leaves a turn that did not finish, and a plan with steps left, to the person", () => {
    expect(may({}, values, { lastTurn: { ...finished, outcome: "stopped" } })).toBe(false);
    expect(may({}, values, { lastTurn: { ...finished, outcome: "failed" } })).toBe(false);
    expect(may({ plan: { state: "paused", currentStepIndex: 0, steps: [{ title: "One", prompt: "p", status: "pending" }] } as never }, values)).toBe(false);
  });

  it("takes a refused commit only when it is one to send, and a merge that was asked for whatever is on", () => {
    expect(may({ hasUncommitted: true }, { autoSendFindings: "blockers" }, { refusedCommit: "send" })).toBe(true);
    expect(may({ hasUncommitted: true }, { autoReview: "on" }, { refusedCommit: "send" })).toBe(false);
    for (const next of ["person", "limit", "unchanged", "fault"] as const) expect(may({ hasUncommitted: true }, values, { refusedCommit: next }), next).toBe(false);
    expect(may({ pr: pr({ checks: pending }), mergeWhenChecksPass: { since: "t", head: HEAD } }, {})).toBe(true);
  });

  it("names the step it would take", () => {
    expect(next({}, values)).toBe("review");
    expect(next({ latestReview: blockers }, values)).toBe("send");
    expect(next({ latestReview: review(), pr: pr({ conflicted: true }) }, values)).toBe("resolve");
    expect(next({ latestReview: review() }, values)).toBe("merge");
    expect(next({ latestReview: review(), pr: pr({ checks: failed }) }, values)).toBe("checks");
    expect(next({ hasUncommitted: true }, values, { refusedCommit: "send" })).toBe("send_commit");
    expect(next({ pr: pr({ checks: pending }), mergeWhenChecksPass: { since: "t", head: HEAD } }, {})).toBe("merge");
    // A review that failed is run again, and one that was cancelled is the person's to start.
    expect(next({ latestReview: review({ status: "failed", verdict: null }) }, values)).toBe("review");
    expect(next({ latestReview: review({ status: "canceled", verdict: null }) }, values)).toBe("stop");
  });
});
