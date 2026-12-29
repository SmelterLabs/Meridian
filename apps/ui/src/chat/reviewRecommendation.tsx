import type { ProjectChatPullRequest } from "../../../../shared/contracts/project-chat";
import type { TaskReviewKind, TaskReviewLane } from "../../../../shared/contracts/review";
import {
  recommendNextAction,
  recommendationStateForTask,
  SEND_FAILED_CHECKS_LABEL,
  reviewComparedElsewhere,
  type RecommendationReviewState,
  type ReviewNextAction,
  type ReviewRecommendation,
  type TaskRecommendationInput as SharedRecommendationInput,
} from "../../../../shared/review-recommendation.js";
import { RETURN_TO_BRANCH_LABEL } from "../../../../shared/task-branch.js";
import { reviewRoundName, reviewSeverity, type ReviewSeverity } from "./reviewStatus";

/** A recommendation with the wording of the real button it points at. */
export interface ShownRecommendation extends ReviewRecommendation {
  /** The recommended button's own label, e.g. `Ship & Merge` or `Review updates`. */
  readonly label: string;
  /** The whole line, as shown and as the tooltip. */
  readonly text: string;
  /** The worst finding the reviewed round left open, when the action is about those findings. */
  readonly severity: ReviewSeverity;
}

/** The latest round in one line: what it found, and its top finding. */
export interface ReviewRoundLead {
  readonly round: number;
  /** Set when the latest run is not an ordinary round, so it is named instead of numbered. */
  readonly kind?: TaskReviewKind;
  /** `1 new blocker`, `2 warnings still open`, or the verdict when nothing is listed. */
  readonly headline: string;
  readonly severity: ReviewSeverity;
  readonly location?: string;
  readonly title?: string;
}

/** Derived only from the latest full snapshot. Never copied from a list poll or a prior round. */
export interface ReviewEvidence {
  issue?: string;
  decision?: RecommendationReviewState["decision"];
  sameCommitRereview?: boolean;
  /** The latest round, on changed work, raises a finding the round before raised. */
  repeated?: boolean;
  coder?: string;
  priorOnly?: boolean;
  unanswered?: boolean;
  reviewer?: string;
  needsVerification?: boolean;
  /** Display only: the newest round first, then how each earlier round ended. */
  latestRound?: ReviewRoundLead;
  earlierRounds?: readonly string[];
}

/** Explicit choices shown on the Escalation Decision Card when automated review stops at the round cap or deadlock. */
export interface DecisionCardActions {
  readonly onTargetedFix?: (() => void) | undefined;
  readonly onSwitchModelAndFix?: (() => void) | undefined;
  readonly switchModelLabel?: string | undefined;
  readonly onShipAnyway?: (() => void) | undefined;
  readonly shipLabel?: string | undefined;
  readonly onStopAndRethink?: (() => void) | undefined;
  readonly disabled?: boolean | undefined;
  readonly busyAction?: "switch" | "ship" | null | undefined;
  readonly error?: string | null | undefined;
}

export interface TaskRecommendationInput extends Omit<SharedRecommendationInput, "evidence" | "lane" | "pr"> {
  readonly evidence?: ReviewEvidence | undefined;
  readonly lane?: TaskReviewLane | null | undefined;
  readonly pr?: (Pick<ProjectChatPullRequest, "state" | "conflicted" | "base" | "checks" | "checksSent" | "checksOnBase"> & { readonly number?: number | undefined }) | null | undefined;
}

/** Which right-rail section owns the button an action points at. */
export function recommendationSection(action: ReviewNextAction, offBranch = false): "pr" | "review" {
  // The Return to task branch button is in the Pull Request section.
  if (offBranch && action === "check_work") return "pr";
  return action === "ship_merge" || action === "resolve_conflicts" || action === "inspect_checks" || action === "send_failed_checks" || action === "wait_for_checks" ? "pr" : "review";
}

/** The link that shows a pull request's failed checks, where they ran. */
export const VIEW_CHECKS_LABEL = "View failed checks";

