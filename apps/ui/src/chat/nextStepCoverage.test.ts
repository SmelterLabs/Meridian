import { describe, expect, it } from "vitest";
import type { AutomationSettings, TaskAutomationStatus } from "../../../../shared/contracts/automation";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import type { TaskReviewSummary, TaskSendBackStanding } from "../../../../shared/contracts/review";
import { taskTurn } from "../../../../shared/task-turn.js";
import { taskStatus, taskStatusText, taskStatusTone, type ChatSessionSummary } from "./chatClient";
import { sidebarState } from "./needsYou";
import { phoneNextStep, type DetailsStepFacts } from "./phoneNextStep";
import { recommendForTask, recommendationSection, type ShownRecommendation } from "./reviewRecommendation";
import { meridianStep, taskAnswer } from "./taskAnswer";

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
  if (task.hasLocalConflicts) return "Ask the task to fix conflicts";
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

/*
 * The card at the top of Details, the task's row and the phone's bar are three readings of one answer
 * (`taskAnswer`). For every combination above, with and without a stop or a pause of automation, the test
 * asks all three and fails where they disagree: a row in "Needs you" whose card names nothing to press, a
 * card that asks for something while the row says the task is at work, a sentence with a commit id in it,
 * or a stop's reason said as the problem of a commit it was not made for.
 */
