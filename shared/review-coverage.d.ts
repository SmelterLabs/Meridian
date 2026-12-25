export const OLD_REVIEWER_BLAME: string;
export const REVIEW_RUNNING_NOTICE: string;
export function reviewChangedDuringSentence(by: "task" | "files", commitSha: string | null | undefined): string;
export function looseFilesSentence(files: readonly string[], commitSha: string | null | undefined): string;
export function taskWorkingReason(toolName: string | null | undefined): string;
