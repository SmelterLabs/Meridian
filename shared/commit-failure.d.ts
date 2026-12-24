import type { TaskCommitFailure } from "./contracts/project-chat.js";

export const COMMIT_OUTPUT_MAX: number;
export const COMMIT_OUTPUT_MESSAGE_MAX: number;
export const NOTHING_COMMITTED: string;
export function clipCommitOutput(text: string, max?: number): string;
export const COMMIT_WAITING: string;
export const COMMIT_WAITING_SHORT: string;
export const COMMIT_HOLD_LABEL: string;
export const COMMIT_HOLD_HEADING: string;
export function isCommitHold(failure: Pick<TaskCommitFailure, "step"> | null | undefined): boolean;
export function nothingCommitted(failure: Pick<TaskCommitFailure, "step"> | null | undefined): string;
export function commitFailureSentence(failure: Pick<TaskCommitFailure, "step" | "files" | "checks">): string;
export function commitFailureOutput(failure: Pick<TaskCommitFailure, "reason" | "output">): string;
export function commitFailureMessage(failure: Pick<TaskCommitFailure, "step" | "files" | "reason" | "output" | "checks">): string;
export function commitChecksUndoMessage(failure: Pick<TaskCommitFailure, "reason" | "output">): string;
