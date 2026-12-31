import type { ProjectChatSessionSummary } from "./contracts/project-chat.js";

/** What the answer is worked out from: a draft's row, or as much of it as the caller has. */
export type DraftStartRow = Partial<Pick<
  ProjectChatSessionSummary, "title" | "draft" | "draftStart" | "draftDependency" | "automation" | "automationPaused"
>>;

export interface DraftStartAnswer {
  /** `meridian`: it starts by itself. `person`: nothing starts it but them. */
  who: "meridian" | "person";
  /** The few words a row has room for. */
  label: string;
  /** One whole sentence. */
  says: string;
}

export declare const DRAFT_EDIT_MS: number;
export declare const MAX_DRAFT_START_REASON: number;
export declare const DRAFT_START_FAILED: string;
export declare function titleHoldsDraft(title: string | undefined): boolean;
export declare function draftHold(draft: { title?: string | undefined; draftHold?: boolean | undefined }): { hold: boolean; holdBy: "choice" | "title" };
export declare function draftKeptBy(facts: { setting?: string | undefined; hold: boolean; paused: boolean }): "off" | "held" | "paused" | null;
export declare const DRAFT_READY_LABEL: string;
export declare function draftStart(row: DraftStartRow): DraftStartAnswer | null;
/** Whether "start by itself" or "wait for me" still decides anything for this draft. */
export declare function draftHasChoice(row: DraftStartRow): boolean;
/** The drafts filed to wait for a task, each with who starts it. */
export declare function draftsAfter(id: string, rows: readonly (DraftStartRow & { title: string })[]): { title: string; start: DraftStartAnswer }[];
