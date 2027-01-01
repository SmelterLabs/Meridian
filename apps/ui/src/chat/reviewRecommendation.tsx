import type { ProjectChatPullRequest } from "../../../../shared/contracts/project-chat";
import type { TaskReviewKind, TaskReviewLane } from "../../../../shared/contracts/review";
import type {
  RecommendationReviewState,
  ReviewNextAction,
  TaskRecommendationInput as SharedRecommendationInput,
} from "../../../../shared/review-recommendation.js";
import {
  recommendedButtonLabel, recommendForTask, SEND_AGAIN_LABEL, VIEW_CHECKS_LABEL, type ShownRecommendation,
} from "../../../../shared/task-answer.js";
import { reviewRoundName, type ReviewSeverity } from "./reviewStatus";

export { recommendedButtonLabel, recommendForTask, SEND_AGAIN_LABEL, VIEW_CHECKS_LABEL, type ShownRecommendation };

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

/** The choices of a decision (the round cap or a deadlock), as the answer card offers them. */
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

/** The page of a pull request that lists its checks. */
export function pullRequestChecksUrl(url: string): string {
  return `${url.replace(/\/+$/, "")}/checks`;
}

/** What a decision is about: the latest round first, then how each earlier round ended and what the task
 *  said of them. Drawn inside the answer card, between its words and its buttons. */
export function DecisionEvidence({ evidence, severity }: { evidence?: ReviewEvidence | undefined; severity: ReviewSeverity }) {
  const lead = evidence?.latestRound;
  return (
    <div className="task-review-deadlock" data-testid="review-deadlock-callout" data-severity={severity}>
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
    </div>
  );
}
