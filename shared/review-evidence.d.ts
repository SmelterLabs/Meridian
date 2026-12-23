/**
 * Types for `review-evidence.js` (hand-written; keep every export here in step with the `.js` file).
 */
import type { TaskReviewFinding, TaskReviewRun, TaskReviewSnapshot } from "./contracts/review.js";
import type { ReviewDecisionEvidence } from "./review-recommendation.js";

export type { ReviewDecisionEvidence } from "./review-recommendation.js";

export interface ActionableFindingsCount {
  readonly blockerCount: number;
  readonly warningCount: number;
  readonly nitCount: number;
  readonly actionableCount: number;
}

export interface ReviewDeadlockInfo {
  readonly round: number;
  readonly consecutiveRounds: number;
  readonly overlappingTitles: readonly string[];
  readonly reason: "repeating_blockers" | "repeated_rounds";
}

export interface ReviewNoNewCommitsInfo {
  /** The newest completed round. */
  readonly round: number;
  /** The earliest completed round in a row that reviewed the same work as the newest one. */
  readonly sinceRound: number;
}

export declare function countActionableFindings(findings: readonly TaskReviewFinding[]): ActionableFindingsCount;
export declare function actionableFindings(findings: readonly TaskReviewFinding[]): TaskReviewFinding[];
export declare function runRoundNumber(run: TaskReviewRun, history: readonly TaskReviewRun[], indexInHistory: number): number;
export declare function normalizeFindingTokens(text: string): Set<string>;
export declare function findingsOverlap(a: TaskReviewFinding, b: TaskReviewFinding): boolean;
export declare function reviewedSameWork(
  a: Pick<TaskReviewRun, "commitSha" | "diffHash">,
  b: Pick<TaskReviewRun, "commitSha" | "diffHash">,
): boolean;
export declare function previousCompletedRound(history: readonly TaskReviewRun[], index: number): TaskReviewRun | null;
export declare function detectNoNewCommits(history: readonly TaskReviewRun[]): ReviewNoNewCommitsInfo | null;
export declare function detectReviewDeadlock(history: readonly TaskReviewRun[]): ReviewDeadlockInfo | null;
export declare function excerpt(text: string | undefined, limit: number): string;
export declare function reviewDecisionEvidence(
  snapshot: Pick<TaskReviewSnapshot, "latest" | "history" | "stale">,
): { evidence: ReviewDecisionEvidence; finding?: TaskReviewFinding };
export declare function findingLocation(finding: TaskReviewFinding): string;
export declare function findingLines(findings: readonly TaskReviewFinding[], repeated?: readonly TaskReviewFinding[]): string[];
export declare function formatFindingsForTask(run: TaskReviewRun, previous?: TaskReviewRun | null): string;
export declare function summaryFromSnapshot(snapshot: TaskReviewSnapshot | null): import("./contracts/review.js").TaskReviewSummary | null;
