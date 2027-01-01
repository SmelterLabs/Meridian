import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import type { ProjectChatModel, ProjectChatPrRevertResponse } from "../../../../shared/contracts/project-chat";
import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { usePlanActions } from "./PlanActions";
import { PlanGapCallout, planGap, planGapConfirm, stalledPlanGap } from "./planGap";
import { commitBeingFixed } from "./commitRefusal";
import { CommitBlockedCallout, isCommitFailure, nothingCommitted } from "./commitBlocked";
import { commitChecksUndoMessage, planCommitRefused, planCommitWait } from "../../../../shared/commit-failure.js";
import { OFF_BRANCH_DISABLED, OffBranchCallout, OutsideMergeCallout } from "./taskBranch";
import type { draftsAfter } from "../../../../shared/draft-start.js";
import { taskWorkingReason } from "../../../../shared/review-coverage.js";
import type { ChatTarget, DetailsSection, DetailsStepFacts } from "./phoneNextStep";
import { useAskTask, type AskStep, type SendMessage } from "./askTask";
import { providerDisplayName } from "../../../../shared/model-display.js";
import { appUpdateController } from "../appUpdate/controller";
import { onPageResume } from "../visibility";
import {
  CHANGED_FILES_EXPANDED_KEY,
  COMMITS_EXPANDED_KEY,
  DetailsDisclosureList,
  UNCOMMITTED_EXPANDED_KEY,
} from "./DetailsDisclosureList";
import {
  cleanupNotice, retainedFiles, isOffBranch, isOutsideMerge, allowChatChecks, sendChatFailedChecks, sendChatRefusedCommit, fetchChecksDiff, returnChatTaskBranch, taskStatus, taskStatusTone, fetchChatStatus, isTaskDone, isTaskMerged, openChatPullRequest, resolveChatPullRequestConflicts,
  revertChatPullRequest, setChatSessionModel, setTaskAutomation, setTaskAutomationPaused, shipChatPullRequest, cancelChatMergeWhenChecksPass, taskProgress,
  type ChatSessionSummary, type ProjectChatStatus,
} from "./chatClient";
import {
  RightRailSectionStack,
  type RightRailFocusRequest,
  type RightRailOpenFor,
  type RightRailSectionConfig,
} from "./RightRailSections";
import type { LiveSubagent } from "./subagents";
import { TaskPreviewControl } from "./TaskPreview";
import { hasCurrentVisualProof, useTaskVisualProof } from "./VisualProof";
import { DecisionEvidence, pullRequestChecksUrl, recommendationSection, recommendForTask, VIEW_CHECKS_LABEL, type DecisionCardActions, type TaskRecommendationInput } from "./reviewRecommendation";
import { ConnectGitHub, NO_REMOTE_DISABLED } from "./ConnectGitHub";
import { TaskAnswerCard, type AnswerPress } from "./TaskAnswerCard";
import { answerBlock, meridianStep, rowStopStanding, taskAnswer, type TaskAnswer } from "./taskAnswer";
import { mergeAwaitsChecks } from "../../../../shared/task-turn.js";
import { MERGE_STEPS, onCard, REVIEW_STEPS, type Step } from "./cardSteps";
import { MergeFacts, mergeFacts, mergeFactsLine } from "./mergeFacts";

type TaskAnswerAlternativeStep = TaskAnswer["alternatives"][number]["step"];
import { reviewFindingCounts } from "./reviewStatus";
import { TaskAutomation } from "./TaskAutomation";
import { automationRecoveryText } from "../automation/automationText";
import { baseWaitFor, CONNECT_GITHUB_LABEL, failedChecksOnBase, failedChecksSentFor, RESUME_INTERRUPTED_PROMPT, SEND_FAILED_CHECKS_LABEL, TRY_AGAIN_LABEL } from "../../../../shared/review-recommendation.js";
import { openSettings } from "../settings/settingsStore";
import { explainMergeRefusal, mergeOverChecksQuestion, pullRequestChecksSaid, WAITING_FOR_CHECKS_LABEL } from "../../../../shared/merge-refusal.js";
import type { TaskPullRequest } from "./chatClient";
import {
  TaskReviewPanel,
  describeReviewStatus,
  formatRethinkPrompt,
  formatTargetedFixForTask,
  laneLabel,
  olderReview,
  pickAlternateModel,
  type LiveReview,
} from "./TaskReviewPanel";
import {
  DETAILS_CHAT_MIN_WIDTH, DETAILS_DEFAULT_WIDTH, DETAILS_EXPANDED_WIDTH, DETAILS_MAX_WIDTH,
  DETAILS_MIN_WIDTH, detailsPollDelay, DETAILS_RESIZE_STEP, DETAILS_WIDTH_KEY,
  IconCheck, IconChevron, IconClose, IconCollapse, IconExpand, IconRefresh,
  MAX_CONFLICT_FILES, prefersReducedMotion, subscribeReducedMotion,
  type RegisteredProject,
} from "./chatShared";

type PrAction = "ship" | "open" | "merge" | "resolve" | "return" | "allow" | "sendChecks" | "cancelMerge";

const PR_ACTIONS: Record<PrAction, { run: (project: string, session: string, stamp: string, overChecks: boolean) => Promise<void>; busy: string; failed: string }> = {
  ship: { run: (project, session) => shipChatPullRequest(project, session), busy: "Shipping…", failed: "Couldn’t ship and merge the task." },
  open: { run: (project, session) => openChatPullRequest(project, session), busy: "Opening…", failed: "Couldn’t open the pull request." },
  // `overChecks`: the person was asked about failed or unfinished checks and chose to merge.
  merge: { run: (project, session, _stamp, overChecks) => overChecks ? shipChatPullRequest(project, session, true) : shipChatPullRequest(project, session), busy: "Merging…", failed: "Couldn’t merge the pull request." },
  resolve: { run: (project, session) => resolveChatPullRequestConflicts(project, session), busy: "Starting…", failed: "Couldn’t start resolving the conflicts." },
  return: { run: (project, session) => returnChatTaskBranch(project, session), busy: "Returning…", failed: "Couldn’t return the copy to the task branch." },
  allow: { run: (project, session, stamp) => allowChatChecks(project, session, stamp), busy: "Allowing…", failed: "Couldn’t allow the changed checks." },
  sendChecks: { run: (project, session) => sendChatFailedChecks(project, session), busy: "Sending…", failed: "Couldn’t send the failed checks to the task." },
  cancelMerge: { run: (project, session) => cancelChatMergeWhenChecksPass(project, session), busy: "Cancelling…", failed: "Couldn’t cancel the waiting merge." },
};

/** The step each action takes, as the answer card names it. */
const ACTION_STEPS: Partial<Record<PrAction, Step>> = {
  ship: "ship_merge", merge: "ship_merge", resolve: "resolve_conflicts", return: "check_work", allow: "allow_commit",
  sendChecks: "send_failed_checks", cancelMerge: "cancel_merge",
};

type ActivePrAction = { action: PrAction; queued: boolean; seq: number };

function isMergePrAction(action: PrAction): boolean {
  return action === "merge" || action === "ship";
}

function maxDetailsWidth(sidebarWidth = 272): number {
  if (typeof window === "undefined" || typeof window.innerWidth !== "number" || window.innerWidth <= 0) {
    return DETAILS_MAX_WIDTH;
  }
  const byViewport = Math.floor(window.innerWidth * 0.5);
  const byChatRoom = Math.floor(window.innerWidth - sidebarWidth - DETAILS_CHAT_MIN_WIDTH);
  return Math.max(DETAILS_MIN_WIDTH, Math.min(DETAILS_MAX_WIDTH, byViewport, byChatRoom));
}

function clampDetailsWidth(width: number, sidebarWidth = 272): number {
  const max = maxDetailsWidth(sidebarWidth);
  return Math.round(Math.min(Math.max(width, DETAILS_MIN_WIDTH), max));
}

function readStoredDetailsWidth(sidebarWidth = 272): number {
  try {
    const raw = localStorage.getItem(DETAILS_WIDTH_KEY);
    if (raw !== null && raw.trim() !== "") {
      const stored = Number(raw);
      if (Number.isFinite(stored) && stored >= DETAILS_MIN_WIDTH) {
        return clampDetailsWidth(stored, sidebarWidth);
      }
    }
  } catch {
    // ignore storage errors
  }
  return clampDetailsWidth(DETAILS_DEFAULT_WIDTH, sidebarWidth);
}

export const GIT_DETAILS_EXPANDED_KEY = "meridian.gitDetailsExpanded";

function readStoredGitDetailsExpanded(): boolean {
  try {
    return localStorage.getItem(GIT_DETAILS_EXPANDED_KEY) === "true";
  } catch {
    return false;
  }
}

