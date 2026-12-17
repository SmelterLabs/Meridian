import type { TaskCommitFailure } from "./contracts/project-chat.js";

export const COMMIT_OUTPUT_MAX: number;
export const COMMIT_OUTPUT_MESSAGE_MAX: number;
export const NOTHING_COMMITTED: string;
export function clipCommitOutput(text: string, max?: number): string;
export function commitFailureSentence(failure: Pick<TaskCommitFailure, "step" | "files">): string;
export function commitFailureOutput(failure: Pick<TaskCommitFailure, "reason" | "output">): string;
export function commitFailureMessage(failure: Pick<TaskCommitFailure, "step" | "files" | "reason" | "output">): string;
