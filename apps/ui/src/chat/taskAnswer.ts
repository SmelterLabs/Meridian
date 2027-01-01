import type { TaskAnswer } from "../../../../shared/review-recommendation.js";
import { answerBlock, answerLine, meridianStep, stalledReason, taskAnswer, type AnswerRow } from "../../../../shared/task-answer.js";
import { rowStopStanding } from "../../../../shared/task-turn.js";
import { automationActive } from "../automation/automationText";
import type { ChatSessionSummary } from "./chatClient";

/* The one answer for a task is shared code (`shared/task-answer.js`), because a notification sent by the Bridge
 * says what the card says. Only what belongs to an open page is here. */

export type { TaskAnswer };
export { answerBlock, answerLine, meridianStep, rowStopStanding, stalledReason, taskAnswer };

/**
 * The row with a review the page heard of before the list did. When the review that just ended was seen
 * running, Meridian has not said yet what it does about it: a task it handles is still being looked at, so its
 * row does not become the person's for the moment until the next list read.
 */
export function withLiveReview<T extends AnswerRow>(row: T, review: ChatSessionSummary["latestReview"]): T {
  const ended = row.latestReview?.status === "running" && review && review.status !== "running";
  return { ...row, latestReview: review, ...(ended && automationActive(row) ? { automationStatus: { state: "looking" as const } } : {}) };
}
