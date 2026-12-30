import { commitFailureSentence, isCommitHold, planCommitRefused, planCommitRefusedSentence, refusedPlanStepIndex } from "../../../../shared/commit-failure.js";
import type { TaskPlanRun, TaskPlanStep } from "../../../../shared/contracts/project-chat";
import { COMMIT_FIXING_LABEL, taskTurn } from "../../../../shared/task-turn.js";
import type { ChatSessionSummary } from "./chatClient";

/*
 * A refused commit, as the task's row, card, plan and Details show it. Two states: the task or automation is on
 * it, and nothing is needed from the person; or it is theirs, and Send to task is the one thing to press.
 */

export { COMMIT_FIXING_LABEL };

/** Whether a refused commit is being dealt with: the task is at work, or Meridian has the next step and is
 *  about to put it to work. */
export function commitBeingFixed(row: Partial<ChatSessionSummary>): boolean {
  if (!row.commitFailure || isCommitHold(row.commitFailure)) return false;
  return Boolean(row.running) || taskTurn({ id: "", ...row }).who === "meridian";
}

/** Whether this is the finished step whose commit was refused. */
export function isRefusedStep(step: Pick<TaskPlanStep, "status" | "commitRefused">): boolean {
  return step.status === "failed" && step.commitRefused === true;
}

export function planHasRefusedStep(plan: TaskPlanRun | undefined | null): boolean {
  return refusedPlanStepIndex(plan) !== -1;
}

/** What the row's tooltip says of the refusal: automation's question when it stopped over it, else what refused
 *  it and what that holds up. */
export function commitRefusedDetail(row: Pick<ChatSessionSummary, "plan" | "automationPaused"> & { commitFailure: NonNullable<ChatSessionSummary["commitFailure"]> }): string {
  if (row.automationPaused?.commitRefused) return row.automationPaused.reason;
  const plan = planCommitRefused(row.plan);
  return `${commitFailureSentence(row.commitFailure)}${plan ? ` ${planCommitRefusedSentence(plan)}` : ""}`;
}
