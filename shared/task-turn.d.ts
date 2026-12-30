import type { TaskAutomationStatus } from "./contracts/automation.js";
import type { ProjectChatPullRequest, ProjectChatSessionSummary } from "./contracts/project-chat.js";
import type { StopStanding, TaskRecommendationInput } from "./review-recommendation.js";

/** What the answer is worked out from: a task's row, or as much of it as the caller has. */
export type TurnRow = Pick<ProjectChatSessionSummary, "id"> & { running?: boolean | undefined } &
  Partial<Omit<ProjectChatSessionSummary, "id" | "running">>;

export interface TaskTurn {
  /** `person`: nothing will happen until they act. `null`: nothing is owed by anyone. */
  who: "agent" | "meridian" | "person" | null;
  /** What comes next (`meridian`), or why Meridian gave the task back (`person`, where it says). */
  says: string;
}

export declare function rowHeadSha(row: TurnRow): string | null;
export declare function rowWorkedSince(row: TurnRow): boolean;
export declare function rowStopStanding(row: TurnRow, headSha?: string | null): StopStanding | null;
export declare function rowRecommendationInput(row: TurnRow): Omit<TaskRecommendationInput, "pr"> & {
  readonly pr: ProjectChatPullRequest | null; readonly replied: boolean; readonly done: boolean;
};
export declare function reviewLineText(ahead: number | undefined): string;
/** `merges`: whether Meridian merges once the checks it waits for have passed (default true). */
export declare function automationPhase(status: TaskAutomationStatus | null | undefined, merges?: boolean): { doing: string; next: string } | null;
export declare function taskTurn(row: TurnRow, opts?: { unread?: boolean }): TaskTurn;
