import { describe, expect, it } from "vitest";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import type { TaskReviewSummary, TaskSendBackStanding } from "../../../../shared/contracts/review";
import { taskStatus, taskStatusText, taskStatusTone, type ChatSessionSummary } from "./chatClient";
import { sidebarState } from "./needsYou";
import { phoneNextStep, type DetailsStepFacts } from "./phoneNextStep";
import { recommendForTask, recommendationSection, type ShownRecommendation } from "./reviewRecommendation";

/*
 * Every task in "Needs you" with nothing running says what to do next.
 *
 * The table below is every combination of the facts a task's screen is built from: where its review
 * stands, whether its findings were sent and how that hand-off stands, whether a commit followed, loose
 * edits, the pull request, a conflict, the plan, the lane. For each one in "Needs you" the test asks the
 * same functions the screen asks (the row's status, Details' recommendation, the phone's bar) and fails
 * when none of them names a step. A new state that leaves the person guessing fails here, with its facts.
 */

const HEAD = "a".repeat(40);
const KEY = "demo\u0000task-1";
const PR = { number: 12, url: "https://example.com/demo/pull/12", state: "open" as const, base: "main" };

type ReviewCase = "none" | "failed" | "canceled" | "approved" | "approved_warnings" | "blocker" | "warnings_only" | "no_verdict" | "changed_during";
type SentCase = "not_sent" | "working" | "answered" | "stopped_failed" | "stopped_by_person" | "idle";
type PrCase = "none" | "open" | "conflicted" | "merge_refused" | "closed";
type PlanCase = "none" | "idle" | "paused" | "failed" | "completed";

const REVIEWS: ReviewCase[] = ["none", "failed", "canceled", "approved", "approved_warnings", "blocker", "warnings_only", "no_verdict", "changed_during"];
const SENT: SentCase[] = ["not_sent", "working", "answered", "stopped_failed", "stopped_by_person", "idle"];
const PRS: PrCase[] = ["none", "open", "conflicted", "merge_refused", "closed"];
const PLANS: PlanCase[] = ["none", "idle", "paused", "failed", "completed"];
const BOOL = [false, true];

interface Facts {
  review: ReviewCase; sent: SentCase; newCommit: boolean; uncommitted: boolean; pr: PrCase;
  localConflict: boolean; plan: PlanCase; fast: boolean; commits: number;
}

function reviewSummary(facts: Facts): TaskReviewSummary | null {
  if (facts.review === "none") return null;
  const base = {
    id: "review-1", revision: 1, commitSha: HEAD, headSha: facts.newCommit ? "b".repeat(40) : HEAD, model: "codex:gpt",
    findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, stale: facts.newCommit, finishedAt: "2026-12-08T10:10:00Z",
  };
  const sentAt = "2026-12-08T10:12:00Z";
  const standing: TaskSendBackStanding | undefined = facts.sent === "not_sent" ? undefined
    : facts.sent === "working" ? { state: "working", at: sentAt }
    : facts.sent === "answered" ? { state: "answered", at: sentAt }
    : facts.sent === "idle" ? { state: "idle", at: sentAt }
    : { state: "stopped", at: sentAt, how: facts.sent === "stopped_by_person" ? "stopped" : "failed" };
  const sent = standing
    ? { sentBackAt: sentAt, sentBackCommit: HEAD, sendBack: standing, repliedAfterSendBack: standing.state === "answered" }
    : {};
  switch (facts.review) {
    case "failed": return { ...base, status: "failed", verdict: null };
    case "canceled": return { ...base, status: "canceled", verdict: null };
    case "approved": return { ...base, status: "completed", verdict: "approve" };
    case "approved_warnings": return { ...base, status: "completed", verdict: "approve", findingCount: 2, warningCount: 2, ...sent };
    case "blocker": return { ...base, status: "completed", verdict: "changes_requested", findingCount: 2, blockerCount: 1, warningCount: 1, ...sent };
    case "warnings_only": return { ...base, status: "completed", verdict: "changes_requested", findingCount: 1, warningCount: 1, ...sent };
    case "no_verdict": return { ...base, status: "completed", verdict: null };
    case "changed_during": return { ...base, status: "completed", verdict: "approve", changedDuring: "task", stale: true };
  }
}

