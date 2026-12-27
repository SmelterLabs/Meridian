/**
 * Types for `review-transcript.js` (hand-written; keep every export here in step with the `.js` file).
 */
import type { ProjectChatMessage } from "./contracts/project-chat.js";
import type { TaskReviewRun, TaskReviewSnapshot } from "./contracts/review.js";

export declare function reviewTranscriptLead(messages: readonly { role?: string }[]): number;
export declare function reviewTranscriptKey(messages: readonly { id?: string; role?: string; status?: string; title?: string; text?: string }[], count: number): string;
export declare function reviewMessageCount(run: Pick<TaskReviewRun, "messages" | "messagesOmitted">): number;
export declare function lazyTranscriptRun(run: TaskReviewRun): TaskReviewRun;
export declare function lazyTranscriptSnapshot(snapshot: TaskReviewSnapshot): TaskReviewSnapshot;
export declare function keepLoadedTranscript(held: TaskReviewRun | null | undefined, next: TaskReviewRun): TaskReviewRun;
export declare function withLoadedTranscript(run: TaskReviewRun, messages: readonly ProjectChatMessage[]): TaskReviewRun;
