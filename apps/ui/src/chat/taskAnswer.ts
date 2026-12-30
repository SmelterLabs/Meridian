import { anyAutomationOn } from "../../../../shared/automation-settings.js";
import { ALLOW_COMMIT_LABEL, commitFailureSentence, isCommitHold, planCommitRefused, planCommitWait } from "../../../../shared/commit-failure.js";
import { explainMergeRefusal } from "../../../../shared/merge-refusal.js";
import type { TaskAutomationStatus } from "../../../../shared/contracts/automation";
import {
  answerNextStep, NOTHING_NEEDED, recommendationStateForTask,
  type NextStepInput, type TaskAnswer,
} from "../../../../shared/review-recommendation.js";
import { automationPhase, rowHeadSha, rowRecommendationInput, rowStopStanding, rowWorkedSince } from "../../../../shared/task-turn.js";
import { automationLine, readResolvedAutomation } from "../automation/automationText";
import { isTaskDone, type ChatSessionSummary } from "./chatClient";
import { commitBeingFixed } from "./commitRefusal";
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
  if (commitBeingFixed(row)) return null;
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

/** The steps each state of automation takes itself, for the card. What it says of them is the shared rule's
 *  (`automationPhase`). */
const AUTOMATION_TAKES: Partial<Record<TaskAutomationStatus["state"], readonly string[]>> = {
  reviewing: ["run_review", "re_review"], sending: ["send_findings"], resolving: ["resolve_conflicts"],
  opening_pr: ["ship_merge"], waiting_checks: ["ship_merge"], merging: ["ship_merge"],
};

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
  // The task is at rest and automation is about to send it the refused commit: nothing is anyone else's to press.
  if (!row.running && !row.merging && !row.needsAttention && !row.waitingFor && row.latestReview?.status !== "running" && commitBeingFixed(row)) {
    return {
      needsYou: false, step: null, label: null, where: "none", alternatives: [], detail: [],
      happened: "The task's last commit was refused, and Meridian is sending what was said back to the task.", needed: NOTHING_NEEDED,
      after: "The task fixes it and commits again.",
    };
  }
  if (!recommendation || answer.step !== recommendation.action || !answer.needsYou || !active) return answer;
  // Automation has said it is on this very step (it saves what it is doing as it starts): the step is not
  // the person's to press. The card says what Meridian is doing, in the moment before the task's own
  // state shows it.
  const phase = row.automationStatus && AUTOMATION_TAKES[row.automationStatus.state]?.includes(recommendation.action)
    ? automationPhase(row.automationStatus) : null;
  if (phase) return { ...answer, needsYou: false, label: null, where: "none", happened: phase.doing, needed: NOTHING_NEEDED, after: phase.next };
  // Something is automatic and this step is not: the card says whose move it is, in the settings' own words.
  const line = automationLine({
    automation: row.automation, automationStatus: row.automationStatus, mergeWhenChecksPass: row.mergeWhenChecksPass,
    next: { action: recommendation.action, label: recommendation.label, blocked: Boolean(recommendation.blocked), unreviewed: !input.review },
  });
  if (line.tone === "manual") return { ...answer, needed: `${line.text}.` };
  // Automation would have merged it and a hold left the merge to the person.
  if (line.tone === "held" && answer.step === "ship_merge") {
    return { ...answer, happened: `${answer.happened} Meridian left the merge to you: ${line.reason ?? "a hold is on"}.` };
  }
  return answer;
}

/** The answer's three sentences as one line, for a tooltip. */
export function answerLine(answer: TaskAnswer): string {
  return [answer.needsYou ? answer.happened : answer.needed, answer.needsYou ? answer.needed : answer.happened, answer.after]
    .map((part) => part.trim()).filter(Boolean).join(" ");
}
