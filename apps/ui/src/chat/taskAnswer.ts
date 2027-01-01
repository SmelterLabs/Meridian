import { anyAutomationOn } from "../../../../shared/automation-settings.js";
import { ALLOW_COMMIT_LABEL, commitFailureSentence, isCommitHold, planCommitRefused, planCommitWait } from "../../../../shared/commit-failure.js";
import { explainMergeRefusal } from "../../../../shared/merge-refusal.js";
import {
  answerNextStep, NOTHING_NEEDED, recommendationStateForTask, RESUME_AUTOMATION_LABEL,
  type NextStepInput, type TaskAnswer,
} from "../../../../shared/review-recommendation.js";
import { rowHeadSha, rowRecommendationInput, rowStopStanding, rowWorkedSince, taskTurn, type TaskTurn } from "../../../../shared/task-turn.js";
import { automationActive, automationLine, automationStopRowLabel, readResolvedAutomation } from "../automation/automationText";
import { isTaskDone, type ChatSessionSummary } from "./chatClient";
import { recommendForTask, type ShownRecommendation, type TaskRecommendationInput } from "./reviewRecommendation";

export type { TaskAnswer };
export { rowStopStanding };

/*
 * The one answer for a task, as the cockpit asks for it: what happened, what is needed from the person and
 * what happens after they press. The answer itself is the shared rule's (`answerNextStep`); this file only
 * gathers what the rule is told. The card at the top of Details, the task's row and the phone's bar all read
 * the answer from here, so they name the same step.
 *
 * It does not read `taskStatus`: the row's words are worked out from the answer, not the other way round.
 */

type Row = Pick<ChatSessionSummary, "id" | "running" | "pr"> & Partial<ChatSessionSummary>;

/** What Details read about the open task, beyond what its row carries. Without it the answer is the row's own. */
export interface AnswerDetails {
  /** The rule's input as Details built it, and the recommendation it shows for it (`null`: it shows none).
   *  Left out while Details has not read the task, or holds the rule back: the row's own stand in. */
  readonly input?: TaskRecommendationInput | undefined;
  readonly recommendation?: ShownRecommendation | null | undefined;
  /** The commit the task's copy is on. */
  readonly headSha?: string | null | undefined;
  /** The label of the plan's own next button, when the plan is what stands in the way. */
  readonly planAction?: string | undefined;
}

/**
 * Meridian's next step for a task it is handling, or `null`: the task is at work, it is the person's turn, or
 * nothing is automatic for it. The row, the card, the plan, Pull Request, Review and the phone's bar all ask
 * this, so while it answers they say the same and none of them asks for a press.
 *
 * A review somebody started, and checks that merely run, are not Meridian's step on a task nothing is
 * automatic for: that task keeps the words it always had. A merge the person asked for is, once its checks
 * are done with.
 */
export function meridianStep(row: Row): TaskTurn | null {
  const turn = taskTurn(row);
  if (turn.who !== "meridian") return null;
  if (automationActive(row)) return turn;
  const status = row.automationPaused || row.merging || row.latestReview?.status === "running" ? undefined : row.automationStatus?.state;
  return status && status !== "waiting_checks" && status !== "waiting_base" && recommendForTask(rowRecommendationInput(row))?.action !== "wait_for_checks" ? turn : null;
}

/**
 * The row with a review the page heard of before the list did. When the review that just ended was seen
 * running, Meridian has not said yet what it does about it: a task it handles is still being looked at, so its
 * row does not become the person's for the moment until the next list read.
 */
export function withLiveReview<T extends Row>(row: T, review: ChatSessionSummary["latestReview"]): T {
  const ended = row.latestReview?.status === "running" && review && review.status !== "running";
  return { ...row, latestReview: review, ...(ended && automationActive(row) ? { automationStatus: { state: "looking" as const } } : {}) };
}

