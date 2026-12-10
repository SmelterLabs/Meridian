import type { ProjectChatPullRequest } from "../../../../shared/contracts/project-chat";
import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import {
  recommendNextAction,
  type ReviewNextAction,
  type ReviewRecommendation,
} from "../../../../shared/review-recommendation.js";

/** A recommendation with the wording of the real button it points at. */
export interface ShownRecommendation extends ReviewRecommendation {
  /** The recommended button's own label, e.g. `Ship & Merge` or `Review updates`. */
  readonly label: string;
  /** The whole line, as shown and as the tooltip. */
  readonly text: string;
}

export interface TaskRecommendationInput {
  readonly commits: number;
  readonly taskRunning?: boolean | undefined;
  readonly merging?: boolean | undefined;
  readonly merged?: boolean | undefined;
  readonly pr?: Pick<ProjectChatPullRequest, "state" | "conflicted" | "base"> | null | undefined;
  readonly resolvingConflicts?: boolean | undefined;
  readonly baseBranch?: string | null | undefined;
  readonly behindCount?: number | undefined;
  readonly hasUncommitted?: boolean | undefined;
  readonly repliedAfterSendBack?: boolean | undefined;
  readonly review?: TaskReviewSummary | null | undefined;
}

/** The label of the button an action points at, in the state the rail is showing. */
export function recommendedButtonLabel(action: ReviewNextAction, input: TaskRecommendationInput): string {
  switch (action) {
    case "run_review":
      return "Run Review";
    case "re_review": {
      const review = input.review;
      // Mirrors the Review banner's own button wording for the same states.
      if (review?.sentBackAt) {
        return review.stale || input.hasUncommitted ? "Review fixes" : "Review updates";
      }
      return review?.stale ? "Review updates" : "Re-review";
    }
    case "send_findings":
      return "Send findings to task";
    case "ship_merge":
      return input.pr?.state === "open" ? "Merge PR" : "Ship & Merge";
    case "resolve_conflicts":
      return "Resolve conflicts";
  }
}

/** The one recommendation for a task's Pull Request and Review sections, or `null` when there is
 *  nothing to decide. Deterministic: the only model-written part is a reviewer's own suggestion
 *  that arrived with its finished review, and the shared rule decides whether that may stand. */
export function recommendForTask(input: TaskRecommendationInput): ShownRecommendation | null {
  const review = input.review ?? null;
  const hasBreakdown = review?.blockerCount !== undefined || review?.warningCount !== undefined;
  const recommendation = recommendNextAction({
    commits: input.commits,
    merged: Boolean(input.merged),
    taskRunning: Boolean(input.taskRunning),
    merging: Boolean(input.merging),
    resolvingConflicts: Boolean(input.resolvingConflicts),
    pr: input.pr ? { state: input.pr.state, conflicted: Boolean(input.pr.conflicted) } : null,
    baseBranch: input.baseBranch ?? input.pr?.base ?? null,
    behindCount: input.behindCount,
    hasUncommitted: Boolean(input.hasUncommitted),
    repliedAfterSendBack: Boolean(input.repliedAfterSendBack),
    review: review
      ? {
        status: review.status,
        verdict: review.verdict,
        // A summary from an older Bridge has one count only: read it as the review's verdict says.
        blockerCount: hasBreakdown
          ? (review.blockerCount ?? 0)
          : (review.verdict === "changes_requested" ? review.findingCount : 0),
        warningCount: hasBreakdown
          ? (review.warningCount ?? 0)
          : (review.verdict === "changes_requested" ? 0 : review.findingCount),
        nitCount: review.nitCount ?? 0,
        stale: review.stale,
        sentBack: Boolean(review.sentBackAt),
        repeatedFindings: Boolean(review.repeatedFindings),
        recommendation: review.recommendation ?? null,
      }
      : null,
  });
  if (!recommendation) return null;
  const label = recommendedButtonLabel(recommendation.action, input);
  return { ...recommendation, label, text: `Recommended: ${label}. ${recommendation.reason}` };
}

/** The single advice line above a group of decision buttons. One line; the tooltip carries the
 *  whole sentence when a narrow rail cuts it short. */
export function RecommendationLine({ recommendation }: { recommendation: ShownRecommendation | null | undefined }) {
  if (!recommendation) return null;
  return (
    <p
      className="project-chat-recommendation"
      data-testid="next-action-recommendation"
      data-action={recommendation.action}
      data-source={recommendation.source}
      title={recommendation.text}
    >
      <span className="project-chat-recommendation-label">Recommended: {recommendation.label}.</span>
      {" "}
      <span className="project-chat-recommendation-reason">{recommendation.reason}</span>
    </p>
  );
}
