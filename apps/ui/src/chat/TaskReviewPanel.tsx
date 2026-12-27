import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectChatMessage, ProjectChatModel, TaskOffBranch } from "../../../../shared/contracts/project-chat";
import type {
  TaskReviewBrowserMode,
  TaskReviewEffort,
  TaskReviewFinding,
  TaskReviewLane,
  TaskReviewRun,
  TaskReviewSnapshot,
  TaskReviewStreamEvent,
  TaskReviewSummary,
} from "../../../../shared/contracts/review";
import { reviewSendBackHeader, SEND_BACK_IDLE_REASON, sendBackStoppedReason, verdictLabel } from "../../../../shared/review-recommendation.js";
import { reviewChangedDuringSentence, taskWorkingReason } from "../../../../shared/review-coverage.js";
import { keepLoadedTranscript, reviewMessageCount, withLoadedTranscript } from "../../../../shared/review-transcript.js";
import { providerDisplayName } from "../../../../shared/model-display.js";
import {
  actionableFindings, countActionableFindings, detectNoNewCommits, excerpt, findingLines, findingLocation,
  findingsOverlap, formatFindingsForTask, previousCompletedRound, reviewDecisionEvidence, reviewedSameWork, runRoundNumber,
  summaryFromSnapshot,
} from "../../../../shared/review-evidence.js";
// The round comparisons and the findings message live in `shared`, where the Bridge reads them too.
export {
  actionableFindings, countActionableFindings, detectNoNewCommits, detectReviewDeadlock, formatFindingsForTask,
  previousCompletedRound, reviewedSameWork, runRoundNumber, summaryFromSnapshot,
  type ActionableFindingsCount, type ReviewDeadlockInfo, type ReviewNoNewCommitsInfo,
} from "../../../../shared/review-evidence.js";
export { REVIEW_SEND_BACK_PREFIX, verdictLabel } from "../../../../shared/review-recommendation.js";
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
  getTaskReviewTranscript,
  postTaskReviewToPr,
  replyTaskReview,
  resolveUiVerifyMode,
  setTaskReviewLane,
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
import {
  RecommendationLine,
  recommendForTask,
  SEND_AGAIN_LABEL,
  type DecisionCardActions,
  type ReviewEvidence,
  type ReviewRoundLead,
  type ShownRecommendation,
} from "./reviewRecommendation";
import {
  ImageLightbox,
  MessageRow,
  ToolActivity,
  groupTranscript,
} from "./TranscriptView";
import { useConfirmDialog } from "../components/ConfirmDialog";
import type { PlanActions } from "./PlanActions";
import { PlanRecovery, planGap, planGapConfirm, planGapSentence, stalledPlanGap } from "./planGap";
import { nothingCommitted } from "./commitBlocked";
import { OFF_BRANCH_FIX, offBranchSentence } from "./taskBranch";
import { VisualProofStrip, type TaskVisualProof } from "./VisualProof";
import { ModelOptions } from "../models/ModelOptions";
import "./taskReviewPanel.css";

/* ------------------------------------------------------------------ */
/*  Pure helpers (exported for unit tests and TaskDetailsDrawer)       */
/* ------------------------------------------------------------------ */

import { countNoun, reviewRoundName, type ReviewSeverity } from "./reviewStatus";
export { describeReviewStatus, type ReviewStatusBadge, type ReviewStatusKind } from "./reviewStatus";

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
      label: warningCount
        ? `${countNoun(blockerCount, "blocker")} · ${countNoun(warningCount, "warning")}`
        : countNoun(blockerCount, "blocker"),
    };
  }
  return {
    tone: "warn",
    count: warningCount,
    blockerCount: 0,
    warningCount,
    label: countNoun(warningCount, "warning"),
  };
}