/** Why Meridian gave a task back that it was handling, while that is what the task waits for. */
export function stalledReason(row: Row): TaskTurn | null {
  if (row.automationPaused || row.automationStatus?.state !== "stalled") return null;
  const turn = taskTurn(row);
  if (turn.who !== "person" || row.needsAttention || row.waitingFor?.trim()) return null;
  return { ...turn, label: turn.label || automationStopRowLabel(turn.says) };
}

/** What the plan's own state says, in a sentence. */
function planSaid(row: Row): string {
  const plan = row.plan;
  const failed = plan?.steps.find((step) => step.status === "failed");
  if (failed?.blocked) return `The plan stopped at “${failed.title}”: ${failed.error ?? "the step could not be done from here"}`;
  if (failed || plan?.state === "failed") return failed ? `The plan's step “${failed.title}” failed.` : "A step of this task's plan failed.";
  if (plan?.state === "paused") return "This task's plan is paused, with steps left to run.";
  if (plan?.state === "idle") return "This task's plan has not been started.";
  return "This task's plan has steps left to run.";
}

/** What has to be settled before the recommendation means anything, in the order the task's row uses. */
export function answerBlock(row: Row, recommendation: ShownRecommendation | null, details?: Pick<AnswerDetails, "planAction">): NextStepInput["block"] {
  if (row.merging) return null;
  // The task's turn is still open while it waits for permission: the approval is asked before "working" is said.
  if (row.needsAttention) return { kind: "approval" };
  if (row.running) return null;
  if (row.latestReview?.status === "running") return null;
  if (typeof row.waitingFor === "string" && row.waitingFor.trim()) return { kind: "question", said: row.waitingFor.trim() };
  if (meridianStep(row)) return null;
  const open = row.pr?.state === "open" ? row.pr : null;
  // A conflict is the rule's own step. Where the rule is held back (an unfinished plan) or looks elsewhere,
  // the conflict is still what stands in the way, as the row says, and its button is still there.
  if (open?.conflicted) return recommendation?.action === "resolve_conflicts" ? null : { kind: "conflict" };
  if (row.hasLocalConflicts) return recommendation?.action === "resolve_conflicts" ? null : { kind: "local_conflicts" };
  // Failed checks are the likeliest reason GitHub refused, and the step that puts it right. Checks that are
  // only unfinished are not: the refusal is said, with asking again as the second choice.
  const aboutChecks = recommendation?.action === "inspect_checks" || recommendation?.action === "send_failed_checks";
  if (open?.mergeError && !aboutChecks) {
    const why = explainMergeRefusal(open.mergeError, { pr: open.number, base: open.base });
    return { kind: "merge_refused", said: why.said, next: why.next };
  }
  // A plan step that waits for the OK is the same question, asked with what it does to the plan.
  const plan = planCommitWait(row.plan);
  if (isCommitHold(row.commitFailure) || (plan && !row.commitFailure)) {
    return { kind: "commit_hold", label: ALLOW_COMMIT_LABEL, ...(plan ? { plan } : {}) };
  }
  if (row.commitFailure) {
    return {
      kind: "commit_refused", said: commitFailureSentence(row.commitFailure), fault: Boolean(row.commitFailure.fault), plan: planCommitRefused(row.plan),
    };
  }
  if (row.offBranch) return { kind: "off_branch" };
  if (row.plan && row.plan.state !== "completed" && row.plan.state !== "running") {
    return { kind: "plan", said: planSaid(row), ...(details?.planAction ? { label: details.planAction } : {}) };
  }
  return null;
}

