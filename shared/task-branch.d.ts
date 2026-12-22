import type { TaskOutsideMerge } from "./contracts/project-chat.js";

export const OFF_BRANCH_LABEL: string;
export const RETURN_TO_BRANCH_LABEL: string;
export const OFF_BRANCH_FIX: string;
export function copyPlace(on: string | null | undefined): string;
export function offBranchSentence(branch: string, on: string | null | undefined): string;
export function outsideMergeSentence(gap: Pick<TaskOutsideMerge, "number" | "missingCount">): string;
export function blockedStepLabel(reason: string | null | undefined, max?: number): string;
