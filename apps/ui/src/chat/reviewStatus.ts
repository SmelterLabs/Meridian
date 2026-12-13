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

  const hasBreakdown = summary.blockerCount !== undefined || summary.warningCount !== undefined;
  const blockerCount = hasBreakdown
    ? (summary.blockerCount ?? 0)
    : (summary.verdict === "changes_requested" ? summary.findingCount : 0);
  const warningCount = hasBreakdown
    ? (summary.warningCount ?? 0)
    : (summary.verdict === "changes_requested" ? 0 : summary.findingCount);
  const actionableCount = blockerCount + warningCount;

  if (blockerCount >= 1) {
    const label = `${actionableCount} ${actionableCount === 1 ? "issue" : "issues"}`;
    return { kind: "issues", pillLabel: `Reviewed · ${label}`, shortLabel: label };
  }
  if (summary.verdict === "approve") {
    if (warningCount && !summary.sentBackAt) {
      const label = `Approved · ${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`;
      return { kind: "advisory", pillLabel: label, shortLabel: label };
    }
    return { kind: "approved", pillLabel: `Approved · Round ${round}`, shortLabel: "Approved" };
  }
  if (summary.verdict === "changes_requested" && !warningCount) {
    return { kind: "issues", pillLabel: `Changes requested · Round ${round}`, shortLabel: "Changes requested" };
  }
  if (warningCount >= 1) {
    const label = `${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`;
    return { kind: "warnings", pillLabel: `Reviewed · ${label}`, shortLabel: label };
  }
  if (!summary.verdict) return { kind: "comment", pillLabel: "No verdict · re-review", shortLabel: "No verdict" };
  return { kind: "comment", pillLabel: "Reviewed · Comment", shortLabel: "Comment" };
}
