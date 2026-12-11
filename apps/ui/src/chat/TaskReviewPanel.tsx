import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectChatMessage, ProjectChatModel } from "../../../../shared/contracts/project-chat";
import type {
  TaskReviewBrowserMode,
  TaskReviewEffort,
  TaskReviewFinding,
  TaskReviewRun,
  TaskReviewSnapshot,
  TaskReviewStreamEvent,
  TaskReviewSummary,
  TaskReviewVerdict,
} from "../../../../shared/contracts/review";
import { formatProviderModelLabel } from "../mc/modelDisplayName";
import { flattenFleetModels } from "../settings/ReviewSettings";
import { requestBridge } from "../transport/http";
import { LiveStream, bridgeRefusal } from "../transport/liveStream";
import { getModelFleet } from "../transport/modelFleet";
import {
  DEFAULT_UI_VERIFY_MODE,
  cancelTaskReview,
  getReviewSettings,
  getTaskReview,
  markTaskReviewSentBack,
  postTaskReviewToPr,
  replyTaskReview,
  resolveUiVerifyMode,
  startTaskReview,
  taskReviewStreamUrl,
} from "../transport/review";
import { isTaskMerged, type ChatSessionSummary } from "./chatClient";
import { providerName } from "./ChatModelPicker";
import {
  prefersReducedMotion,
  shortModel,
  subscribeReducedMotion,
  type ShownImage,
} from "./chatShared";
import { RecommendationLine, type ShownRecommendation } from "./reviewRecommendation";
import {
  ImageLightbox,
  MessageRow,
  ToolGroupRow,
  groupTranscript,
} from "./TranscriptView";
import "./taskReviewPanel.css";

/* ------------------------------------------------------------------ */
/*  Pure helpers (exported for unit tests and TaskDetailsDrawer)       */
/* ------------------------------------------------------------------ */

export type ReviewStatusKind =
  | "running"
  | "approved"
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

export interface ActionableFindingsCount {
  readonly blockerCount: number;
  readonly warningCount: number;
  readonly nitCount: number;
  readonly actionableCount: number;
}

export function countActionableFindings(findings: readonly TaskReviewFinding[]): ActionableFindingsCount {
  let blockerCount = 0;
  let warningCount = 0;
  let nitCount = 0;
  for (const finding of findings) {
    if (finding.severity === "blocker") blockerCount += 1;
    else if (finding.severity === "warning") warningCount += 1;
    else nitCount += 1;
  }
  return {
    blockerCount,
    warningCount,
    nitCount,
    actionableCount: blockerCount + warningCount,
  };
}

export interface FindingsPillBadge {
  readonly tone: "danger" | "warn";
  readonly count: number;
  readonly blockerCount: number;
  readonly warningCount: number;
  readonly label: string;
}

/**
 * Computes the findings pill strictly from actionable severities (`blocker` and `warning`).
 * `nit` findings are never counted; a review with only nits returns `null` (no findings pill).
 * Highest actionable severity determines the color: `danger` (red) for >= 1 blocker,
 * `warn` (amber/yellow) for 0 blockers and >= 1 warning.
 */
export function describeFindingsPill(findings: readonly TaskReviewFinding[]): FindingsPillBadge | null {
  const { blockerCount, warningCount, actionableCount } = countActionableFindings(findings);
  if (actionableCount === 0) return null;
  if (blockerCount >= 1) {
    return {
      tone: "danger",
      count: actionableCount,
      blockerCount,
      warningCount,
      label: `${actionableCount} ${actionableCount === 1 ? "issue" : "issues"}`,
    };
  }
  return {
    tone: "warn",
    count: warningCount,
    blockerCount: 0,
    warningCount,
    label: `${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`,
  };
}

export function runRoundNumber(
  run: TaskReviewRun,
  history: readonly TaskReviewRun[],
  indexInHistory: number,
): number {
  if (run.round && run.round > 0) return run.round;
  return Math.max(1, history.length - indexInHistory);
}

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
  if (!opts.merged && summary.sentBackAt) {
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
    return { kind: "approved", pillLabel: `Approved · Round ${round}`, shortLabel: "Approved" };
  }
  if (warningCount >= 1) {
    const label = `${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`;
    return { kind: "warnings", pillLabel: `Reviewed · ${label}`, shortLabel: label };
  }
  return { kind: "comment", pillLabel: "Reviewed · Comment", shortLabel: "Comment" };
}

export function summaryFromSnapshot(snapshot: TaskReviewSnapshot | null): TaskReviewSummary | null {
  const latest = snapshot?.latest;
  if (!latest) return null;
  const counts = countActionableFindings(latest.findings);
  const repeatedFindings = detectReviewDeadlock(snapshot.history) !== null;
  return {
    id: latest.id,
    commitSha: latest.commitSha,
    model: latest.model,
    status: latest.status,
    verdict: latest.verdict,
    findingCount: counts.actionableCount,
    blockerCount: counts.blockerCount,
    warningCount: counts.warningCount,
    nitCount: counts.nitCount,
    ...(latest.status === "completed" && latest.recommendation ? { recommendation: latest.recommendation } : {}),
    ...(repeatedFindings ? { repeatedFindings: true } : {}),
    round: runRoundNumber(latest, snapshot.history, 0),
    stale: Boolean(snapshot.stale),
    ...(snapshot.syncedWithBase ? { syncedWithBase: true } : {}),
    finishedAt: latest.finishedAt,
    ...(latest.sentBackAt ? { sentBackAt: latest.sentBackAt } : {}),
    ...(latest.sentBackCommit ? { sentBackCommit: latest.sentBackCommit } : {}),
  };
}

export type ReviewLifecycleStage =
  | "running"
  | "sent_back"
  | "fixes_ready"
  | "replied_no_commits"
  | "ready_to_rereview"
  | "approved"
  | "changes_requested"
  | "comment"
  | "failed"
  | "canceled";

export interface ReviewLifecycleState {
  readonly stage: ReviewLifecycleStage;
  readonly tone: "accent" | "ok" | "warn" | "danger" | "muted";
  readonly round: number;
  readonly title: string;
  readonly detail: string;
  readonly commitSha: string;
  readonly nextCommitSha?: string | null;
  readonly showRerun: boolean;
  readonly rerunLabel: string;
  readonly showSendBack: boolean;
  readonly superseded: boolean;
}

export interface ReviewLifecycleContext {
  readonly taskRunning: boolean;
  readonly hasUncommitted?: boolean;
  readonly repliedAfterSendBack?: boolean;
  readonly merged?: boolean;
}

