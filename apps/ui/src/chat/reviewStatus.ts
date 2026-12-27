import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import { reviewComparedElsewhere, reviewFindingCounts } from "../../../../shared/review-recommendation.js";

/* Where a task's latest review stands, worked out from the compact summary every task row carries. One
 * decision, read by the Details pane's review chip and by the sidebar row's status (`taskStatus` in
 * chatClient.ts), so the two can never disagree about approved, changes requested or out of date. It is
 * its own module, free of React and of chatClient, so both sides can import it. */

/** What a run is called wherever rounds are named. A conflict check is not a round: it looked only at
 *  how a merge of the base was resolved, and it keeps the number of the round it follows. */
export function reviewRoundName(kind: TaskReviewSummary["kind"], round: number): string {
  return kind === "conflict_check" ? "Conflict check" : `Round ${round}`;
}

export type ReviewStatusKind =
  | "running"
  | "approved"
  | "advisory"
  | "issues"
  | "warnings"
  | "sent_back"
  /** Sent back, the task is at rest, and the findings are still open: not worked on, or no fix committed. */
  | "unworked"
  | "fixes_ready"
  | "comment"
  | "stale"
  | "failed"
  | "canceled";

export interface ReviewStatusBadge {
  readonly kind: ReviewStatusKind;
  readonly pillLabel: string;
  readonly shortLabel: string;
  /** Set while the latest round's findings are the open ones: the colour the badge takes. */
  readonly severity?: ReviewSeverity;
}

/** The worst finding the latest review round left open. Colour follows this, and nothing else: that a
 *  person has to decide something is said by the wording and the buttons. */
export type ReviewSeverity = "blocker" | "warning" | "none";

/** `1 blocker`, `2 warnings`. */
export function countNoun(count: number, noun: "blocker" | "warning"): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export { reviewComparedElsewhere, reviewFindingCounts };

export function reviewSeverity(summary: TaskReviewSummary | null | undefined): ReviewSeverity {
  if (!summary || summary.status !== "completed") return "none";
  const { blockerCount, warningCount } = reviewFindingCounts(summary);
  return blockerCount > 0 ? "blocker" : warningCount > 0 ? "warning" : "none";
}

/** A review of commits the task has since moved past is reported as `stale` or `fixes_ready` before its
 *  verdict is looked at, so a stale approval never reads as approved. */
export function describeReviewStatus(
  summary: TaskReviewSummary | null | undefined,
  opts: { taskRunning?: boolean; hasUncommitted?: boolean; repliedAfterSendBack?: boolean; merged?: boolean } = {},
): ReviewStatusBadge | null {
  if (!summary) return null;
  const round = summary.round && summary.round > 0 ? summary.round : 1;
  const roundName = reviewRoundName(summary.kind, round);
  if (summary.status === "running") {
    if (summary.kind === "conflict_check") {
      return { kind: "running", pillLabel: "Checking the conflict resolution", shortLabel: "Conflict check" };
    }
    return round > 1
      ? { kind: "running", pillLabel: `Re-reviewing · Round ${round}`, shortLabel: `Re-reviewing · R${round}` }
      : { kind: "running", pillLabel: "Reviewing · Round 1", shortLabel: "Reviewing · R1" };
  }
  if (!opts.merged) {
    if (summary.sentBackAt && opts.taskRunning) {
      return { kind: "sent_back", pillLabel: "Sent back · working on fixes…", shortLabel: "Sent back" };
    }
    if (summary.sentBackAt && ((summary.stale && !reviewComparedElsewhere(summary)) || (opts.hasUncommitted && opts.repliedAfterSendBack))) {
      return { kind: "fixes_ready", pillLabel: "Fixes ready", shortLabel: "Fixes ready" };
    }
    if (reviewComparedElsewhere(summary)) {
      return { kind: "stale", pillLabel: "The review no longer covers this task", shortLabel: "Review again" };
    }
    // The copy changed while the review ran: out of date whether or not a commit followed.
    if (summary.changedDuring) {
      return { kind: "stale", pillLabel: `Review out of date · ${roundName}`, shortLabel: "Re-review" };
    }
    if (summary.stale) {
      return {
        kind: "stale",
        pillLabel: `New commits since ${summary.kind === "conflict_check" ? "the conflict check" : roundName}`,
        shortLabel: "Review updates",
      };
    }
  }
  if (summary.status === "failed") {
    return { kind: "failed", pillLabel: "Review failed", shortLabel: "Failed" };
  }
  if (summary.status === "canceled") {
    return { kind: "canceled", pillLabel: "Review canceled", shortLabel: "Canceled" };
  }
  if (!opts.merged && summary.sentBackAt && (summary.verdict !== "approve" || summary.blockerCount)) {
    const standing = opts.taskRunning || (opts.repliedAfterSendBack ?? summary.repliedAfterSendBack) ? undefined : summary.sendBack?.state;
    if (standing === "stopped" || standing === "idle") {
      // Amber, and the blocker is still named: the findings are open and nobody is working on them.
      const blockers = reviewFindingCounts(summary).blockerCount;
      const open = blockers ? ` · ${countNoun(blockers, "blocker")} open` : "";
      return standing === "stopped"
        ? { kind: "unworked", pillLabel: `Findings not worked on${open}`, shortLabel: blockers ? `${countNoun(blockers, "blocker")} open` : "Not worked on" }
        : { kind: "unworked", pillLabel: `No fix committed${open}`, shortLabel: blockers ? `${countNoun(blockers, "blocker")} open` : "No fix committed" };
    }
    return { kind: "sent_back", pillLabel: "Sent back to task", shortLabel: "Sent back" };
  }

  const { blockerCount, warningCount } = reviewFindingCounts(summary);

  if (blockerCount >= 1) {
    const label = countNoun(blockerCount, "blocker");
    return {
      kind: "issues",
      pillLabel: `Reviewed · ${label}${warningCount ? ` · ${countNoun(warningCount, "warning")}` : ""}`,
      shortLabel: label,
      severity: "blocker",
    };
  }
  if (summary.verdict === "approve") {
    if (warningCount && !summary.sentBackAt) {
      const label = `Approved · ${countNoun(warningCount, "warning")}`;
      return { kind: "advisory", pillLabel: label, shortLabel: label, severity: "warning" };
    }
    return { kind: "approved", pillLabel: `Approved · ${roundName}`, shortLabel: "Approved" };
  }
  if (summary.verdict === "changes_requested" && !warningCount) {
    return { kind: "issues", pillLabel: `Changes requested · ${roundName}`, shortLabel: "Changes requested" };
  }
  if (warningCount >= 1) {
    const label = countNoun(warningCount, "warning");
    return { kind: "warnings", pillLabel: `Reviewed · ${label}`, shortLabel: label, severity: "warning" };
  }
  if (!summary.verdict) return { kind: "comment", pillLabel: "No verdict · re-review", shortLabel: "No verdict" };
  return { kind: "comment", pillLabel: "Reviewed · Comment", shortLabel: "Comment" };
}