/** The one answer for a task: from its row, and from what Details read when it has. */
export function taskAnswer(row: Row, details?: AnswerDetails): TaskAnswer {
  const input = details?.input ?? rowRecommendationInput(row);
  const open = row.pr?.state === "open" ? row.pr : null;
  const planOpen = Boolean(row.plan && row.plan.state !== "completed");
  // Details shows no recommendation over an unfinished plan or a refused merge; the row's own follows it.
  const refused = Boolean(open?.mergeError && !open.conflicted);
  const ruled = details?.input ? details.recommendation ?? null : planOpen ? null : recommendForTask(input);
  const aboutChecks = ruled?.action === "inspect_checks" || ruled?.action === "send_failed_checks" || ruled?.action === "wait_for_checks";
  const recommendation = refused && !aboutChecks ? null : ruled;
  const resolved = readResolvedAutomation(row.automation);
  const values = resolved?.values;
  const active = Boolean(values && anyAutomationOn(values) && !row.automationPaused);
  const headSha = details?.headSha ?? input.headSha ?? rowHeadSha(row);

  const answer = answerNextStep({
    state: recommendationStateForTask({
      ...input,
      replied: input.replied ?? rowRecommendationInput(row).replied,
      done: input.done ?? isTaskDone({ landed: Boolean(row.landed), done: row.done }),
      review: input.review ?? null,
    }),
    recommendation,
    label: recommendation?.label ?? null,
    pause: row.automationPaused ?? null,
    headSha,
    pr: open,
    workedSince: rowWorkedSince(row),
    checksOverdue: Boolean(open?.checks?.overdue && row.automationStatus?.state !== "waiting_checks"),
    automation: {
      anyOn: Boolean(values && anyAutomationOn(values)),
      review: active && values?.autoReview === "on",
      send: active && values?.autoSendFindings !== "off",
      merge: active && values?.autoMerge === "on" && row.automationStatus?.state !== "held",
    },
    block: answerBlock(row, recommendation, details),
  });
  // Meridian has the next step: the card says the path the row does, and asks for nothing. What the person could
  // do instead of waiting for it is still offered; a step that is Meridian's now is not offered twice.
  const step = meridianStep(row);
  if (step) {
    return {
      ...answer, needsYou: false, step: null, label: null, where: "none", alternatives: answer.needsYou ? [] : answer.alternatives,
      happened: step.says, needed: NOTHING_NEEDED, after: "",
    };
  }
  // Meridian could not go on: why comes first, then the step as the task's own state has it. Where that names
  // nothing to press, the way on is to have Meridian look again.
  const stalled = stalledReason(row);
  if (stalled) {
    const plain = answer.alternatives.filter((choice) => choice.step !== "resume_automation");
    if (answer.needsYou && answer.label) return { ...answer, alternatives: plain, happened: `${stalled.says} ${answer.happened}`.trim() };
    return {
      ...answer, needsYou: true, step: "resume_automation", label: RESUME_AUTOMATION_LABEL, where: "resume", alternatives: plain,
      happened: stalled.says, needed: `Press ${RESUME_AUTOMATION_LABEL}.`, after: "Meridian looks at the task again and carries on with what is automatic.",
    };
  }
  if (!recommendation || answer.step !== recommendation.action || !answer.needsYou || !active) return answer;
  // Something is automatic and this step is not: the card says whose move it is, in the settings' own words.
  const line = automationLine({
    automation: row.automation, automationStatus: row.automationStatus, mergeWhenChecksPass: row.mergeWhenChecksPass,
    next: { action: recommendation.action, label: recommendation.label, blocked: Boolean(recommendation.blocked), unreviewed: !input.review },
  });
  if (line.tone === "manual") return { ...answer, needed: `${line.text}.` };
  // Automation would have merged it and a hold left the merge to the person.
  if (line.tone === "held" && answer.step === "ship_merge" && !recommendation.blocked) {
    return { ...answer, happened: `${answer.happened} Meridian left the merge to you: ${line.reason ?? "a hold is on"}.` };
  }
  return answer;
}

/** The answer's three sentences as one line, for a tooltip. */
export function answerLine(answer: TaskAnswer): string {
  return [answer.needsYou ? answer.happened : answer.needed, answer.needsYou ? answer.needed : answer.happened, answer.after]
    .map((part) => part.trim()).filter(Boolean).join(" ");
}