export type ReviewLifecycleStage =
  | "running"
  | "sent_back"
  /** Sent, and the turn that carried the findings failed or was stopped: they can be sent again. */
  | "sent_back_stopped"
  | "fixes_ready"
  | "replied_no_commits"
  | "ready_to_rereview"
  | "approved"
  | "advisory"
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
  const roundName = reviewRoundName(latest.kind, round);
  const sinceName = latest.kind === "conflict_check" ? "the conflict check" : roundName;
  const shortCommit = latest.commitSha.slice(0, 7);
  const shortHead = snapshot?.headSha ? snapshot.headSha.slice(0, 7) : null;
  const counts = countActionableFindings(latest.findings);

  if (latest.status === "running") {
    return {
      stage: "running",
      tone: "accent",
      round,
      title: latest.kind === "conflict_check" ? "Checking the conflict resolution" : round > 1 ? `Re-reviewing · Round ${round}` : "Reviewing · Round 1",
      detail: `Reviewing commit ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: false,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  // Post-send-back outcomes: (a) working, (b) fixes ready (new commit, or uncommitted changes after a finished task turn), (c) replied with no changes, (d) waiting
  const approved = latest.verdict === "approve" && !counts.blockerCount;
  // Out of date at the commit it covered: what changed is what the review has to be compared with.
  const elsewhere = Boolean(snapshot?.stale && !latest.changedDuring && snapshot.headSha === latest.commitSha);

  // The copy changed while this review ran. The result is kept to be read, and said once, here: it is a
  // review of an older state, so the next step is another review whatever this one found.
  if (!ctx.merged && latest.status === "completed" && latest.changedDuring) {
    return {
      stage: "ready_to_rereview",
      tone: "warn",
      round,
      title: `Review out of date · ${roundName}`,
      detail: reviewChangedDuringSentence(latest.changedDuring, latest.commitSha),
      commitSha: shortCommit,
      nextCommitSha: shortHead && shortHead !== shortCommit ? shortHead : null,
      showRerun: true,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: true,
    };
  }
  if (!ctx.merged && latest.sentBackAt && (!approved || ctx.taskRunning || snapshot?.stale || ctx.hasUncommitted)) {
    if (ctx.taskRunning) {
      return {
        stage: "sent_back",
        tone: "accent",
        round,
        title: "Sent back to task — working on fixes…",
        detail: `${roundName} findings sent back (${(latest.sentBackCommit ?? latest.commitSha).slice(0, 7)})`,
        commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
        showRerun: false,
        rerunLabel: "Re-review",
        showSendBack: false,
        superseded: false,
      };
    }

    if ((snapshot?.stale && shortHead && !elsewhere) || (ctx.hasUncommitted && ctx.repliedAfterSendBack)) {
      return {
        stage: "fixes_ready",
        tone: "warn",
        round,
        title: "Fixes ready",
        detail: snapshot?.stale && shortHead
          ? `Task committed fixes since ${sinceName} (${shortCommit} → ${shortHead})`
          : `Task updated files since ${sinceName} (uncommitted changes in copy)`,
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
        tone: "warn",
        round,
        title: "Task replied (no new commits)",
        detail: "Check the task reply against the open findings.",
        commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
        showRerun: true,
        rerunLabel: "Review updates",
        showSendBack: false,
        superseded: false,
      };
    }

    // How the hand-off stands is the Bridge's own reading, for exactly this send. At rest with the findings
    // still open is said in amber with the blocker named: a grey "sent back" read as "nothing to do".
    const standing = snapshot?.sendBack?.at === latest.sentBackAt ? snapshot.sendBack : undefined;
    const open = counts.blockerCount > 0 ? ` · ${countNoun(counts.blockerCount, "blocker")} open` : "";
    if (standing?.state === "stopped" && !snapshot?.stale) {
      return {
        stage: "sent_back_stopped",
        tone: "warn",
        round,
        title: `Findings not worked on${open}`,
        detail: sendBackStoppedReason(standing),
        commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
        showRerun: false,
        rerunLabel: "Re-review",
        showSendBack: true,
        superseded: false,
      };
    }
    if (standing?.state === "idle") {
      return {
        stage: "replied_no_commits",
        tone: "warn",
        round,
        title: `No fix committed${open}`,
        detail: SEND_BACK_IDLE_REASON,
        commitSha: (latest.sentBackCommit ?? latest.commitSha).slice(0, 7),
        showRerun: true,
        rerunLabel: "Review updates",
        showSendBack: false,
        superseded: false,
      };
    }

    return {
      stage: "sent_back",
      tone: "muted",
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
      title: elsewhere ? "The review no longer covers this task" : `New commits since ${sinceName}`,
      detail: elsewhere
        ? "It was compared with something other than what this task merges into. Review it again before merging."
        : `${shortCommit} → ${shortHead}`,
      commitSha: shortCommit,
      nextCommitSha: elsewhere ? null : shortHead,
      showRerun: true,
      rerunLabel: elsewhere ? "Review again" : "Review updates",
      showSendBack: false,
      superseded: true,
    };
  }

  if (latest.status === "failed") {
    return {
      stage: "failed",
      tone: "danger",
      round,
      title: `Review failed · ${roundName}`,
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
      tone: "warn",
      round,
      title: `Review canceled · ${roundName}`,
      detail: `Commit ${shortCommit}`,
      commitSha: shortCommit,
      showRerun: !ctx.merged,
      rerunLabel: "Re-review",
      showSendBack: false,
      superseded: false,
    };
  }

  if (approved && counts.warningCount && !latest.sentBackAt) {
    return {
      stage: "advisory",
      tone: "warn",
      round,
      title: `Approved with ${counts.warningCount} advisory ${counts.warningCount === 1 ? "warning" : "warnings"}`,
      detail: `${roundName}`,
      commitSha: shortCommit,
      showRerun: false,
      rerunLabel: "Re-review",
      showSendBack: !ctx.merged,
      superseded: false,
    };
  }

  if (approved) {
    return {
      stage: "approved",
      tone: "ok",
      round,
      title: `Approved · ${roundName}`,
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
    // The colour is the worst open finding. Amber never stands for "a decision is needed".
    const tone = counts.blockerCount > 0 ? "danger" : "warn";
    const summaryParts: string[] = [];
    if (counts.blockerCount > 0) summaryParts.push(countNoun(counts.blockerCount, "blocker"));
    if (counts.warningCount > 0) summaryParts.push(countNoun(counts.warningCount, "warning"));
    return {
      stage: "changes_requested",
      tone,
      round,
      title: counts.blockerCount > 0 || latest.verdict === "changes_requested"
        ? `Changes requested · ${roundName}`
        : `Warnings · ${roundName}`,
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
    tone: "warn",
    round,
    title: `${verdictLabel(latest.verdict)} · ${roundName}`,
    detail: latest.resultIssue || (latest.verdict === "comment"
      ? "The reviewer left a comment without approving the changes."
      : "The review ended without a usable verdict."),
    commitSha: shortCommit,
    showRerun: !ctx.merged,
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
      ? (run.kind === "conflict_check" ? "Running" : roundNumber > 1 ? "Re-reviewing" : "Reviewing")
      : run.status === "completed"
        ? verdictLabel(run.verdict)
        : run.status === "failed"
          ? "Failed"
          : "Canceled";
    // A conflict check has no round of its own, so it is named, not numbered.
    steps.push(`${run.kind === "conflict_check" ? "Conflict check" : `R${roundNumber}`} ${statusText}`);
    if (run.sentBackAt) {
      steps.push("Sent back");
    }
  }
  return steps;
}

export function formatModelDisplay(modelId: string, modelLabelMap: ReadonlyMap<string, string>): string {
  return formatProviderModelLabel(modelId, { preferredLabel: modelLabelMap.get(modelId) });
}

export type FindingRoundStatus = "new" | "open" | "fixed";

export interface RoundFindings {
  /** This round's findings, open blockers first, each compared with the round before. `status` is null
   *  when there is no earlier round to compare with. */
  readonly current: readonly { readonly finding: TaskReviewFinding; readonly status: "new" | "open" | null }[];
  /** Blockers and warnings of the round before that this round, on changed work, did not raise again. */
  readonly fixed: readonly TaskReviewFinding[];
}

const SEVERITY_RANK: Record<TaskReviewFinding["severity"], number> = { blocker: 0, warning: 1, nit: 2 };

/**
 * Sorts a round's findings and labels each against the completed round before it. Display only. The match
 * is `findingsOverlap`: the files must not differ and the titles must be alike. A shared line alone is not
 * a match, because a fix can put a new defect where the old one was; when unsure a finding is new.
 */
export function compareRoundFindings(run: TaskReviewRun, previous: TaskReviewRun | null | undefined): RoundFindings {
  const sorted = [...run.findings].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  if (!previous || run.status !== "completed") {
    return { current: sorted.map((finding) => ({ finding, status: null })), fixed: [] };
  }
  return {
    current: sorted.map((finding) => ({
      finding,
      status: previous.findings.some((prior) => findingsOverlap(finding, prior)) ? "open" as const : "new" as const,
    })),
    // The same work reviewed twice changed nothing, so a finding left out was not fixed.
    fixed: reviewedSameWork(run, previous)
      ? []
      : actionableFindings(previous.findings).filter((prior) => !run.findings.some((finding) => findingsOverlap(finding, prior))),
  };
}

function findingCountPhrase(
  findings: RoundFindings["current"],
  severity: "blocker" | "warning",
): string {
  const mine = findings.filter((item) => item.finding.severity === severity);
  if (mine.length === 0) return "";
  const fresh = mine.filter((item) => item.status === "new").length;
  if (mine[0]!.status === null) return countNoun(mine.length, severity);
  if (fresh === mine.length) return `${mine.length} new ${severity}${mine.length === 1 ? "" : "s"}`;
  if (fresh === 0) return `${countNoun(mine.length, severity)} still open`;
  return `${countNoun(mine.length, severity)} (${fresh} new)`;
}

/**
 * The review's rounds for the recommendation card, newest first: the latest round's verdict and top
 * finding, then one line per earlier round with how it ended (`Round 1 · 2 warnings, fixed`).
 */
export function describeReviewRounds(
  history: readonly TaskReviewRun[],
  top?: TaskReviewFinding,
): { latestRound: ReviewRoundLead; earlierRounds: string[] } | null {
  const latest = history[0];
  if (!latest || latest.status !== "completed") return null;
  const compared = compareRoundFindings(latest, previousCompletedRound(history, 0));
  const finding = top ?? compared.current.find((item) => item.finding.severity !== "nit")?.finding;
  const headline = [findingCountPhrase(compared.current, "blocker"), findingCountPhrase(compared.current, "warning")]
    .filter(Boolean).join(", ") || verdictLabel(latest.verdict);
  const location = finding ? findingLocation(finding) : "";
  const title = excerpt(finding ? (finding.title || finding.detail) : latest.summary, 140);
  const severity: ReviewSeverity = finding?.severity === "blocker" ? "blocker" : finding?.severity === "warning" ? "warning" : "none";
  const latestOpen = actionableFindings(latest.findings);
  const earlierRounds = history.slice(1, 3).map((run, offset) => {
    const label = reviewRoundName(run.kind, runRoundNumber(run, history, offset + 1));
    if (run.status !== "completed") return `${label} · ${run.status === "failed" ? "Failed" : "Canceled"}`;
    const { blockerCount, warningCount } = countActionableFindings(run.findings);
    const counts = [blockerCount ? countNoun(blockerCount, "blocker") : "", warningCount ? countNoun(warningCount, "warning") : ""]
      .filter(Boolean).join(", ");
    if (!counts) return `${label} · ${verdictLabel(run.verdict)}`;
    const stillOpen = actionableFindings(run.findings)
      .filter((prior) => latestOpen.some((finding) => findingsOverlap(finding, prior))).length;
    const outcome = stillOpen === 0
      ? (reviewedSameWork(run, latest) ? "not raised again" : "fixed")
      : stillOpen === blockerCount + warningCount ? "still open" : `${stillOpen} still open`;
    return `${label} · ${counts}, ${outcome}`;
  });
  return {
    latestRound: { round: runRoundNumber(latest, history, 0), ...(latest.kind ? { kind: latest.kind } : {}), headline, severity, ...(location ? { location } : {}), ...(title ? { title } : {}) },
    earlierRounds,
  };
}

/** What the latest round means for the next step, with the rounds around it described for the card. */
export function reviewEvidence(snapshot: TaskReviewSnapshot): ReviewEvidence {
  const { evidence, finding } = reviewDecisionEvidence(snapshot);
  // An empty result means there is nothing current to decide about: no rounds to describe either.
  if (Object.keys(evidence).length === 0 && !finding) return evidence;
  return { ...evidence, ...(describeReviewRounds(snapshot.history, finding) ?? {}) };
}

export function laneLabel(lane: TaskReviewLane): string {
  if (lane === "fast") return "Fast";
  if (lane === "deep") return "Deep";
  return "Standard";
}

export function formatTargetedFixForTask(run: TaskReviewRun): string {
  const blockers = run.findings.filter((finding) => finding.severity === "blocker");
  const targets = blockers.length > 0 ? blockers : actionableFindings(run.findings);
  const lines = [
    reviewSendBackHeader(run),
    "",
    "Targeted fix only: address the open blocker(s) below without unrelated refactors or scope expansion.",
  ];
  if (targets.length > 0) {
    lines.push("", "Open blockers:");
    lines.push(...findingLines(targets));
  } else if (run.summary.trim()) {
    lines.push("", `Summary: ${run.summary.trim()}`);
  }
  return lines.join("\n");
}

export function formatRethinkPrompt(run: TaskReviewRun | null, issue?: string): string {
  const focus = issue?.trim() || run?.summary.trim() || "the open review blockers";
  return `Let's pause the review loop and rethink our approach for: ${focus}. Explain the trade-offs and propose the simplest clean fix before making more edits.`;
}

export function pickAlternateModel(
  currentModel: string | null | undefined,
  availableModels: readonly ProjectChatModel[],
  preferredModel?: string | null,
): ProjectChatModel | null {
  const current = currentModel?.trim() || "";
  const candidates = availableModels.filter((item) => item.id && item.id !== current);
  if (candidates.length === 0) return null;
  if (preferredModel && preferredModel !== current) {
    const preferred = candidates.find((item) => item.id === preferredModel);
    if (preferred) return preferred;
  }
  if (current) {
    const currentProvider = providerName(current);
    const otherProvider = candidates.find((item) => providerName(item.id) !== currentProvider);
    if (otherProvider) return otherProvider;
  }
  return candidates[0] ?? null;
}

const FINDING_STATUS_LABEL: Record<FindingRoundStatus, string> = { new: "new this round", open: "still open", fixed: "fixed" };

function FindingItem({ finding, status, title }: { finding: TaskReviewFinding; status: FindingRoundStatus | null; title?: string }) {
  return (
    <li className="task-review-finding-item" data-severity={finding.severity} data-round-status={status ?? undefined}>
      <div className="task-review-finding-head">
        <span className="task-review-severity" data-severity={finding.severity}>{finding.severity}</span>
        {status && (
          <span className="task-review-finding-status" data-round-status={status} data-testid="review-finding-status" title={title}>
            {FINDING_STATUS_LABEL[status]}
          </span>
        )}
        <span className="task-review-finding-loc">{findingLocation(finding)}</span>
      </div>
      <div className="task-review-finding-title">{finding.title}</div>
      {status !== "fixed" && finding.detail && finding.detail !== finding.title && (
        <p className="task-review-finding-detail">{finding.detail}</p>
      )}
      {status !== "fixed" && finding.suggestedFix && (
        <p className="task-review-finding-detail"><strong>Suggested fix</strong> · {finding.suggestedFix}</p>
      )}
    </li>
  );
}

function ReviewFindings({ run, round, earlier, previous }: {
  run: TaskReviewRun; round: number; earlier: boolean; previous: TaskReviewRun | null;
}) {
  const compared = useMemo(() => compareRoundFindings(run, previous), [run, previous]);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  // Quote every line, including embedded newlines. Pasting this into a draft
  // must never match a send-back header, even for another round on the same SHA.
  const reference = [
    `${earlier ? "Earlier review" : "Review"} · ${reviewRoundName(run.kind, round)} · ${run.commitSha.slice(0, 7)} · ${verdictLabel(run.verdict)}`,
    ...findingLines(run.findings),
  ].join("\n").replace(/^/gm, "> ");
  async function copy() {
    try {
      await navigator.clipboard.writeText(reference);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
    }
  }
  const list = (
    <ul className="task-review-finding-list">
      {compared.current.map(({ finding, status }, idx) => (
        <FindingItem key={idx} finding={finding} status={status} />
      ))}
    </ul>
  );
  // Last round's findings this round no longer raises: one dimmed line each, after the open ones.
  const fixed = compared.fixed.length > 0 && (
    <ul className="task-review-finding-list" data-testid="review-findings-fixed" aria-label="Fixed since the round before">
      {compared.fixed.map((finding, idx) => (
        <FindingItem key={idx} finding={finding} status="fixed" title={`Raised in the round before, not raised again in ${run.kind === "conflict_check" ? "the conflict check" : `Round ${round}`}`} />
      ))}
    </ul>
  );
  return (
    <div className="task-review-findings" data-testid="review-findings">
      <div className="task-review-finding-head">
        <h5 className="task-review-subheading">Findings ({run.findings.length})</h5>
        <button type="button" className="project-chat-pill-btn" data-testid="review-copy-findings" onClick={() => void copy()}>
          {copyState === "copied" ? "Copied" : "Copy findings"}
        </button>
      </div>
      {copyState === "manual" && (
        <label className="task-review-label">
          Clipboard unavailable. Select and copy these findings.
          <textarea readOnly rows={5} value={reference} onFocus={event => event.currentTarget.select()} />
        </label>
      )}
      {run.findings.every(finding => finding.severity === "nit") ? (
        <details className="task-review-nits-details" data-testid="review-nits-details">
          <summary className="task-review-nits-summary">Minor nits ({run.findings.length})</summary>
          {list}
        </details>
      ) : list}
      {fixed}
    </div>
  );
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
  if (!Array.isArray(next?.history)) {
    next = { ...next, history: [], historyUnavailable: !next?.latest };
  }
  const candidate = next.latest ?? next.history[0] ?? null;
  if (candidate) {
    if (prev?.latest && olderReview(candidate, prev.latest)) return prev;
    // A reconnect can return an older history than the one already on screen.
    if (prev?.latest && prev.history.slice(1).some((run) => run.id === candidate.id)) return prev;
    const sameWork = candidate.commitSha === next.headSha || next.syncedWithBase;
    // A short form leaves the reviewers' transcripts out: one already on screen stays.
    const held = prev ? [prev.latest, ...prev.history] : [];
    const keep = (run: TaskReviewRun) => run.messagesOmitted ? keepLoadedTranscript(held.find((item) => item?.id === run.id), run) : run;
    const latest = keep(candidate);
    return {
      ...next,
      latest,
      history: [latest, ...next.history.filter((run) => run.id !== candidate.id).map(keep)],
      stale: next.stale || Boolean(next.headSha && !sameWork),
    };
  }
  if (!prev) return next;

  const prevRuns = prev.history.length > 0 ? prev.history : (prev.latest ? [prev.latest] : []);
  const prevPersisted = prevRuns.filter((run) => run.status !== "running");
  if (prevPersisted.length > 0) {
    const latest = prevPersisted[0]!;
    const headSha = next.headSha ?? prev.headSha;
    const sameCommit = Boolean(headSha && latest.commitSha === headSha);
    const verifiedSameDiff = Boolean(headSha && !sameCommit && prev.syncedWithBase && prev.headSha === headSha);
    const stale = headSha
      ? (!sameCommit && !verifiedSameDiff)
      : prev.stale;
    return {
      ...next,
      latest,
      history: prevPersisted,
      historyUnavailable: true,
      headSha,
      stale,
      ...(verifiedSameDiff ? { syncedWithBase: true } : prev.syncedWithBase && !stale ? { syncedWithBase: true } : {}),
    };
  }
  return next;
}

/** Rounds order distinct runs. Revisions order changes within a run, including a follow-up
 * that temporarily returns to running. Legacy runs have only timestamps and handoff state. */
export function olderReview(incoming: TaskReviewRun | TaskReviewSummary, current: TaskReviewRun | TaskReviewSummary): boolean {
  if (incoming.id !== current.id) {
    if (incoming.round && current.round) return incoming.round < current.round;
    if ("startedAt" in incoming && "startedAt" in current) return Date.parse(incoming.startedAt) < Date.parse(current.startedAt);
  } else {
    if (incoming.revision !== current.revision) return (incoming.revision ?? 0) < (current.revision ?? 0);
    if (current.sentBackAt && !incoming.sentBackAt) return true;
    if (current.finishedAt && !incoming.finishedAt && current.status !== "running" && incoming.status === "running") {
      return !("messages" in incoming && "messages" in current && reviewMessageCount(incoming) > reviewMessageCount(current));
    }
  }
  return Date.parse(incoming.finishedAt ?? "") < Date.parse(current.finishedAt ?? "");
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
      if (event.run && (existing || snapshot.latest) && olderReview(event.run, (existing ?? snapshot.latest)!)) return snapshot;
      const updatedRun: TaskReviewRun | null = event.run
        ? {
          ...event.run,
          // Preserve streamed messages if the status event arrived with an empty list.
          messages: event.run.messages.length > 0 ? event.run.messages : (existing?.messages ?? []),
          ...(event.run.messages.length === 0 && existing?.messagesOmitted
            ? { messagesOmitted: existing.messagesOmitted, ...(existing.messagesOmittedKey ? { messagesOmittedKey: existing.messagesOmittedKey } : {}) }
            : {}),
        }
        : existing
          ? { ...existing, status: event.status, verdict: null, recommendation: undefined, findings: [], summary: "" }
          : null;
      if (!updatedRun) return snapshot;
      const rest = snapshot.history.filter((run) => run.id !== updatedRun.id);
      const history = existing
        ? snapshot.history.map((run) => run.id === updatedRun.id ? updatedRun : run)
        : [updatedRun, ...rest];
      const latest = history[0] ?? updatedRun;
      const newRound = latest.id !== snapshot.latest?.id;
      const headSha = newRound && latest.status === "running" ? latest.commitSha : snapshot.headSha;
      const sameCommit = Boolean(headSha && latest.commitSha === headSha);
      const stale = latest.id === snapshot.latest?.id
        ? Boolean(snapshot.stale)
        : Boolean(headSha && !sameCommit);
      const syncedWithBase = !stale && !sameCommit && latest.id === snapshot.latest?.id
        ? Boolean(snapshot.syncedWithBase)
        : false;
      const nextFallbackModel = latest.id === updatedRun.id
        ? (updatedRun.status === "failed" ? (updatedRun.nextFallbackModel ?? snapshot.nextFallbackModel ?? null) : null)
        : (snapshot.nextFallbackModel ?? null);
      return {
        ...snapshot,
        headSha,
        repliedAfterSendBack: newRound ? undefined : snapshot.repliedAfterSendBack,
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

export interface LiveReview {
  summary: TaskReviewSummary | null;
  latestRun: TaskReviewRun | null;
  evidence: ReviewEvidence;
  repliedAfterSendBack: boolean;
  reviewerAvailable: boolean;
  busy: boolean;
  lane: TaskReviewLane;
  suggestedLane: TaskReviewLane;
  suggestedLaneReason: string | null;
  laneOverride: TaskReviewLane | null;
}

export interface TaskReviewPanelProps {
  readonly planActions?: PlanActions;
  readonly advisoryShip?: { label: string; onClick: () => void; baseUpdate?: string } | undefined;
  readonly statusHead?: string | null;
  readonly refreshTick?: number;
  readonly retryTick?: number;
  readonly onLiveChange?: (live: LiveReview | null) => void;
  readonly project: string;
  readonly session: string;
  readonly task: ChatSessionSummary;
  readonly merged?: boolean;
  readonly hasUncommitted?: boolean;
  /** The commit that was not made (refused, or waiting for the person's OK), as the drawer resolved it from the
   *  newest status read, so this card and the Pull Request card agree; `null` says the drawer looked and there is
   *  none. Left out, the task's own list entry decides. */
  readonly commitFailure?: ChatSessionSummary["commitFailure"] | null;
  /** Where the task's copy is when not on its branch, as the drawer resolved it. Left out, the task's own
   *  list entry decides; `null` says the drawer looked and the copy is on its branch. */
  readonly offBranch?: TaskOffBranch | null | undefined;
  /** The task's one recommended next action, computed by the drawer from the whole task state.
   *  Shown above this panel's buttons when `showRecommendation` is true; the button it names gets a quiet emphasis. */
  readonly recommendation?: ShownRecommendation | null | undefined;
  /** Whether to render the recommendation line inside this panel (defaults to true). */
  readonly showRecommendation?: boolean | undefined;
  /** The task's screenshots, read by the drawer. Shown first, above every review control. */
  readonly visualProof?: TaskVisualProof | null | undefined;
  /** Optional Decision Card action handlers when rendered standalone or with drawer actions. */
  readonly decisionActions?: DecisionCardActions | undefined;
  readonly availableModels?: readonly ProjectChatModel[];
  readonly onSendFindings?: ((formattedText: string, reviewId?: string) => void) | undefined;
}

export function TaskReviewPanel({
  planActions,
  project,
  session,
  task,
  merged,
  hasUncommitted = false,
  commitFailure,
  offBranch: offBranchProp,
  advisoryShip,
  recommendation,
  showRecommendation = true,
  visualProof,
  decisionActions,
  availableModels = [],
  onSendFindings,
  statusHead,
  refreshTick,
  retryTick,
  onLiveChange,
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
  const [savingLane, setSavingLane] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [postingPr, setPostingPr] = useState(false);
  const [turnFinishedAfterSendBackForId, setTurnFinishedAfterSendBackForId] = useState<string | null>(null);
  const [selectedModelOverride, setSelectedModelOverride] = useState<string | null>(null);
  const [effortOverride, setEffortOverride] = useState<TaskReviewEffort | null>(null);
  const [verifyUiOverride, setVerifyUiOverride] = useState<boolean | null>(null);
  const [uiVerifyModeOverride, setUiVerifyModeOverride] = useState<TaskReviewBrowserMode | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [transcriptError, setTranscriptError] = useState<{ runId: string; message: string } | null>(null);
  const [transcriptRetry, setTranscriptRetry] = useState(0);
  const [lightbox, setLightbox] = useState<ShownImage | null>(null);
  const { confirm: confirmStart, dialog: startConfirmDialog } = useConfirmDialog();

  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, prefersReducedMotion);
  const liveFeedRef = useRef<HTMLDivElement>(null);
  const prevTaskRunningRef = useRef<boolean>(Boolean(task.running));
  const streamSequence = useRef(0);
  const [refreshPending, setRefreshPending] = useState(false);
  const latestRunRef = useRef<TaskReviewRun | null>(null);
  const modelSelectId = useId();
  const historySelectId = useId();
  const laneLabelId = useId();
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
    setSavingLane(false);
    setSendingReply(false);
    setFollowUpText("");
    setPostingPr(false);
    setTurnFinishedAfterSendBackForId(null);
    setSelectedModelOverride(null);
    setEffortOverride(null);
    setVerifyUiOverride(null);
    setUiVerifyModeOverride(null);
    setSelectedRunId(null);
    setTranscriptOpen(false);
    setTranscriptError(null);
    setLightbox(null);
    prevTaskRunningRef.current = Boolean(task.running);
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

    // The stream reopens by itself after a drop and when the person returns to the page (`LiveStream`), and
    // every open starts with a snapshot, so a review that moved on while a phone had the app in the
    // background is current again without a refresh.
    const url = taskReviewStreamUrl(project, session);
    const stream = new LiveStream({
      open: (attempt, beat) => consumeReviewStream(url, attempt, (event) => {
        if (!attempt.aborted) onStreamEvent(event);
      }, beat),
      onDrop: (failure) => !bridgeRefusal(failure),
    });
    function onStreamEvent(event: TaskReviewStreamEvent) {
      if (signal.aborted) return;
      if (event.type === "error") {
        setStreamError(event.message || "Review stream error.");
        return;
      }
      if (event.type === "snapshot" || event.type === "status") {
        streamSequence.current++;
        setRefreshPending(false);
        setLoading(false);
        setLoadError(null);
        setStreamError(null);
      }
      if (event.type === "status" && (event.status === "running" || event.run?.followUpRunning)) {
        if (!event.run || !latestRunRef.current || !olderReview(event.run, latestRunRef.current)) setSelectedRunId(event.reviewId);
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

  const latestSummary = useMemo(() => summaryFromSnapshot(snapshot), [snapshot]);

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
  const suggestedLane: TaskReviewLane = snapshot?.suggestedLane ?? "standard";
  const laneOverride: TaskReviewLane | null = snapshot?.laneOverride ?? null;
  const effectiveLane: TaskReviewLane = laneOverride ?? snapshot?.lane ?? suggestedLane;
  const suggestedEffort: TaskReviewEffort = snapshot?.suggestedEffort === "deep" ? "deep" : "standard";
  const effectiveEffort: TaskReviewEffort = effortOverride ?? (effectiveLane === "deep" ? "deep" : suggestedEffort);
  const defaultVerifyUi = Boolean(snapshot?.uiFilesTouched && verifyUiByDefault);
  const effectiveVerifyUi = verifyUiOverride !== null ? verifyUiOverride : defaultVerifyUi;
  const effectiveUiVerifyMode: TaskReviewBrowserMode = uiVerifyModeOverride ?? defaultUiVerifyMode;

  const history = snapshot?.history ?? [];
  const latestRun = snapshot?.latest ?? history[0] ?? null;
  latestRunRef.current = latestRun;
  const selectedRun = (selectedRunId ? history.find((run) => run.id === selectedRunId) : null) ?? latestRun;
  const isRunning = history.some((run) => run.status === "running" || run.followUpRunning);
  const isViewingLatest = Boolean(selectedRun && latestRun && selectedRun.id === latestRun.id);
  const isFollowUpRunning = Boolean(selectedRun?.followUpRunning);

  // The stream owns live review data. A session poll can announce a missed run, follow-up
  // or send-back, but its compact summary cannot replace the full round and its evidence.
  const polled = task.latestReview;
  const pollAhead = Boolean(polled && (!latestSummary || (!olderReview(polled, latestSummary) && (
    polled.id !== latestSummary.id || polled.revision !== latestSummary.revision ||
    polled.status !== latestSummary.status || polled.finishedAt !== latestSummary.finishedAt ||
    Boolean(polled.followUpRunning) !== Boolean(latestSummary.followUpRunning) ||
    (polled.sentBackAt ?? null) !== (latestSummary.sentBackAt ?? null) || polled.verdict !== latestSummary.verdict ||
    polled.findingCount !== latestSummary.findingCount ||
    (polled.recommendation && !latestSummary.stale && !polled.stale && !polled.sentBackAt &&
      (polled.recommendation.action !== latestSummary.recommendation?.action ||
        polled.recommendation.reason !== latestSummary.recommendation?.reason)) ||
    (polled.headSha && polled.headSha !== snapshot?.headSha && statusHead !== snapshot?.headSha) ||
    (polled.stale && !latestSummary.stale && !latestSummary.syncedWithBase && statusHead !== snapshot?.headSha)
  ))));
  // Keep the key when a read catches up. Clearing it would start another GET and let
  // an older response compete with the stream that just satisfied the poll.
  const pollKeyRef = useRef("");
  if (pollAhead) pollKeyRef.current = JSON.stringify(polled);
  const pollKey = pollKeyRef.current;
  const headMismatch = Boolean(statusHead && snapshot && statusHead !== snapshot.headSha);
  const turnKey = task.lastTurnAt ?? task.updatedAt;
  // A status read names the task's head. The review is read again for it only when the snapshot on screen
  // is of another head: one that already has it would be downloaded a second time for nothing. While the
  // first read is still on its way it is left to finish, and its answer is compared when it arrives.
  const headSeenRef = useRef(statusHead);
  const headReadsRef = useRef(0);
  if (statusHead !== headSeenRef.current) {
    const sameHead = Boolean(statusHead && snapshot && snapshot.headSha === statusHead);
    const firstReadPending = Boolean(statusHead && !snapshot && loading && !loadError);
    if (sameHead) headSeenRef.current = statusHead;
    else if (!firstReadPending) {
      headSeenRef.current = statusHead;
      headReadsRef.current++;
    }
  }
  const headReads = headReadsRef.current;
  const retryRef = useRef(retryTick);
  if (loadError || pollAhead || headMismatch || snapshot?.historyUnavailable) retryRef.current = retryTick;
  const retry = retryRef.current;
  useEffect(() => {
    const finishedTurn = prevTaskRunningRef.current && !task.running;
    prevTaskRunningRef.current = Boolean(task.running);
    if (finishedTurn && latestRunRef.current?.sentBackAt) {
      setTurnFinishedAfterSendBackForId(latestRunRef.current.id);
    }
    const controller = new AbortController();
    const sequence = streamSequence.current;
    const current = () => !controller.signal.aborted && sequence === streamSequence.current;
    setRefreshPending(true);
    void getTaskReview(project, session, { signal: controller.signal })
      .then((fresh) => {
        if (!current()) return;
        setSnapshot((prev) => mergeReviewSnapshot(prev, fresh));
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (current()) setLoadError(err instanceof Error ? err.message : "Couldn’t load review state.");
      })
      .finally(() => {
        if (!current()) return;
        setLoading(false);
        setRefreshPending(false);
      });
    return () => controller.abort();
  }, [project, session, task.running, task.commits, turnKey, headReads, refreshTick, pollKey, retry]);

  // A transcript the short form left out is read when its toggle is opened, and again if the run on screen
  // changes what it left out.
  const transcriptRunId = transcriptOpen && selectedRun?.messagesOmitted && selectedRun.status !== "running" && !isFollowUpRunning
    ? selectedRun.id : null;
  const transcriptOmitted = transcriptRunId ? `${selectedRun?.messagesOmitted}:${selectedRun?.messagesOmittedKey ?? ""}` : "";
  useEffect(() => {
    if (!transcriptRunId) return;
    const controller = new AbortController();
    setTranscriptError(null);
    void getTaskReviewTranscript(project, session, transcriptRunId, { signal: controller.signal })
      .then((messages) => {
        if (controller.signal.aborted) return;
        const load = (run: TaskReviewRun) => run.id === transcriptRunId ? withLoadedTranscript(run, messages) : run;
        setSnapshot((prev) => prev ? { ...prev, latest: prev.latest ? load(prev.latest) : null, history: prev.history.map(load) } : prev);
      })
      .catch(() => {
        // The browser's own words for a lost connection ("Failed to fetch") say nothing a person can act on.
        if (!controller.signal.aborted) setTranscriptError({ runId: transcriptRunId, message: "Couldn’t load the review transcript." });
      });
    return () => controller.abort();
  }, [project, session, transcriptRunId, transcriptOmitted, transcriptRetry]);

  const isMerged = Boolean(merged || isTaskMerged(task));
  // A plan with unfinished steps: said above the run button, and asked about before a review starts.
  const planIncomplete = useMemo(() => (isMerged ? null : planGap(task.plan, task.draft)), [isMerged, task.plan, task.draft]);
  const planStalled = stalledPlanGap(planIncomplete);

  const offBranch = isMerged ? null : offBranchProp !== undefined ? offBranchProp : task.offBranch ?? null;
  const offBranchText = offBranch && task.branch ? offBranchSentence(task.branch, offBranch.on) : null;

  const disabledReason = task.landed
    ? (task.cleanupError ? "Merged task — leftover files remain in the task folder." : "Merged task — worktree removed.")
    : isMerged
      ? "Pull request merged — review is read-only."
      : task.running
        ? taskWorkingReason(providerDisplayName(task.model, "The task"))
        : offBranchText
          ? `${offBranchText} ${OFF_BRANCH_FIX}`
        : task.commits === 0
          ? ((commitFailure === undefined ? task.commitFailure : commitFailure) ? nothingCommitted(commitFailure === undefined ? task.commitFailure : commitFailure) : "No commits to review yet.")
          : !effectiveModel
            ? "No reviewer model available."
            : null;

  const canStart = !isRunning && !starting && !task.merging && !postingPr && disabledReason === null;

  const handleStart = useCallback(async (overrideModel?: string) => {
    const targetModel = overrideModel ?? effectiveModel;
    if (isRunning || starting || isMerged || task.running || task.merging || task.commits === 0 || offBranchText || !targetModel) return;
    if (planIncomplete && !(await confirmStart(planGapConfirm(planIncomplete, "review")))) return;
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
        lane: effectiveLane,
      });
      setSelectedRunId(res.reviewId);
    } catch (err: unknown) {
      setActionError(err instanceof Error && err.message ? err.message : "Couldn’t start the review.");
    } finally {
      setStarting(false);
    }
  }, [isRunning, starting, isMerged, task.running, task.merging, task.commits, offBranchText, project, session, effectiveModel, effectiveVerifyUi, effectiveUiVerifyMode, effectiveEffort, effectiveLane, planIncomplete, confirmStart]);

  const handleLaneChange = useCallback(async (nextLane: TaskReviewLane | null) => {
    if (isRunning || starting || savingLane || isMerged) return;
    setSavingLane(true);
    setActionError(null);
    try {
      const res = await setTaskReviewLane({ project, session, lane: nextLane });
      setSnapshot((prev) => prev
        ? {
          ...prev,
          lane: res.lane,
          suggestedLane: res.suggestedLane,
          suggestedLaneReason: res.suggestedLaneReason,
          laneOverride: res.laneOverride,
        }
        : prev);
    } catch (err: unknown) {
      setActionError(err instanceof Error && err.message ? err.message : "Couldn’t update the review lane.");
    } finally {
      setSavingLane(false);
    }
  }, [isRunning, starting, savingLane, isMerged, project, session]);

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
  const repliedAfterSendBack = Boolean(latestRun?.sentBackAt && !task.running &&
    (snapshot?.repliedAfterSendBack ?? (turnFinishedAfterSendBackForId === latestRun.id ||
      Date.parse(task.lastTurnAt ?? "") > Date.parse(latestRun.sentBackAt))));
  const evidence = useMemo(() => snapshot ? reviewEvidence(snapshot) : {}, [snapshot]);
  // Completed runs retain diagnostic notes. Live worktree status and review freshness
  // determine whether those changes still need attention.
  const uncertain = Boolean(loadError || snapshot?.historyUnavailable || headMismatch || pollAhead || !snapshot?.headSha ||
    (latestRun && !latestRun.commitSha) ||
    (latestRun?.status === "completed" && latestRun.verdict === "changes_requested" &&
      !evidence.issue && !evidence.decision && !latestRun.sentBackAt && !snapshot.stale));
  const busy = Boolean(loading || starting || sendingReply || isRunning || refreshPending);
  useLayoutEffect(() => {
    onLiveChange?.({
      summary: latestSummary,
      latestRun,
      evidence: { ...evidence, needsVerification: uncertain },
      reviewerAvailable: Boolean(effectiveModel),
      repliedAfterSendBack,
      busy,
      lane: effectiveLane,
      suggestedLane,
      suggestedLaneReason: snapshot?.suggestedLaneReason ?? null,
      laneOverride,
    });
  }, [onLiveChange, latestSummary, latestRun, evidence, uncertain, effectiveModel, repliedAfterSendBack, busy, effectiveLane, suggestedLane, snapshot?.suggestedLaneReason, laneOverride]);
  useLayoutEffect(() => () => onLiveChange?.(null), [onLiveChange]);

  // The drawer owns the decision. Standalone panels use the same rule with their local data.
  if (recommendation === undefined) {
    recommendation = busy ? null : recommendForTask({
      commits: task.commits, lane: effectiveLane, merged: isMerged, taskRunning: task.running, merging: task.merging,
      pr: task.pr, reviewerAvailable: Boolean(effectiveModel), sendAvailable: Boolean(onSendFindings),
      hasUncommitted, repliedAfterSendBack, review: latestSummary, evidence, workUnknown: uncertain,
      offBranch: Boolean(offBranchText),
    });
  }

  const effectiveDecisionActions: DecisionCardActions | undefined = decisionActions ?? (
    recommendation?.action === "decide" && !isMerged
      ? {
        onTargetedFix: latestRun && onSendFindings
          ? () => onSendFindings(formatTargetedFixForTask(latestRun), latestRun.id)
          : undefined,
        onStopAndRethink: onSendFindings
          ? () => onSendFindings(formatRethinkPrompt(latestRun, evidence.issue))
          : undefined,
        disabled: Boolean(task.running || task.merging || isMerged),
      }
      : undefined
  );

  const lifecycle = useMemo(
    () => describeReviewLifecycle(snapshot, {
      taskRunning: Boolean(task.running),
      hasUncommitted,
      repliedAfterSendBack,
      merged: isMerged,
    }),
    [snapshot, task.running, hasUncommitted, repliedAfterSendBack, isMerged],
  );
  // Each thing is said once. Why a button is off: beside the round card's own button when it has one,
  // otherwise under the run button. Why a review failed: in the round card.
  const reasonInBanner = Boolean(disabledReason && !offBranchText && isViewingLatest && lifecycle?.showRerun);
  const errorInBanner = Boolean(isViewingLatest && lifecycle?.stage === "failed" && selectedRun?.error && lifecycle.detail === selectedRun.error);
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
    isViewingLatest && lifecycle?.superseded,
  );
  const demoteSend = recommendation?.action === "decide" || recommendation?.action === "check_work" || busy || task.running;
  // A round that re-reviewed a commit an earlier round had reviewed says so, in place of a deadlock.
  const noNewCommits = useMemo(() => detectNoNewCommits(history), [history]);
  const showNoNewCommits = Boolean(
    noNewCommits &&
    !isMerged &&
    isViewingLatest &&
    latestRun?.verdict === "changes_requested" &&
    !snapshot?.stale && !latestRun.sentBackAt && !task.running && !busy && !uncertain,
  );
  // Before another round is started: the head has not moved since the newest completed review.
  const lastCompleted = useMemo(() => {
    const index = history.findIndex((run) => run.status === "completed");
    return index < 0 ? null : { run: history[index]!, round: runRoundNumber(history[index]!, history, index) };
  }, [history]);
  const rerunUnchangedWarning = !isMerged && !isRunning && latestRun?.status === "completed" && latestRun.verdict && latestRun.verdict !== "comment" && lastCompleted && snapshot?.headSha &&
    snapshot.headSha === lastCompleted.run.commitSha && !hasUncommitted
    ? `No new commits since ${lastCompleted.run.kind === "conflict_check" ? "the conflict check" : `Round ${lastCompleted.round}`} — a re-review would look at the same commit (${lastCompleted.run.commitSha.slice(0, 7)}).`
    : null;
  const latestRound = latestRun ? runRoundNumber(latestRun, history, 0) : 1;
  const sendBlockedReason = !isViewingLatest
    ? `Superseded by ${latestRun?.kind === "conflict_check" ? "the conflict check" : `Round ${latestRound}`}`
    : (snapshot?.stale || lifecycle?.superseded)
      ? "Outdated commit — re-review first"
      : null;

  const canSendRunFindings = useCallback(
    (run: TaskReviewRun | null): boolean => Boolean(
      run &&
      run.status === "completed" && !run.followUpRunning &&
      (countActionableFindings(run.findings).actionableCount > 0 || run.verdict === "changes_requested") &&
      !isMerged &&
      onSendFindings,
    ),
    [isMerged, onSendFindings],
  );
  const canSendFindings = canSendRunFindings(selectedRun);
  const canSendLatestFindings = canSendRunFindings(latestRun);
  const sendUnavailable = Boolean(isRunning || task.running || task.merging || !snapshot?.headSha ||
    headMismatch || loadError || snapshot.historyUnavailable || (pollAhead && (polled?.id !== latestRun?.id ||
      polled?.sentBackAt || polled?.followUpRunning || polled?.stale || polled?.verdict !== latestRun?.verdict)));

  // The latest round's findings were sent and the task stopped before it worked on them: the send button is
  // live again. The Bridge allows it in exactly this case and checks again when the message is sent.
  const resendable = lifecycle?.stage === "sent_back_stopped";
  // Insertion only edits the draft. The committed chat message owns the handoff.
  const handleSendBack = useCallback((targetRun: TaskReviewRun) => {
    if (!isViewingLatest || sendUnavailable || !canSendRunFindings(targetRun) || targetRun.id !== latestRun?.id ||
        (targetRun.sentBackAt && !resendable) || snapshot?.stale || lifecycle?.superseded) return;
    onSendFindings?.(formatFindingsForTask(targetRun, previousCompletedRound(history, history.indexOf(targetRun))), targetRun.id);
  }, [canSendRunFindings, onSendFindings, latestRun, snapshot?.stale, lifecycle?.superseded, isViewingLatest, sendUnavailable, resendable]);

  const openImage = useCallback((image: ShownImage) => setLightbox(image), []);

  const advisory = lifecycle?.stage === "advisory";
  const selectedVerdictTone = advisory && isViewingLatest ? "warn" : selectedRun && selectedRun.status === "completed" && selectedRun.verdict === "changes_requested" && selectedCounts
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
    lifecycle?.showSendBack && canSendLatestFindings && latestRun && (!latestRun.sentBackAt || resendable),
  );

  // Keep Stop above live activity and put the finished result before the next run's settings.
  const controls = (!isMerged || isRunning) && (
      <section className="task-review-controls" aria-label="Review controls">
        {offBranchText && !isRunning && (
          <div className="task-review-banner task-review-banner-warn" data-testid="review-off-branch" role="alert">
            <span className="task-review-banner-text">{offBranchText} {OFF_BRANCH_FIX}</span>
          </div>
        )}
        {planStalled && !isRunning && (
          <div className="task-review-banner task-review-banner-warn plan-recovery" data-testid="review-plan-incomplete" role="status">
            <span className="task-review-banner-text">{planGapSentence(planStalled, "review")}</span>
            {planActions && <PlanRecovery actions={planActions} />}
          </div>
        )}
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
              <ModelOptions options={modelOptions} />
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
            <span className="task-review-mode-label" id={laneLabelId}>Lane</span>
            <span
              className="task-review-effort-hint"
              data-testid="review-lane-hint"
              title={snapshot?.suggestedLaneReason ?? undefined}
            >
              {laneOverride
                ? (
                  <>
                    Manual override · Auto: {laneLabel(suggestedLane)}
                    <button
                      type="button"
                      className="task-review-lane-reset"
                      data-testid="review-lane-reset"
                      disabled={isRunning || starting || savingLane}
                      onClick={() => void handleLaneChange(null)}
                    >
                      Reset
                    </button>
                  </>
                )
                : (snapshot?.suggestedLaneReason || `${laneLabel(suggestedLane)} suggested`)}
            </span>
          </div>
          <div
            className="task-review-mode-toggle"
            role="group"
            aria-labelledby={laneLabelId}
            data-testid="review-lane-toggle"
            data-disabled={isRunning || starting || savingLane ? "true" : undefined}
          >
            {(["fast", "standard", "deep"] as const).map((laneOption) => (
              <button
                key={laneOption}
                type="button"
                className={`task-review-mode-btn${effectiveLane === laneOption ? " is-selected" : ""}`}
                data-testid={`review-lane-${laneOption}`}
                aria-pressed={effectiveLane === laneOption}
                disabled={isRunning || starting || savingLane}
                onClick={() => void handleLaneChange(laneOption)}
              >
                {laneLabel(laneOption)}
              </button>
            ))}
          </div>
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
              // Where an arrival in Details brings the eye, also while the button cannot be pressed yet.
              data-step-target={recommendsReview && !lifecycle?.showRerun ? "true" : undefined}
              disabled={!canStart}
              title={disabledReason ?? rerunUnchangedWarning ?? undefined}
              onClick={() => void handleStart()}
            >
              {starting ? "Starting…" : history.length > 0 ? (lifecycle?.rerunLabel ?? "Re-review") : "Run Review"}
            </button>
          )}
        </div>
        {!isRunning && disabledReason && !offBranchText && !reasonInBanner && (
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
  );

  return (
    <div className="task-review-panel" data-testid="task-review-panel">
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
                  {`${run.kind === "conflict_check" ? "Conflict check" : `#${runNumber}`} · ${statusText} · ${run.commitSha.slice(0, 7)} · ${shortModel(run.model)}`}
                </option>
              );
            })}
          </select>
        </div>
      )}

      {showRecommendation && (!selectedRun || isViewingLatest) &&
        !(advisory && recommendation?.action === "ship_merge") &&
        !(latestRun?.resultIssue && lifecycle?.stage === "comment" && recommendsReview && canStart) && (
        <RecommendationLine
          recommendation={recommendation}
          evidence={evidence}
          decisionActions={effectiveDecisionActions}
        />
      )}
      {/* Top Review Lifecycle Banner */}
      {isViewingLatest && lifecycle && (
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
                {lifecycle.detail}{advisory && advisoryShip?.baseUpdate ? ` · ${advisoryShip.baseUpdate}` : ""}
              </p>
              {reasonInBanner && (
                <p className="task-review-guard" data-testid="review-disabled-reason" role="status">
                  {disabledReason}
                </p>
              )}
            </div>
            {lifecycle.showRerun && (
              <button
                type="button"
                className="project-chat-pill-btn project-chat-pr-primary task-review-lifecycle-btn"
                data-testid="review-stale-rerun-btn"
                data-prominence="primary"
                data-recommended={recommendsReview && canStart ? "true" : undefined}
                data-step-target={recommendsReview ? "true" : undefined}
                disabled={!canStart}
                title={disabledReason ?? undefined}
                onClick={() => void handleStart()}
              >
                {starting ? "Starting…" : lifecycle.rerunLabel}
              </button>
            )}
            {advisory && latestRun && (
              <div className="task-review-advisory">
                <ul>
                  {latestRun.findings.filter((finding) => finding.severity === "warning").map((finding, index) => (
                    <li key={index}>{finding.title || finding.detail}</li>
                  ))}
                </ul>
                <div className="task-review-advisory-actions">
                  {advisoryShip && (
                    <button type="button" className="project-chat-pill-btn" data-testid="review-advisory-ship" data-next-step="true" onClick={advisoryShip.onClick}>
                      {advisoryShip.label}
                    </button>
                  )}
                  {canSendLatestFindings && (
                    <button type="button" className="project-chat-pill-btn" data-testid="review-lifecycle-send-back-btn"
                      disabled={sendUnavailable} onClick={() => handleSendBack(latestRun)}>
                      Send warnings to task
                    </button>
                  )}
                </div>
              </div>
            )}
            {!advisory && lifecycle.showSendBack && canSendLatestFindings && latestRun && (!latestRun.sentBackAt || resendable) && (
              <button
                type="button"
                className={demoteSend
                  ? "project-chat-pill-btn task-review-lifecycle-btn task-review-run-btn-secondary"
                  : "project-chat-pill-btn project-chat-pr-primary task-review-lifecycle-btn"}
                data-testid="review-lifecycle-send-back-btn"
                data-prominence={demoteSend ? "secondary" : "primary"}
                data-recommended={recommendsSend ? "true" : undefined}
                disabled={sendUnavailable} onClick={() => void handleSendBack(latestRun)}
              >
                {resendable ? SEND_AGAIN_LABEL : "Send findings to task"}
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

      {showNoNewCommits && noNewCommits && (
        <div
          className="task-review-banner task-review-banner-warn"
          data-testid="review-no-new-commits-notice"
          role="status"
        >
          <span>
            No new commits since Round {noNewCommits.sinceRound} — the task has not committed fixes yet.
            Round {noNewCommits.round} reviewed the same work.
          </span>
        </div>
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

      {/* Files that were uncommitted before the review started: the task's own, so a quiet note. */}
      {selectedRun?.dirtyWarning && !selectedRun.changedDuring && selectedRun.status === "completed" && (
        <p className="task-review-guard" data-testid="review-loose-files-note" role="note">
          {selectedRun.dirtyWarning}
        </p>
      )}

      {isRunning && controls}

      {/* Live running stream (fresh review only; follow-ups stream below the verdict card) */}
      {selectedRun && selectedRun.status === "running" && (
        <section className="task-review-live" data-testid="review-live-stream" aria-label="Live review activity">
          <div className="task-review-live-head" role="status">
            <span className="project-chat-task-spinner" aria-hidden="true" />
            <span className="task-review-live-title">
              {selectedRun.kind === "conflict_check" ? "Checking the conflict resolution" : selectedRound > 1 ? `Re-reviewing (Round ${selectedRound})` : "Reviewing (Round 1)"} with {formatModelDisplay(selectedRun.model, modelLabelMap)}…
            </span>
            <span className="task-review-sha">{selectedRun.commitSha.slice(0, 7)}</span>
          </div>
          <div className="task-review-feed" ref={liveFeedRef}>
            {selectedRunItems.length === 0 ? (
              <p className="project-chat-details-muted">Starting reviewer session…</p>
            ) : (
              selectedRunItems.map((item) => item.kind === "tools" ? (
                <ToolActivity key={item.id} tools={item.tools} />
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
      {selectedRun && selectedRun.status !== "running" && (() => {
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
                  data-verdict={selectedRun.status === "completed" ? (selectedRun.verdict ?? "comment") : selectedRun.status}
                  data-tone={selectedVerdictTone}
                  data-testid="review-verdict-pill"
                >
                  {selectedRun.status === "completed"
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

            {((selectedRun.error && !errorInBanner) || fallbackModel) && (
              <div className="task-review-run-error-box" data-testid="review-run-error-box" role="alert">
                {selectedRun.error && !errorInBanner && (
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
              recommendation?.action === "send_findings" &&
              !showNoNewCommits && (
                <div className="task-review-banner task-review-banner-warn" data-testid="review-churn-notice" role="status">
                  <span>
                    Round {selectedRound} has open findings. Check the latest trigger before requesting a fix.
                  </span>
                </div>
              )}

            {selectedRun.resultIssue && (!isViewingLatest || lifecycle?.superseded) && (
              <div className="task-review-banner task-review-banner-warn" data-testid="review-result-issue">
                {selectedRun.resultIssue}
              </div>
            )}
            {selectedRun.summary && (selectedRun.resultIssue && selectedRun.summary.includes("```") ? (
              <details>
                <summary>Reviewer reply</summary>
                <p className="task-review-summary" data-testid="review-summary">{selectedRun.summary}</p>
              </details>
            ) : (
              <p className="task-review-summary" data-testid="review-summary">{selectedRun.summary}</p>
            ))}
            {selectedRun.findings.length > 0 && (
              <ReviewFindings key={selectedRun.id} run={selectedRun} round={selectedRound} earlier={!isViewingLatest}
                previous={previousCompletedRound(history, selectedRunIndex)} />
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
              // Sent, and not open to be sent again.
              const alreadySent = Boolean(selectedRun.sentBackAt && !(isViewingLatest && resendable));
              const showSend = Boolean(!(advisory && isViewingLatest) && canSendFindings && !(selectedRun.sentBackAt && isSupersededRun));
              const bannerOwnsPrimarySend = Boolean(
                isViewingLatest && lifecycle?.showSendBack && !alreadySent,
              );
              const sendSuperseded = Boolean(!alreadySent && sendBlockedReason);
              const sendDemoted = Boolean(alreadySent || sendSuperseded || bannerOwnsPrimarySend || demoteSend);
              const sendBtnClass = alreadySent || sendSuperseded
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
                      data-recommended={recommendsSend && !bannerShowsSend && isViewingLatest && !alreadySent && !sendSuperseded ? "true" : undefined}
                      data-sent-back={alreadySent ? "true" : undefined}
                      data-superseded-send={sendSuperseded ? "true" : undefined}
                      disabled={alreadySent || sendSuperseded || sendUnavailable}
                      title={sendTitle}
                      onClick={() => void handleSendBack(selectedRun)}
                    >
                      {alreadySent
                        ? "Sent back ✓"
                        : sendSuperseded
                          ? sendBlockedReason
                          : selectedRun.sentBackAt ? SEND_AGAIN_LABEL : "Send findings to task"}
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
              {selectedRun.changedDuring ? `What Round ${selectedRound} found (out of date)` : `Previous round (Round ${selectedRound} — superseded)`}
            </summary>
            {verdictCard}
          </details>
        ) : verdictCard;
      })()}

      {!isRunning && controls}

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
                <ToolActivity key={item.id} tools={item.tools} />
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
      {selectedRun && selectedRun.status === "completed" && !isFollowUpRunning && followUpItems.length > 0 && (
        <section className="task-review-followup-thread" data-testid="review-followup-thread" aria-label="Review follow-up">
          <h5 className="task-review-subheading">Follow-up</h5>
          <div className="task-review-feed">
            {followUpItems.map((item) => item.kind === "tools" ? (
              <ToolActivity key={item.id} tools={item.tools} />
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
      {selectedRun && selectedRun.status !== "running" && !isFollowUpRunning && reviewMessageCount(selectedRun) > 0 && (
        <section className="task-review-transcript" data-testid="review-transcript-section">
          <button
            type="button"
            className="task-review-transcript-toggle"
            data-testid="review-transcript-toggle"
            aria-expanded={transcriptOpen}
            onClick={() => setTranscriptOpen((open) => !open)}
          >
            <span>{transcriptOpen ? "▾" : "▸"} Review transcript ({reviewMessageCount(selectedRun)} {reviewMessageCount(selectedRun) === 1 ? "item" : "items"})</span>
          </button>
          {transcriptOpen && Boolean(selectedRun.messagesOmitted) && (
            transcriptError?.runId === selectedRun.id ? (
              <div className="task-review-banner task-review-banner-error" data-testid="review-transcript-error" role="alert">
                <span>{transcriptError.message}</span>
                <button type="button" className="project-chat-pill-btn" data-testid="review-transcript-retry" onClick={() => setTranscriptRetry((n) => n + 1)}>
                  Try again
                </button>
              </div>
            ) : (
              <p className="project-chat-details-muted" data-testid="review-transcript-loading" role="status">Loading transcript…</p>
            )
          )}
          {transcriptOpen && !selectedRun.messagesOmitted && (
            <div className="task-review-feed task-review-feed-collapsed" data-testid="review-transcript-body">
              {selectedRunItems.map((item) => item.kind === "tools" ? (
                <ToolActivity key={item.id} tools={item.tools} />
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

      <VisualProofStrip proof={visualProof} lane={effectiveLane} onOpenImage={openImage} />

      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
      {startConfirmDialog}
    </div>
  );
}