/** The page of a pull request that lists its checks. */
export function pullRequestChecksUrl(url: string): string {
  return `${url.replace(/\/+$/, "")}/checks`;
}

/** What is advised while a pull request's checks have not finished. It names no button: there is nothing to press. */
export const WAIT_FOR_CHECKS_LABEL = "Wait for the checks";

/** What is advised while a task waits for its base branch: "Wait for main". Nothing to press here either. */
export function waitForBaseLabel(base: string | null | undefined): string {
  return `Wait for ${(base ?? "").trim() || "the base branch"}`;
}

/** The send button of findings that were sent before, when the task stopped before it worked on them. */
export const SEND_AGAIN_LABEL = "Send findings again";

/** The label of the button an action points at, in the state the rail is showing. */
export function recommendedButtonLabel(
  action: ReviewNextAction,
  input: TaskRecommendationInput,
  blocked = false,
  resend = false,
): string {
  if (blocked) {
    if (action === "run_review" || action === "re_review") return "Add a reviewer model";
    if (action === "resolve_conflicts") return "Resolve conflicts in chat";
  }
  switch (action) {
    case "decide":
      return "Decide in chat";
    case "check_work":
      return input.offBranch ? RETURN_TO_BRANCH_LABEL : "Check task changes";
    case "run_review":
      return "Run Review";
    case "re_review": {
      const review = input.review;
      // Mirrors the Review banner's own button wording for the same states.
      if (review?.sentBackAt) {
        return review.stale || input.hasUncommitted ? "Review fixes" : "Review updates";
      }
      return !review?.stale || review.changedDuring ? "Re-review" : reviewComparedElsewhere(review) ? "Review again" : "Review updates";
    }
    case "send_findings":
      return resend ? SEND_AGAIN_LABEL : "Send findings to task";
    case "ship_merge":
      if (input.queued) return input.pr?.state === "open" ? "Queue merge PR" : "Queue ship & merge";
      return input.pr?.state === "open" ? "Merge PR" : "Ship & Merge";
    case "resolve_conflicts":
      return "Resolve conflicts";
    case "inspect_checks":
      return VIEW_CHECKS_LABEL;
    case "send_failed_checks":
      return SEND_FAILED_CHECKS_LABEL;
    case "wait_for_checks":
      return WAIT_FOR_CHECKS_LABEL;
  }
}

/** The one recommendation for a task's Pull Request and Review sections, or `null` when there is
 *  nothing to decide. Deterministic: the only model-written part is a reviewer's own suggestion
 *  that arrived with its finished review, and the shared rule decides whether that may stand. */
export function recommendForTask(input: TaskRecommendationInput): ShownRecommendation | null {
  const review = input.review ?? null;
  const recommendation = recommendNextAction(recommendationStateForTask(input));
  if (!recommendation) return null;
  const label = recommendation.waits === "base"
    ? waitForBaseLabel(input.pr?.checksOnBase?.base)
    : recommendedButtonLabel(recommendation.action, input, Boolean(recommendation.blocked), Boolean(recommendation.resend));
  const open = recommendation.action === "decide" || recommendation.action === "send_findings"
    ? reviewSeverity(review) : "none";
  // Findings that were sent and not worked on are amber: the blocker is said in words, and red is kept
  // for findings nobody has sent yet.
  const severity = recommendation.resend && open === "blocker" ? "warning" : open;
  return { ...recommendation, label, text: `Recommended: ${label}. ${recommendation.reason}`, severity };
}

