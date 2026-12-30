import { describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { AutomationSettings, TaskAutomationStatus } from "../../../shared/contracts/automation.js";
import type { ProjectChatSessionSummary } from "../../../shared/contracts/project-chat.js";
import type { TaskReviewSummary } from "../../../shared/contracts/review.js";
import { automationPhase, reviewLineText, taskTurn } from "../../../shared/task-turn.js";
import { automationMayAct, type RestingTask } from "./project-chat/automation.js";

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
const failed = { state: "failed" as const, headSha: HEAD, failed: ["build"], fixable: ["build"] };
const pending = { state: "pending" as const, headSha: HEAD, failed: [] };

describe("taskTurn", () => {
  it("is Meridian's in every state automation can be in, and says what comes next", () => {
    for (const state of ["looking", "review_queue", "reviewing", "sending", "sending_checks", "sending_commit", "resolving", "opening_pr", "waiting_checks", "waiting_base", "merging"] as const) {
      const turn = taskTurn(row({ automationStatus: status(state) }));
      expect(turn.who, state).toBe("meridian");
      // What is being done, and what follows it.
      expect(turn.says.split(". ").length, state).toBeGreaterThan(1);
      expect(automationPhase(status(state))).not.toBeNull();
    }
  });

  it("says a task's place in the line for reviews", () => {
    expect([0, 1, 2].map(reviewLineText)).toEqual([
      "Next in line for a review.", "In line for a review, 1 task ahead.", "In line for a review, 2 tasks ahead.",
    ]);
    expect(taskTurn(row({ automationStatus: status("review_queue", { ahead: 2 }) })).says).toBe("In line for a review, 2 tasks ahead. The review starts when a running one ends.");
  });

  it("promises a merge after the checks only where Meridian makes it", () => {
    const waiting = { pr: pr({ checks: pending }), automationStatus: status("waiting_checks") };
    expect(taskTurn(row({ ...waiting, automation: resolved({ autoMerge: "on" }) })).says).toContain("Meridian merges it");
    expect(taskTurn(row({ ...waiting, automation: resolved({ autoSendFindings: "blockers" }) })).says).not.toContain("merges");
  });

  it("is the person's, with the reason, when a step was held or came to a stop", () => {
    expect(taskTurn(row({ automationStatus: status("stalled", { detail: "Meridian got no further." }) }))).toEqual({ who: "person", says: "Meridian got no further." });
    expect(taskTurn(row({ latestReview: review(), automationStatus: status("held", { detail: "UI files changed" }) })))
      .toEqual({ who: "person", says: "Meridian left the merge to you: UI files changed." });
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
    expect(taskTurn(row({ ...looking, waitingFor: "Which currency?" }))).toEqual({ who: "person", says: "Which currency?" });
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

  it("leaves a wait for checks or for the base branch with Meridian when nothing is to be pressed", () => {
    expect(taskTurn(row({ latestReview: review(), pr: pr({ checks: pending }) })).who).toBe("meridian");
    expect(taskTurn(row({ pr: pr({ checks: pending }), mergeWhenChecksPass: { since: "t", head: HEAD } })).who).toBe("meridian");
    const onBase = pr({ checks: failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["build"], waiting: "2026-12-01T10:00:00.000Z" } });
    expect(taskTurn(row({ latestReview: review(), pr: onBase }))).toMatchObject({ who: "meridian", says: expect.stringContaining("Waiting for main") });
  });
});

describe("automationMayAct", () => {
  const finished = { outcome: "finished" as const, at: "2026-12-01T10:00:00.000Z" };
  const may = (over: Partial<ProjectChatSessionSummary>, on: Partial<AutomationSettings>, more: Partial<RestingTask> = {}) =>
    automationMayAct({ row: row(over), settings: settings(on), lastTurn: finished, resolves: 0, refusedCommit: undefined, ...more });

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
});
