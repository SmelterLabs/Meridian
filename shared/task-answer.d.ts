import type { ProjectChatSessionSummary } from "./contracts/project-chat.js";
import type { TaskReviewSummary } from "./contracts/review.js";
import type { NextStepInput, ReviewNextAction, ReviewRecommendation, TaskAnswer, TaskRecommendationInput } from "./review-recommendation.js";
import type { TaskTurn } from "./task-turn.js";

/** The worst finding the latest review round left open. Colour follows this, and nothing else: that a
 *  person has to decide something is said by the wording and the buttons. */
export type ReviewSeverity = "blocker" | "warning" | "none";

/** A recommendation with the wording of the real button it points at. */
export interface ShownRecommendation extends ReviewRecommendation {
  /** The recommended button's own label, e.g. `Ship & Merge` or `Review updates`. */
  readonly label: string;
  /** The whole line, as shown and as the tooltip. */
  readonly text: string;
  /** The worst finding the reviewed round left open, when the action is about those findings. */
  readonly severity: ReviewSeverity;
}

export type ShownRecommendationInput = TaskRecommendationInput;

/** What the answer is worked out from: a task's row, or as much of it as the caller has. */
export type AnswerRow = Pick<ProjectChatSessionSummary, "id" | "running" | "pr"> & Partial<ProjectChatSessionSummary>;

/** What Details read about the open task, beyond what its row carries. Without it the answer is the row's own. */
export interface AnswerDetails {
  /** The rule's input as Details built it, and the recommendation it shows for it (`null`: it shows none).
   *  Left out while Details has not read the task, or holds the rule back: the row's own stand in. */
  readonly input?: ShownRecommendationInput | undefined;
  readonly recommendation?: ShownRecommendation | null | undefined;
  /** The commit the task's copy is on. */
  readonly headSha?: string | null | undefined;
  /** The label of the plan's own next button, when the plan is what stands in the way. */
  readonly planAction?: string | undefined;
}

export declare function reviewSeverity(summary: TaskReviewSummary | null | undefined): ReviewSeverity;
export declare const VIEW_CHECKS_LABEL: string;
export declare const WAIT_FOR_CHECKS_LABEL: string;
export declare function waitForBaseLabel(base: string | null | undefined): string;
export declare const SEND_AGAIN_LABEL: string;
export declare const USE_PROJECT_SETTING_LABEL: string;
export declare function recommendedButtonLabel(action: ReviewNextAction, input: ShownRecommendationInput, blocked?: boolean, resend?: boolean): string;
export declare function recommendForTask(input: ShownRecommendationInput): ShownRecommendation | null;
export declare function meridianStep(row: AnswerRow): TaskTurn | null;
export declare function stalledReason(row: AnswerRow): TaskTurn | null;
export declare function answerBlock(
  row: AnswerRow, recommendation: ShownRecommendation | null, details?: Pick<AnswerDetails, "planAction">,
): NextStepInput["block"];
export declare function taskAnswer(row: AnswerRow, details?: AnswerDetails): TaskAnswer;
export declare function answerLine(answer: TaskAnswer): string;
