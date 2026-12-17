import type { TaskReviewSummary } from "../../../../shared/contracts/review";

/* Where a task's latest review stands, worked out from the compact summary every task row carries. One
 * decision, read by the Details pane's review chip and by the sidebar row's status (`taskStatus` in
 * chatClient.ts), so the two can never disagree about approved, changes requested or out of date. It is
 * its own module, free of React and of chatClient, so both sides can import it. */

export type ReviewStatusKind =
  | "running"
  | "approved"
  | "advisory"
  | "issues"
  | "warnings"
  | "sent_back"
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

/** Blockers and warnings of a review summary. A summary from an older Bridge has one count only: it is
 *  read as the review's verdict says. */
export function reviewFindingCounts(
  summary: Pick<TaskReviewSummary, "verdict" | "findingCount" | "blockerCount" | "warningCount">,
): { blockerCount: number; warningCount: number } {
  const hasBreakdown = summary.blockerCount !== undefined || summary.warningCount !== undefined;
  return {
    blockerCount: hasBreakdown
      ? (summary.blockerCount ?? 0)
      : (summary.verdict === "changes_requested" ? summary.findingCount : 0),
    warningCount: hasBreakdown
      ? (summary.warningCount ?? 0)
      : (summary.verdict === "changes_requested" ? 0 : summary.findingCount),
  };
}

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
  if (summary.status === "running") {
    return round > 1
      ? { kind: "running", pillLabel: `Re-reviewing · Round ${round}`, shortLabel: `Re-reviewing · R${round}` }
      : { kind: "running", pillLabel: "Reviewing · Round 1", shortLabel: "Reviewing · R1" };
  }
  if (!opts.merged) {
    if (summary.sentBackAt && opts.taskRunning) {
      return { kind: "sent_back", pillLabel: "Sent back · working on fixes…", shortLabel: "Sent back" };
    }
    if (summary.sentBackAt && (summary.stale || (opts.hasUncommitted && opts.repliedAfterSendBack))) {
      return { kind: "fixes_ready", pillLabel: "Fixes ready", shortLabel: "Fixes ready" };
    }
    if (summary.stale) {
      return { kind: "stale", pillLabel: `New commits since Round ${round}`, shortLabel: "Review updates" };
    }
  }
  if (summary.status === "failed") {
    return { kind: "failed", pillLabel: "Review failed", shortLabel: "Failed" };
  }
  if (summary.status === "canceled") {
    return { kind: "canceled", pillLabel: "Review canceled", shortLabel: "Canceled" };
  }
  if (!opts.merged && summary.sentBackAt && (summary.verdict !== "approve" || summary.blockerCount)) {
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
    return { kind: "approved", pillLabel: `Approved · Round ${round}`, shortLabel: "Approved" };
  }
  if (summary.verdict === "changes_requested" && !warningCount) {
    return { kind: "issues", pillLabel: `Changes requested · Round ${round}`, shortLabel: "Changes requested" };
  }
  if (warningCount >= 1) {
    const label = countNoun(warningCount, "warning");
    return { kind: "warnings", pillLabel: `Reviewed · ${label}`, shortLabel: label, severity: "warning" };
  }
  if (!summary.verdict) return { kind: "comment", pillLabel: "No verdict · re-review", shortLabel: "No verdict" };
  return { kind: "comment", pillLabel: "Reviewed · Comment", shortLabel: "Comment" };
}
