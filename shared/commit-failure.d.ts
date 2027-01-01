import type { TaskCommitFailure, TaskPlanRun, TaskPlanStep } from "./contracts/project-chat.js";

export const COMMIT_OUTPUT_MAX: number;
export const COMMIT_OUTPUT_MESSAGE_MAX: number;
export const NOTHING_COMMITTED: string;
export function clipCommitOutput(text: string, max?: number): string;
export const COMMIT_WAITING: string;
export const COMMIT_WAITING_SHORT: string;
export const COMMIT_HOLD_LABEL: string;
export const ALLOW_COMMIT_LABEL: string;
export const COMMIT_HOLD_HEADING: string;
export const PLAN_STEP_COMMIT_WAITING: string;
export function waitingPlanStepIndex(plan: { readonly steps: readonly Pick<TaskPlanStep, "status" | "commitWaiting">[] } | null | undefined): number;
/** A plan's waiting step, as `planCommitWait` reads it. */
export interface PlanCommitWait {
  /** Its place in the plan, from 0, and from 1 for people. */
  index: number;
  number: number;
  total: number;
  title: string;
  /** The steps after the OK that are neither done nor skipped. */
  left: number;
  /** The person paused the plan: the OK marks the step done and Resume starts the next one. */
  paused: boolean;
  /** Another step failed, so the plan stops there after the OK. */
  stopped: boolean;
}
export function planCommitWait(plan: {
  readonly state: TaskPlanRun["state"];
  readonly steps: readonly Pick<TaskPlanStep, "title" | "status" | "commitWaiting">[];
} | null | undefined): PlanCommitWait | null;
export const PLAN_STEP_COMMIT_REFUSED: string;
export function refusedPlanStepIndex(plan: { readonly steps: readonly Pick<TaskPlanStep, "status" | "commitRefused">[] } | null | undefined): number;
export function planCommitRefused(plan: {
  readonly state: TaskPlanRun["state"];
  readonly steps: readonly Pick<TaskPlanStep, "title" | "status" | "commitRefused">[];
} | null | undefined): PlanCommitWait | null;
export function planCommitRefusedSentence(wait: PlanCommitWait): string;
export function planStepsLeft(wait: PlanCommitWait): string;
export function planCommitWaitSentence(wait: PlanCommitWait): string;
export function isCommitHold(failure: Pick<TaskCommitFailure, "step"> | null | undefined): boolean;
export function nothingCommitted(failure: Pick<TaskCommitFailure, "step"> | null | undefined): string;
export function commitRefuser(failure: Pick<TaskCommitFailure, "step">): string;
export function commitFaultSentence(failure: Pick<TaskCommitFailure, "step" | "fault">): string;
export function commitFailureSentence(failure: Pick<TaskCommitFailure, "step" | "files" | "checks" | "fault">): string;
export function commitFailureOutput(failure: Pick<TaskCommitFailure, "reason" | "output">): string;
export function commitFailureMessage(failure: Pick<TaskCommitFailure, "step" | "files" | "reason" | "output" | "checks" | "fault">): string;
export function isCommitFailureMessage(text: string): boolean;
export function commitChecksUndoMessage(failure: Pick<TaskCommitFailure, "reason" | "output">): string;