function plan(state: PlanCase): TaskPlanRun | undefined {
  if (state === "none") return undefined;
  const step = (index: number, status: "done" | "pending" | "failed") => ({ index, title: `Step ${index + 1}`, prompt: "Do it.", status, ...(status === "failed" ? { error: "It failed." } : {}) });
  return {
    state,
    currentStepIndex: 0,
    steps: state === "completed" ? [step(0, "done"), step(1, "done")] : state === "failed" ? [step(0, "failed"), step(1, "pending")] : [step(0, "pending"), step(1, "pending")],
  } as unknown as TaskPlanRun;
}

function row(facts: Facts): ChatSessionSummary {
  const pr = facts.pr === "none" ? null
    : facts.pr === "closed" ? { ...PR, state: "closed" as const }
    : { ...PR, ...(facts.pr === "conflicted" ? { conflicted: true } : {}), ...(facts.pr === "merge_refused" ? { mergeError: "A required check has not passed." } : {}) };
  const planRun = plan(facts.plan);
  return {
    id: "task-1", title: "Add export", model: "claude:claude-opus-5-5", provider: "claude", kind: "task",
    branch: "task/add-export", folder: "/work/tasks/demo/add-export", commits: facts.commits, pr, landed: false,
    // The Bridge answers `working` only while a turn of the task is running.
    running: facts.sent === "working",
    latestReview: reviewSummary(facts),
    ...(facts.fast ? { suggestedLane: "fast" as const } : { suggestedLane: "standard" as const }),
    ...(facts.uncommitted ? { hasUncommitted: true } : {}),
    ...(facts.localConflict ? { hasLocalConflicts: true } : {}),
    ...(planRun ? { plan: planRun } : {}),
    createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:05:00Z",
  };
}

/** The recommendation Details shows for the row, with the conditions under which it shows none. */
function detailsRecommendation(task: ChatSessionSummary): ShownRecommendation | null {
  const open = task.pr?.state === "open" ? task.pr : null;
  if ((task.plan && task.plan.state !== "completed") || (open?.mergeError && !open.conflicted)) return null;
  return recommendForTask({
    commits: task.commits, pr: task.pr, review: task.latestReview, lane: task.suggestedLane ?? null, taskRunning: task.running,
    reviewerAvailable: true, sendAvailable: true, hasUncommitted: task.hasUncommitted, hasLocalConflicts: task.hasLocalConflicts,
    repliedAfterSendBack: task.latestReview?.repliedAfterSendBack, behindCount: 0,
  });
}

function detailsFacts(recommendation: ShownRecommendation | null): DetailsStepFacts {
  return {
    sessionKey: KEY,
    recommendation: recommendation ? { action: recommendation.action, label: recommendation.label, blocked: Boolean(recommendation.blocked) } : null,
    section: recommendation ? recommendationSection(recommendation.action) : null,
    button: { present: true, disabled: false },
    busy: null,
    resolving: false,
  };
}

/** The step the screen names for a row in "Needs you", or `null` when it names none. */
function statedStep(task: ChatSessionSummary): string | null {
  const recommendation = detailsRecommendation(task);
  const step = phoneNextStep({ row: task, details: detailsFacts(recommendation) });
  if (!step) return null;
  if (step.kind === "chat") return step.label;
  if (recommendation) return recommendation.label;
  const open = task.pr?.state === "open" ? task.pr : null;
  // Steps Details names without a recommendation: each has its own callout and button in Pull Request.
  // An unfinished plan holds the recommendation line back; the conflict and its button are still there.
  if (open?.conflicted) return "Resolve conflicts";
  if (open?.mergeError) return "Retry the merge";
  if (task.hasLocalConflicts) return "Resolve conflicts in chat";
  return null;
}