function persistGitDetailsExpanded(expanded: boolean): void {
  try {
    localStorage.setItem(GIT_DETAILS_EXPANDED_KEY, expanded ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

function formatGitDetailsSummary(
  taskStatus: NonNullable<ProjectChatStatus["task"]>,
  pr: ProjectChatStatus["task"] extends infer T ? (T extends { pr: infer P } ? P : never) : never,
  isMerged: boolean,
): string {
  const parts: string[] = [];
  if (pr) {
    const prState = pr.state === "open" && pr.conflicted
      ? "conflict"
      : pr.state === "merged" && pr.revertedAt
        ? "reverted"
        : pr.state;
    parts.push(`#${pr.number} (${prState})`);
  }
  if (taskStatus.branch) {
    parts.push(taskStatus.branch);
  }
  if (!isMerged) {
    parts.push(`${taskStatus.commits.length} ${taskStatus.commits.length === 1 ? "commit" : "commits"}`);
    if (taskStatus.changedFiles.length > 0) {
      parts.push(`${taskStatus.changedFiles.length} ${taskStatus.changedFiles.length === 1 ? "file" : "files"}`);
    }
    if (taskStatus.uncommitted.length > 0) {
      parts.push(`${taskStatus.uncommitted.length} uncommitted`);
    }
  }
  return parts.join(" · ") || "No Git details";
}

function persistDetailsWidth(width: number): void {
  try {
    localStorage.setItem(DETAILS_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // ignore storage errors
  }
}

/** The recommended button wherever Details draws it. The approval-with-warnings ship button is the task's next
 *  step without the highlight, so it carries its own mark. */
/** Where an arrival lands when the card asks for something: the card above the sections, not a section. */
const ANSWER_CARD = "answer-card";

const RECOMMENDED_BUTTON = '[data-recommended="true"], [data-next-step="true"]';

/** Everything about a task's pull request that an action's error could have been about. */
function prStateKey(headSha: string | null | undefined, pr: TaskPullRequest | null): string {
  return JSON.stringify([headSha ?? null, pr?.number ?? null, pr?.state ?? null, Boolean(pr?.conflicted), pr?.mergeError ?? null, pr?.checks?.state ?? null, pr?.checks?.headSha ?? null]);
}

interface RecommendedButtonState { present: boolean; disabled: boolean; reason?: string | undefined }

function recommendedButtons(root: HTMLElement | null): HTMLButtonElement[] {
  return root?.querySelectorAll ? Array.from(root.querySelectorAll<HTMLButtonElement>(RECOMMENDED_BUTTON)) : [];
}

/** Presses the task's recommended button, and says whether there was one to press. With `step`, only when that
 *  is the step Details asks for now. */
export type RunRecommended = (step?: TaskAnswer["step"]) => boolean;

/** An arrival in Details from elsewhere (the phone's bar, a task opened from the list, a finished review). */
export interface DetailsArrival {
  readonly nonce: number;
  /** Where to land when Details has no recommendation of its own to land on. */
  readonly section?: DetailsSection | null | undefined;
}

export type LiveRowChecks = Pick<ChatSessionSummary, "pr" | "suggestedLane" | "reviewLaneOverride" | "hasUncommitted" | "hasLocalConflicts" | "offBranch">;

export function TaskDetailsDrawer({ project, sessionId, task, models = [], follows, subagents = [], otherProjectTaskMerging = false, taskActionBusy = false, signalKey, sidebarWidth = 272, phone = false, arrival = null, onNextStep, runRecommendedRef, onPlanUpdated, onInsertComposerText, onReviewSummaryChange, onRevertCompleted, onAutomationChanged, onMarkTaskDone, onCloseTask, onFocusChat, onSendMessage, onClose }: {
  project: RegisteredProject;
  sessionId: string;
  /** The task's row from the list: what it offers to do with its pull request. None for the project chat. */
  task?: ChatSessionSummary | undefined;
  /** Available fleet models for the Review section model picker. */
  models?: readonly ProjectChatModel[];
  /** The drafts that wait for this task, each with who starts it. */
  follows?: ReturnType<typeof draftsAfter> | undefined;
  /** Live and recent subagents extracted from the active conversation stream. */
  subagents?: readonly LiveSubagent[];
  /** True when another task in the same project is currently merging according to the session list. */
  otherProjectTaskMerging?: boolean;
  /** True while a sidebar/details task mutation (marking done, closing) is in flight. */
  taskActionBusy?: boolean;
  signalKey: string;
  sidebarWidth?: number;
  /** A phone shows Details as a page of its own: the section with the recommended button comes first. */
  phone?: boolean;
  /** Scroll to and highlight the section with the recommended button. A new `nonce` is a new arrival. */
  arrival?: DetailsArrival | null;
  /** Told what Details recommends and how its button stands, for the phone's bar above the message box. */
  onNextStep?: ((facts: DetailsStepFacts) => void) | undefined;
  /** Filled with a function that presses the recommended button: the same click as a finger on it. */
  runRecommendedRef?: MutableRefObject<RunRecommended | null> | undefined;
  onPlanUpdated?: (updated: ChatSessionSummary) => void;
  onInsertComposerText?: ((text: string, reviewId?: string) => void) | undefined;
  onReviewSummaryChange?: ((projectKey: string, sessionId: string, summary: TaskReviewSummary | null, checks?: LiveRowChecks) => void) | undefined;
  onRevertCompleted?: ((result: ProjectChatPrRevertResponse) => void) | undefined;
  /** The task’s automation settings or pause changed: the task list is worth reading again. */
  onAutomationChanged?: (() => void) | undefined;
  /** Marks the open task done, using the same handler as the sidebar. */
  onMarkTaskDone?: (() => void) | undefined;
  /** Closes the open task (with confirmation and cleanup), using the same handler as the sidebar. */
  onCloseTask?: (() => void) | undefined;
  /** Takes the person to where a step in the conversation is taken: the message box, an approval, the plan. */
  onFocusChat?: ((target: ChatTarget) => void) | undefined;
  /** Sends a message to the open task the way its message box does. Resolves to why it was not sent, or `null`. */
  onSendMessage?: SendMessage | undefined;
  onClose: () => void;
}) {
  const [live, setLive] = useState<(LiveReview & { sessionKey: string }) | null>(null);
  const [focusRequest, setFocusRequest] = useState<RightRailFocusRequest | null>(null);
  /** What the card says while a change to the task's automation is on its way, or null. */
  const [changingAutomation, setChangingAutomation] = useState<string | null>(null);
  const [answerErrors, setAnswerErrors] = useState<Record<string, string>>({});
  const { confirm: confirmPr, choose: choosePr, dialog: prConfirmDialog } = useConfirmDialog();
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, prefersReducedMotion);
  const [statusRead, setStatusRead] = useState<{ key: string; data: ProjectChatStatus } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [polling, setPolling] = useState(false);
  const [expandedSubagents, setExpandedSubagents] = useState<Record<string, boolean>>({});
  const [actingBySession, setActingBySession] = useState<Record<string, ActivePrAction>>({});
  const [actionErrorBySession, setActionErrorBySession] = useState<Record<string, string>>({});
  /** What the pull request looked like at the first read after each such error: see `prStateKey`. */
  const actionErrorSeen = useRef<Record<string, { message: string; state: string }>>({});
  /** The task whose form for a GitHub repository is open. */
  const [connecting, setConnecting] = useState<string | null>(null);
  const [revertingBySession, setRevertingBySession] = useState<Record<string, boolean>>({});
  const [revertNoticeBySession, setRevertNoticeBySession] = useState<Record<string, string>>({});
  const [switchingModelSession, setSwitchingModelSession] = useState<string | null>(null);
  const [decisionErrorBySession, setDecisionErrorBySession] = useState<Record<string, string>>({});
  const [detailsWidth, setDetailsWidth] = useState(() => readStoredDetailsWidth(sidebarWidth));
  const [gitDetailsExpanded, setGitDetailsExpanded] = useState(() => readStoredGitDetailsExpanded());
  const gitDetailsId = useId();
  const [resizing, setResizing] = useState(false);
  const [, setViewportTick] = useState(0);
  const actionSeqRef = useRef(0);
  const lastManualRef = useRef({ projectKey: "", sessionId: "", signalKey: "", tick: -1 });
  /** Status reads in a row that said GitHub was still being asked. */
  const githubPendingReadsRef = useRef(0);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const latestWidthRef = useRef(detailsWidth);
  const compactWidthRef = useRef(
    detailsWidth < clampDetailsWidth(DETAILS_EXPANDED_WIDTH, sidebarWidth) - 20
      ? detailsWidth
      : DETAILS_DEFAULT_WIDTH,
  );

  const maxWidth = maxDetailsWidth(sidebarWidth);
  const effectiveWidth = clampDetailsWidth(detailsWidth, sidebarWidth);
  const expandedTarget = clampDetailsWidth(DETAILS_EXPANDED_WIDTH, sidebarWidth);
  const isExpanded = effectiveWidth >= Math.max(DETAILS_DEFAULT_WIDTH + 40, expandedTarget - 4);

  const applyWidth = useCallback((nextWidth: number) => {
    const clamped = clampDetailsWidth(nextWidth, sidebarWidth);
    latestWidthRef.current = clamped;
    setDetailsWidth(clamped);
    if (clamped < clampDetailsWidth(DETAILS_EXPANDED_WIDTH, sidebarWidth) - 20) {
      compactWidthRef.current = clamped;
    }
    persistDetailsWidth(clamped);
  }, [sidebarWidth]);

  const toggleExpand = useCallback(() => {
    if (isExpanded) {
      const restore = compactWidthRef.current < expandedTarget - 20
        ? compactWidthRef.current
        : DETAILS_DEFAULT_WIDTH;
      applyWidth(restore);
    } else {
      compactWidthRef.current = effectiveWidth;
      applyWidth(expandedTarget);
    }
  }, [applyWidth, effectiveWidth, expandedTarget, isExpanded]);

  const toggleGitDetails = useCallback(() => {
    setGitDetailsExpanded((prev) => {
      const next = !prev;
      persistGitDetailsExpanded(next);
      return next;
    });
  }, []);

  const resetWidth = useCallback(() => {
    compactWidthRef.current = DETAILS_DEFAULT_WIDTH;
    applyWidth(DETAILS_DEFAULT_WIDTH);
  }, [applyWidth]);

  const finishDrag = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setResizing(false);
    const finalWidth = latestWidthRef.current;
    if (finalWidth < clampDetailsWidth(DETAILS_EXPANDED_WIDTH, sidebarWidth) - 20) {
      compactWidthRef.current = finalWidth;
    }
    persistDetailsWidth(finalWidth);
  }, [sidebarWidth]);

  useEffect(() => {
    if (!resizing || typeof document === "undefined" || !document.body?.style) return;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [resizing]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const sessionKey = `${project.key}\u0000${sessionId}`;
  const projectPrefix = `${project.key}\u0000`;
  const isWorktreeTask = Boolean(task);
  const currentLive = live?.sessionKey === sessionKey ? live : null;
  const round = currentLive?.summary;
  const statusKey = JSON.stringify([
    sessionKey, signalKey, task?.commits, task?.pr, task?.lastTurnAt, task?.commitFailure?.at, task?.offBranch?.on, task?.outsideMerge?.number, tick,
    round?.id, round?.status, round?.revision, round?.finishedAt, task?.latestReview?.headSha,
  ]);
  const status = statusRead?.data.project.key === project.key && statusRead.data.task?.id === (task ? sessionId : undefined)
    ? statusRead.data : null;
  const statusCurrent = statusRead?.key === statusKey;
  const taskStatusData = status?.task;
  // The status read asks GitHub about the open PR, so its view of conflicts is the newer one.
  const pr = statusCurrent ? (taskStatusData?.pr ?? task?.pr ?? null) : (task?.pr ?? taskStatusData?.pr ?? null);
  const isMerged = isTaskMerged(task) || Boolean(taskStatusData?.landed) || pr?.state === "merged";
  // A merge seen here may be a change to Meridian itself: ask the updater now, so "Update available"
  // shows with the merge and not at the next poll. A task opened already merged asks nothing.
  const mergeSeen = useRef<{ sessionKey: string; merged: boolean } | null>(null);
  useEffect(() => {
    const before = mergeSeen.current;
    mergeSeen.current = { sessionKey, merged: isMerged };
    if (before?.sessionKey === sessionKey && !before.merged && isMerged) void appUpdateController.check(true);
  }, [sessionKey, isMerged]);
  const hasUncommitted = Boolean(taskStatusData && taskStatusData.uncommitted.length > 0);
  // Where the copy is, when not on the task's branch. The status read looked just now; the list's copy
  // stands in until that read is back, as with a refused commit.
  const readOffBranch = isOffBranch(taskStatusData?.offBranch) ? taskStatusData.offBranch : null;
  const offBranch = isMerged ? null : statusCurrent ? readOffBranch : readOffBranch ?? task?.offBranch ?? null;
  const readOutsideMerge = isOutsideMerge(taskStatusData?.outsideMerge) ? taskStatusData.outsideMerge : null;
  const outsideMerge = isMerged || pr?.state === "open" ? null
    : statusCurrent ? readOutsideMerge : readOutsideMerge ?? task?.outsideMerge ?? null;
  const effectiveReviewSummary = task?.latestReview && (!round || olderReview(round, task.latestReview)
    || (currentLive?.evidence.needsVerification && task.latestReview.headSha && task.latestReview.headSha !== round.headSha))
    ? task.latestReview : round ?? null;
  const repliedAfterSendBack = Boolean(currentLive?.repliedAfterSendBack);
  const reviewStatus = isWorktreeTask
    ? describeReviewStatus(effectiveReviewSummary, {
      taskRunning: Boolean(task?.running),
      hasUncommitted,
      repliedAfterSendBack,
      merged: isMerged,
    })
    : null;

  const handleLiveChange = useCallback((value: LiveReview | null) => {
    setLive((prev) => value ? { ...value, sessionKey } : prev?.sessionKey === sessionKey ? null : prev);
  }, [sessionKey]);
  useEffect(() => {
    // A poll can move HEAD without changing the review revision. Let the new status read
    // settle before sending the previous snapshot back to the row.
    if (!currentLive || currentLive.evidence.needsVerification || (!statusCurrent && statusRead)) return;
    const checks = statusCurrent && taskStatusData ? {
      pr: taskStatusData.pr,
      suggestedLane: currentLive.suggestedLane,
      reviewLaneOverride: currentLive.laneOverride,
      hasUncommitted,
      hasLocalConflicts: Boolean(taskStatusData.conflictingFiles?.length),
      offBranch: offBranch ?? undefined,
    } : undefined;
    onReviewSummaryChange?.(project.key, sessionId, currentLive.summary, checks);
  }, [currentLive, onReviewSummaryChange, project.key, sessionId, statusCurrent, statusRead, taskStatusData, hasUncommitted, offBranch]);

  const focusReviewSection = useCallback(() => {
    setFocusRequest((prev) => ({ id: "review", nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const currentActing = actingBySession[sessionKey] ?? null;
  const actionError = actionErrorBySession[sessionKey] ?? null;

  // A button's error is the answer to one press. It stays while the pull request is as that press left it
  // and goes when a later read finds it changed (a push, a conflict settled, checks that moved on): an old
  // "has merge conflicts" beside a pull request GitHub now calls mergeable would send the person the wrong way.
  const prState = statusCurrent && taskStatusData ? prStateKey(taskStatusData.headSha, pr) : null;
  useEffect(() => {
    const seen = actionErrorSeen.current;
    if (!actionError) { delete seen[sessionKey]; return; }
    if (currentActing || prState === null) return;
    const before = seen[sessionKey];
    if (!before || before.message !== actionError) { seen[sessionKey] = { message: actionError, state: prState }; return; }
    if (before.state === prState) return;
    delete seen[sessionKey];
    setActionErrorBySession((prev) => {
      if (prev[sessionKey] !== actionError) return prev;
      const next = { ...prev };
      delete next[sessionKey];
      return next;
    });
  }, [actionError, currentActing, prState, sessionKey]);

  const hasLocalOtherMerge = Object.entries(actingBySession).some(([key, entry]) =>
    key !== sessionKey && key.startsWith(projectPrefix) && isMergePrAction(entry.action),
  );
  const anotherMerging = otherProjectTaskMerging || hasLocalOtherMerge;
  const anotherMergingBeforeMe = otherProjectTaskMerging || Object.entries(actingBySession).some(([key, entry]) =>
    key !== sessionKey &&
    key.startsWith(projectPrefix) &&
    isMergePrAction(entry.action) &&
    (!currentActing || entry.seq < currentActing.seq),
  );

  const cleanupError = taskStatusData ? (taskStatusData.cleanupError ?? null) : (task?.cleanupError ?? null);
  // The status read has the commit's output; the list's copy stands in until that read is back.
  const readFailure = isCommitFailure(taskStatusData?.commitFailure) ? taskStatusData.commitFailure : null;
  const commitFailure = isMerged ? null : statusCurrent ? readFailure : readFailure ?? task?.commitFailure ?? null;
  const resolving = taskStatusData?.resolvingConflicts?.active ? taskStatusData.resolvingConflicts : null;
  const behindCount = taskStatusData?.behindCount;
  const conflictingFiles = taskStatusData?.conflictingFiles ?? [];
  const prBase = pr?.base || status?.project.branch || "main";
  const effectiveLane = currentLive?.lane ?? null;
  // Screenshots are read here, once, so the recommendation and the Review section agree on them.
  const visualProof = useTaskVisualProof(project.key, sessionId, {
    // A draft has no copy yet, so its session has saved no screenshots.
    enabled: Boolean(isWorktreeTask && task && !task.draft),
    refreshKey: `${taskStatusData?.headSha ?? ""}|${task?.running ? 1 : 0}|${task?.lastTurnAt ?? ""}|${tick}`,
  });
  const progress = task
    ? taskProgress({
      commits: task.commits,
      pr,
      landed: task.landed,
      latestReview: effectiveReviewSummary,
      lane: effectiveLane,
    })
    : null;
  const canAct = Boolean(task && !task.running && !task.merging && !isMerged) && currentActing === null;
  // Advice only: which of this task's buttons to press next. It changes no button's behaviour.
  const planInProgress = task?.plan && task.plan.state !== "completed";
  // Steps the plan has not finished: named beside the pull request buttons, and asked about before they act.
  const planIncomplete = task && !isMerged ? planGap(task.plan, task.draft) : null;
  const planStalled = stalledPlanGap(planIncomplete);
  const mergeRefused = Boolean(pr?.state === "open" && pr.mergeError && !pr.conflicted);
  // Nowhere to open a pull request: the buttons that would fail say so, and the project can be connected here.
  const noRemote = Boolean(taskStatusData?.noRemote) && !isMerged && pr?.state !== "open";
  const planActions = usePlanActions(project.key, sessionId, planStalled ? task?.plan : undefined, !canAct || !!offBranch, onPlanUpdated);
  const planOffered = !!planActions.primary && !commitFailure && !mergeRefused && !offBranch;
  const ruleInput: TaskRecommendationInput | null = task && !planInProgress && !planIncomplete && currentLive && !currentLive.busy && statusCurrent && taskStatusData && !error
    ? {
      headSha: taskStatusData.headSha,
      commits: task.commits,
      lane: currentLive.lane,
      visualProof: hasCurrentVisualProof(visualProof.status),
      taskRunning: task.running,
      merging: Boolean(task.merging) || currentActing !== null,
      merged: isMerged,
      mergeWaiting: mergeAwaitsChecks(task, taskStatusData.headSha),
      pr,
      hasLocalConflicts: conflictingFiles.length > 0,
      reviewerAvailable: currentLive.reviewerAvailable,
      sendAvailable: Boolean(onInsertComposerText),
      queued: anotherMerging,
      workUnknown: taskStatusData.headSha === null || Boolean(task.latestReview && !currentLive.summary),
      offBranch: Boolean(offBranch),
      noRemote,
      evidence: currentLive.evidence,
      resolvingConflicts: Boolean(resolving),
      baseBranch: prBase,
      behindCount,
      hasUncommitted,
      repliedAfterSendBack,
      replied: typeof task.lastAssistantMessageId === "string" && task.lastAssistantMessageId.trim().length > 0,
      done: isTaskDone(task),
      review: effectiveReviewSummary,
    }
    : null;
  const ruleSays = ruleInput ? recommendForTask(ruleInput) : null;
  // A refused merge is answered in the Pull Request section and nothing else is advised over it, except
  // looking at failed checks: they are the likeliest reason GitHub refused, and where to read why.
  const aboutChecks = ruleSays?.action === "inspect_checks" || ruleSays?.action === "send_failed_checks" || ruleSays?.action === "wait_for_checks";
  const recommendation = mergeRefused && !aboutChecks ? null : ruleSays;
  // Handing the failed checks to the task is the step; looking at them where they ran stays beside it.
  const sendChecks = recommendation?.action === "send_failed_checks";
  // The link to the failed checks is there whenever the checks are the step. It is the highlighted one
  // only when looking is what is recommended; beside Send failed checks to task it is the second choice.
  const failedChecksUrl = (sendChecks || recommendation?.action === "inspect_checks") && pr?.state === "open" && pr.url
    ? pullRequestChecksUrl(pr.url) : null;
  const inspectChecks = recommendation?.action === "inspect_checks" ? failedChecksUrl : null;
  const alternateModel = task
    ? pickAlternateModel(task.model, models, currentLive?.latestRun?.model)
    : null;
  const decisionBusyAction: "switch" | "ship" | null = switchingModelSession === sessionKey
    ? "switch"
    : currentActing && isMergePrAction(currentActing.action)
      ? "ship"
      : null;
  const decisionError = decisionErrorBySession[sessionKey] ?? null;
  const decisionLatestRun = currentLive?.latestRun ?? null;
  const decisionActions: DecisionCardActions | undefined = recommendation?.action === "decide" && task && !isMerged
    ? {
      onTargetedFix: decisionLatestRun && onInsertComposerText
        ? () => onInsertComposerText(formatTargetedFixForTask(decisionLatestRun), decisionLatestRun.id)
        : undefined,
      onSwitchModelAndFix: alternateModel && decisionLatestRun && onInsertComposerText
        ? () => {
          const targetKey = sessionKey;
          const targetProject = project.key;
          const targetSession = sessionId;
          const targetModel = alternateModel.id;
          const targetRun = decisionLatestRun;
          setSwitchingModelSession(targetKey);
          setDecisionErrorBySession((prev) => {
            if (!(targetKey in prev)) return prev;
            const next = { ...prev };
            delete next[targetKey];
            return next;
          });
          void setChatSessionModel(targetProject, targetSession, targetModel)
            .then(() => {
              onInsertComposerText(formatTargetedFixForTask(targetRun), targetRun.id);
            })
            .catch((failure: unknown) => {
              const msg = failure instanceof Error ? failure.message : "Couldn’t switch the task’s model.";
              setDecisionErrorBySession((prev) => ({ ...prev, [targetKey]: msg }));
            })
            .finally(() => {
              setSwitchingModelSession((prev) => (prev === targetKey ? null : prev));
            });
        }
        : undefined,
      switchModelLabel: alternateModel?.label,
      onShipAnyway: canAct && !noRemote && progress && (progress.action === "ship" || progress.action === "merge")
        // The decision card is where the person chose to ship over the findings: they are not asked again.
        ? () => void act(progress.action === "merge" ? "merge" : "ship", "", true)
        : undefined,
      shipLabel: pr?.state === "open" ? "Merge anyway" : "Ship anyway",
      onStopAndRethink: onInsertComposerText
        ? () => onInsertComposerText(formatRethinkPrompt(decisionLatestRun, currentLive?.evidence?.issue))
        : undefined,
      disabled: Boolean(task.running || task.merging || isMerged),
      busyAction: decisionBusyAction,
      error: decisionError,
    }
    : undefined;
  const advisory = reviewStatus?.kind === "advisory" && recommendation?.action === "ship_merge";
  const rowTone = task ? taskStatusTone(taskStatus({
    ...task, pr, latestReview: effectiveReviewSummary, hasUncommitted, hasLocalConflicts: conflictingFiles.length > 0,
    offBranch: offBranch ?? undefined,
  })) : "rest";
  // The one answer for the task (`taskAnswer`): the card at the top says it, and it is the only place in
  // Details that says what to press. The row is the list's, with what Details has read since.
  const liveRow = task && !task.draft && !isMerged ? {
    ...task, pr, latestReview: effectiveReviewSummary, hasUncommitted, hasLocalConflicts: conflictingFiles.length > 0,
    offBranch: offBranch ?? undefined, commitFailure: commitFailure ?? undefined,
  } : null;
  const answerDetails = {
    ...(ruleInput ? { input: ruleInput, recommendation } : {}),
    headSha: taskStatusData?.headSha,
    planAction: planOffered ? planActions.primary : undefined,
  };
  const answer = liveRow ? taskAnswer(liveRow, answerDetails) : null;
  // Something to settle before the recommendation means anything (a question, a held commit, a stopped plan):
  // its own button is the step, so no other button is marked as it.
  const block = liveRow ? answerBlock(liveRow, recommendation, answerDetails) : null;
  // Meridian takes the next step by itself: every section says so and marks no button, and all of them can
  // still be pressed.
  const meridian = liveRow ? meridianStep(liveRow) : null;
  const fixingCommit = liveRow ? commitBeingFixed(liveRow) : false;
  const marks = block || meridian || fixingCommit ? null : recommendation;
  // The plan's own button is the step only when the plan is what stands in the way.
  const recommendPlan = planOffered && block?.kind === "plan";
  // The pull request buttons act on the branch through the copy, so they wait until the copy is back on it.
  const canShip = canAct && !offBranch && !noRemote;
  const shipTitle = offBranch ? OFF_BRANCH_DISABLED : noRemote ? NO_REMOTE_DISABLED : undefined;
  const mergeBlocked = planIncomplete || planInProgress || commitFailure || offBranch || mergeRefused;
  // What GitHub's checks say of the commit the task is on, whenever that is known: shown in the section
  // whatever else is, and asked about before a merge that would go over them.
  const checksSaid = isMerged || !pr ? null : pullRequestChecksSaid(pr, statusCurrent ? taskStatusData?.headSha : undefined);
  // Failed or still running: the pull request is not ready, whatever the review said of the work.
  const checksHold = checksSaid && checksSaid.state !== "passed" ? checksSaid : null;
  const checksSentHere = checksHold?.state === "failed" && failedChecksSentFor(pr, pr?.checks?.headSha);
  // Failed checks that fail on the base branch as well: said, because they are why nothing was sent to the task.
  const checksOnBase = checksHold?.state === "failed" ? failedChecksOnBase(pr, pr?.checks?.headSha) : null;
  // Meridian is watching the base branch for this task: the badge says what is waited for, not "failed".
  const waitingOnBase = checksOnBase && baseWaitFor(pr, pr?.checks?.headSha) === "waiting" ? checksOnBase.base : null;
  // The person asked for the merge and Meridian is waiting for the checks to make it. Shown as waiting
  // unless a check failed, which has words of its own; never as a plain approval.
  const mergeWaiting = Boolean(task?.mergeWhenChecksPass) && pr?.state === "open" && !isMerged;
  // Stopped because no checks ran: still remembered, and the merge is the person's to press.
  const noChecksRan = mergeWaiting && Boolean(task) && !mergeAwaitsChecks(task!, taskStatusData?.headSha);
  const waitingForChecks = mergeWaiting && !noChecksRan && checksHold?.state !== "failed" && !pr?.conflicted;
  // A merge GitHub refused, in Meridian's words; what GitHub said stays beside it.
  const refusal = mergeRefused && pr ? explainMergeRefusal(pr.mergeError, { pr: pr.number, base: pr.base }) : null;
  const recommendsMerge = !mergeBlocked && !advisory && !checksHold && marks?.action === "ship_merge" && !marks.blocked;
  // Blockers the latest review left open on the commit the task is on, sent back or not: merging now ships them.
  const reviewedHere = !isMerged && effectiveReviewSummary?.status === "completed" && !effectiveReviewSummary.stale
    ? effectiveReviewSummary : null;
  const openBlockers = reviewedHere ? reviewFindingCounts(reviewedHere).blockerCount : 0;
  const openBlockerTitle = openBlockers > 0 && currentLive?.latestRun?.id === reviewedHere?.id
    ? currentLive?.latestRun?.findings.find((finding) => finding.severity === "blocker")?.title.trim() || null
    : null;
  // Committed work no review has looked at. Said among the badges, where "Checks running" alone read as
  // if nothing were needed. Amber like the row, except on the Fast lane, where a review is optional.
  const notReviewed = Boolean(isWorktreeTask && task && !task.draft && !isMerged && task.commits > 0 && !effectiveReviewSummary);
  const recSection = recommendation ? recommendationSection(recommendation.action, Boolean(offBranch)) : null;

  // The section that holds what the person is asked to press. It is shown open whatever the saved fold says
  // (`RightRailSectionStack`), so a recommended button is never inside a folded section.
  const actionSection: DetailsSection | null = !task || isMerged ? null
    // A commit that waits for the person's OK, or was refused, and a refused merge are answered in Pull Request.
    // Nothing is asked while Meridian has the next step, or the refused commit is being put right.
    : meridian || fixingCommit ? null
    : commitFailure || mergeRefused || planStalled ? "pr"
    // An approval with warnings offers its ship button in the Review section, beside the warnings.
    : recommendation ? (advisory ? "review" : recSection)
    : null;
  const actionKey = commitFailure ? `commit:${commitFailure.at}`
    : mergeRefused ? "merge-refused"
    : planStalled ? `plan:${task?.plan?.state}:${task?.plan?.currentStepIndex}`
    : recommendation?.action;
  const openForKey = actionSection
    ? [sessionKey, actionKey, recommendation?.blocked ? 1 : 0, effectiveReviewSummary?.id ?? "", taskStatusData?.headSha ?? ""].join("|")
    : null;
  // A recommendation is briefly absent while the task is read again. The section stays open through that,
  // or it would fold and open again with every commit.
  const openForHeld = useRef<{ sessionKey: string; value: RightRailOpenFor } | null>(null);
  if (actionSection && openForKey) {
    if (openForHeld.current?.sessionKey !== sessionKey || openForHeld.current.value.id !== actionSection || openForHeld.current.value.key !== openForKey) {
      openForHeld.current = { sessionKey, value: { id: actionSection, key: openForKey } };
    }
  } else if (openForHeld.current && (openForHeld.current.sessionKey !== sessionKey || isMerged || !task)) {
    openForHeld.current = null;
  }
  const openFor = openForHeld.current?.value ?? null;

  // An arrival lands on the recommended section. When the recommendation is read a moment after the arrival
  // (a task just opened), the landing follows it once.
  const arrivalSeen = useRef<{ nonce: number; at: number; id: string | null }>({ nonce: arrival?.nonce ?? 0, at: 0, id: null });
  const arrivalNonce = arrival?.nonce ?? 0;
  // What is asked is pressed on the answer card, which is drawn above the sections: that is where an arrival lands.
  const arrivalTarget = answer?.needsYou && answer.label ? ANSWER_CARD : openFor?.id ?? arrival?.section ?? null;
  const [cardArrived, setCardArrived] = useState(false);
  useEffect(() => {
    const seen = arrivalSeen.current;
    if (seen.nonce !== arrivalNonce) arrivalSeen.current = { nonce: arrivalNonce, at: Date.now(), id: null };
    else if (Date.now() - seen.at > 4000) return;
    if (!arrivalNonce || !arrivalTarget || arrivalSeen.current.id === arrivalTarget) return;
    arrivalSeen.current.id = arrivalTarget;
    if (arrivalTarget !== ANSWER_CARD) {
      setFocusRequest((prev) => ({ id: arrivalTarget, nonce: (prev?.nonce ?? 0) + 1, arrival: true }));
      return;
    }
    const card = railRef.current?.querySelector?.(".task-answer") as HTMLElement | null | undefined;
    card?.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
    setCardArrived(true);
    const timer = setTimeout(() => setCardArrived(false), 900);
    return () => clearTimeout(timer);
  }, [arrivalNonce, arrivalTarget, reducedMotion]);

  // The recommended button as it is drawn: the phone's bar repeats it, and pressing the bar presses this.
  const railRef = useRef<HTMLElement | null>(null);
  const [recommendedButton, setRecommendedButton] = useState<RecommendedButtonState>({ present: false, disabled: false });
  const readRecommendedButton = useCallback(() => {
    const buttons = recommendedButtons(railRef.current);
    const usable = buttons.find((button) => !button.disabled);
    const shown = usable ?? buttons[0];
    const next: RecommendedButtonState = {
      present: Boolean(shown),
      disabled: Boolean(shown) && !usable,
      reason: shown && !usable ? shown.getAttribute("title") || undefined : undefined,
    };
    setRecommendedButton((prev) => prev.present === next.present && prev.disabled === next.disabled && prev.reason === next.reason ? prev : next);
  }, []);
  // The answer card presses it too, so it is read on every screen and not only for the phone's bar.
  useLayoutEffect(() => {
    readRecommendedButton();
  });
  // The Review section keeps state of its own (a review being started), which does not draw this component again.
  useEffect(() => {
    const rail = railRef.current;
    if (!rail || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(readRecommendedButton);
    observer.observe(rail as unknown as Node, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "data-recommended", "data-next-step", "title"] });
    return () => observer.disconnect();
  }, [readRecommendedButton]);
  /** Presses the task's own button for the step: the same click as a finger on it, so its questions and refusals are its own. */
  const pressRecommended = useCallback(() => {
    const button = recommendedButtons(railRef.current).find((candidate) => !candidate.disabled);
    if (!button) return false;
    if (typeof button.click === "function") button.click();
    else button.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
    return true;
  }, []);
  // A step that is one message to the task (`where: "send"`), sent by the press itself.
  // A refused commit is written up by the Bridge, from the refusal this screen shows.
  const refusedAt = answer?.step === "commit_refused" ? commitFailure?.at : undefined;
  // A task no account could serve is asked to go on, which also ends the stop: once it has been asked, so that
  // a message that was not sent leaves the stop, and what it says, where it is.
  const tryAgain: AskStep | null = task && onSendMessage && answer?.alternatives.some((choice) => choice.step === "try_again") ? {
    label: TRY_AGAIN_LABEL, message: RESUME_INTERRUPTED_PROMPT,
    send: async () => {
      const refused = await onSendMessage(RESUME_INTERRUPTED_PROMPT);
      if (refused !== null) throw new Error(refused);
      await setTaskAutomationPaused(project.key, task.id, false).then(() => onAutomationChanged?.(), () => undefined);
    },
  } : null;
  const askStep: AskStep | null = tryAgain ?? (answer?.where !== "send" || !answer.label ? null
    : refusedAt ? { label: answer.label, message: "", send: () => sendChatRefusedCommit(project.key, sessionId, refusedAt) }
    : answer.message ? { label: answer.label, message: answer.message } : null);
  const asking = useAskTask({ sessionKey, task, step: askStep, send: onSendMessage, onSettled: () => setTick((n) => n + 1) });
  /** Presses the task's step for the phone's bar: what the card's own button does. */
  const pressStepRef = useRef<() => boolean>(() => false);
  const answerStepRef = useRef<TaskAnswer["step"]>(null);
  answerStepRef.current = answer?.step ?? null;
  pressStepRef.current = () => {
    if (!asking.press || tryAgain) return pressRecommended();
    asking.press();
    return true;
  };
  useEffect(() => {
    if (!runRecommendedRef) return;
    runRecommendedRef.current = (step) => (!step || answerStepRef.current === step) && pressStepRef.current();
    return () => { runRecommendedRef.current = null; };
  }, [runRecommendedRef]);
  const actingLabel = currentActing ? PR_ACTIONS[currentActing.action].busy : asking.busy;
  // What was really checked, from what this screen has read already. Shown wherever the merge button is.
  const facts = task && !isMerged ? mergeFacts({
    review: effectiveReviewSummary, pr, headSha: statusCurrent ? taskStatusData?.headSha : undefined,
    checksExpected: waitingForChecks || task.automationStatus?.state === "waiting_checks", screenshots: visualProof.status,
  }) : null;
  const stepFacts: DetailsStepFacts = {
    sessionKey,
    recommendation: marks ? { action: marks.action, label: marks.label, blocked: Boolean(marks.blocked) } : null,
    section: actionSection,
    button: recommendedButton,
    busy: actingLabel ?? planActions.busyLabel,
    planAction: recommendPlan ? planActions.primary : undefined,
    planError: planActions.error,
    ask: askStep && !tryAgain && asking.press ? { label: askStep.label, error: asking.error ?? undefined } : undefined,
    // Only a button that takes the step itself: one that leads to the plan's own controls leaves them their buttons.
    card: answer?.needsYou && answer.label && (answer.where === "send" || (answer.where === "button" && recommendedButton.present)) ? answer.step : null,
    checked: facts && marks?.action === "ship_merge" ? mergeFactsLine(facts) : undefined,
    resolving: Boolean(resolving),
  };
  const stepFactsKey = JSON.stringify(stepFacts);
  useEffect(() => {
    onNextStep?.(JSON.parse(stepFactsKey) as DetailsStepFacts);
  }, [stepFactsKey, onNextStep]);

  /** `decided`: the person already chose to merge over the open findings (Ship anyway on the decision card). */
  async function act(action: PrAction, stamp = "", decided = false) {
    // Resolving conflicts neither opens nor merges a pull request, so it is not asked about.
    if (planIncomplete && action !== "resolve" && action !== "return" && action !== "allow" && action !== "sendChecks" && action !== "cancelMerge" && !(await confirmPr(planGapConfirm(planIncomplete, action)))) return;
    if (isMergePrAction(action) && (effectiveReviewSummary?.status === "running" || effectiveReviewSummary?.followUpRunning ||
      ((task?.latestReview?.status === "running" || task?.latestReview?.followUpRunning) && (!effectiveReviewSummary || !olderReview(task.latestReview, effectiveReviewSummary))))) {
      const ok = await confirmPr({
        title: "Review is still running",
        detail: "A review is currently in progress for this task. Continuing now will merge before the reviewer finishes. Do you want to continue?",
        confirmLabel: action === "ship" ? "Ship & merge anyway" : "Merge anyway",
        cancelLabel: "Wait for review",
        tone: "danger",
      });
      if (!ok) return;
    }
    // Merging stays possible over an open blocker, but never by one unasked press: the blocker is named
    // and going back is the safe answer (the focused one, and what Escape gives).
    if (isMergePrAction(action) && openBlockers > 0 && !decided) {
      const sent = Boolean(reviewedHere?.sentBackAt);
      const what = openBlockerTitle
        ? `${openBlockers === 1 ? "The latest review found a blocker" : `The latest review found ${openBlockers} blockers, the first`}: “${openBlockerTitle}”.`
        : `The latest review found ${openBlockers === 1 ? "a blocker" : `${openBlockers} blockers`} in this commit.`;
      const ok = await confirmPr({
        title: openBlockers === 1 ? "A blocker is still open" : `${openBlockers} blockers are still open`,
        detail: `${what} ${sent ? "It was sent to the task and no fix has been committed." : "It has not been sent to the task."} Merging now ships the work as it is.`,
        confirmLabel: action === "ship" ? "Ship & merge anyway" : "Merge anyway",
        cancelLabel: "Go back",
        tone: "danger",
      });
      if (!ok) return;
    }
    // Nor over checks that failed or have not finished on this commit: the check is named and going back
    // is the safe answer. Only an open pull request has checks, so Ship & Merge is not asked.
    const checksQuestion = action === "merge" ? mergeOverChecksQuestion(checksHold) : null;
    let overChecks = false;
    if (checksQuestion) {
      const { waitLabel, ...question } = checksQuestion;
      if (waitLabel && !mergeWaiting) {
        // Checks still running: merging when they pass is the choice offered first, and the focused one.
        // Merging over them stays possible, as the second button.
        const choice = await choosePr({ ...question, confirmLabel: waitLabel, alternativeLabel: question.confirmLabel });
        if (choice === "cancel") return;
        overChecks = choice === "alternative";
      } else {
        // A failed check, or a merge that is already waiting for these checks: only merging over them is left to ask.
        if (!(await confirmPr({ ...question, ...(waitLabel ? { cancelLabel: "Keep waiting" } : {}), tone: "danger" }))) return;
        overChecks = true;
      }
    }
    const targetProjectKey = project.key;
    const targetSessionId = sessionId;
    const targetKey = sessionKey;
    const queued = isMergePrAction(action) && anotherMerging;
    const seq = ++actionSeqRef.current;
    setActingBySession((prev) => ({ ...prev, [targetKey]: { action, queued, seq } }));
    setActionErrorBySession((prev) => {
      if (!(targetKey in prev)) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
    try {
      await PR_ACTIONS[action].run(targetProjectKey, targetSessionId, stamp, overChecks);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : PR_ACTIONS[action].failed;
      setActionErrorBySession((prev) => ({ ...prev, [targetKey]: message }));
    } finally {
      setActingBySession((prev) => {
        if (!(targetKey in prev)) return prev;
        const next = { ...prev };
        delete next[targetKey];
        return next;
      });
      setTick((n) => n + 1);
    }
  }
  const label = (action: PrAction, idle: string) => {
    if (currentActing?.action === action) {
      if (isMergePrAction(action) && currentActing.queued && anotherMergingBeforeMe) {
        return "Queued…";
      }
      return PR_ACTIONS[action].busy;
    }
    if (anotherMerging && canAct) {
      if (action === "merge") return "Queue merge PR";
      if (action === "ship") return "Queue ship & merge";
    }
    return idle;
  };
  const reverting = Boolean(revertingBySession[sessionKey]);
  const revertNotice = revertNoticeBySession[sessionKey] ?? null;
  async function undoShip() {
    if (!task || !pr || pr.state !== "merged" || pr.revertedAt || reverting || task.merging) return;
    const ok = await confirmPr({
      title: `Undo ship for PR #${pr.number}?`,
      detail: `Meridian will branch from ${prBase}, revert the merge commit, and open and squash-merge a revert PR. If newer commits conflict, a conflict-resolution task will open instead.`,
      confirmLabel: "Undo ship",
      cancelLabel: "Cancel",
      tone: "danger",
    });
    if (!ok) return;
    const targetKey = sessionKey;
    const targetProjectKey = project.key;
    const targetSessionId = sessionId;
    setRevertingBySession((prev) => ({ ...prev, [targetKey]: true }));
    setActionErrorBySession((prev) => {
      if (!(targetKey in prev)) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
    setRevertNoticeBySession((prev) => {
      if (!(targetKey in prev)) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
    try {
      const result = await revertChatPullRequest(targetProjectKey, targetSessionId);
      // An undone change to Meridian itself is offered by the updater, like the merge was.
      void appUpdateController.check(true);
      setRevertNoticeBySession((prev) => ({ ...prev, [targetKey]: result.message }));
      onRevertCompleted?.(result);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "Couldn’t undo the shipped pull request.";
      setActionErrorBySession((prev) => ({ ...prev, [targetKey]: message }));
    } finally {
      setRevertingBySession((prev) => {
        if (!(targetKey in prev)) return prev;
        const next = { ...prev };
        delete next[targetKey];
        return next;
      });
      setTick((n) => n + 1);
    }
  }

  // Schedule the next status poll only after the last read settles, even after repeated failures.
  const pollDelay = detailsPollDelay(Boolean(task?.running || resolving?.active), Boolean(taskStatusData?.githubPending), githubPendingReadsRef.current);
  useEffect(() => {
    if (!isWorktreeTask || isMerged || polling) return;
    const timer = setTimeout(() => setPollTick((n) => n + 1), pollDelay);
    return () => clearTimeout(timer);
  }, [sessionKey, isWorktreeTask, isMerged, polling, statusRead, pollDelay]);

  // Back on the page: commits, the pull request and the branch state may all have moved while a phone had the
  // app in the background, whether or not a turn is running now. A quiet refresh, like a poll.
  useEffect(() => onPageResume(() => setPollTick((n) => n + 1)), []);

  useEffect(() => {
    const controller = new AbortController();
    const prev = lastManualRef.current;
    const isManual = prev.projectKey !== project.key || prev.sessionId !== sessionId || prev.signalKey !== signalKey || prev.tick !== tick;
    lastManualRef.current = { projectKey: project.key, sessionId, signalKey, tick };
    if (isManual) {
      setLoading(true);
      setError(null);
      githubPendingReadsRef.current = 0;
    }
    setPolling(true);
    void fetchChatStatus(project.key, sessionId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          githubPendingReadsRef.current = data.task?.githubPending ? githubPendingReadsRef.current + 1 : 0;
          setStatusRead({ key: statusKey, data });
          setLoading(false);
          setError(null);
        }
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) {
          setStatusRead(null);
          setError(failure instanceof Error ? failure.message : "Couldn’t load details.");
          setLoading(false);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setPolling(false);
      });
    return () => controller.abort();
  }, [project.key, sessionId, statusKey, pollTick]);

  // How the card's buttons act. Each presses what the task's own screen already offers: the button the step
  // names, a link, the conversation, or the same calls the Pull Request section makes.
  const focusSection = (id: string) => setFocusRequest((prev) => ({ id, nonce: (prev?.nonce ?? 0) + 1 }));
  const changeAutomation = (busy: string, change: (id: string) => Promise<unknown>, fallback: string) => {
    if (!task || changingAutomation) return;
    const key = sessionKey;
    setChangingAutomation(busy);
    setAnswerErrors((prev) => { const { [key]: _gone, ...rest } = prev; return rest; });
    void change(task.id)
      .then(() => onAutomationChanged?.())
      .catch((failure: unknown) => {
        setAnswerErrors((prev) => ({ ...prev, [key]: failure instanceof Error && failure.message ? failure.message : fallback }));
      })
      .finally(() => setChangingAutomation(null));
  };
  const resumeAutomation = () => changeAutomation("Resuming automation…", (id) => setTaskAutomationPaused(project.key, id, false), "Couldn’t resume automation.");
  // The task's own setting is what leaves its merge to the person: cleared, as Use default under Change does.
  const ownSetting = answer?.alternatives.find((choice) => choice.step === "use_project_setting")?.setting;
  const useProjectSetting = (setting: NonNullable<typeof ownSetting>) => changeAutomation("Going back to the project’s setting…",
    (id) => setTaskAutomation(project.key, id, { [setting]: null }), "Couldn’t change automation for this task.");
  const answerError = asking.error ?? answerErrors[sessionKey] ?? null;
  const openPrUrl = pr?.state === "open" && pr.url ? pr.url : null;
  const canMergeHere = canShip && progress?.action === "merge";
  let answerPrimary: AnswerPress | null = null;
  if (answer?.needsYou) {
    switch (answer.where) {
      case "button":
        answerPrimary = recommendedButton.present
          ? { onPress: () => { if (!pressRecommended() && actionSection) focusSection(actionSection); }, disabled: recommendedButton.disabled, title: recommendedButton.reason }
          : { disabled: true, title: loading ? "Details is still reading this task." : "This step is not available right now." };
        break;
      case "decision":
        answerPrimary = { onPress: decisionActions?.onTargetedFix, disabled: Boolean(decisionActions?.disabled || decisionActions?.busyAction) };
        break;
      case "send":
        answerPrimary = asking.press ? { onPress: asking.press } : null;
        break;
      case "chat":
        answerPrimary = onFocusChat ? { onPress: () => onFocusChat(answer.chat ?? "composer") } : null;
        break;
      case "link": {
        const href = answer.link === "checks" ? (openPrUrl ? pullRequestChecksUrl(openPrUrl) : null) : openPrUrl;
        answerPrimary = href ? { href } : null;
        break;
      }
      case "refresh":
        answerPrimary = { onPress: () => setTick((n) => n + 1), disabled: loading };
        break;
      case "section":
        answerPrimary = { onPress: () => focusSection("review") };
        break;
      case "resume":
        answerPrimary = { onPress: resumeAutomation, disabled: Boolean(changingAutomation) };
        break;
      case "connect":
        answerPrimary = { onPress: () => setConnecting(sessionKey) };
        break;
      case "accounts":
        answerPrimary = { onPress: () => openSettings("accounts") };
        break;
      case "merge":
        // The step is the merge although the rule's own button is the look at the failed checks.
        answerPrimary = canMergeHere ? { onPress: () => void act("merge") } : { disabled: true, title: "The merge is not available right now." };
        break;
      default:
        break;
    }
  }
  const decisionOff = Boolean(decisionActions?.disabled || decisionActions?.busyAction);
  // Resume automation is offered once: on the card when it is the step or a part of trying again, otherwise on
  // the strip under it, beside the words that say automation is paused, where Pause was pressed.
  const answerAlternatives: Partial<Record<TaskAnswerAlternativeStep, AnswerPress>> = {
    ...(canMergeHere ? { merge_anyway: { onPress: () => void act("merge") }, merge_now: { onPress: () => void act("merge") } } : {}),
    ...(tryAgain && asking.press ? { try_again: { onPress: asking.press } } : {}),
    ...(mergeWaiting && canAct ? { cancel_merge: { onPress: () => void act("cancelMerge") } } : {}),
    ...(openPrUrl ? { view_checks: { href: pullRequestChecksUrl(openPrUrl) } } : {}),
    ...(decisionActions?.onSwitchModelAndFix ? { switch_model: { onPress: decisionActions.onSwitchModelAndFix, disabled: decisionOff, title: decisionActions.switchModelLabel ? `Switch task model to ${decisionActions.switchModelLabel} and draft fix` : undefined } } : {}),
    ...(decisionActions?.onShipAnyway ? { ship_anyway: { onPress: decisionActions.onShipAnyway, disabled: decisionOff } } : {}),
    ...(decisionActions?.onStopAndRethink ? { stop_rethink: { onPress: decisionActions.onStopAndRethink, disabled: decisionOff } } : {}),
    ...(commitFailure && onInsertComposerText ? { undo_commit_change: { onPress: () => onInsertComposerText(commitChecksUndoMessage(commitFailure)) } } : {}),
    ...(ownSetting ? { use_project_setting: { onPress: () => useProjectSetting(ownSetting) } } : {}),
    ...(task && !isTaskDone(task) && onMarkTaskDone ? { mark_done: { onPress: onMarkTaskDone, disabled: !canAct || taskActionBusy } } : {}),
    ...(task && onCloseTask ? { close_task: { onPress: onCloseTask, disabled: !canAct || taskActionBusy } } : {}),
  };
  // What the card has a button for, so no section draws it again. A review's button counts while it cannot be
  // pressed too: the section says why. Any other step counts only once its own button is there to be pressed.
  const cardSteps = new Set<Step>();
  if (answer?.needsYou && answer.label && answer.step && answer.where !== "connect" && (answerPrimary || asking.busy)
    && (answer.where !== "button" || recommendedButton.present || REVIEW_STEPS.includes(answer.step))) cardSteps.add(answer.step);
  for (const { step } of answer?.alternatives ?? []) if (answerAlternatives[step]?.onPress || answerAlternatives[step]?.href) cardSteps.add(step);
  // While one of them runs the card says so in place of its buttons, and the section's stays away.
  const actingStep = currentActing ? ACTION_STEPS[currentActing.action] : undefined;
  if (answer && actingStep) cardSteps.add(actingStep);
  const mergeOnCard = onCard(cardSteps, MERGE_STEPS);
  const prOnCard = answer?.where === "link" && answer.link === "pr" && onCard(cardSteps, answer.step ?? []);
  const checksLinkOnCard = onCard(cardSteps, ["inspect_checks", "view_checks"]);
  const connectOnCard = Boolean(answer?.needsYou && answer.where === "connect");
  const connectForm = noRemote && connecting === sessionKey ? (
    <ConnectGitHub folder={project.folder} onClose={() => setConnecting(null)} onConnected={() => { setConnecting(null); setTick((n) => n + 1); }} />
  ) : null;
  const mergeInSection = progress?.action === "ship" || progress?.action === "merge";

  const sections: RightRailSectionConfig[] = [];

  if (subagents.length > 0) {
    const runningCount = subagents.filter((s) => s.status === "running").length;
    sections.push({
      id: "subagents",
      title: "Subagents",
      ariaLabel: "Subagents",
      defaultWeight: 0.6,
      minHeight: 100,
      badge: runningCount > 0 ? (
        <span className="project-chat-subagents-count">
          {runningCount} running
        </span>
      ) : undefined,
      content: (
        <ul className="project-chat-subagent-list">
          {subagents.map((sub) => {
            const expanded = Boolean(expandedSubagents[sub.id]);
            const hasDetail = Boolean(sub.detail && sub.detail !== sub.summary);
            const canToggle = Boolean(sub.detail || sub.summary);
            const statusLabel = sub.status === "running"
              ? "Running"
              : sub.status === "done"
                ? "Done"
                : sub.status === "error"
                  ? "Failed"
                  : "Interrupted";
            return (
              <li
                key={sub.id}
                className="project-chat-subagent-card"
                data-status={sub.status}
                data-expanded={expanded ? "true" : undefined}
              >
                <button
                  type="button"
                  className="project-chat-subagent-trigger"
                  aria-expanded={canToggle ? expanded : undefined}
                  disabled={!canToggle}
                  onClick={() => {
                    if (!canToggle) return;
                    setExpandedSubagents((prev) => ({ ...prev, [sub.id]: !prev[sub.id] }));
                  }}
                >
                  <span
                    className="project-chat-subagent-indicator"
                    data-status={sub.status}
                    role="img"
                    aria-label={statusLabel}
                    title={statusLabel}
                  >
                    {sub.status === "running" ? (
                      <span className="project-chat-task-spinner" aria-hidden="true" />
                    ) : sub.status === "done" ? (
                      <IconCheck />
                    ) : (
                      <span className="project-chat-subagent-dot" data-status={sub.status} aria-hidden="true" />
                    )}
                  </span>
                  <span className="project-chat-subagent-body">
                    <span className="project-chat-subagent-name" title={sub.name}>{sub.name}</span>
                    {sub.summary && (
                      <span className="project-chat-subagent-summary">{sub.summary}</span>
                    )}
                  </span>
                  {canToggle && (
                    <span className="project-chat-subagent-chevron" data-open={expanded ? "true" : undefined} aria-hidden="true">
                      <IconChevron />
                    </span>
                  )}
                </button>
                {expanded && (hasDetail ? sub.detail : sub.summary) && (
                  <pre className="project-chat-subagent-detail">{hasDetail ? sub.detail : sub.summary}</pre>
                )}
              </li>
            );
          })}
        </ul>
      ),
    });
  }

  if (isWorktreeTask || status?.task) {
    const prBadge = pr ? (
      <span
        className="project-chat-section-status-pill"
        data-tone={rowTone}
        data-state={pr.state === "open" && pr.conflicted ? "conflict" : pr.state}
      >
        #{pr.number}
      </span>
    ) : task && task.commits > 0 ? (
      <span className="project-chat-section-status-pill" data-state="commits">
        {task.commits} {task.commits === 1 ? "commit" : "commits"}
      </span>
    ) : undefined;

    sections.push({
      id: "pr",
      title: "Pull Request",
      ariaLabel: "Pull Request",
      defaultWeight: 1,
      minHeight: 210,
      badge: prBadge,
      content: (
        <div className="project-chat-details-section-content">
          {status?.task ? (
            <>
              {isWorktreeTask && (reviewStatus || notReviewed || effectiveLane || checksHold || waitingForChecks) && (
                <div className="project-chat-pr-review-row">
                  {/* First, and in its own colour: a failed or unfinished check outranks an approval. */}
                  {checksHold && pr?.url && (
                    <a
                      className="project-chat-review-pill"
                      data-state={checksHold.state === "failed" && !waitingOnBase ? "failed" : "running"}
                      data-testid="pr-checks-pill"
                      title={`${checksHold.text} Open the checks on GitHub.`}
                      href={pullRequestChecksUrl(pr.url)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {checksHold.state === "pending" && <span className="project-chat-task-spinner" aria-hidden="true" />}
                      <span>{waitingOnBase ? `Waiting on ${waitingOnBase}` : waitingForChecks ? WAITING_FOR_CHECKS_LABEL : checksHold.pill}</span>
                    </a>
                  )}
                  {/* Waiting to merge, and no check has reported yet: still not "approved and done". */}
                  {waitingForChecks && !checksHold && pr?.url && (
                    <a
                      className="project-chat-review-pill"
                      data-state="running"
                      data-testid="pr-checks-pill"
                      title="Meridian merges this pull request when its checks pass. Open the checks on GitHub."
                      href={pullRequestChecksUrl(pr.url)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span className="project-chat-task-spinner" aria-hidden="true" />
                      <span>{WAITING_FOR_CHECKS_LABEL}</span>
                    </a>
                  )}
                  {reviewStatus && (
                    <button
                      type="button"
                      className="project-chat-review-pill"
                      data-state={reviewStatus.kind}
                      data-severity={reviewStatus.severity}
                      data-outranked={checksHold || waitingForChecks ? "true" : undefined}
                      data-testid="pr-review-pill"
                      title="Jump to Review section"
                      onClick={focusReviewSection}
                    >
                      {reviewStatus.kind === "running" && (
                        <span className="project-chat-task-spinner" aria-hidden="true" />
                      )}
                      <span>{reviewStatus.pillLabel}</span>
                    </button>
                  )}
                  {notReviewed && (
                    <button
                      type="button"
                      className="project-chat-review-pill"
                      data-state={effectiveLane === "fast" ? undefined : "unreviewed"}
                      data-testid="pr-not-reviewed-pill"
                      title="No review has looked at this work. Jump to Review section"
                      onClick={focusReviewSection}
                    >
                      <span>Not reviewed</span>
                    </button>
                  )}
                  {effectiveLane && (
                    <button
                      type="button"
                      className="project-chat-review-pill project-chat-lane-pill"
                      data-lane={effectiveLane}
                      data-testid="task-lane-badge"
                      title={currentLive?.suggestedLaneReason
                        ? `${laneLabel(effectiveLane)} lane — ${currentLive.suggestedLaneReason} (click to change)`
                        : `${laneLabel(effectiveLane)} lane (click to change)`}
                      onClick={focusReviewSection}
                    >
                      <span>{laneLabel(effectiveLane)} lane</span>
                    </button>
                  )}
                </div>
              )}
              {resolving && (
                <div className="project-chat-pr-resolving" role="status" aria-live="polite">
                  <div className="project-chat-pr-resolving-head">
                    <span className="project-chat-task-spinner" aria-hidden="true" />
                    <span>
                      {resolving.phase === "committing" || resolving.phase === "pushing"
                        ? `Updating pull request${pr ? ` #${pr.number}` : ""}…`
                        : `Resolving conflicts with ${prBase}…`}
                    </span>
                  </div>
                  <div className="project-chat-pr-resolving-step">{resolving.step}</div>
                  {/* No file listed is not success: it is also how the copy looks before the merge starts. */}
                  {resolving.remainingFiles.length > 0 ? (
                    <div className="project-chat-pr-resolving-files">
                      <span className="project-chat-pr-resolving-count">
                        {resolving.remainingFiles.length} conflicted {resolving.remainingFiles.length === 1 ? "file" : "files"} left:
                      </span>
                      <ul className="project-chat-pr-file-list" aria-label="Remaining conflicted files">
                        {resolving.remainingFiles.slice(0, MAX_CONFLICT_FILES).map((file) => (
                          <li key={file} className="project-chat-pr-file-pill" title={file}>{file}</li>
                        ))}
                        {resolving.remainingFiles.length > MAX_CONFLICT_FILES && (
                          <li className="project-chat-pr-file-more">+{resolving.remainingFiles.length - MAX_CONFLICT_FILES} more</li>
                        )}
                      </ul>
                    </div>
                  ) : resolving.phase === "resolved" ? (
                    <div className="project-chat-pr-resolving-done" data-testid="pr-resolving-done">
                      All conflicts resolved. Waiting for the task to finish its checks…
                    </div>
                  ) : null}
                </div>
              )}
              {!resolving && pr?.state === "open" && pr.conflicted && (
                <div className="project-chat-pr-conflict" role="alert">
                  <div className="project-chat-pr-conflict-head">
                    <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
                    <div className="project-chat-pr-conflict-summary">
                      <span>
                        Pull request #{pr.number} has merge conflicts with {pr.base || "its base"}.
                        {conflictingFiles.length === 0 ? " Resolve them before merging." : ""}
                      </span>
                      {typeof behindCount === "number" && behindCount > 0 && (
                        <span className="project-chat-pr-behind">
                          {behindCount} {behindCount === 1 ? "commit" : "commits"} behind {prBase}
                        </span>
                      )}
                    </div>
                  </div>
                  {conflictingFiles.length > 0 && (
                    <ul className="project-chat-pr-file-list" aria-label="Conflicting files">
                      {conflictingFiles.slice(0, MAX_CONFLICT_FILES).map((file) => (
                        <li key={file} className="project-chat-pr-file-pill" title={file}>{file}</li>
                      ))}
                      {conflictingFiles.length > MAX_CONFLICT_FILES && (
                        <li className="project-chat-pr-file-more">+{conflictingFiles.length - MAX_CONFLICT_FILES} more</li>
                      )}
                    </ul>
                  )}
                </div>
              )}
              {/* A plain pass or wait is already among the facts where those are in this section. */}
              {checksSaid && !resolving && !(facts && mergeInSection && !mergeOnCard && checksSaid.state !== "failed") && (
                <p className="project-chat-pr-checks" data-state={checksSaid.state} data-testid="pr-checks-line" role="status">
                  {checksSaid.text}
                  {checksSentHere ? " They were sent to the task." : ""}
                  {checksOnBase ? <span data-testid="pr-checks-on-base">{` Already failing on ${checksOnBase.base}: ${checksOnBase.failed.slice(0, 5).join(", ")}${checksOnBase.failed.length > 5 ? ` and ${checksOnBase.failed.length - 5} more` : ""}.`}{waitingOnBase ? ` Meridian is waiting for ${waitingOnBase} to pass and then carries on; nothing is needed from you.` : ""}</span> : null}
                </p>
              )}
              {mergeWaiting && pr && !resolving && (
                <p className="project-chat-pr-checks project-chat-pr-merge-waiting" data-state={waitingForChecks ? "waiting" : "held"} data-testid="pr-merge-waiting" role="status">
                  <span>
                    {waitingForChecks
                      ? `${WAITING_FOR_CHECKS_LABEL}. Meridian merges pull request #${pr.number} when they pass; nothing is needed from you.`
                      : pr.conflicted
                        ? `You asked for pull request #${pr.number} to be merged. It is merged once its conflicts are resolved and its checks have passed.`
                        : noChecksRan
                          ? `You asked for pull request #${pr.number} to be merged when its checks pass, and no checks ran. Press Merge PR to merge it without them. If checks appear and pass, it is merged then.`
                        : waitingOnBase
                          ? `You asked for pull request #${pr.number} to be merged. Meridian brings ${waitingOnBase} in once ${waitingOnBase} passes, and merges when the checks of the new commit have passed.`
                          : `You asked for pull request #${pr.number} to be merged. It is merged once the failed checks pass.`}
                  </span>
                  <button
                    type="button"
                    className="project-chat-pill-btn"
                    data-testid="pr-merge-waiting-cancel"
                    hidden={onCard(cardSteps, "cancel_merge")}
                    disabled={currentActing !== null}
                    title="Stop waiting: nothing merges by itself."
                    onClick={() => void act("cancelMerge")}
                  >
                    {label("cancelMerge", "Cancel")}
                  </button>
                </p>
              )}
              {refusal && (
                <div className="project-chat-pr-conflict" role="alert" data-kind={refusal.kind} data-testid="pr-merge-refusal">
                  <div className="project-chat-pr-conflict-head">
                    <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
                    <div className="project-chat-pr-conflict-summary">
                      <span>{refusal.said}</span>
                      <span data-testid="pr-merge-refusal-next">{refusal.next}</span>
                      {refusal.github && (
                        <span className="project-chat-pr-behind" data-testid="pr-merge-refusal-github" title={pr?.mergeError}>
                          GitHub said: “{refusal.github}”
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {commitFailure && (
                <CommitBlockedCallout
                  failure={commitFailure}
                  step={block?.kind === "commit_hold" || block?.kind === "commit_refused"}
                  plan={planCommitWait(task?.plan) ?? planCommitRefused(task?.plan)}
                  fixing={fixingCommit}
                  onSend={refusedAt && asking.press ? asking.press : undefined}
                  sending={refusedAt ? asking.busy : null}
                  onAllow={(stamp) => void act("allow", stamp)}
                  allowing={currentActing?.action === "allow"}
                  disabled={!canAct}
                  onShowDiff={(file, stamp) => fetchChecksDiff(project.key, sessionId, file, stamp)}
                  onUndo={onInsertComposerText ? (text) => onInsertComposerText(text) : undefined}
                  card={cardSteps}
                />
              )}
              {offBranch && task?.branch && (
                <OffBranchCallout
                  branch={task.branch}
                  offBranch={offBranch}
                  step={block?.kind === "off_branch" || marks?.action === "check_work"}
                  busy={currentActing?.action === "return"}
                  disabled={!canAct}
                  onReturn={() => void act("return")}
                  card={cardSteps}
                />
              )}
              {outsideMerge && <OutsideMergeCallout gap={outsideMerge} />}
              {/* The question above says what the plan waits for: one card for one thing to press. */}
              {planStalled && task?.plan && !(planStalled.waiting && commitFailure) && <PlanGapCallout gap={planStalled} plan={task.plan} actions={planActions} recommend={recommendPlan} card={cardSteps} />}
              {meridian && !resolving && <p className="project-chat-details-muted" data-testid="pr-next-step">{meridian.says}</p>}
              {!meridian && !planInProgress && !advisory && !hasUncommitted && progress?.action && !(pr?.state === "open" && pr.conflicted) && !resolving && (
                <p className="project-chat-details-muted">{progress.sentence}</p>
              )}
              {facts && mergeInSection && !mergeOnCard && !resolving && <MergeFacts facts={facts} />}
              {progress?.action && progress.action !== "view" && (
                <div className="project-chat-pr-actions">
                  {progress.action === "ship" && (
                    <>
                      <button
                        type="button"
                        className="project-chat-pill-btn"
                        data-testid="pr-ship-btn"
                        hidden={mergeOnCard}
                        data-recommended={recommendsMerge ? "true" : undefined}
                        disabled={!canShip}
                        title={shipTitle}
                        onClick={() => void act("ship")}
                      >
                        {label("ship", "Ship & Merge")}
                      </button>
                      <button type="button" className="project-chat-pill-btn" data-testid="pr-open-btn" disabled={!canShip} title={shipTitle} onClick={() => void act("open")}>
                        {label("open", "Open PR")}
                      </button>
                    </>
                  )}
                  {progress.action === "merge" && (
                    <button
                      type="button"
                      className="project-chat-pill-btn"
                      data-testid="pr-merge-btn"
                      hidden={mergeOnCard}
                      data-recommended={recommendsMerge ? "true" : undefined}
                      disabled={!canShip}
                      title={shipTitle}
                      onClick={() => void act("merge")}
                    >
                      {label("merge", "Merge PR")}
                    </button>
                  )}
                  {progress.action === "resolve" && (
                    <button
                      type="button"
                      className="project-chat-pill-btn project-chat-pr-danger"
                      data-testid="pr-resolve-btn"
                      hidden={onCard(cardSteps, "resolve_conflicts")}
                      data-recommended={(marks?.action === "resolve_conflicts" && !marks.blocked) || block?.kind === "conflict" ? "true" : undefined}
                      disabled={!canAct}
                      onClick={() => void act("resolve")}
                    >
                      {label("resolve", "Resolve conflicts")}
                    </button>
                  )}
                  {sendChecks && (
                    <button
                      type="button"
                      className="project-chat-pill-btn"
                      data-testid="pr-send-checks-btn"
                      hidden={onCard(cardSteps, "send_failed_checks")}
                      data-recommended={marks ? "true" : undefined}
                      disabled={!canShip}
                      title={shipTitle}
                      onClick={() => void act("sendChecks")}
                    >
                      {label("sendChecks", SEND_FAILED_CHECKS_LABEL)}
                    </button>
                  )}
                  {inspectChecks ? (
                    <a className="project-chat-pill-btn" data-testid="pr-checks-link" hidden={checksLinkOnCard} data-recommended={marks ? "true" : undefined} href={inspectChecks} target="_blank" rel="noreferrer">{VIEW_CHECKS_LABEL}</a>
                  ) : failedChecksUrl ? (
                    <a className="project-chat-pill-btn" data-testid="pr-checks-link" hidden={checksLinkOnCard} href={failedChecksUrl} target="_blank" rel="noreferrer">{VIEW_CHECKS_LABEL}</a>
                  ) : pr?.url && pr.state === "open" && (
                    <a className="project-chat-pill-btn" hidden={prOnCard} href={pr.url} target="_blank" rel="noreferrer">View PR</a>
                  )}
                </div>
              )}
              {noRemote && !connectOnCard && progress?.action === "ship" && (connectForm ?? (
                <p className="project-chat-details-muted" data-testid="pr-no-remote">
                  This project is not on GitHub yet, so there is nowhere to open a pull request.{" "}
                  <button type="button" className="project-chat-pill-btn" data-testid="pr-connect-btn" onClick={() => setConnecting(sessionKey)}>{CONNECT_GITHUB_LABEL}</button>
                </p>
              ))}
              {/* Why the buttons above are off, in view and not only as a tooltip. It goes when the turn ends. */}
              {task?.running && !resolving && progress?.action && progress.action !== "view" && (
                <p className="project-chat-details-muted" data-testid="pr-working-reason" role="status">
                  {taskWorkingReason(providerDisplayName(task.model, "The task"))}
                </p>
              )}
              {pr?.state === "merged" && (
                <div className="project-chat-pr-actions">
                  {!pr.revertedAt ? (
                    <button
                      type="button"
                      className="project-chat-pill-btn project-chat-pr-danger"
                      data-testid="pr-undo-ship-btn"
                      disabled={reverting || Boolean(task?.merging) || !task}
                      onClick={() => void undoShip()}
                    >
                      {reverting ? "Reverting…" : "Undo ship"}
                    </button>
                  ) : pr.revertPrUrl && pr.revertPrNumber ? (
                    <a
                      className="project-chat-pill-btn"
                      data-testid="pr-revert-link"
                      href={pr.revertPrUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Revert PR #{pr.revertPrNumber}
                    </a>
                  ) : null}
                  {pr.url && (
                    <a className="project-chat-pill-btn" href={pr.url} target="_blank" rel="noreferrer">View PR</a>
                  )}
                </div>
              )}
              {revertNotice && <p className="project-chat-details-muted" role="status" data-testid="pr-revert-notice">{revertNotice}</p>}
              {/* A refused merge is already said above, in the same words. */}
              {actionError && actionError !== refusal?.text && <p className="project-chat-sessions-error" role="alert">{actionError}</p>}
              {cleanupError && (
                <div className="project-chat-pr-conflict" role={retainedFiles(cleanupError) ? "status" : "alert"} data-testid="task-cleanup-error">
                  <div className="project-chat-pr-conflict-head">
                    <span className="project-chat-conflict-badge" aria-hidden="true">{retainedFiles(cleanupError) ? "i" : "!"}</span>
                    <div className="project-chat-pr-conflict-summary">
                      <span>{cleanupNotice(cleanupError)}</span>
                      <span className="project-chat-pr-behind">
                        {status.task.landed
                          ? `Leftover files were kept in ${status.task.folder ?? "the task folder"}. Save anything you need before removing leftovers.`
                          : "Cleanup retries automatically every 30 minutes. You can keep this conversation open."}
                      </span>
                    </div>
                  </div>
                </div>
              )}
              {isWorktreeTask && !isMerged && !status.task.landed && (
                <TaskPreviewControl projectKey={project.key} sessionId={sessionId} />
              )}
              <div className="project-chat-git-details">
                <button
                  type="button"
                  className="project-chat-details-disclosure project-chat-git-details-toggle"
                  aria-expanded={gitDetailsExpanded}
                  aria-controls={gitDetailsId}
                  data-testid="git-details-toggle"
                  title={gitDetailsExpanded ? "Collapse Git details" : "Expand Git details"}
                  onClick={toggleGitDetails}
                >
                  <IconChevron />
                  <span className="project-chat-git-details-label">Git details</span>
                  <span
                    className="project-chat-git-details-summary"
                    data-testid="git-details-summary"
                    title={formatGitDetailsSummary(status.task, pr, isMerged)}
                  >
                    {formatGitDetailsSummary(status.task, pr, isMerged)}
                  </span>
                </button>
                <div
                  id={gitDetailsId}
                  className="project-chat-git-details-body"
                  data-testid="git-details-body"
                  hidden={!gitDetailsExpanded}
                >
                  <dl className="project-chat-details-kv">
                    <dt>Branch</dt>
                    <dd title={status.task.branch ?? ""}>{status.task.branch ?? "—"}</dd>
                    {status.task.folder && (
                      <>
                        <dt>Copy</dt>
                        <dd title={status.task.folder}>
                          {status.task.landed && !cleanupError ? "Deleted (merged)" : status.task.folder}
                        </dd>
                      </>
                    )}
                    <dt>PR</dt>
                    <dd>
                      {pr ? (
                        <a className="project-chat-details-link" href={pr.url} target="_blank" rel="noreferrer">
                          #{pr.number} ({pr.state === "open" && pr.conflicted ? "conflict" : pr.state === "merged" && pr.revertedAt ? "reverted" : pr.state})
                        </a>
                      ) : "None yet"}
                    </dd>
                  </dl>

                  <DetailsDisclosureList
                    taskId={status.task.id}
                    storageKey={COMMITS_EXPANDED_KEY}
                    title="Commits"
                    count={status.task.commits.length}
                    emptyText={isMerged ? "Merged." : commitFailure ? nothingCommitted(commitFailure) : "No commits yet."}
                    testId="commits"
                  >
                    {status.task.commits.map((c) => (
                      <li key={c.sha}>
                        <span className="project-chat-details-sha">{c.sha}</span>
                        <span className="project-chat-details-item-text" title={c.subject}>{c.subject}</span>
                      </li>
                    ))}
                  </DetailsDisclosureList>

                  <DetailsDisclosureList
                    taskId={status.task.id}
                    storageKey={CHANGED_FILES_EXPANDED_KEY}
                    title="Changed files"
                    count={status.task.changedFiles.length}
                    emptyText={isMerged ? "—" : "None yet."}
                    testId="changed-files"
                  >
                    {status.task.changedFiles.map((f, idx) => (
                      <li key={`${f.path}-${idx}`}>
                        <span className="project-chat-details-file-st" data-st={f.status}>{f.status}</span>
                        <span className="project-chat-details-item-text" title={f.path}>{f.path}</span>
                      </li>
                    ))}
                  </DetailsDisclosureList>

                  <DetailsDisclosureList
                    taskId={status.task.id}
                    storageKey={UNCOMMITTED_EXPANDED_KEY}
                    title="Uncommitted in copy"
                    count={status.task.uncommitted.length}
                    testId="uncommitted"
                  >
                    {status.task.uncommitted.map((line, idx) => (
                      <li key={idx}><span className="project-chat-details-item-text" title={line}>{line}</span></li>
                    ))}
                  </DetailsDisclosureList>
                </div>
              </div>
            </>
          ) : loading ? (
            <p className="project-chat-details-muted" role="status">Loading…</p>
          ) : null}
        </div>
      ),
    });
  }

  if (isWorktreeTask && task) {
    sections.push({
      id: "review",
      title: "Review",
      ariaLabel: "Review",
      defaultWeight: 1,
      minHeight: 200,
      badge: reviewStatus ? (
        <span
          className="project-chat-section-review-indicator"
          data-state={reviewStatus.kind}
          data-severity={reviewStatus.severity}
          title={reviewStatus.pillLabel}
        >
          {reviewStatus.kind === "running" ? (
            <span className="project-chat-task-spinner project-chat-section-review-spinner" aria-hidden="true" />
          ) : (
            <span className="project-chat-section-review-dot" data-state={reviewStatus.kind} data-severity={reviewStatus.severity} aria-hidden="true" />
          )}
          <span>{reviewStatus.shortLabel}</span>
        </span>
      ) : undefined,
      content: (
        <TaskReviewPanel
          key={sessionKey}
          project={project.key}
          session={sessionId}
          task={task}
          merged={isMerged}
          hasUncommitted={hasUncommitted}
          commitFailure={commitFailure}
          offBranch={offBranch}
          recommendation={marks}
          card={cardSteps}
          advisoryShip={advisory && canAct && (progress?.action === "ship" || progress?.action === "merge") ? {
            label: recommendation?.label ?? "",
            onClick: () => void act(progress.action === "merge" ? "merge" : "ship"),
            ...(behindCount ? { baseUpdate: `Merging brings in newer work from ${prBase} first.` } : {}),
          } : undefined}
          visualProof={visualProof}
          availableModels={models}
          onSendFindings={onInsertComposerText}
          onLiveChange={handleLiveChange}
          statusHead={status?.task?.headSha}
          refreshTick={tick}
          retryTick={pollTick}
        />
      ),
    });
  }

  if (status) {
    const projectTidy = status.project.uncommittedCount === 0 && status.project.leftBehind.length === 0;
    sections.push({
      id: "project",
      title: `Project · ${project.name}`,
      ariaLabel: "Project status",
      defaultCollapsed: isWorktreeTask,
      defaultWeight: 0.65,
      minHeight: 100,
      badge: (
        <span className={projectTidy ? "project-chat-details-badge-ok" : "project-chat-details-badge-warn"}>
          {projectTidy ? "Clean" : "Attention"}
        </span>
      ),
      content: (
        <div className="project-chat-details-section-content">
          <dl className="project-chat-details-kv">
            <dt>Main branch</dt>
            <dd>{status.project.branch ?? "Not a git repo"}</dd>
            <dt>Main folder</dt>
            <dd>
              {status.project.uncommittedCount === 0
                ? <span className="project-chat-details-ok">Clean</span>
                : <span className="project-chat-details-warn">{status.project.uncommittedCount} uncommitted</span>}
            </dd>
            <dt>Left behind</dt>
            <dd>
              {status.project.leftBehind.length === 0
                ? <span className="project-chat-details-ok">None — tidy</span>
                : <span className="project-chat-details-warn">{status.project.leftBehind.length} stray folder{status.project.leftBehind.length === 1 ? "" : "s"}</span>}
            </dd>
          </dl>

          {status.project.uncommitted.length > 0 && (
            <div className="project-chat-details-sub">
              <h5>Uncommitted in main folder</h5>
              <ul className="project-chat-details-list">
                {status.project.uncommitted.map((line, idx) => (
                  <li key={idx}><span className="project-chat-details-item-text" title={line}>{line}</span></li>
                ))}
              </ul>
            </div>
          )}

          {status.project.leftBehind.length > 0 && (
            <div className="project-chat-details-sub">
              <h5>Stray task folders</h5>
              <ul className="project-chat-details-list">
                {status.project.leftBehind.map((name) => (
                  <li key={name}><span className="project-chat-details-item-text" title={name}>{name}</span></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ),
    });
  }

  // The technical lines, behind the card's disclosure: what lifts a stop, and the commits the words are about.
  const stop = liveRow ? rowStopStanding(liveRow, taskStatusData?.headSha ?? null) : null;
  const recovery = liveRow && stop && !stop.stale ? automationRecoveryText(liveRow, pr?.state === "open" ? pr.number : undefined) : null;
  const answerDetail = [
    ...(recovery ? [recovery] : []),
    ...(stop?.commit ? [`Automation stopped at commit ${stop.commit.slice(0, 7)}.`] : []),
    ...(taskStatusData?.headSha ? [`The task is on commit ${taskStatusData.headSha.slice(0, 7)}.`] : []),
  ];

  // On a phone Details is one page, so the section to act in comes first and its button needs no scrolling.
  if (phone && openFor) {
    const at = sections.findIndex((section) => section.id === openFor.id);
    if (at > 0) sections.unshift(...sections.splice(at, 1));
  }

  return (
    <aside
      ref={railRef}
      className="project-chat-details"
      aria-label="Task details and project status"
      data-resizing={resizing ? "true" : undefined}
      style={{ width: effectiveWidth }}
    >
      <div
        className="project-chat-details-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize details panel"
        aria-valuemin={DETAILS_MIN_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={effectiveWidth}
        tabIndex={0}
        data-resizing={resizing ? "true" : undefined}
        title="Drag to resize, double-click to reset"
        onPointerDown={(event) => {
          if (typeof event.button === "number" && event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture?.(event.pointerId);
          dragRef.current = { pointerId: event.pointerId ?? 0, startX: event.clientX, startWidth: effectiveWidth };
          latestWidthRef.current = effectiveWidth;
          setResizing(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag) return;
          if (typeof event.pointerId === "number" && drag.pointerId !== event.pointerId) return;
          const next = clampDetailsWidth(drag.startWidth + (drag.startX - event.clientX), sidebarWidth);
          latestWidthRef.current = next;
          setDetailsWidth(next);
        }}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onDoubleClick={resetWidth}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            applyWidth(effectiveWidth + DETAILS_RESIZE_STEP);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            applyWidth(effectiveWidth - DETAILS_RESIZE_STEP);
          } else if (event.key === "Home") {
            event.preventDefault();
            applyWidth(DETAILS_MIN_WIDTH);
          } else if (event.key === "End") {
            event.preventDefault();
            applyWidth(maxWidth);
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggleExpand();
          }
        }}
      />
      <div className="project-chat-details-head">
        <span>Details</span>
        <div className="project-chat-details-actions">
          <button
            type="button"
            className="project-chat-icon-btn project-chat-details-expand-btn"
            aria-pressed={isExpanded}
            aria-label={isExpanded ? "Restore details panel width" : "Expand details panel"}
            title={isExpanded ? "Restore details panel width" : "Expand details panel"}
            onClick={toggleExpand}
          >
            {isExpanded ? <IconCollapse /> : <IconExpand />}
          </button>
          <button
            type="button"
            className="project-chat-icon-btn"
            aria-label="Refresh details"
            title="Refresh details"
            disabled={loading}
            onClick={() => setTick((n) => n + 1)}
          >
            <IconRefresh />
          </button>
          <button
            type="button"
            className="project-chat-icon-btn"
            aria-label="Close details"
            title="Close details"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>
      </div>

      <div className="project-chat-details-body">
        {error && <p className="project-chat-sessions-error project-chat-details-error" role="alert">{error}</p>}
        {!isWorktreeTask && !status && loading && (
          <p className="project-chat-details-muted project-chat-details-loading" role="status">Loading…</p>
        )}
        {answer && task && (
          <TaskAnswerCard
            answer={answer}
            primary={answerPrimary}
            alternatives={answerAlternatives}
            busy={actingLabel ?? planActions.busyLabel ?? changingAutomation}
            rule={marks && !advisory ? { action: marks.action, source: marks.source, blocked: Boolean(marks.blocked), severity: marks.severity, label: marks.label, reason: marks.reason } : null}
            detail={answerDetail}
            evidence={answer.where === "decision" && recommendation
              ? <DecisionEvidence evidence={currentLive?.evidence} severity={recommendation.severity} /> : undefined}
            form={connectOnCard ? connectForm : undefined}
            facts={facts && mergeOnCard ? <MergeFacts facts={facts} /> : undefined}
            error={answerError ?? decisionActions?.error}
            arrived={cardArrived}
            follows={isMerged ? undefined : follows}
          />
        )}
        {liveRow && task && (
          <TaskAutomation
            project={project.key}
            session={task.id}
            automation={task.automation}
            automationPaused={task.automationPaused}
            resumeAbove={answer?.step === "resume_automation" || Boolean(answerAlternatives.try_again)}
            onChanged={onAutomationChanged}
          />
        )}
        {sections.length > 0 && (
          <RightRailSectionStack
            sections={sections}
            focusRequest={focusRequest}
            openFor={openFor}
            reducedMotion={reducedMotion}
          />
        )}
      </div>
      {prConfirmDialog}
    </aside>
  );
}
