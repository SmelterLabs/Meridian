import type { ProjectChatPullRequest, ProjectChatSessionSummary } from "./contracts/project-chat.js";
import type { StopStanding, TaskRecommendationInput } from "./review-recommendation.js";

/** What the answer is worked out from: a task's row, or as much of it as the caller has. */
export type TurnRow = Pick<ProjectChatSessionSummary, "id"> & { running?: boolean | undefined } &
  Partial<Omit<ProjectChatSessionSummary, "id" | "running">>;

export interface TaskTurn {
  /** `person`: nothing will happen until they act. `null`: nothing is owed by anyone. */
  who: "agent" | "meridian" | "person" | null;
  /** The whole path in one line, "Built. In line for review. Then checks, then merge." (`meridian`), or why
   *  Meridian gave the task back (`person`, where it says). */
  says: string;
  /** The same in the few words a row has room for: "Next: review". Empty where `says` is. */
  label: string;
}

export declare function rowHeadSha(row: TurnRow): string | null;
export declare function rowHasReply(row: Pick<TurnRow, "lastAssistantMessageId" | "messageCount" | "updatedAt">): boolean;
export declare function rowWorkedSince(row: TurnRow): boolean;
export declare function rowStopStanding(row: TurnRow, headSha?: string | null): StopStanding | null;
/** Whether a merge the person asked for still waits for checks: not once it stopped because none ran. */
export declare function mergeAwaitsChecks(row: TurnRow, headSha?: string | null): boolean;
export declare function rowRecommendationInput(row: TurnRow): Omit<TaskRecommendationInput, "pr"> & {
  readonly pr: ProjectChatPullRequest | null; readonly replied: boolean; readonly done: boolean;
};
export declare const COMMIT_FIXING_LABEL: "Fixing the commit";
export declare function taskTurn(row: TurnRow, opts?: { unread?: boolean }): TaskTurn;