describe("the card, the row and the phone's bar say the same thing", () => {
  const OLD = "c".repeat(40);
  const STOP = "Checks failed on pull request #12: unit tests.";
  const ON = {
    values: { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off" },
    sources: { autoReview: "global", autoSendFindings: "global", autoResolveConflicts: "global", autoMerge: "global", autoStartDrafts: "global", holdUiChanges: "global", holdDeepLane: "global", mergeWithoutChecks: "global" },
  };
  const PAUSES = {
    none: null,
    // Automation stopped itself for failed checks at a commit the task has since gone past.
    older: { reason: STOP, at: "2026-12-08T10:01:00Z", by: "automation" as const, cause: { kind: "checks_failed" as const, pr: 12, head: OLD, failed: ["unit tests"] } },
    person: { reason: "Paused by you.", at: "2026-12-08T10:01:00Z" },
  };
  const withPause = (task: ChatSessionSummary, pause: keyof typeof PAUSES): ChatSessionSummary => ({
    ...task, automation: ON,
    ...(task.pr?.state === "open" ? { pr: { ...task.pr, checks: { state: "pending" as const, headSha: task.latestReview?.headSha ?? HEAD, failed: [] } } } : {}),
    ...(PAUSES[pause] ? { automationPaused: PAUSES[pause] } : {}),
  } as ChatSessionSummary);
  const sentences = (task: ChatSessionSummary) => {
    const answer = taskAnswer(task);
    return [answer.happened, answer.needed, answer.after].join(" ");
  };

  it("names one step on the card for every row in Needs you, and says nothing is needed for every other row", () => {
    const holes = new Map<string, { count: number; example: unknown }>();
    const hole = (key: string, example: unknown) => {
      const seen = holes.get(key);
      if (seen) seen.count += 1;
      else holes.set(key, { count: 1, example });
    };
    let checked = 0;
    for (const facts of everyCombination()) for (const pause of Object.keys(PAUSES) as (keyof typeof PAUSES)[]) {
      const task = withPause(row(facts), pause);
      const answer = taskAnswer(task);
      const state = sidebarState(task);
      const words = taskStatusText(taskStatus(task), task.commits);
      checked += 1;
      if (state === "Needs you" && !task.running) {
        if (!answer.needsYou) hole(`${words} [${pause}]: the row needs you and the card says nothing is needed`, facts);
        else if (!answer.label) hole(`${words} [${pause}]: the card names no button`, facts);
        if (!answer.happened || !answer.needed || !answer.after) hole(`${words} [${pause}]: a sentence is missing`, facts);
      } else if (answer.needsYou) {
        hole(`${words} [${pause}]: the row is ${state} and the card asks for “${answer.label}”`, facts);
      } else if (answer.needed !== "Nothing needed from you.") {
        hole(`${words} [${pause}]: the card does not say nothing is needed`, facts);
      }
      // Plain words: no commit id, and none of the executor's own phrases.
      if (/\b[0-9a-f]{7,40}\b|Automation resumes once|confirms that/.test(sentences(task))) hole(`${words} [${pause}]: jargon in “${sentences(task)}”`, facts);
      // A reason that belongs to an older commit is never the problem, on the card or on the row.
      if (pause === "older" && /unit tests|Checks failed/.test(`${sentences(task)} ${words}`)) hole(`${words} [older]: the old stop is said as the problem`, facts);
      // Where the step is in the conversation, the bar's button is the card's.
      const bar = phoneNextStep({ row: task });
      if (bar?.kind === "chat" && answer.where === "chat" && bar.label !== answer.label) hole(`${words} [${pause}]: the bar says “${bar.label}” and the card “${answer.label}”`, facts);
      const barLabel = bar && bar.kind !== "quiet" ? bar.label : null;
      if (answer.step === "resume_automation" && barLabel !== "Resume automation") hole(`${words} [${pause}]: the card says Resume automation and the bar “${barLabel}”`, facts);
    }
    expect(checked).toBeGreaterThan(3000);
    expect([...holes].map(([key, { count, example }]) => `${key} ×${count} e.g. ${JSON.stringify(example)}`)).toEqual([]);
  });

  it("agrees too when the task asked something, waits for an approval, or its work cannot reach its branch", () => {
    const at = "2026-12-08T10:06:00Z";
    const OVER: Record<string, Partial<ChatSessionSummary>> = {
      question: { waitingFor: "Which currency should totals use?" },
      // The task's turn is still open while it waits for permission.
      approval: { needsAttention: true, running: true },
      "commit waits for an OK": { commitFailure: { at, step: "checks-changed", reason: "Waiting for your OK", files: 1 } },
      "plan step waits for an OK": {
        commitFailure: { at, step: "checks-changed", reason: "Waiting for your OK", files: 1 },
        plan: { state: "failed", currentStepIndex: 0, steps: [{ id: "a", title: "Schema", prompt: "Do it.", status: "failed", commitWaiting: true }, { id: "b", title: "Docs", prompt: "Do it.", status: "pending" }] },
      },
      "commit refused": { commitFailure: { at, step: "pre-commit", reason: "The commit check refused it.", files: 1 } },
      "off its branch": { offBranch: { on: "main" } },
    };
    const holes = new Map<string, { count: number; example: unknown }>();
    let checked = 0;
    for (const facts of everyCombination()) for (const [name, over] of Object.entries(OVER)) {
      // A task whose own turn is running (findings being worked on) is at work; an approval is the exception.
      if (facts.sent === "working" && name !== "approval") continue;
      const task = { ...row(facts), ...over } as ChatSessionSummary;
      const answer = taskAnswer(task);
      const state = sidebarState(task);
      const words = taskStatusText(taskStatus(task), task.commits);
      checked += 1;
      const hole = state !== "Needs you" && answer.needsYou ? `the row is ${state} and the card asks for “${answer.label}”`
        : state === "Needs you" && !answer.needsYou ? "the row needs you and the card says nothing is needed"
        : state === "Needs you" && !answer.label ? "the card names no button"
        : state === "Needs you" && phoneNextStep({ row: task })?.kind === "quiet" ? "the phone's bar has no button"
        : null;
      if (!hole) continue;
      const key = `${name} · ${words}: ${hole}`;
      const seen = holes.get(key);
      if (seen) seen.count += 1;
      else holes.set(key, { count: 1, example: facts });
    }
    expect(checked).toBeGreaterThan(3000);
    expect([...holes].map(([key, { count, example }]) => `${key} ×${count} e.g. ${JSON.stringify(example)}`)).toEqual([]);
  });

  it("puts a task whose stop is over, and that nothing else will carry on, in Needs you with Resume automation", () => {
    const facts: Facts = { review: "approved", sent: "not_sent", newCommit: false, uncommitted: false, pr: "open", localConflict: false, plan: "none", fast: false, commits: 2 };
    const waiting = withPause(row(facts), "none");
    expect(sidebarState(waiting)).toBe("Working");
    expect(taskAnswer(waiting)).toMatchObject({ needsYou: false, needed: "Nothing needed from you.", happened: "Built and approved. Waiting for checks. Then merge." });
    const stopped = withPause(row(facts), "older");
    expect(sidebarState(stopped)).toBe("Needs you");
    expect(taskStatusText(taskStatus(stopped), 2)).toBe("Resume automation");
    expect(taskAnswer(stopped)).toMatchObject({ needsYou: true, step: "resume_automation", label: "Resume automation" });
    // A pause the person made is theirs: it is said, never called out of date, and asks nothing of them.
    // Resuming is offered as a choice, with what it comes to.
    const paused = withPause(row(facts), "person");
    expect(taskAnswer(paused)).toMatchObject({
      needsYou: false, label: null, needed: "Nothing needed from you.",
      happened: "You paused automation for this task. Waiting for this pull request's checks.",
      after: "Meridian carries on when you press Resume automation.",
      alternatives: expect.arrayContaining([{ step: "resume_automation", label: "Resume automation", consequence: "Meridian carries on with what is automatic" }]),
    });
    expect(sidebarState(paused)).toBe("Working");
  });

  it("keeps a resting 0-commit replied task in Idle with calm Mark done and Close task alternatives and no phone bar", () => {
    const base: Facts = { review: "none", sent: "not_sent", newCommit: false, uncommitted: false, pr: "none", localConflict: false, plan: "none", fast: false, commits: 0 };
    const idleUnreplied = row(base);
    expect(sidebarState(idleUnreplied)).toBe("Idle");
    expect(phoneNextStep({ row: idleUnreplied })).toBeNull();
    expect(taskAnswer(idleUnreplied)).toMatchObject({
      needsYou: false,
      needed: "Nothing needed from you.",
      happened: "This task has not committed any work yet.",
      alternatives: [],
    });

    const replied: ChatSessionSummary = { ...idleUnreplied, messageCount: 2, lastAssistantMessageId: "a-2" };
    expect(sidebarState(replied)).toBe("Idle");
    expect(phoneNextStep({ row: replied })).toBeNull();
    expect(taskAnswer(replied)).toMatchObject({
      needsYou: false,
      label: null,
      needed: "Nothing needed from you.",
      happened: "Finished without committing code changes.",
      after: "Mark it done or close it if the task is complete, or reply to continue.",
      alternatives: [
        { step: "mark_done", label: "Mark done" },
        { step: "close_task", label: "Close task" },
      ],
    });
    expect(/\b[0-9a-f]{7,40}\b|Automation resumes once|confirms that/.test(sentences(replied))).toBe(false);

    const markedDone: ChatSessionSummary = { ...replied, done: true };
    expect(sidebarState(markedDone)).toBe("Done");
    expect(phoneNextStep({ row: markedDone })).toBeNull();
    expect(taskAnswer(markedDone)).toMatchObject({
      needsYou: false,
      needed: "Nothing needed from you.",
      alternatives: [{ step: "close_task", label: "Close task" }],
    });
  });
});

/*
 * The sidebar's group and the shared rule for whose turn it is (`taskTurn`) are one answer. The rule also
 * reads what automation says it is doing; for a row that says nothing of that, they must not differ.
 */
describe("whose turn a task is and its group in the sidebar", () => {
  const GROUP = { person: "Needs you", meridian: "Working", agent: "Working" } as const;
  const differs = (task: ChatSessionSummary, unread = false) => {
    const { who } = taskTurn(task, { unread });
    const group = sidebarState(task, unread);
    const same = who === null ? !["Needs you", "Working"].includes(group) : GROUP[who] === group;
    return same ? null : `${taskStatusText(taskStatus(task, { unread }), task.commits)}: ${group}, but the turn is ${who ?? "nobody"}'s`;
  };

  it("agree for every combination of review, hand-off, commit, edits, pull request, conflict and plan", () => {
    const at = "2026-12-08T10:01:00Z";
    const automation = { values: { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off" }, sources: {} };
    const pauses = [
      {}, { automation }, { automation, automationPaused: { reason: "You stopped the task.", at } },
      { automation, automationPaused: { reason: "The review failed twice.", at, by: "automation" } },
      { automation, automationPaused: { reason: "Checks failed on pull request #12: build.", at, by: "automation", cause: { kind: "checks_failed", pr: 12, head: "c".repeat(40), failed: ["build"] } } },
    ];
    const wrong = new Map<string, Facts>();
    for (const facts of everyCombination()) for (const pause of pauses) {
      const said = differs({ ...row(facts), ...pause } as ChatSessionSummary);
      if (said && !wrong.has(said)) wrong.set(said, facts);
    }
    expect([...wrong].map(([said, facts]) => `${said} ${JSON.stringify(facts)}`)).toEqual([]);
  });

  it("agree for what the table leaves out: checks, stops, pauses, questions, runs and finished tasks", () => {
    const facts: Facts = { review: "approved", sent: "not_sent", newCommit: false, uncommitted: false, pr: "open", localConflict: false, plan: "none", fast: false, commits: 2 };
    const at = "2026-12-08T10:20:00Z";
    const checks = (state: "pending" | "failed" | "passed", over: object = {}) => ({ pr: { ...PR, checks: { state, headSha: HEAD, failed: state === "failed" ? ["build"] : [], fixable: state === "failed" ? ["build"] : [], ...over } } });
    const on = { automation: { values: { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off" }, sources: {} } };
    const stop = (reason: string, over: object = {}) => ({ ...on, automationPaused: { reason, at, by: "automation", ...over } });
    const cases: Record<string, object> = {
      "checks running": checks("pending"), "checks failed": checks("failed"), "checks passed": checks("passed"), "checks overdue": checks("pending", { overdue: true }),
      "waiting on the base": { pr: { ...PR, checks: { state: "failed", headSha: HEAD, failed: ["build"] }, checksOnBase: { headSha: HEAD, base: "main", failed: ["build"], waiting: at } } },
      "merge when checks pass": { ...checks("pending"), mergeWhenChecksPass: { since: at, head: HEAD } },
      "stopped for a reason of its own": stop("The review failed twice."),
      "stopped for failed checks": { ...checks("failed"), ...stop("Checks failed on pull request #12: build.", { cause: { kind: "checks_failed", pr: 12, head: HEAD, failed: ["build"] } }) },
      "stopped, and the checks run again": { ...checks("pending"), ...stop("Checks failed on pull request #12: build.", { cause: { kind: "checks_failed", pr: 12, head: HEAD, failed: ["build"] } }) },
      "stopped for an older commit": { ...checks("passed"), ...stop("Checks failed on pull request #12: build.", { cause: { kind: "checks_failed", pr: 12, head: "c".repeat(40), failed: ["build"] } }) },
      "paused by a person": { ...on, automationPaused: { reason: "You stopped the task.", at } },
      "paused by a person, checks running": { ...on, ...checks("pending"), automationPaused: { reason: "You stopped the task.", at } },
      "a question": { waitingFor: "Which currency?" }, "a permission": { running: true, needsAttention: true },
      "working": { running: true }, "testing": { running: true, runningTests: true }, "merging": { merging: true },
      "reviewing": { latestReview: { ...reviewSummary(facts)!, status: "running", verdict: null } },
      "a draft": { draft: true, commits: 0, pr: null, latestReview: null }, "done": { done: true }, "merged": { landed: true, pr: { ...PR, state: "merged" } },
      "off its branch": { offBranch: { on: "main" } }, "work that cannot be read": { workUnknown: true },
      "a refused commit": { hasUncommitted: true, commitFailure: { at, step: "pre-commit", reason: "no", files: 1 } },
      "no work": { commits: 0, pr: null, latestReview: null, lastAssistantMessageId: "m1" },
    };
    const wrong: string[] = [];
    for (const [name, over] of Object.entries(cases)) for (const unread of BOOL) {
      const said = differs({ ...row(facts), ...over } as ChatSessionSummary, unread);
      if (said) wrong.push(`${name}${unread ? " (unread)" : ""}: ${said}`);
    }
    expect(wrong).toEqual([]);
  });
});

/*
 * What was agreed for a task automation handles: it is in "Needs you" only when nothing will happen until the
 * person acts; while Meridian has it, it says what comes next; and a stalled one always reaches the person
 * with a reason. Asked of the row, its group, the card and the phone's bar for every state automation can
 * say, under every setting on its own and together, over every place a task's work can be.
 */
describe("a task that automation handles", () => {
  const OFF: AutomationSettings = { autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off" };
  const SETTINGS: Record<string, AutomationSettings> = {
    everything: { ...OFF, autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off" },
    "everything, with the holds": { ...OFF, autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on", autoMerge: "on" },
    "review only": { ...OFF, autoReview: "on" }, "sending only": { ...OFF, autoSendFindings: "blockers" },
    "conflicts only": { ...OFF, autoResolveConflicts: "on" }, "merging only": { ...OFF, autoMerge: "on" },
    "all but the merge": { ...OFF, autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on" },
  };
  const DOING: TaskAutomationStatus[] = [
    { state: "looking" }, ...(["review", "send", "send_commit", "resolve", "checks", "merge"] as const).map((next) => ({ state: "looking" as const, next })),
    { state: "review_queue", ahead: 0 }, { state: "review_queue", ahead: 12 }, { state: "reviewing" }, { state: "sending" }, { state: "sending_checks" }, { state: "sending_commit" },
    { state: "resolving" }, { state: "opening_pr" }, { state: "waiting_checks", detail: "its checks are still running" },
    { state: "waiting_base", detail: "main" }, { state: "waiting_base", detail: "release/2027-spring-campaign-long" }, { state: "merging" },
  ];
  const STALLED: TaskAutomationStatus[] = [
    { state: "stalled", brief: "Review gave no result", detail: "Meridian already started a review, and there is no result of it. Start one yourself." },
    { state: "stalled", detail: "The review failed twice." }, { state: "stalled", detail: "Could not open the pull request: the push was refused by the server, which gave no reason at all." }, { state: "stalled" },
  ];
  /** Every place the work can be, without the many ways a hand-back stands. */
  const places = () => [...everyCombination()].filter(({ sent, commits }) => sent === "not_sent" && commits > 0);
  const under = (facts: Facts, values: AutomationSettings, automationStatus: TaskAutomationStatus) =>
    ({ ...row(facts), automation: { values, sources: {} }, automationStatus }) as unknown as ChatSessionSummary;
  /** Every task of the table, with the first fault of each kind. */
  const faults = (statuses: TaskAutomationStatus[], find: (task: ChatSessionSummary, values: AutomationSettings) => string | null) => {
    const found = new Map<string, unknown>();
    let checked = 0;
    for (const facts of places()) for (const [name, values] of Object.entries(SETTINGS)) for (const status of statuses) {
      const fault = find(under(facts, values, status), values);
      checked += 1;
      if (fault && !found.has(fault)) found.set(fault, { name, status, facts });
    }
    expect(checked).toBeGreaterThan(5000);
    return [...found].map(([fault, example]) => `${fault} e.g. ${JSON.stringify(example)}`);
  };

  it("is in Working and says what comes next, the same everywhere, in every state Meridian can be in", () => {
    expect(faults(DOING, (task, values) => {
      const status = taskStatus(task);
      const answer = taskAnswer(task);
      const bar = phoneNextStep({ row: task });
      const said = `${task.automationStatus!.state}/${task.automationStatus!.next ?? ""}`;
      if (sidebarState(task) !== "Working") return `${said}: the row is in ${sidebarState(task)}`;
      if (status.kind !== "next" || taskStatusTone(status) !== "active") return `${said}: the row is drawn as ${status.kind}`;
      if (!status.label || status.label.length > 34) return `${said}: the row's words do not fit: ${status.label}`;
      if (!/^[A-Z].*\. .*\.$/.test(status.detail ?? "")) return `${said}: the path is not a line: ${status.detail}`;
      if (answer.needsYou || answer.label || answer.where !== "none" || answer.needed !== "Nothing needed from you.") return `${said}: the card asks for something`;
      if (answer.happened !== status.detail || answer.after) return `${said}: the card's path is not the row's`;
      if (bar?.kind !== "quiet" || !bar.meridian || bar.words !== status.label || bar.detail !== status.detail) return `${said}: the phone's bar says something else`;
      // A merge is promised only where the settings make it.
      const path = `${status.label} ${status.detail}`.replace(/you merge/g, "");
      if (values.autoMerge !== "on" && /merge/i.test(path) && !["merging"].includes(task.automationStatus!.state) && task.automationStatus!.next !== "merge") return `${said}: promises a merge: ${path}`;
      if (values.autoReview !== "on" && /then review/.test(path)) return `${said}: promises a review: ${path}`;
      return null;
    })).toEqual([]);
  });

  it("is in Needs you with the reason on its row and one button on its card, however it stalled", () => {
    expect(faults(STALLED, (task) => {
      const status = taskStatus(task);
      const answer = taskAnswer(task);
      const reason = task.automationStatus!.detail ?? "Meridian could not go on with this task.";
      if (sidebarState(task) !== "Needs you") return `the row is in ${sidebarState(task)}`;
      if (status.kind !== "waiting" || taskStatusTone(status) !== "attention") return `the row is drawn as ${status.kind}`;
      if (!status.label || status.label.length > 34) return `the row's words do not fit: ${status.label}`;
      if (task.automationStatus!.brief && status.label !== task.automationStatus!.brief) return `the row does not give the reason: ${status.label}`;
      if (!status.detail?.includes(reason)) return `the tooltip does not give the reason: ${status.detail}`;
      if (!answer.needsYou || !answer.label || answer.where === "none") return "the card has no button";
      if (!answer.happened.startsWith(reason)) return `the card does not start with the reason: ${answer.happened}`;
      if (phoneNextStep({ row: task })?.kind === "quiet") return "the phone's bar has no button";
      return null;
    })).toEqual([]);
  });

  it("looks and behaves as it did with automation off, and while it is paused", () => {
    const seen = (task: ChatSessionSummary) => ({ status: taskStatus(task), state: sidebarState(task), bar: phoneNextStep({ row: task }) });
    for (const facts of everyCombination()) {
      const plain = row(facts);
      expect(seen({ ...plain, automation: { values: OFF, sources: {} } } as never)).toEqual(seen(plain));
      expect(taskStatus(plain).kind).not.toBe("next");
      // A pause ends what was being done: only the pause is said, and no step is promised.
      const paused = { ...under(facts, SETTINGS.everything!, { state: "looking", next: "review" }), automationPaused: { reason: "Paused by you.", at: "2026-12-08T10:01:00Z" } };
      expect(taskStatus(paused).kind).not.toBe("next");
      expect(meridianStep(paused)).toBeNull();
      expect(sidebarState(paused)).toBe(sidebarState(plain));
    }
  });
});