/** One visible decision, including when the target section is collapsed. */
export function RecommendationLine({
  recommendation,
  className,
  evidence,
  decisionActions,
}: {
  evidence?: ReviewEvidence | undefined;
  recommendation: ShownRecommendation | null | undefined;
  className?: string | undefined;
  decisionActions?: DecisionCardActions | undefined;
}) {
  if (!recommendation) return null;
  const cls = className ? `project-chat-recommendation ${className}` : "project-chat-recommendation";
  const busy = Boolean(decisionActions?.busyAction);
  const actionsDisabled = Boolean(decisionActions?.disabled || busy);
  const lead = evidence?.latestRound;
  return (
    <div
      role="status"
      className={cls}
      data-testid="next-action-recommendation"
      data-action={recommendation.action}
      data-source={recommendation.source}
      data-blocked={recommendation.blocked ? "true" : undefined}
      data-severity={recommendation.severity}
      title={recommendation.text}
    >
      <span className="project-chat-recommendation-label">Recommended: {recommendation.label}.</span>
      {" "}
      <span className="project-chat-recommendation-reason">{recommendation.reason}</span>
      {recommendation.action === "decide" && (
        <div className="task-review-deadlock" data-testid="review-deadlock-callout" data-severity={recommendation.severity}>
          {/* Newest first: what the latest round found leads; earlier rounds and the reply to them follow, muted. */}
          {lead ? (
            <p className="task-review-deadlock-body" data-testid="review-round-lead">
              {lead.severity !== "none" && (
                <><span className="task-review-severity" data-severity={lead.severity}>{lead.severity}</span>{" "}</>
              )}
              <strong>{reviewRoundName(lead.kind, lead.round)} · {lead.headline}</strong>
              {(lead.location || lead.title) && ": "}
              {lead.location && <><span className="task-review-finding-loc">{lead.location}</span>{" "}</>}
              {lead.title}
            </p>
          ) : (
            <p className="task-review-deadlock-body" data-testid="review-round-lead"><strong>Reviewer</strong> · {evidence?.reviewer || "No specific finding is available."}</p>
          )}
          {evidence?.earlierRounds?.map((line) => (
            <p key={line} className="task-review-deadlock-body task-review-deadlock-earlier" data-testid="review-round-earlier">{line}</p>
          ))}
          {evidence?.coder ? (
            <p className="task-review-deadlock-body task-review-deadlock-earlier"><strong>{evidence.priorOnly ? "Coder on prior findings" : "Coder"}</strong> · {evidence.coder}</p>
          ) : (
            <p className="task-review-deadlock-body task-review-deadlock-earlier"><strong>Reply history</strong> · {evidence?.unanswered
              ? "No finished reply to the prior findings yet."
              : "Missing or ambiguous history for the prior findings."}</p>
          )}
          {decisionActions && (
            <div className="task-review-decision-actions" data-testid="review-decision-actions">
              <button
                type="button"
                className="task-review-decision-btn task-review-decision-btn-primary"
                data-testid="decision-targeted-fix"
                disabled={actionsDisabled || !decisionActions.onTargetedFix}
                onClick={() => decisionActions.onTargetedFix?.()}
              >
                One more targeted fix
              </button>
              <button
                type="button"
                className="task-review-decision-btn"
                data-testid="decision-switch-model-fix"
                disabled={actionsDisabled || !decisionActions.onSwitchModelAndFix}
                title={decisionActions.switchModelLabel ? `Switch task model to ${decisionActions.switchModelLabel} and draft fix` : "No alternate model available"}
                onClick={() => decisionActions.onSwitchModelAndFix?.()}
              >
                {decisionActions.busyAction === "switch" ? "Switching…" : "Switch model & fix"}
              </button>
              <button
                type="button"
                className="task-review-decision-btn task-review-decision-btn-danger"
                data-testid="decision-ship-anyway"
                disabled={actionsDisabled || !decisionActions.onShipAnyway}
                onClick={() => decisionActions.onShipAnyway?.()}
              >
                {decisionActions.busyAction === "ship" ? "Shipping…" : (decisionActions.shipLabel || "Ship anyway")}
              </button>
              <button
                type="button"
                className="task-review-decision-btn"
                data-testid="decision-stop-rethink"
                disabled={actionsDisabled || !decisionActions.onStopAndRethink}
                onClick={() => decisionActions.onStopAndRethink?.()}
              >
                Stop &amp; rethink
              </button>
            </div>
          )}
          {decisionActions?.error && (
            <p className="task-review-decision-error" role="alert">{decisionActions.error}</p>
          )}
        </div>
      )}
    </div>
  );
}