export function describeReviewLifecycle(
  snapshot: TaskReviewSnapshot | null,
  ctxOrRunning: boolean | ReviewLifecycleContext,
): ReviewLifecycleState | null {
  const ctx: ReviewLifecycleContext = typeof ctxOrRunning === "boolean"
    ? { taskRunning: ctxOrRunning }
    : ctxOrRunning;
  const history = snapshot?.history ?? [];
  const latest = snapshot?.latest ?? history[0] ?? null;
  if (!latest) return null;
  const round = runRoundNumber(latest, history, 0);
  const shortCommit = latest.commitSha.slice(0, 7);
  const shortHead = snapshot?.headSha ? snapshot.headSha.slice(0, 7) : null;
  const counts = countActionableFindings(latest.findings);

  if (latest.status === "running") {
    return {
      stage: "running",
      tone: "accent",
      round,
      title: round > 1 ? `Re-reviewing · Round ${round}` : "Reviewing · Round 1",
      detail: `Reviewing commit ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: false,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  // Post-send-back outcomes: (a) working, (b) fixes ready (new commit, or uncommitted changes after a finished task turn), (c) replied with no changes, (d) waiting
  if (!ctx.merged && latest.sentBackAt) {
    if (ctx.taskRunning) {
      return {
        stage: "sent_back",
        tone: "accent",
        round,
        title: "Sent back to task — working on fixes…",
        detail: `Round ${round} findings sent back (${(latest.sentBackCommit ?? latest.commitSha).slice(0, 7)})`,
        commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
        showRerun: false,
        rerunLabel: "Re-review",
        showSendBack: false,
        superseded: false,
      };
    }

    if ((snapshot?.stale && shortHead) || (ctx.hasUncommitted && ctx.repliedAfterSendBack)) {
      return {
        stage: "fixes_ready",
        tone: "warn",
        round,
        title: "Fixes ready",
        detail: snapshot?.stale && shortHead
          ? `Task committed fixes since Round ${round} (${shortCommit} → ${shortHead})`
          : `Task updated files since Round ${round} (uncommitted changes in copy)`,
        commitSha: shortCommit,
        nextCommitSha: snapshot?.stale ? shortHead : null,
        showRerun: true,
        rerunLabel: "Review fixes",
        showSendBack: false,
        superseded: true,
      };
    }

    if (ctx.repliedAfterSendBack) {
      return {
        stage: "replied_no_commits",
        tone: "accent",
        round,
        title: "Task replied (no new commits)",
        detail: "Check the task reply — re-review or merge if satisfied",
        commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
        showRerun: true,
        rerunLabel: "Review updates",
        showSendBack: false,
        superseded: false,
      };
    }

    return {
      stage: "sent_back",
      tone: "accent",
      round,
      title: "Sent back to task",
      detail: "Sent back to task — no new commits yet",
      commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
      showRerun: false,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  if (!ctx.merged && snapshot?.stale && shortHead) {
    return {
      stage: "ready_to_rereview",
      tone: "warn",
      round,
      title: `New commits since Round ${round}`,
      detail: `${shortCommit} → ${shortHead}`,
      commitSha: shortCommit,
      nextCommitSha: shortHead,
      showRerun: true,
      rerunLabel: "Review updates",
      showSendBack: false,
      superseded: true,
    };
  }

  if (latest.status === "failed") {
    return {
      stage: "failed",
      tone: "danger",
      round,
      title: `Review failed · Round ${round}`,
      detail: latest.error || `Commit ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: !ctx.merged,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  if (latest.status === "canceled") {
    return {
      stage: "canceled",
      tone: "muted",
      round,
      title: `Review canceled · Round ${round}`,
      detail: `Commit ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: !ctx.merged,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  if (latest.verdict === "approve" && counts.actionableCount === 0) {
    return {
      stage: "approved",
      tone: "ok",
      round,
      title: `Approved · Round ${round}`,
      detail: snapshot?.syncedWithBase && shortHead
        ? `Diff unchanged · HEAD ${shortHead}`
        : `up to date with ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: false,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  if (latest.verdict === "changes_requested" || counts.actionableCount > 0) {
    const tone = counts.blockerCount > 0 ? "danger" : counts.warningCount > 0 ? "warn" : "accent";
    const summaryParts: string[] = [];
    if (counts.blockerCount > 0) {
      summaryParts.push(`${counts.blockerCount} ${counts.blockerCount === 1 ? "blocker" : "blockers"}`);
    }
    if (counts.warningCount > 0) {
      summaryParts.push(`${counts.warningCount} ${counts.warningCount === 1 ? "warning" : "warnings"}`);
    }
    return {
      stage: "changes_requested",
      tone,
      round,
      title: counts.blockerCount > 0 || latest.verdict === "changes_requested"
        ? `Changes requested · Round ${round}`
        : `Warnings · Round ${round}`,
      detail: summaryParts.length > 0
        ? `${summaryParts.join(", ")} on ${shortCommit}`
        : `Review notes on ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: false,
      rerunLabel: "Re-review",
      showSendBack: !ctx.merged,
      superseded: false,
    };
  }

  return {
    stage: "comment",
    tone: "accent",
    round,
    title: `Comment · Round ${round}`,
    detail: snapshot?.syncedWithBase && shortHead
      ? `Diff unchanged · HEAD ${shortHead}`
      : `up to date with ${shortCommit}`,
    commitSha: shortCommit,
    showRerun: false,
    rerunLabel: "Re-review",
    showSendBack: false,
    superseded: false,
  };
}

export function buildRoundTrail(history: readonly TaskReviewRun[]): string[] {
  if (history.length === 0) return [];
  const latest = history[0]!;
  const latestRound = runRoundNumber(latest, history, 0);
  if (history.length === 1 && latestRound <= 1 && !latest.sentBackAt) return [];
  const steps: string[] = [];
  for (let origIdx = history.length - 1; origIdx >= 0; origIdx--) {
    const run = history[origIdx]!;
    const roundNumber = runRoundNumber(run, history, origIdx);
    const statusText = run.status === "running"
      ? (roundNumber > 1 ? "Re-reviewing" : "Reviewing")
      : run.status === "completed"
        ? verdictLabel(run.verdict)
        : run.status === "failed"
          ? "Failed"
          : "Canceled";
    steps.push(`R${roundNumber} ${statusText}`);
    if (run.sentBackAt) {
      steps.push("Sent back");
    }
  }
  return steps;
}

export function verdictLabel(verdict: TaskReviewVerdict | null): string {
  switch (verdict) {
    case "approve": return "Approved";
    case "changes_requested": return "Changes requested";
    case "comment": return "Comment";
    default: return "Completed";
  }
}

export function formatModelDisplay(modelId: string, modelLabelMap: ReadonlyMap<string, string>): string {
  return formatProviderModelLabel(modelId, { preferredLabel: modelLabelMap.get(modelId) });
}

export function actionableFindings(findings: readonly TaskReviewFinding[]): TaskReviewFinding[] {
  return findings.filter((finding) => finding.severity === "blocker" || finding.severity === "warning");
}

export const REVIEW_SEND_BACK_PREFIX = "Please address the findings from the automated PR review";

export interface ReviewDeadlockInfo {
  readonly round: number;
  readonly consecutiveRounds: number;
  readonly overlappingTitles: readonly string[];
  readonly reason: "repeating_blockers" | "repeated_rounds";
}

const DEADLOCK_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "still",
  "should", "must", "need", "needs", "does", "not", "are", "was", "were", "has",
  "have", "had", "can", "could", "would", "will", "but", "all", "any",
  "one", "two", "use", "used", "using", "file", "code", "line", "test", "tests",
]);

function normalizeFindingTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((word) => word.length >= 3 && !DEADLOCK_STOP_WORDS.has(word)),
  );
}

function normalizeFindingFile(file?: string): string {
  return file ? file.replace(/\\/g, "/").trim().toLowerCase() : "";
}

function findingsOverlap(a: TaskReviewFinding, b: TaskReviewFinding): boolean {
  const titleA = a.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const titleB = b.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (titleA && titleA === titleB) return true;

  const tokensA = normalizeFindingTokens(`${a.title} ${a.detail.slice(0, 200)}`);
  const tokensB = normalizeFindingTokens(`${b.title} ${b.detail.slice(0, 200)}`);
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) shared += 1;
  }

  const fileA = normalizeFindingFile(a.file);
  const fileB = normalizeFindingFile(b.file);
  if (fileA && fileA === fileB) {
    if (shared >= 2) return true;
    if (a.line && b.line && Math.abs(a.line - b.line) <= 10) return true;
  }

  const titleTokensA = normalizeFindingTokens(a.title);
  const titleTokensB = normalizeFindingTokens(b.title);
  let titleShared = 0;
  for (const token of titleTokensA) {
    if (titleTokensB.has(token)) titleShared += 1;
  }
  const unionSize = titleTokensA.size + titleTokensB.size - titleShared;
  return titleShared >= 2 && unionSize > 0 && titleShared / unionSize >= 0.4;
}

/** True when two review rounds looked at the same work: the same commit, or the same feature diff (a head
 *  that moved only by merging the base in). */
export function reviewedSameWork(
  a: Pick<TaskReviewRun, "commitSha" | "diffHash">,
  b: Pick<TaskReviewRun, "commitSha" | "diffHash">,
): boolean {
  return a.commitSha === b.commitSha || Boolean(a.diffHash && a.diffHash === b.diffHash);
}

export interface ReviewNoNewCommitsInfo {
  /** The newest completed round. */
  readonly round: number;
  /** The earliest completed round in a row that reviewed the same work as the newest one. */
  readonly sinceRound: number;
}

/**
 * The newest review is a completed one that looked at work an earlier completed round had already
 * reviewed: nothing was committed in between (the task's turn failed, or it has not acted on the findings
 * yet). Its findings repeat the earlier round's because the code is the same, which is not a deadlock.
 */
export function detectNoNewCommits(history: readonly TaskReviewRun[]): ReviewNoNewCommitsInfo | null {
  const latest = history[0];
  if (!latest || latest.status !== "completed") return null;
  let since: TaskReviewRun | null = null;
  for (let index = 1; index < history.length; index++) {
    const run = history[index]!;
    if (run.status !== "completed") continue;
    if (!reviewedSameWork(run, latest)) break;
    since = run;
  }
  if (!since) return null;
  return {
    round: runRoundNumber(latest, history, 0),
    sinceRound: runRoundNumber(since, history, history.indexOf(since)),
  };
}

/**
 * Detects when automated review rounds are deadlocked:
 * - 2+ consecutive completed `changes_requested` rounds with overlapping/repeating blockers, OR
 * - 3+ consecutive completed `changes_requested` rounds.
 *
 * Only a round on new work counts. A round that reviewed the same commit (or the same feature diff) as
 * the completed round before it repeats that round's findings because nothing changed, so it neither
 * opens a deadlock nor adds to the count: `detectNoNewCommits` reports that case instead.
 */
export function detectReviewDeadlock(history: readonly TaskReviewRun[]): ReviewDeadlockInfo | null {
  if (history.length === 0) return null;
  const latest = history[0]!;
  if (latest.status !== "completed" || latest.verdict !== "changes_requested") return null;

  const everyCompleted = history.filter((run) => run.status === "completed");
  if (everyCompleted.length === 0 || everyCompleted[0]!.id !== latest.id) return null;
  if (everyCompleted.length > 1 && reviewedSameWork(latest, everyCompleted[1]!)) return null;
  const completed = everyCompleted.filter((run, index) => index === 0 || !reviewedSameWork(run, everyCompleted[index - 1]!));

  let consecutiveRounds = 0;
  for (const run of completed) {
    if (run.verdict === "changes_requested") consecutiveRounds += 1;
    else break;
  }

  const round = runRoundNumber(latest, history, 0);
  const overlappingTitles: string[] = [];

  if (consecutiveRounds >= 2) {
    const latestBlockers = latest.findings.filter((f) => f.severity === "blocker");
    const prevBlockers = completed[1]!.findings.filter((f) => f.severity === "blocker");
    const latestSet = latestBlockers.length > 0
      ? latestBlockers
      : latest.findings.filter((f) => f.severity === "warning");
    const prevSet = prevBlockers.length > 0
      ? prevBlockers
      : completed[1]!.findings.filter((f) => f.severity === "warning");
    for (const current of latestSet) {
      if (prevSet.some((prev) => findingsOverlap(current, prev))) {
        if (!overlappingTitles.includes(current.title)) {
          overlappingTitles.push(current.title);
        }
      }
    }
  }

  if (consecutiveRounds >= 2 && overlappingTitles.length > 0) {
    return {
      round,
      consecutiveRounds,
      overlappingTitles,
      reason: "repeating_blockers",
    };
  }
  if (consecutiveRounds >= 3) {
    return {
      round,
      consecutiveRounds,
      overlappingTitles,
      reason: "repeated_rounds",
    };
  }
  return null;
}

export function formatFindingsForTask(run: TaskReviewRun): string {
  const lines: string[] = [
    `${REVIEW_SEND_BACK_PREFIX} (${verdictLabel(run.verdict)}, commit ${run.commitSha.slice(0, 7)}):`,
  ];
  if (run.summary.trim()) {
    lines.push("", `Summary: ${run.summary.trim()}`);
  }
  const actionable = actionableFindings(run.findings);
  if (actionable.length > 0) {
    lines.push("", "Findings:");
    actionable.forEach((finding, index) => {
      const loc = finding.file
        ? ` (${finding.file}${finding.line ? `:${finding.line}` : ""})`
        : "";
      lines.push(`${index + 1}. [${finding.severity.toUpperCase()}]${loc} ${finding.title}`);
      if (finding.detail.trim() && finding.detail.trim() !== finding.title.trim()) {
        lines.push(`   ${finding.detail.trim()}`);
      }
    });
  }
  return lines.join("\n");
}

/**
 * Merges a newly fetched or streamed snapshot into the current task's review state.
 * Never wipes existing persisted prior review rounds if a transient/empty snapshot arrives,
 * while allowing an unpersisted in-memory `running` review (e.g. interrupted by a Bridge restart)
 * to clear cleanly when the server reports no runs.
 */
export function mergeReviewSnapshot(
  prev: TaskReviewSnapshot | null,
  next: TaskReviewSnapshot,
): TaskReviewSnapshot {
  if (!prev) return next;
  const nextHasHistory = Boolean(next.latest || next.history.length > 0);
  if (nextHasHistory) return next;

  const prevRuns = prev.history.length > 0 ? prev.history : (prev.latest ? [prev.latest] : []);
  const prevPersisted = prevRuns.filter((run) => run.status !== "running");
  if (prevPersisted.length > 0) {
    const latest = prevPersisted[0]!;
    const headSha = next.headSha ?? prev.headSha;
    const sameCommit = Boolean(headSha && latest.commitSha === headSha);
    const verifiedSameDiff = Boolean(headSha && !sameCommit && latest.verifiedHeadSha === headSha);
    const stale = headSha
      ? (!sameCommit && !verifiedSameDiff)
      : prev.stale;
    return {
      ...next,
      latest,
      history: prevPersisted,
      headSha,
      stale,
      ...(verifiedSameDiff ? { syncedWithBase: true } : prev.syncedWithBase && !stale ? { syncedWithBase: true } : {}),
    };
  }
  return next;
}

function appendMessage(previous: ProjectChatMessage, next: ProjectChatMessage): ProjectChatMessage {
  const images = next.images ?? previous.images;
  const files = next.files ?? previous.files;
  const model = next.model ?? previous.model;
  return {
    ...next,
    text: previous.text + next.text,
    ...(model ? { model } : {}),
    ...(images ? { images } : {}),
    ...(files ? { files } : {}),
  };
}

function upsertRunMessage(
  run: TaskReviewRun,
  message: ProjectChatMessage,
  mode: "append" | "replace",
): TaskReviewRun {
  const existingIndex = run.messages.findIndex((item) => item.id === message.id);
  if (existingIndex === -1) {
    return { ...run, messages: [...run.messages, message] };
  }
  const previous = run.messages[existingIndex]!;
  const updated = mode === "append" ? appendMessage(previous, message) : message;
  const nextMessages = [...run.messages];
  nextMessages[existingIndex] = updated;
  return { ...run, messages: nextMessages };
}

export function applyReviewStreamEvent(
  snapshot: TaskReviewSnapshot | null,
  event: TaskReviewStreamEvent,
): TaskReviewSnapshot | null {
  switch (event.type) {
    case "snapshot":
      return mergeReviewSnapshot(snapshot, event.snapshot);
    case "message": {
      if (!snapshot) return snapshot;
      let changed = false;
      const history = snapshot.history.map((run) => {
        if (run.id !== event.reviewId) return run;
        changed = true;
        return upsertRunMessage(run, event.message, event.mode);
      });
      if (!changed) return snapshot;
      const latest = snapshot.latest?.id === event.reviewId
        ? history.find((run) => run.id === event.reviewId) ?? snapshot.latest
        : snapshot.latest;
      return { ...snapshot, latest, history };
    }
    case "status": {
      if (!snapshot) {
        if (!event.run) return snapshot;
        return {
          latest: event.run,
          history: [event.run],
          suggestedModel: null,
          authorModel: event.run.authorModel,
          headSha: event.run.commitSha,
          uiFilesTouched: false,
          stale: false,
        };
      }
      const existing = snapshot.history.find((run) => run.id === event.reviewId);
      const updatedRun: TaskReviewRun | null = event.run
        ? {
          ...event.run,
          // Preserve streamed messages if the status event arrived with an empty list.
          messages: event.run.messages.length > 0 ? event.run.messages : (existing?.messages ?? []),
        }
        : existing
          ? { ...existing, status: event.status }
          : null;
      if (!updatedRun) return snapshot;
      const rest = snapshot.history.filter((run) => run.id !== updatedRun.id);
      const history = existing
        ? snapshot.history.map((run) => run.id === updatedRun.id ? updatedRun : run)
        : [updatedRun, ...rest];
      const latest = history[0] ?? updatedRun;
      const sameCommit = Boolean(snapshot.headSha && latest.commitSha === snapshot.headSha);
      const stale = sameCommit
        ? false
        : latest.id === snapshot.latest?.id
          ? Boolean(snapshot.stale)
          : Boolean(snapshot.headSha && latest.commitSha !== snapshot.headSha);
      const syncedWithBase = !stale && !sameCommit && latest.id === snapshot.latest?.id
        ? Boolean(snapshot.syncedWithBase)
        : false;
      const nextFallbackModel = latest.id === updatedRun.id
        ? (updatedRun.status === "failed" ? (updatedRun.nextFallbackModel ?? snapshot.nextFallbackModel ?? null) : null)
        : (snapshot.nextFallbackModel ?? null);
      return {
        ...snapshot,
        latest,
        history,
        stale,
        syncedWithBase,
        nextFallbackModel,
      };
    }
    case "error":
      return snapshot;
  }
}

/** `beat` is called for every chunk read, with `true` when it held one of the Bridge's keep-alive lines. */
async function consumeReviewStream(
  url: string,
  signal: AbortSignal,
  onEvent: (event: TaskReviewStreamEvent) => void,
  beat: (keepAlive: boolean) => void = () => {},
): Promise<void> {
  const response = await requestBridge(url, {
    signal,
    headers: { Accept: "application/x-ndjson" },
  });
  if (!response.body) return;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder();
  let tail = "";
  signal.addEventListener("abort", cancel);
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      tail += decoder.decode(value, { stream: !done });
      const lines = tail.split("\n");
      tail = done ? "" : lines.pop()!;
      if (!done) beat(lines.some((line) => !line.trim()));
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as TaskReviewStreamEvent;
          if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
            onEvent(parsed);
          }
        } catch {
          // Ignore malformed NDJSON line
        }
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/* ------------------------------------------------------------------ */
/*  TaskReviewPanel component                                          */
/* ------------------------------------------------------------------ */

export interface TaskReviewPanelProps {
  readonly project: string;
  readonly session: string;
  readonly task: ChatSessionSummary;
  readonly merged?: boolean;
  readonly hasUncommitted?: boolean;
  /** The task's one recommended next action, computed by the drawer from the whole task state.
   *  Shown above this panel's buttons when `showRecommendation` is true; the button it names gets a quiet emphasis. */
  readonly recommendation?: ShownRecommendation | null | undefined;
  /** Whether to render the recommendation line inside this panel (defaults to true). */
  readonly showRecommendation?: boolean | undefined;
  readonly availableModels?: readonly ProjectChatModel[];
  readonly onSendFindings?: ((formattedText: string, reviewId?: string) => void) | undefined;
  /** When true, the host composer calls `/project-chat/review/send-back` only when the message is actually sent. */
  readonly deferSendBackUntilSent?: boolean;
  readonly onSummaryChange?: ((summary: TaskReviewSummary | null) => void) | undefined;
  readonly onSummaryRelease?: (() => void) | undefined;
  readonly onReviewerAvailableChange?: ((available: boolean) => void) | undefined;
}

export function TaskReviewPanel({
  project,
  session,
  task,
  merged,
  hasUncommitted = false,
  recommendation = null,
  showRecommendation = true,
  availableModels = [],
  onSendFindings,
  deferSendBackUntilSent = false,
  onSummaryChange,
  onSummaryRelease,
  onReviewerAvailableChange,
}: TaskReviewPanelProps) {
  const [snapshot, setSnapshot] = useState<TaskReviewSnapshot | null>(null);
  const [verifyUiByDefault, setVerifyUiByDefault] = useState(false);
  const [defaultUiVerifyMode, setDefaultUiVerifyMode] = useState<TaskReviewBrowserMode>(DEFAULT_UI_VERIFY_MODE);
  const [fleetModels, setFleetModels] = useState<ProjectChatModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [postingPr, setPostingPr] = useState(false);
  const [sendingBack, setSendingBack] = useState(false);
  const [turnFinishedAfterSendBackForId, setTurnFinishedAfterSendBackForId] = useState<string | null>(null);
  const [selectedModelOverride, setSelectedModelOverride] = useState<string | null>(null);
  const [effortOverride, setEffortOverride] = useState<TaskReviewEffort | null>(null);
  const [verifyUiOverride, setVerifyUiOverride] = useState<boolean | null>(null);
  const [uiVerifyModeOverride, setUiVerifyModeOverride] = useState<TaskReviewBrowserMode | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [lightbox, setLightbox] = useState<ShownImage | null>(null);

  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, prefersReducedMotion);
  const liveFeedRef = useRef<HTMLDivElement>(null);
  const prevTaskRunningRef = useRef<boolean>(Boolean(task.running));
  const prevTaskCommitsRef = useRef<number>(task.commits);
  const latestRunRef = useRef<TaskReviewRun | null>(null);
  const modelSelectId = useId();
  const historySelectId = useId();
  const effortLabelId = useId();
  const uiModeLabelId = useId();

  // Reset per-task UI overrides when switching tasks.
  useEffect(() => {
    setSnapshot(null);
    setLoading(true);
    setLoadError(null);
    setStreamError(null);
    setActionError(null);
    setStarting(false);
    setStopping(false);
    setSendingReply(false);
    setFollowUpText("");
    setPostingPr(false);
    setSendingBack(false);
    setTurnFinishedAfterSendBackForId(null);
    setSelectedModelOverride(null);
    setEffortOverride(null);
    setVerifyUiOverride(null);
    setUiVerifyModeOverride(null);
    setSelectedRunId(null);
    setTranscriptOpen(false);
    setLightbox(null);
    prevTaskRunningRef.current = Boolean(task.running);
    prevTaskCommitsRef.current = task.commits;
  }, [project, session]);

  // Fetch fleet models independently when the parent hasn't supplied them so model list arrival
  // never aborts and reconnects the live review stream.
  useEffect(() => {
    if (availableModels.length > 0) return;
    const controller = new AbortController();
    void getModelFleet({ signal: controller.signal })
      .then((fleet) => {
        if (controller.signal.aborted) return;
        setFleetModels(flattenFleetModels(fleet).map((m) => ({ id: m.id, label: m.label })));
      })
      .catch(() => {
        // Ignore fleet fetch errors; suggestedModel still appears.
      });
    return () => controller.abort();
  }, [availableModels.length]);

  // Initial fetch + live NDJSON stream subscription.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    void getReviewSettings({ signal })
      .then((settings) => {
        if (!signal.aborted) {
          setVerifyUiByDefault(settings.verifyUiByDefault);
          setDefaultUiVerifyMode(resolveUiVerifyMode(settings.uiVerifyMode));
        }
      })
      .catch(() => {
        // Default to true if settings cannot be fetched.
      });

    void getTaskReview(project, session, { signal })
      .then((initial) => {
        if (signal.aborted) return;
        setSnapshot((prev) => prev ?? initial);
        setLoading(false);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setLoadError(err instanceof Error && err.message ? err.message : "Couldn’t load review state.");
        setLoading(false);
      });

    // The stream reopens by itself after a drop and when the person returns to the page (`LiveStream`), and
    // every open starts with a snapshot, so a review that moved on while a phone had the app in the
    // background is current again without a refresh.
    const url = taskReviewStreamUrl(project, session);
    const stream = new LiveStream({
      open: (attempt, beat) => consumeReviewStream(url, attempt, onStreamEvent, beat),
      onDrop: (failure) => !bridgeRefusal(failure),
    });
    function onStreamEvent(event: TaskReviewStreamEvent) {
      if (signal.aborted) return;
      if (event.type === "error") {
        setStreamError(event.message || "Review stream error.");
        return;
      }
      if (event.type === "snapshot") {
        setLoading(false);
        setLoadError(null);
        setStreamError(null);
      }
      if (event.type === "status" && event.status === "running") {
        setSelectedRunId(event.reviewId);
        setStreamError(null);
        setActionError(null);
      }
      setSnapshot((prev) => applyReviewStreamEvent(prev, event));
    }
    stream.start();

    return () => {
      controller.abort();
      stream.stop();
    };
  }, [project, session]);

  // Report live summary updates back to TaskDetailsDrawer for the Review header badge and PR pill.
  const latestSummary = useMemo(() => summaryFromSnapshot(snapshot), [snapshot]);
  useEffect(() => {
    if (!snapshot) return;
    onSummaryChange?.(latestSummary);
  }, [snapshot, latestSummary, onSummaryChange]);

  // Drop the live override on unmount (e.g. when the Review section collapses) so polled task.latestReview takes over.
  useEffect(() => {
    return () => {
      onSummaryRelease?.();
    };
  }, [onSummaryRelease]);

  const modelOptions = useMemo<ProjectChatModel[]>(() => {
    const base = availableModels.length > 0 ? availableModels : fleetModels;
    const seen = new Set<string>();
    const out: ProjectChatModel[] = [];
    for (const item of base) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({
        id: item.id,
        label: formatProviderModelLabel(item.id, { preferredLabel: item.label }),
      });
    }
    if (snapshot?.suggestedModel && !seen.has(snapshot.suggestedModel)) {
      out.unshift({
        id: snapshot.suggestedModel,
        label: formatProviderModelLabel(snapshot.suggestedModel),
      });
    }
    return out;
  }, [availableModels, fleetModels, snapshot?.suggestedModel]);

  const modelLabelMap = useMemo(
    () => new Map(modelOptions.map((item) => [item.id, item.label])),
    [modelOptions],
  );

  const effectiveModel = selectedModelOverride ?? snapshot?.suggestedModel ?? modelOptions[0]?.id ?? "";
  useEffect(() => {
    onReviewerAvailableChange?.(Boolean(effectiveModel));
  }, [effectiveModel, onReviewerAvailableChange]);
  const suggestedEffort: TaskReviewEffort = snapshot?.suggestedEffort === "deep" ? "deep" : "standard";
  const effectiveEffort: TaskReviewEffort = effortOverride ?? suggestedEffort;
  const defaultVerifyUi = Boolean(snapshot?.uiFilesTouched && verifyUiByDefault);
  const effectiveVerifyUi = verifyUiOverride !== null ? verifyUiOverride : defaultVerifyUi;
  const effectiveUiVerifyMode: TaskReviewBrowserMode = uiVerifyModeOverride ?? defaultUiVerifyMode;

  const history = snapshot?.history ?? [];
  const latestRun = snapshot?.latest ?? history[0] ?? null;
  latestRunRef.current = latestRun;
  const selectedRun = (selectedRunId ? history.find((run) => run.id === selectedRunId) : null) ?? latestRun;
  const isRunning = history.some((run) => run.status === "running");
  const isViewingLatest = Boolean(selectedRun && latestRun && selectedRun.id === latestRun.id);
  const isFollowUpRunning = Boolean(selectedRun && selectedRun.status === "running" && selectedRun.verdict !== null);

  // Auto-refresh review snapshot as soon as a task turn finishes (running: true -> false)
  // or when the task's commit count advances, so new HEAD SHA & stale/fixes-ready state appear immediately.
  useEffect(() => {
    const wasRunning = prevTaskRunningRef.current;
    const isNowRunning = Boolean(task.running);
    const commitsChanged = prevTaskCommitsRef.current !== task.commits;
    prevTaskRunningRef.current = isNowRunning;
    prevTaskCommitsRef.current = task.commits;

    const finishedTurn = wasRunning && !isNowRunning;
    if (!finishedTurn && !commitsChanged) return;

    const currentLatest = latestRunRef.current;
    if (finishedTurn && currentLatest?.sentBackAt) {
      setTurnFinishedAfterSendBackForId(currentLatest.id);
    }

    const controller = new AbortController();
    void getTaskReview(project, session, { signal: controller.signal })
      .then((fresh) => {
        if (!controller.signal.aborted) {
          setSnapshot((prev) => mergeReviewSnapshot(prev, fresh));
        }
      })
      .catch(() => {
        // Ignore transient refresh errors; next poll or manual action will recover.
      });
    return () => controller.abort();
  }, [project, session, task.running, task.commits]);

  const isMerged = merged ?? isTaskMerged(task);

  const disabledReason = task.landed
    ? (task.cleanupError ? "Merged task — leftover files remain in the task folder." : "Merged task — worktree removed.")
    : isMerged
      ? "Pull request merged — review is read-only."
      : task.running
        ? "Wait for the active task turn to finish."
        : task.commits === 0
          ? "No commits to review yet."
          : !effectiveModel
            ? "No reviewer model available."
            : null;

  const canStart = !isRunning && !starting && disabledReason === null;

  const handleStart = useCallback(async (overrideModel?: string) => {
    const targetModel = overrideModel ?? effectiveModel;
    if (isRunning || starting || isMerged || task.running || task.commits === 0 || !targetModel) return;
    setStarting(true);
    setActionError(null);
    setStreamError(null);
    try {
      const res = await startTaskReview({
        project,
        session,
        model: targetModel,
        verifyUi: effectiveVerifyUi,
        ...(effectiveVerifyUi ? { uiVerifyMode: effectiveUiVerifyMode } : {}),
        effort: effectiveEffort,
      });
      setSelectedRunId(res.reviewId);
    } catch (err: unknown) {
      setActionError(err instanceof Error && err.message ? err.message : "Couldn’t start the review.");
    } finally {
      setStarting(false);
    }
  }, [isRunning, starting, isMerged, task.running, task.commits, project, session, effectiveModel, effectiveVerifyUi, effectiveUiVerifyMode, effectiveEffort]);

  const handleFollowUpSubmit = useCallback(async () => {
    const trimmed = followUpText.trim();
    if (!selectedRun || selectedRun.status !== "completed" || !trimmed || isRunning || sendingReply || postingPr || isMerged || task.running) {
      return;
    }
    setSendingReply(true);
    setActionError(null);
    setStreamError(null);
    try {
      await replyTaskReview({
        project,
        session,
        reviewId: selectedRun.id,
        text: trimmed,
      });
      setFollowUpText("");
    } catch (err: unknown) {
      setActionError(err instanceof Error && err.message ? err.message : "Couldn’t send the follow-up.");
    } finally {
      setSendingReply(false);
    }
  }, [followUpText, selectedRun, isRunning, sendingReply, postingPr, isMerged, task.running, project, session]);

  const handlePostToPr = useCallback(async () => {
    if (!selectedRun || selectedRun.status !== "completed" || selectedRun.postedAt || postingPr || isRunning) {
      return;
    }
    setPostingPr(true);
    setActionError(null);
    try {
      const res = await postTaskReviewToPr({
        project,
        session,
        reviewId: selectedRun.id,
      });
      setSnapshot((prev) => {
        if (!prev) return prev;
        const update = (run: TaskReviewRun): TaskReviewRun =>
          run.id === res.reviewId
            ? { ...run, postedAt: res.postedAt, postedUrl: res.postedUrl }
            : run;
        return {
          ...prev,
          latest: prev.latest ? update(prev.latest) : null,
          history: prev.history.map(update),
        };
      });
    } catch (err: unknown) {
      setActionError(err instanceof Error && err.message ? err.message : "Couldn’t post review to the pull request.");
    } finally {
      setPostingPr(false);
    }
  }, [selectedRun, postingPr, isRunning, project, session]);

  const handleCancel = useCallback(async () => {
    if (!isRunning || stopping) return;
    setStopping(true);
    setActionError(null);
    try {
      await cancelTaskReview({ project, session });
    } catch (err: unknown) {
      setActionError(err instanceof Error && err.message ? err.message : "Couldn’t stop the review.");
    } finally {
      setStopping(false);
    }
  }, [isRunning, stopping, project, session]);

  const scrollLiveToTail = useCallback(() => {
    const el = liveFeedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const selectedRunItems = useMemo(
    () => (selectedRun ? groupTranscript(selectedRun.messages) : []),
    [selectedRun],
  );
  const followUpItems = useMemo(() => {
    if (!selectedRun) return [];
    const firstUserIdx = selectedRun.messages.findIndex((msg) => msg.role === "user");
    if (firstUserIdx === -1) return [];
    return groupTranscript(selectedRun.messages.slice(firstUserIdx));
  }, [selectedRun]);

  const activeProvider = selectedRun ? providerName(selectedRun.model) : "";
  const repliedAfterSendBack = useMemo(() => {
    if (!latestRun?.sentBackAt || task.running) return false;
    if (turnFinishedAfterSendBackForId === latestRun.id) return true;
    if (task.updatedAt) {
      const updatedMs = Date.parse(task.updatedAt);
      const sentMs = Date.parse(latestRun.sentBackAt);
      if (Number.isFinite(updatedMs) && Number.isFinite(sentMs) && updatedMs > sentMs + 1000) {
        return true;
      }
    }
    return false;
  }, [latestRun?.id, latestRun?.sentBackAt, task.running, task.updatedAt, turnFinishedAfterSendBackForId]);

  const lifecycle = useMemo(
    () => describeReviewLifecycle(snapshot, {
      taskRunning: Boolean(task.running),
      hasUncommitted,
      repliedAfterSendBack,
      merged: isMerged,
    }),
    [snapshot, task.running, hasUncommitted, repliedAfterSendBack, isMerged],
  );
  const openPr = task.pr?.state === "open" ? task.pr : null;
  const canPostToPr = Boolean(
    selectedRun &&
    selectedRun.status === "completed" &&
    openPr &&
    !selectedRun.postedAt,
  );
  const isPostedToPr = Boolean(
    selectedRun &&
    selectedRun.status === "completed" &&
    selectedRun.postedAt,
  );
  const fallbackModel = !isMerged && selectedRun?.status === "failed" && isViewingLatest && !snapshot?.stale
    ? (snapshot?.nextFallbackModel !== undefined ? snapshot.nextFallbackModel : (selectedRun.nextFallbackModel ?? null))
    : null;
  const followUpDisabledReason = task.landed
    ? (task.cleanupError ? "Merged task — leftover files remain in the task folder." : "Merged task — worktree removed.")
    : isMerged
      ? "Pull request merged — review is read-only."
      : task.running
        ? "Wait for the active task turn to finish."
        : isRunning
          ? "Review is currently running."
          : postingPr
            ? "Posting review to pull request…"
            : null;
  const canSendFollowUp = Boolean(
    selectedRun &&
    selectedRun.status === "completed" &&
    !followUpDisabledReason &&
    !sendingReply &&
    followUpText.trim().length > 0,
  );
  const roundTrail = useMemo(() => buildRoundTrail(history), [history]);
  const selectedRunIndex = selectedRun ? history.findIndex((run) => run.id === selectedRun.id) : -1;
  const selectedRound = selectedRun && selectedRunIndex >= 0
    ? runRoundNumber(selectedRun, history, selectedRunIndex)
    : Math.max(1, history.length);
  const selectedCounts = useMemo(
    () => (selectedRun ? countActionableFindings(selectedRun.findings) : null),
    [selectedRun],
  );
  const selectedFindingsPill = useMemo(
    () => (selectedRun ? describeFindingsPill(selectedRun.findings) : null),
    [selectedRun],
  );
  const isSupersededRun = Boolean(
    selectedRun &&
    selectedRun.status !== "running" &&
    ((isViewingLatest && lifecycle?.superseded) || (!isViewingLatest && selectedRun.sentBackAt)),
  );
  const deadlock = useMemo(() => detectReviewDeadlock(history), [history]);
  const isDeadlocked = Boolean(
    deadlock &&
    !isMerged &&
    isViewingLatest &&
    lifecycle?.stage === "changes_requested",
  );
  // A round that re-reviewed a commit an earlier round had reviewed says so, in place of a deadlock.
  const noNewCommits = useMemo(() => detectNoNewCommits(history), [history]);
  const showNoNewCommits = Boolean(
    noNewCommits &&
    !isMerged &&
    isViewingLatest &&
    latestRun?.verdict === "changes_requested" &&
    !snapshot?.stale,
  );
  // Before another round is started: the head has not moved since the newest completed review.
  const lastCompleted = useMemo(() => {
    const index = history.findIndex((run) => run.status === "completed");
    return index < 0 ? null : { run: history[index]!, round: runRoundNumber(history[index]!, history, index) };
  }, [history]);
  const rerunUnchangedWarning = !isMerged && !isRunning && lastCompleted && snapshot?.headSha &&
    snapshot.headSha === lastCompleted.run.commitSha && !hasUncommitted
    ? `No new commits since Round ${lastCompleted.round} — a re-review would look at the same commit (${lastCompleted.run.commitSha.slice(0, 7)}).`
    : null;
  const latestRound = latestRun ? runRoundNumber(latestRun, history, 0) : 1;
  const sendBlockedReason = !isViewingLatest
    ? `Superseded by Round ${latestRound}`
    : (snapshot?.stale || lifecycle?.superseded)
      ? "Outdated commit — re-review first"
      : null;

  const canSendRunFindings = useCallback(
    (run: TaskReviewRun | null): boolean => Boolean(
      run &&
      run.status === "completed" &&
      (countActionableFindings(run.findings).actionableCount > 0 || run.verdict === "changes_requested") &&
      !isMerged &&
      onSendFindings,
    ),
    [isMerged, onSendFindings],
  );
  const canSendFindings = canSendRunFindings(selectedRun);
  const canSendLatestFindings = canSendRunFindings(latestRun);

  const handleSendBack = useCallback(async (targetRun: TaskReviewRun) => {
    const isTargetLatest = Boolean(latestRun && targetRun.id === latestRun.id);
    const isTargetSuperseded = !isTargetLatest || Boolean(snapshot?.stale) || Boolean(lifecycle?.superseded);
    if (!onSendFindings || sendingBack || targetRun.sentBackAt || isTargetSuperseded) return;
    onSendFindings(formatFindingsForTask(targetRun), targetRun.id);
    if (deferSendBackUntilSent) return;
    setSendingBack(true);
    setActionError(null);
    try {
      const res = await markTaskReviewSentBack({
        project,
        session,
        reviewId: targetRun.id,
      });
      setSnapshot((prev) => applyReviewStreamEvent(prev, {
        type: "status",
        reviewId: res.run.id,
        status: res.run.status,
        run: res.run,
      }));
    } catch {
      // Composer already received the findings; leave UI responsive if bridge persistence fails.
    } finally {
      setSendingBack(false);
    }
  }, [onSendFindings, deferSendBackUntilSent, sendingBack, project, session, latestRun, snapshot?.stale, lifecycle?.superseded]);

  const openImage = useCallback((image: ShownImage) => setLightbox(image), []);

  const selectedVerdictTone = selectedRun && selectedRun.status === "completed" && selectedRun.verdict === "changes_requested" && selectedCounts
    ? (selectedCounts.blockerCount > 0 ? "danger" : selectedCounts.warningCount > 0 ? "warn" : "neutral")
    : undefined;
  const isRunBtnPrimary = !lifecycle;
  // Which of this panel's buttons the recommendation names. One button at most carries the mark:
  // the banner's when it shows one, otherwise the control's own.
  const recommendsReview = Boolean(
    !recommendation?.blocked && (recommendation?.action === "run_review" || recommendation?.action === "re_review"),
  );
  const recommendsSend = Boolean(!recommendation?.blocked && recommendation?.action === "send_findings");
  const bannerShowsSend = Boolean(
    lifecycle?.showSendBack && canSendLatestFindings && latestRun && !latestRun.sentBackAt,
  );

  return (
    <div className="task-review-panel" data-testid="task-review-panel">
      {showRecommendation && <RecommendationLine recommendation={recommendation} />}
      {/* Top Review Lifecycle Banner */}
      {lifecycle && (
        <section
          className="task-review-lifecycle"
          data-testid="review-lifecycle-banner"
          data-stage={lifecycle.stage}
          data-tone={lifecycle.tone}
          aria-label="Review status"
          role="status"
        >
          {roundTrail.length > 0 && (
            <div className="task-review-round-trail" data-testid="review-round-trail" aria-label="Review rounds">
              {roundTrail.map((step, idx) => (
                <span key={`${step}-${idx}`} className="task-review-round-step">
                  {idx > 0 && <span className="task-review-round-sep" aria-hidden="true">→</span>}
                  <span className={idx === roundTrail.length - 1 ? "task-review-round-step-current" : undefined}>
                    {step}
                  </span>
                </span>
              ))}
            </div>
          )}
          <div className="task-review-lifecycle-main">
            <div className="task-review-lifecycle-copy">
              <div className="task-review-lifecycle-title-row">
                {lifecycle.stage === "running" ? (
                  <span className="project-chat-task-spinner task-review-lifecycle-spinner" aria-hidden="true" />
                ) : (
                  <span className="task-review-lifecycle-dot" data-tone={lifecycle.tone} aria-hidden="true" />
                )}
                <span className="task-review-lifecycle-title" data-testid="review-lifecycle-title">
                  {lifecycle.title}
                </span>
                <span className="task-review-sha-pill" data-testid="review-lifecycle-sha">
                  {lifecycle.nextCommitSha
                    ? `${lifecycle.commitSha} → ${lifecycle.nextCommitSha}`
                    : lifecycle.commitSha}
                </span>
              </div>
              <p className="task-review-lifecycle-detail" data-testid="review-lifecycle-detail">
                {lifecycle.detail}
              </p>
            </div>
            {lifecycle.showRerun && (
              <button
                type="button"
                className="project-chat-pill-btn project-chat-pr-primary task-review-lifecycle-btn"
                data-testid="review-stale-rerun-btn"
                data-prominence="primary"
                data-recommended={recommendsReview && canStart ? "true" : undefined}
                disabled={!canStart}
                title={disabledReason ?? undefined}
                onClick={() => void handleStart()}
              >
                {starting ? "Starting…" : lifecycle.rerunLabel}
              </button>
            )}
            {lifecycle.showSendBack && canSendLatestFindings && latestRun && !latestRun.sentBackAt && (
              <button
                type="button"
                className={isDeadlocked
                  ? "project-chat-pill-btn task-review-lifecycle-btn task-review-run-btn-secondary"
                  : "project-chat-pill-btn project-chat-pr-primary task-review-lifecycle-btn"}
                data-testid="review-lifecycle-send-back-btn"
                data-prominence={isDeadlocked ? "secondary" : "primary"}
                data-recommended={recommendsSend ? "true" : undefined}
                disabled={sendingBack}
                onClick={() => void handleSendBack(latestRun)}
              >
                Send findings to task
              </button>
            )}
            {lifecycle.stage === "sent_back" && latestRun?.sentBackAt && (
              <button
                type="button"
                className="project-chat-pill-btn task-review-lifecycle-btn task-review-sent-back-btn"
                data-testid="review-lifecycle-sent-back-btn"
                data-sent-back="true"
                disabled
              >
                Sent back ✓
              </button>
            )}
          </div>
        </section>
      )}

      {/* Deadlock callout when repeated changes_requested rounds stall */}
      {isDeadlocked && deadlock && (
        <section
          className="task-review-deadlock"
          data-testid="review-deadlock-callout"
          role="status"
          aria-label="Review deadlock"
        >
          <div className="task-review-deadlock-title">Deadlock — needs your decision</div>
          <p className="task-review-deadlock-body">
            {deadlock.reason === "repeating_blockers"
              ? `Round ${deadlock.round} is stuck on the same points as the previous round. The coder and reviewer appear deadlocked — read the chat and reply with your decision instead of looping.`
              : `Round ${deadlock.round} is still requesting changes. The coder and reviewer appear stuck — read the chat and reply with your decision instead of looping.`}
          </p>
          {deadlock.overlappingTitles.length > 0 && (
            <ul className="task-review-deadlock-points">
              {deadlock.overlappingTitles.slice(0, 3).map((title, idx) => (
                <li key={idx}>{title}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {showNoNewCommits && noNewCommits && (
        <div
          className="task-review-banner task-review-banner-warn"
          data-testid="review-no-new-commits-notice"
          role="status"
        >
          <span>
            No new commits since Round {noNewCommits.sinceRound} — the task has not committed fixes yet.
            Round {noNewCommits.round} reviewed the same commit, so its findings repeat. Check the task’s
            chat: if its last turn failed, send the findings again before re-reviewing.
          </span>
        </div>
      )}

      {/* Controls card (hidden once the task is merged unless a review is still running) */}
      {(!isMerged || isRunning) && (
      <section className="task-review-controls" aria-label="Review controls">
        <div className="task-review-field">
          <label className="task-review-label" htmlFor={modelSelectId}>Reviewer model</label>
          <select
            id={modelSelectId}
            className="task-review-select"
            data-testid="review-model-select"
            value={effectiveModel}
            disabled={isRunning || starting || modelOptions.length === 0}
            onChange={(event) => setSelectedModelOverride(event.currentTarget.value)}
          >
            {modelOptions.length === 0 ? (
              <option value="">No models available</option>
            ) : (
              modelOptions.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))
            )}
          </select>
          {snapshot?.authorModel && (
            <p className="task-review-author-note" data-testid="review-author-note">
              {selectedModelOverride && selectedModelOverride !== snapshot.suggestedModel
                ? `Manual override · Author: ${formatModelDisplay(snapshot.authorModel, modelLabelMap)}`
                : `Auto-picked against author: ${formatModelDisplay(snapshot.authorModel, modelLabelMap)}`}
            </p>
          )}
        </div>

        <div className="task-review-effort-row">
          <div className="task-review-effort-copy">
            <span className="task-review-mode-label" id={effortLabelId}>Effort</span>
            {suggestedEffort === "deep" && (
              <span
                className="task-review-effort-hint"
                data-testid="review-effort-hint"
                title={snapshot?.suggestedEffortReason ?? undefined}
              >
                {snapshot?.suggestedEffortReason || "Deep suggested"}
              </span>
            )}
          </div>
          <div
            className="task-review-mode-toggle"
            role="group"
            aria-labelledby={effortLabelId}
            data-testid="review-effort-toggle"
            data-disabled={isRunning || starting ? "true" : undefined}
          >
            <button
              type="button"
              className={`task-review-mode-btn${effectiveEffort === "standard" ? " is-selected" : ""}`}
              data-testid="review-effort-standard"
              aria-pressed={effectiveEffort === "standard"}
              disabled={isRunning || starting}
              onClick={() => setEffortOverride("standard")}
            >
              Standard
            </button>
            <button
              type="button"
              className={`task-review-mode-btn${effectiveEffort === "deep" ? " is-selected" : ""}`}
              data-testid="review-effort-deep"
              aria-pressed={effectiveEffort === "deep"}
              disabled={isRunning || starting}
              onClick={() => setEffortOverride("deep")}
            >
              Deep
            </button>
          </div>
        </div>

        <div className="task-review-verify-row">
          <label className="task-review-checkbox">
            <input
              type="checkbox"
              data-testid="review-verify-ui-toggle"
              checked={effectiveVerifyUi}
              disabled={isRunning || starting}
              onChange={(event) => setVerifyUiOverride(event.currentTarget.checked)}
            />
            <span className="task-review-checkbox-text">
              <span>Verify live UI</span>
              <span className="task-review-checkbox-hint">
                {snapshot?.uiFilesTouched
                  ? "UI files touched in this diff"
                  : "No UI files touched"}
              </span>
            </span>
          </label>
          <div
            className="task-review-mode-control"
            data-disabled={!effectiveVerifyUi ? "true" : undefined}
          >
            <span className="task-review-mode-label" id={uiModeLabelId}>Browser</span>
            <div
              className="task-review-mode-toggle"
              role="group"
              aria-labelledby={uiModeLabelId}
              data-testid="review-ui-mode-toggle"
              data-disabled={!effectiveVerifyUi ? "true" : undefined}
            >
              <button
                type="button"
                className={`task-review-mode-btn${effectiveUiVerifyMode === "headless" ? " is-selected" : ""}`}
                data-testid="review-ui-mode-headless"
                aria-pressed={effectiveUiVerifyMode === "headless"}
                disabled={!effectiveVerifyUi || isRunning || starting}
                onClick={() => setUiVerifyModeOverride("headless")}
              >
                Headless
              </button>
              <button
                type="button"
                className={`task-review-mode-btn${effectiveUiVerifyMode === "visible" ? " is-selected" : ""}`}
                data-testid="review-ui-mode-visible"
                aria-pressed={effectiveUiVerifyMode === "visible"}
                disabled={!effectiveVerifyUi || isRunning || starting}
                onClick={() => setUiVerifyModeOverride("visible")}
              >
                Visible
              </button>
            </div>
          </div>
        </div>

        <div className="task-review-action-row">
          {isRunning ? (
            <button
              type="button"
              className="project-chat-pill-btn task-review-stop-btn"
              data-testid="review-stop-btn"
              disabled={stopping}
              onClick={() => void handleCancel()}
            >
              {stopping ? "Stopping…" : "Stop"}
            </button>
          ) : (
            <button
              type="button"
              className={isRunBtnPrimary
                ? "project-chat-pill-btn project-chat-pr-primary task-review-run-btn"
                : "project-chat-pill-btn task-review-run-btn task-review-run-btn-secondary"}
              data-testid="review-run-btn"
              data-prominence={isRunBtnPrimary ? "primary" : "secondary"}
              data-recommended={recommendsReview && !lifecycle?.showRerun && canStart ? "true" : undefined}
              disabled={!canStart}
              title={disabledReason ?? rerunUnchangedWarning ?? undefined}
              onClick={() => void handleStart()}
            >
              {starting ? "Starting…" : history.length > 0 ? (lifecycle?.rerunLabel ?? "Re-review") : "Run Review"}
            </button>
          )}
        </div>
        {!isRunning && disabledReason && (
          <p className="task-review-guard" data-testid="review-disabled-reason" role="status">
            {disabledReason}
          </p>
        )}
        {!disabledReason && rerunUnchangedWarning && (
          <p className="task-review-guard" data-testid="review-rerun-unchanged-warning" role="status">
            {rerunUnchangedWarning}
          </p>
        )}
      </section>
      )}

      {loadError && (
        <div className="task-review-banner task-review-banner-error" role="alert">
          <span>{loadError}</span>
        </div>
      )}
      {streamError && (
        <div className="task-review-banner task-review-banner-error" data-testid="review-stream-error" role="alert">
          <span>{streamError}</span>
        </div>
      )}
      {actionError && (
        <div className="task-review-banner task-review-banner-error" role="alert">
          <span>{actionError}</span>
        </div>
      )}

      {/* History switcher */}
      {history.length > 1 && (
        <div className="task-review-history">
          <label className="task-review-label" htmlFor={historySelectId}>
            Review runs ({history.length})
          </label>
          <select
            id={historySelectId}
            className="task-review-select"
            data-testid="review-history-select"
            value={selectedRun?.id ?? ""}
            onChange={(event) => {
              setSelectedRunId(event.currentTarget.value);
              setTranscriptOpen(false);
            }}
          >
            {history.map((run, idx) => {
              const runNumber = runRoundNumber(run, history, idx);
              const statusText = run.status === "completed"
                ? verdictLabel(run.verdict)
                : run.status === "running"
                  ? "Running…"
                  : run.status === "failed"
                    ? "Failed"
                    : "Canceled";
              return (
                <option key={run.id} value={run.id}>
                  {`#${runNumber} · ${statusText} · ${run.commitSha.slice(0, 7)} · ${shortModel(run.model)}`}
                </option>
              );
            })}
          </select>
        </div>
      )}

      {/* Loading / empty state */}
      {loading && !snapshot && (
        <p className="project-chat-details-muted" role="status">Loading review…</p>
      )}
      {!loading && !selectedRun && !loadError && (
        <div className="task-review-empty" data-testid="review-empty">
          <p>{isMerged ? "No automated review was run before this task merged." : "No automated review has been run on this task yet."}</p>
          {!isMerged && (
            <p className="project-chat-details-muted">
              Run a read-only review to inspect the diff, check edge cases, and catch regressions before merging.
            </p>
          )}
        </div>
      )}

      {/* Dirty warning */}
      {selectedRun?.dirtyWarning && (
        <div className="task-review-banner task-review-banner-warn" data-testid="review-dirty-warning" role="alert">
          <span>{selectedRun.dirtyWarning}</span>
        </div>
      )}

      {/* Live running stream (fresh review only; follow-ups stream below the verdict card) */}
      {selectedRun && selectedRun.status === "running" && !isFollowUpRunning && (
        <section className="task-review-live" data-testid="review-live-stream" aria-label="Live review activity">
          <div className="task-review-live-head" role="status">
            <span className="project-chat-task-spinner" aria-hidden="true" />
            <span className="task-review-live-title">
              {selectedRound > 1 ? `Re-reviewing (Round ${selectedRound})` : "Reviewing (Round 1)"} with {formatModelDisplay(selectedRun.model, modelLabelMap)}…
            </span>
            <span className="task-review-sha">{selectedRun.commitSha.slice(0, 7)}</span>
          </div>
          <div className="task-review-feed" ref={liveFeedRef}>
            {selectedRunItems.length === 0 ? (
              <p className="project-chat-details-muted">Starting reviewer session…</p>
            ) : (
              selectedRunItems.map((item) => item.kind === "tools" ? (
                <ToolGroupRow key={item.id} tools={item.tools} />
              ) : (
                <MessageRow
                  key={item.message.id}
                  message={item.message}
                  provider={item.message.role === "assistant"
                    ? (item.message.model ? providerName(item.message.model) : activeProvider)
                    : ""}
                  showProvider={item.showProvider}
                  streaming={null}
                  reducedMotion={reducedMotion}
                  scrollToTail={scrollLiveToTail}
                  openImage={openImage}
                />
              ))
            )}
          </div>
        </section>
      )}

      {/* Completed / failed / canceled (or in-flight follow-up) verdict & findings card (collapsed & dimmed when superseded) */}
      {selectedRun && (selectedRun.status !== "running" || isFollowUpRunning) && (() => {
        const verdictCard = (
          <section
            className={`task-review-verdict-card${isSupersededRun ? " is-superseded" : ""}`}
            data-testid="review-verdict-card"
            data-superseded={isSupersededRun ? "true" : undefined}
            aria-label="Review result"
          >
            <div className="task-review-verdict-head">
              <div className="task-review-verdict-pills">
                <span
                  className="task-review-verdict-pill"
                  data-verdict={(selectedRun.status === "completed" || isFollowUpRunning) ? (selectedRun.verdict ?? "comment") : selectedRun.status}
                  data-tone={selectedVerdictTone}
                  data-testid="review-verdict-pill"
                >
                  {(selectedRun.status === "completed" || isFollowUpRunning)
                    ? verdictLabel(selectedRun.verdict)
                    : selectedRun.status === "failed"
                      ? "Failed"
                      : "Canceled"}
                </span>
                {selectedFindingsPill && (
                  <span
                    className="task-review-findings-pill"
                    data-tone={selectedFindingsPill.tone}
                    data-testid="review-findings-pill"
                  >
                    {selectedFindingsPill.label}
                  </span>
                )}
                {selectedRun.effort === "deep" && (
                  <span
                    className="task-review-effort-pill"
                    data-testid="review-effort-pill"
                  >
                    Deep review
                  </span>
                )}
                {selectedRun.riskLevel && (
                  <span
                    className="task-review-risk-pill"
                    data-risk={selectedRun.riskLevel}
                    data-testid="review-risk-pill"
                  >
                    {selectedRun.riskLevel === "high"
                      ? "High risk"
                      : selectedRun.riskLevel === "medium"
                        ? "Medium risk"
                        : "Low risk"}
                  </span>
                )}
                {selectedRun.tamperWarnings && selectedRun.tamperWarnings.length > 0 ? (
                  <span
                    className="task-review-integrity-pill"
                    data-tone="warn"
                    data-testid="review-integrity-pill"
                  >
                    {`${selectedRun.tamperWarnings.length} integrity ${selectedRun.tamperWarnings.length === 1 ? "warning" : "warnings"}`}
                  </span>
                ) : selectedRun.status === "completed" ? (
                  <span
                    className="task-review-integrity-pill"
                    data-tone="ok"
                    data-testid="review-integrity-pill"
                  >
                    Tests &amp; gates intact
                  </span>
                ) : null}
              </div>
              <span className="task-review-meta">
                <span className="task-review-meta-model" title={selectedRun.model}>
                  {formatModelDisplay(selectedRun.model, modelLabelMap)}
                </span>
                <span className="task-review-sha" title={selectedRun.commitSha}>
                  {selectedRun.commitSha.slice(0, 7)}
                </span>
                {!isViewingLatest && <span className="task-review-older-tag">Earlier run</span>}
              </span>
            </div>

            {(selectedRun.error || fallbackModel) && (
              <div className="task-review-run-error-box" data-testid="review-run-error-box" role="alert">
                {selectedRun.error && (
                  <p className="task-review-run-error">{selectedRun.error}</p>
                )}
                {fallbackModel && (
                  <button
                    type="button"
                    className="project-chat-pill-btn task-review-fallback-btn"
                    data-testid="review-retry-fallback-btn"
                    disabled={isRunning || starting || isMerged || task.running || task.commits === 0}
                    onClick={() => void handleStart(fallbackModel)}
                  >
                    {starting ? "Starting…" : `Retry with ${formatModelDisplay(fallbackModel, modelLabelMap)}`}
                  </button>
                )}
              </div>
            )}

            {selectedRun.tamperWarnings && selectedRun.tamperWarnings.length > 0 && (
              <div className="task-review-tamper-box" data-testid="review-tamper-warnings" role="alert">
                <h5 className="task-review-subheading">Test &amp; gate integrity warnings</h5>
                <ul className="task-review-tamper-list">
                  {selectedRun.tamperWarnings.map((warning, idx) => (
                    <li key={idx}>{warning}</li>
                  ))}
                </ul>
              </div>
            )}

            {selectedRound >= 2 &&
              selectedRun.status === "completed" &&
              selectedRun.verdict === "changes_requested" &&
              !isMerged &&
              isViewingLatest &&
              !isDeadlocked &&
              !showNoNewCommits && (
                <div className="task-review-banner task-review-banner-warn" data-testid="review-churn-notice" role="status">
                  <span>
                    Round {selectedRound} still has open issues — consider splitting the task or resetting the approach before running another automated round.
                  </span>
                </div>
              )}

            {selectedRun.summary && (
              <p className="task-review-summary" data-testid="review-summary">{selectedRun.summary}</p>
            )}

            {selectedRun.changeGroups && selectedRun.changeGroups.length > 0 && (
              <div className="task-review-tour" data-testid="review-change-groups">
                <h5 className="task-review-subheading">What changed ({selectedRun.changeGroups.length})</h5>
                <ul className="task-review-tour-list">
                  {selectedRun.changeGroups.map((group, idx) => (
                    <li key={idx} className="task-review-tour-item">
                      <div className="task-review-tour-title">{group.title}</div>
                      {group.summary && group.summary !== group.title && (
                        <p className="task-review-tour-summary">{group.summary}</p>
                      )}
                      {group.files && group.files.length > 0 && (
                        <div className="task-review-tour-files">
                          {group.files.map((file, fileIdx) => (
                            <span key={fileIdx} className="task-review-tour-file" title={file}>
                              {file}
                            </span>
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {(selectedRun.uiVerified !== undefined || (selectedRun.uiChecks && selectedRun.uiChecks.length > 0)) && (
              <div className="task-review-ui-checks" data-testid="review-ui-checks">
                {selectedRun.uiVerified !== undefined && (
                  <span
                    className="task-review-ui-badge"
                    data-verified={selectedRun.uiVerified ? "true" : "false"}
                  >
                    {selectedRun.uiVerified ? "Live UI verified" : "Live UI check failed"}
                    {selectedRun.uiVerifyMode
                      ? ` · ${selectedRun.uiVerifyMode === "headless" ? "Headless" : "Visible"}`
                      : ""}
                  </span>
                )}
                {selectedRun.uiChecks && selectedRun.uiChecks.length > 0 && (
                  <ul className="task-review-ui-list">
                    {selectedRun.uiChecks.map((check, idx) => (
                      <li key={idx}>{check}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {selectedRun.findings.length > 0 && selectedCounts && (
              <div className="task-review-findings" data-testid="review-findings">
                {selectedCounts.actionableCount === 0 ? (
                  <details className="task-review-nits-details" data-testid="review-nits-details">
                    <summary className="task-review-nits-summary">
                      Minor nits ({selectedCounts.nitCount})
                    </summary>
                    <ul className="task-review-finding-list">
                      {selectedRun.findings.map((finding, idx) => (
                        <li key={idx} className="task-review-finding-item" data-severity={finding.severity}>
                          <div className="task-review-finding-head">
                            <span className="task-review-severity" data-severity={finding.severity}>
                              {finding.severity}
                            </span>
                            {finding.file && (
                              <span className="task-review-finding-loc" title={`${finding.file}${finding.line ? `:${finding.line}` : ""}`}>
                                {finding.file}{finding.line ? `:${finding.line}` : ""}
                              </span>
                            )}
                          </div>
                          <div className="task-review-finding-title">{finding.title}</div>
                          {finding.detail && finding.detail !== finding.title && (
                            <p className="task-review-finding-detail">{finding.detail}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : (
                  <>
                    <h5 className="task-review-subheading">
                      Findings ({selectedRun.findings.length})
                    </h5>
                    <ul className="task-review-finding-list">
                      {selectedRun.findings.map((finding, idx) => (
                        <li key={idx} className="task-review-finding-item" data-severity={finding.severity}>
                          <div className="task-review-finding-head">
                            <span className="task-review-severity" data-severity={finding.severity}>
                              {finding.severity}
                            </span>
                            {finding.file && (
                              <span className="task-review-finding-loc" title={`${finding.file}${finding.line ? `:${finding.line}` : ""}`}>
                                {finding.file}{finding.line ? `:${finding.line}` : ""}
                              </span>
                            )}
                          </div>
                          <div className="task-review-finding-title">{finding.title}</div>
                          {finding.detail && finding.detail !== finding.title && (
                            <p className="task-review-finding-detail">{finding.detail}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}

            {selectedRun.screenshots.length > 0 && (
              <div className="task-review-screenshots" data-testid="review-screenshots">
                <h5 className="task-review-subheading">
                  Screenshots ({selectedRun.screenshots.length})
                </h5>
                <div className="task-review-shot-grid">
                  {selectedRun.screenshots.map((shot, idx) => {
                    const src = `data:${shot.mediaType};base64,${shot.base64}`;
                    const label = shot.caption || shot.name;
                    return (
                      <button
                        key={`${shot.name}-${idx}`}
                        type="button"
                        className="task-review-shot-card"
                        data-testid={`review-screenshot-${idx}`}
                        title={label}
                        onClick={() => setLightbox({ src, name: label })}
                      >
                        <img src={src} alt={label} className="task-review-shot-img" />
                        <span className="task-review-shot-caption">{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {((canSendFindings && !(selectedRun.sentBackAt && isSupersededRun)) || canPostToPr || isPostedToPr) && (() => {
              const showSend = Boolean(canSendFindings && !(selectedRun.sentBackAt && isSupersededRun));
              const bannerOwnsPrimarySend = Boolean(
                isViewingLatest && lifecycle?.showSendBack && !selectedRun.sentBackAt,
              );
              const sendSuperseded = Boolean(!selectedRun.sentBackAt && sendBlockedReason);
              const sendDemoted = Boolean(selectedRun.sentBackAt || sendSuperseded || bannerOwnsPrimarySend || isDeadlocked);
              const sendBtnClass = selectedRun.sentBackAt || sendSuperseded
                ? "project-chat-pill-btn task-review-send-btn task-review-sent-back-btn"
                : sendDemoted
                  ? "project-chat-pill-btn task-review-send-btn task-review-run-btn-secondary"
                  : "project-chat-pill-btn project-chat-pr-primary task-review-send-btn";
              const sendTitle = sendSuperseded
                ? (!isViewingLatest
                  ? "A newer review round exists. View the latest round before sending findings."
                  : "Newer commits exist since this review. Re-review the latest commit before sending findings.")
                : undefined;
              return (
                <div className="task-review-handoff">
                  {showSend && (
                    <button
                      type="button"
                      className={sendBtnClass}
                      data-testid="review-send-findings-btn"
                      data-prominence={sendDemoted ? "secondary" : "primary"}
                      data-recommended={recommendsSend && !bannerShowsSend && isViewingLatest && !selectedRun.sentBackAt && !sendSuperseded ? "true" : undefined}
                      data-sent-back={selectedRun.sentBackAt ? "true" : undefined}
                      data-superseded-send={sendSuperseded ? "true" : undefined}
                      disabled={Boolean(selectedRun.sentBackAt) || sendSuperseded || sendingBack}
                      title={sendTitle}
                      onClick={() => void handleSendBack(selectedRun)}
                    >
                      {selectedRun.sentBackAt
                        ? "Sent back ✓"
                        : sendSuperseded
                          ? sendBlockedReason
                          : "Send findings to task"}
                    </button>
                  )}
                  {canPostToPr && openPr && (
                    <button
                      type="button"
                      className="project-chat-pill-btn task-review-post-pr-btn"
                      data-testid="review-post-pr-btn"
                      disabled={postingPr || isRunning}
                      onClick={() => void handlePostToPr()}
                    >
                      {postingPr ? `Posting to PR #${openPr.number}…` : `Post to PR #${openPr.number}`}
                    </button>
                  )}
                  {isPostedToPr && (
                    selectedRun.postedUrl ? (
                      <a
                        className="task-review-posted-badge"
                        data-testid="review-posted-badge"
                        href={selectedRun.postedUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {openPr ? `Posted to PR #${openPr.number}` : "Posted to PR"}
                      </a>
                    ) : (
                      <span className="task-review-posted-badge" data-testid="review-posted-badge">
                        {openPr ? `Posted to PR #${openPr.number}` : "Posted to PR"}
                      </span>
                    )
                  )}
                </div>
              );
            })()}
          </section>
        );
        return isSupersededRun ? (
          <details className="task-review-superseded" data-testid="review-superseded-details">
            <summary className="task-review-superseded-summary">
              Previous round (Round {selectedRound} — superseded)
            </summary>
            {verdictCard}
          </details>
        ) : verdictCard;
      })()}

      {/* Live follow-up stream directly below the verdict card (no layout jump on completion) */}
      {selectedRun && isFollowUpRunning && (
        <section className="task-review-live" data-testid="review-live-stream" aria-label="Live follow-up activity">
          <div className="task-review-live-head" role="status">
            <span className="project-chat-task-spinner" aria-hidden="true" />
            <span className="task-review-live-title">
              Following up with {formatModelDisplay(selectedRun.model, modelLabelMap)}…
            </span>
            <span className="task-review-sha">{selectedRun.commitSha.slice(0, 7)}</span>
          </div>
          <div className="task-review-feed" ref={liveFeedRef}>
            {followUpItems.length === 0 ? (
              <p className="project-chat-details-muted">Sending follow-up…</p>
            ) : (
              followUpItems.map((item) => item.kind === "tools" ? (
                <ToolGroupRow key={item.id} tools={item.tools} />
              ) : (
                <MessageRow
                  key={item.message.id}
                  message={item.message}
                  provider={item.message.role === "assistant"
                    ? (item.message.model ? providerName(item.message.model) : activeProvider)
                    : ""}
                  showProvider={item.showProvider}
                  streaming={null}
                  reducedMotion={reducedMotion}
                  scrollToTail={scrollLiveToTail}
                  openImage={openImage}
                />
              ))
            )}
          </div>
        </section>
      )}

      {/* Visible follow-up thread + composer directly below the verdict card */}
      {selectedRun && selectedRun.status === "completed" && followUpItems.length > 0 && (
        <section className="task-review-followup-thread" data-testid="review-followup-thread" aria-label="Review follow-up">
          <h5 className="task-review-subheading">Follow-up</h5>
          <div className="task-review-feed">
            {followUpItems.map((item) => item.kind === "tools" ? (
              <ToolGroupRow key={item.id} tools={item.tools} />
            ) : (
              <MessageRow
                key={item.message.id}
                message={item.message}
                provider={item.message.role === "assistant"
                  ? (item.message.model ? providerName(item.message.model) : activeProvider)
                  : ""}
                showProvider={item.showProvider}
                streaming={null}
                reducedMotion={reducedMotion}
                scrollToTail={scrollLiveToTail}
                openImage={openImage}
              />
            ))}
          </div>
        </section>
      )}

      {!isMerged && selectedRun && selectedRun.status === "completed" && (
        <form
          className="task-review-followup"
          data-testid="review-followup-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleFollowUpSubmit();
          }}
        >
          <textarea
            className="task-review-followup-input"
            data-testid="review-followup-input"
            rows={2}
            value={followUpText}
            disabled={Boolean(followUpDisabledReason) || sendingReply}
            placeholder={followUpDisabledReason ?? "Ask a follow-up or push back on a finding…"}
            aria-label="Ask reviewer a follow-up question"
            onChange={(event) => setFollowUpText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void handleFollowUpSubmit();
              }
            }}
          />
          <div className="task-review-followup-actions">
            <button
              type="submit"
              className="project-chat-pill-btn project-chat-pr-primary task-review-followup-send"
              data-testid="review-followup-send-btn"
              disabled={!canSendFollowUp}
            >
              {sendingReply ? "Sending…" : "Ask reviewer"}
            </button>
          </div>
        </form>
      )}

      {/* Collapsible full transcript for completed / finished runs */}
      {selectedRun && selectedRun.status !== "running" && selectedRun.messages.length > 0 && (
        <section className="task-review-transcript" data-testid="review-transcript-section">
          <button
            type="button"
            className="task-review-transcript-toggle"
            data-testid="review-transcript-toggle"
            aria-expanded={transcriptOpen}
            onClick={() => setTranscriptOpen((open) => !open)}
          >
            <span>{transcriptOpen ? "▾" : "▸"} Review transcript ({selectedRun.messages.length} {selectedRun.messages.length === 1 ? "item" : "items"})</span>
          </button>
          {transcriptOpen && (
            <div className="task-review-feed task-review-feed-collapsed" data-testid="review-transcript-body">
              {selectedRunItems.map((item) => item.kind === "tools" ? (
                <ToolGroupRow key={item.id} tools={item.tools} />
              ) : (
                <MessageRow
                  key={item.message.id}
                  message={item.message}
                  provider={item.message.role === "assistant"
                    ? (item.message.model ? providerName(item.message.model) : activeProvider)
                    : ""}
                  showProvider={item.showProvider}
                  streaming={null}
                  reducedMotion={reducedMotion}
                  scrollToTail={scrollLiveToTail}
                  openImage={openImage}
                />
              ))}
            </div>
          )}
        </section>
      )}

      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}
