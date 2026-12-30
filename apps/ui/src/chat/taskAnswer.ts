import { anyAutomationOn } from "../../../../shared/automation-settings.js";
import { ALLOW_COMMIT_LABEL, commitFailureSentence, isCommitHold, planCommitRefused, planCommitWait } from "../../../../shared/commit-failure.js";
import { explainMergeRefusal } from "../../../../shared/merge-refusal.js";
import type { TaskAutomationStatus } from "../../../../shared/contracts/automation";
import {
  answerNextStep, NOTHING_NEEDED, recommendationStateForTask, stopStanding,
  type NextStepInput, type StopStanding, type TaskAnswer,
} from "../../../../shared/review-recommendation.js";
import { automationLine, readResolvedAutomation } from "../automation/automationText";
import { isTaskDone, type ChatSessionSummary } from "./chatClient";
import { commitBeingFixed } from "./commitRefusal";
import { recommendForTask, type ShownRecommendation, type TaskRecommendationInput } from "./reviewRecommendation";

export type { TaskAnswer };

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

/** The commit a task is on as far as its row knows: the pull request's head as GitHub last gave it, or the
 *  head its latest review was read against. */
export function rowHeadSha(row: Row): string | null {
  const open = row.pr?.state === "open" ? row.pr : null;
  return open?.checks?.headSha || row.latestReview?.headSha || null;
}

/** Whether the task finished a turn after its automation was paused: what makes a stop with no saved cause
 *  a thing of the past. */
function workedSince(row: Row): boolean {
  const paused = Date.parse(row.automationPaused?.at ?? "");
  const turned = Date.parse(row.lastTurnAt ?? "");
  return !row.running && Number.isFinite(paused) && Number.isFinite(turned) && turned > paused;
}

/** How the task's pause stands against the task as it is now (`stopStanding`), from its row. */
export function rowStopStanding(row: Row, headSha: string | null = rowHeadSha(row)): StopStanding | null {
  return stopStanding(row.automationPaused, { headSha, pr: row.pr?.state === "open" ? row.pr : null, workedSince: workedSince(row) });
}

/** Whether the task has received an assistant reply in its conversation. */
function hasAssistantReply(row: Row): boolean {
  return typeof row.lastAssistantMessageId === "string" && row.lastAssistantMessageId.trim().length > 0;
}

/** The rule's input as a task's row alone gives it: the same reduced input its status is worked out from. */
export function rowRecommendationInput(row: Row): TaskRecommendationInput {
  const open = row.pr?.state === "open" ? row.pr : null;
  return {
    commits: row.commits ?? 0, pr: open, review: row.latestReview, lane: row.reviewLaneOverride ?? row.suggestedLane,
    workUnknown: Boolean(row.workUnknown), hasUncommitted: row.hasUncommitted, hasLocalConflicts: row.hasLocalConflicts,
    offBranch: Boolean(row.offBranch), taskRunning: row.running, merging: Boolean(row.merging),
    repliedAfterSendBack: row.latestReview?.repliedAfterSendBack, mergeWaiting: Boolean(row.mergeWhenChecksPass),
    replied: hasAssistantReply(row), done: isTaskDone({ landed: Boolean(row.landed), done: row.done }),
  };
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

/** What automation is doing when it has said so, for the steps it then takes itself. */
const AUTOMATION_DOING: Partial<Record<TaskAutomationStatus["state"], { steps: readonly string[]; happened: string; after: string }>> = {
  reviewing: { steps: ["run_review", "re_review"], happened: "Meridian is starting a review of this task.", after: "What the review finds is shown here when it finishes." },
  sending: { steps: ["send_findings"], happened: "Meridian is sending the review's findings back to the task.", after: "The task works on them, and its fix is reviewed." },
  resolving: { steps: ["resolve_conflicts"], happened: "Meridian is asking the task to settle the clash with newer work.", after: "How it settled it is checked before anything merges." },
  opening_pr: { steps: ["ship_merge"], happened: "Meridian is opening the pull request.", after: "It merges once the checks pass." },
  waiting_checks: { steps: ["ship_merge"], happened: "Waiting for this pull request's checks.", after: "When they pass, Meridian merges it." },
  merging: { steps: ["ship_merge"], happened: "Meridian is merging this task.", after: "The task is finished when the merge is through." },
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
      replied: input.replied ?? hasAssistantReply(row),
      done: input.done ?? isTaskDone({ landed: Boolean(row.landed), done: row.done }),
      review: input.review ?? null,
    }),
    recommendation,
    label: recommendation?.label ?? null,
    pause: row.automationPaused ?? null,
    headSha,
    pr: open,
    workedSince: workedSince(row),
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
  const doing = row.automationStatus ? AUTOMATION_DOING[row.automationStatus.state] : undefined;
  if (doing?.steps.includes(recommendation.action)) {
    return { ...answer, needsYou: false, label: null, where: "none", happened: doing.happened, needed: NOTHING_NEEDED, after: doing.after };
  }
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