function* everyCombination(): Generator<Facts> {
  for (const review of REVIEWS) for (const sent of SENT) {
    // Only a finished review with findings can have been sent back.
    if (sent !== "not_sent" && !(review === "blocker" || review === "warnings_only" || review === "approved_warnings")) continue;
    for (const newCommit of BOOL) for (const uncommitted of BOOL) for (const pr of PRS) for (const localConflict of BOOL)
      for (const planState of PLANS) for (const fast of BOOL) for (const commits of [0, 2]) {
        // A branch with no commits has had nothing to review or send back.
        if (commits === 0 && (review !== "none" || newCommit)) continue;
        yield { review, sent, newCommit, uncommitted, pr, localConflict, plan: planState, fast, commits };
      }
  }
}

describe("every task in Needs you says what to do next", () => {
  it("names a step for each combination of review, hand-off, commit, edits, pull request, conflict and plan", () => {
    // One line per kind of hole: the row's words, why it fails, how many combinations, and one of them.
    const holes = new Map<string, { count: number; example: Facts }>();
    let needsYou = 0;
    for (const facts of everyCombination()) {
      const task = row(facts);
      if (sidebarState(task) !== "Needs you" || task.running) continue;
      needsYou += 1;
      const status = taskStatus(task);
      const step = statedStep(task);
      // Grey is the colour of a row with nothing to do: a row that needs the person is never grey.
      const grey = taskStatusTone(status) === "rest";
      if (step && !grey) continue;
      const key = `${taskStatusText(status, task.commits)} [${grey ? "grey" : "no step"}]`;
      const seen = holes.get(key);
      if (seen) seen.count += 1;
      else holes.set(key, { count: 1, example: facts });
    }
    expect(needsYou).toBeGreaterThan(1000);
    expect([...holes].map(([key, { count, example }]) => `${key} ×${count} e.g. ${JSON.stringify(example)}`)).toEqual([]);
  });

  it("is not Needs you while the task is working on findings that were sent", () => {
    const task = row({ review: "blocker", sent: "working", newCommit: false, uncommitted: false, pr: "open", localConflict: false, plan: "none", fast: false, commits: 2 });
    expect(sidebarState(task)).toBe("Working");
    expect(detailsRecommendation(task)).toBeNull();
  });

  it("says the same words and step on the row, in Details and on the phone when sent findings were not worked on", () => {
    const facts: Facts = { review: "blocker", sent: "stopped_failed", newCommit: false, uncommitted: false, pr: "open", localConflict: false, plan: "none", fast: false, commits: 2 };
    const task = row(facts);
    task.latestReview = { ...task.latestReview!, sendBack: { state: "stopped", at: task.latestReview!.sentBackAt!, how: "failed", cause: "The account's plan has ended" } };
    const status = taskStatus(task);
    expect(sidebarState(task)).toBe("Needs you");
    expect(taskStatusText(status, task.commits)).toBe("PR #12 · stopped · 1 blocker · send again");
    expect(taskStatusTone(status)).toBe("attention");
    expect(status.detail).toBe("The task stopped before it worked on the findings: The account's plan has ended.");
    const recommendation = detailsRecommendation(task);
    expect(recommendation).toMatchObject({
      action: "send_findings", resend: true, label: "Send findings again", severity: "warning",
      reason: "The task stopped before it worked on the findings: The account's plan has ended.",
    });
    expect(phoneNextStep({ row: task, details: detailsFacts(recommendation) })).toMatchObject({
      kind: "action", label: "Send findings again", words: "PR #12 · stopped · 1 blocker · send again", tone: "attention", section: "review",
    });
    // Stopped by the person: the same step, and the reason says so.
    const stopped = row({ ...facts, sent: "stopped_by_person", pr: "none" });
    expect(taskStatusText(taskStatus(stopped), 2)).toBe("Stopped · 1 blocker · send again");
    expect(detailsRecommendation(stopped)?.reason).toBe("The task was stopped before it worked on the findings.");
  });

  it("asks for a review when the task is at rest with no commit and no reply to the findings", () => {
    const task = row({ review: "blocker", sent: "idle", newCommit: false, uncommitted: false, pr: "none", localConflict: false, plan: "none", fast: false, commits: 2 });
    expect(taskStatusText(taskStatus(task), 2)).toBe("No fix committed · re-review");
    expect(taskStatusTone(taskStatus(task))).toBe("attention");
    expect(detailsRecommendation(task)).toMatchObject({ action: "re_review", label: "Review updates" });
  });
});
