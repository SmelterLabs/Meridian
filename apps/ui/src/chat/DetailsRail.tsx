import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectChatModel } from "../../../../shared/contracts/project-chat";
import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { onPageResume } from "../visibility";
import {
  CHANGED_FILES_EXPANDED_KEY,
  COMMITS_EXPANDED_KEY,
  DetailsDisclosureList,
  UNCOMMITTED_EXPANDED_KEY,
} from "./DetailsDisclosureList";
import {
  fetchChatStatus, isTaskMerged, openChatPullRequest, resolveChatPullRequestConflicts, shipChatPullRequest, taskProgress,
  type ChatSessionSummary, type ProjectChatStatus,
} from "./chatClient";
import {
  readRightPanelSectionsState,
  RightRailSectionStack,
  type RightRailFocusRequest,
  type RightRailSectionConfig,
} from "./RightRailSections";
import type { LiveSubagent } from "./subagents";
import { RecommendationLine, recommendationSection, recommendForTask } from "./reviewRecommendation";
import { TaskReviewPanel, describeReviewStatus } from "./TaskReviewPanel";
import {
  DETAILS_CHAT_MIN_WIDTH, DETAILS_DEFAULT_WIDTH, DETAILS_EXPANDED_WIDTH, DETAILS_MAX_WIDTH,
  DETAILS_MIN_WIDTH, DETAILS_POLL_MS, DETAILS_RESIZE_STEP, DETAILS_WIDTH_KEY,
  IconCheck, IconChevron, IconClose, IconCollapse, IconExpand, IconRefresh,
  MAX_CONFLICT_FILES, prefersReducedMotion, subscribeReducedMotion,
  type RegisteredProject,
} from "./chatShared";

type PrAction = "ship" | "open" | "merge" | "resolve";

const PR_ACTIONS: Record<PrAction, { run: (project: string, session: string) => Promise<void>; busy: string; failed: string }> = {
  ship: { run: (project, session) => shipChatPullRequest(project, session), busy: "Shipping…", failed: "Couldn’t ship and merge the task." },
  open: { run: (project, session) => openChatPullRequest(project, session), busy: "Opening…", failed: "Couldn’t open the pull request." },
  merge: { run: (project, session) => shipChatPullRequest(project, session), busy: "Merging…", failed: "Couldn’t merge the pull request." },
  resolve: { run: (project, session) => resolveChatPullRequestConflicts(project, session), busy: "Starting…", failed: "Couldn’t start resolving the conflicts." },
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

function persistDetailsWidth(width: number): void {
  try {
    localStorage.setItem(DETAILS_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // ignore storage errors
  }
}

export function TaskDetailsDrawer({ project, sessionId, task, models = [], subagents = [], otherProjectTaskMerging = false, signalKey, sidebarWidth = 272, onInsertComposerText, onReviewSummaryChange, onClose }: {
  project: RegisteredProject;
  sessionId: string;
  /** The task's row from the list: what it offers to do with its pull request. None for the project chat. */
  task?: ChatSessionSummary | undefined;
  /** Available fleet models for the Review section model picker. */
  models?: readonly ProjectChatModel[];
  /** Live and recent subagents extracted from the active conversation stream. */
  subagents?: readonly LiveSubagent[];
  /** True when another task in the same project is currently merging according to the session list. */
  otherProjectTaskMerging?: boolean;
  signalKey: string;
  sidebarWidth?: number;
  onInsertComposerText?: ((text: string, reviewId?: string) => void) | undefined;
  onReviewSummaryChange?: ((projectKey: string, sessionId: string, summary: TaskReviewSummary | null) => void) | undefined;
  onClose: () => void;
}) {
  const [liveReviewBySession, setLiveReviewBySession] = useState<Record<string, TaskReviewSummary | null>>({});
  const [reviewerAvailableBySession, setReviewerAvailableBySession] = useState<Record<string, boolean>>({});
  const [sectionCollapsed, setSectionCollapsed] = useState<Record<string, boolean>>(
    () => readRightPanelSectionsState().collapsed,
  );
  const [focusRequest, setFocusRequest] = useState<RightRailFocusRequest | null>(null);
  const { confirm: confirmPr, dialog: prConfirmDialog } = useConfirmDialog();
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, prefersReducedMotion);
  const [status, setStatus] = useState<ProjectChatStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [expandedSubagents, setExpandedSubagents] = useState<Record<string, boolean>>({});
  const [actingBySession, setActingBySession] = useState<Record<string, ActivePrAction>>({});
  const [actionErrorBySession, setActionErrorBySession] = useState<Record<string, string>>({});
  const [detailsWidth, setDetailsWidth] = useState(() => readStoredDetailsWidth(sidebarWidth));
  const [resizing, setResizing] = useState(false);
  const [, setViewportTick] = useState(0);
  const actionSeqRef = useRef(0);
  const lastManualRef = useRef({ projectKey: "", sessionId: "", signalKey: "", tick: -1 });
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
  const taskStatusData = status?.task?.id === sessionId ? status.task : null;
  // The status read asks GitHub about the open PR, so its view of conflicts is the newer one.
  const pr = taskStatusData?.pr ?? task?.pr ?? null;
  const isMerged = isTaskMerged(task) || Boolean(taskStatusData?.landed) || pr?.state === "merged";
  const hasUncommitted = Boolean(taskStatusData && taskStatusData.uncommitted.length > 0);
  const effectiveReviewSummary = sessionKey in liveReviewBySession
    ? liveReviewBySession[sessionKey]
    : (task?.latestReview ?? null);
  const lastTurn = task?.lastTurnAt ?? task?.updatedAt;
  const repliedAfterSendBack = Boolean(
    effectiveReviewSummary?.sentBackAt &&
    !task?.running &&
    lastTurn &&
    Date.parse(lastTurn) > Date.parse(effectiveReviewSummary.sentBackAt) + 1000,
  );
  const reviewStatus = isWorktreeTask
    ? describeReviewStatus(effectiveReviewSummary, {
      taskRunning: Boolean(task?.running),
      hasUncommitted,
      repliedAfterSendBack,
      merged: isMerged,
    })
    : null;

  const handleReviewSummaryChange = useCallback((summary: TaskReviewSummary | null) => {
    setLiveReviewBySession((prev) => {
      const current = prev[sessionKey];
      if (
        current?.id === summary?.id &&
        current?.status === summary?.status &&
        current?.followUpRunning === summary?.followUpRunning &&
        current?.verdict === summary?.verdict &&
        current?.findingCount === summary?.findingCount &&
        current?.blockerCount === summary?.blockerCount &&
        current?.warningCount === summary?.warningCount &&
        current?.nitCount === summary?.nitCount &&
        current?.recommendation?.action === summary?.recommendation?.action &&
        current?.recommendation?.reason === summary?.recommendation?.reason &&
        current?.repeatedFindings === summary?.repeatedFindings &&
        current?.round === summary?.round &&
        current?.stale === summary?.stale &&
        current?.sentBackAt === summary?.sentBackAt &&
        current?.sentBackCommit === summary?.sentBackCommit
      ) {
        return prev;
      }
      return { ...prev, [sessionKey]: summary };
    });
    onReviewSummaryChange?.(project.key, sessionId, summary);
  }, [onReviewSummaryChange, project.key, sessionId, sessionKey]);

  const handleReviewSummaryRelease = useCallback(() => {
    setLiveReviewBySession((prev) => {
      if (!(sessionKey in prev)) return prev;
      const next = { ...prev };
      delete next[sessionKey];
      return next;
    });
  }, [sessionKey]);

  const handleReviewerAvailableChange = useCallback((available: boolean) => {
    setReviewerAvailableBySession((prev) => (prev[sessionKey] === available ? prev : { ...prev, [sessionKey]: available }));
  }, [sessionKey]);

  const focusReviewSection = useCallback(() => {
    setFocusRequest((prev) => ({ id: "review", nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const currentActing = actingBySession[sessionKey] ?? null;
  const actionError = actionErrorBySession[sessionKey] ?? null;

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
  const resolving = taskStatusData?.resolvingConflicts?.active ? taskStatusData.resolvingConflicts : null;
  const behindCount = taskStatusData?.behindCount;
  const conflictingFiles = taskStatusData?.conflictingFiles ?? [];
  const prBase = pr?.base || status?.project.branch || "main";
  const progress = task ? taskProgress({ commits: task.commits, pr, landed: task.landed }) : null;
  const canAct = Boolean(task && !task.running && !task.merging && !isMerged) && currentActing === null;
  const reviewerAvailable = sessionKey in reviewerAvailableBySession
    ? reviewerAvailableBySession[sessionKey]
    : models.length > 0;
  // Advice only: which of this task's buttons to press next. It changes no button's behaviour.
  const recommendation = task
    ? recommendForTask({
      commits: task.commits,
      taskRunning: task.running,
      merging: Boolean(task.merging) || currentActing !== null,
      merged: isMerged,
      pr,
      hasLocalConflicts: conflictingFiles.length > 0,
      reviewerAvailable,
      resolvingConflicts: Boolean(resolving),
      baseBranch: prBase,
      behindCount,
      hasUncommitted,
      repliedAfterSendBack,
      review: effectiveReviewSummary,
    })
    : null;
  const recommendsMerge = recommendation?.action === "ship_merge" && !recommendation.blocked;
  // With a recommendation pointing elsewhere, the merge button steps back to a plain button.
  const mergeBtnClass = !recommendation || recommendsMerge
    ? "project-chat-pill-btn project-chat-pr-primary"
    : "project-chat-pill-btn";
  const recSection = recommendation ? recommendationSection(recommendation.action) : null;
  const prCollapsed = Boolean(sectionCollapsed.pr);
  const reviewCollapsed = Boolean(sectionCollapsed.review);
  const prActionsVisible = Boolean(status?.task && progress?.action && progress.action !== "view");
  const showRecommendationInPr = Boolean(recommendation && recSection === "pr" && !prCollapsed && prActionsVisible);
  const showRecommendationInReview = Boolean(recommendation && recSection === "review" && !reviewCollapsed && isWorktreeTask && task);
  const showRecommendationAtRailTop = Boolean(recommendation && !showRecommendationInPr && !showRecommendationInReview);

  async function act(action: PrAction) {
    if (isMergePrAction(action) && (effectiveReviewSummary?.status === "running" || effectiveReviewSummary?.followUpRunning)) {
      const ok = await confirmPr({
        title: "Review is still running",
        detail: "A review is currently in progress for this task. Continuing now will merge before the reviewer finishes. Do you want to continue?",
        confirmLabel: action === "ship" ? "Ship & merge anyway" : "Merge anyway",
        cancelLabel: "Wait for review",
        tone: "danger",
      });
      if (!ok) return;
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
      await PR_ACTIONS[action].run(targetProjectKey, targetSessionId);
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

  const shouldPollStatus = Boolean(task?.running || resolving?.active);
  useEffect(() => {
    if (!shouldPollStatus) return;
    const timer = setInterval(() => setPollTick((n) => n + 1), DETAILS_POLL_MS);
    return () => clearInterval(timer);
  }, [shouldPollStatus]);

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
    }
    void fetchChatStatus(project.key, sessionId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setStatus(data);
          setLoading(false);
          setError(null);
        }
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) {
          if (isManual) setError(failure instanceof Error ? failure.message : "Couldn’t load details.");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [project.key, sessionId, signalKey, tick, pollTick]);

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
              {isWorktreeTask && reviewStatus && (
                <div className="project-chat-pr-review-row">
                  <button
                    type="button"
                    className="project-chat-review-pill"
                    data-state={reviewStatus.kind}
                    data-testid="pr-review-pill"
                    title="Jump to Review section"
                    onClick={focusReviewSection}
                  >
                    {reviewStatus.kind === "running" && (
                      <span className="project-chat-task-spinner" aria-hidden="true" />
                    )}
                    <span>{reviewStatus.pillLabel}</span>
                  </button>
                </div>
              )}
              {resolving && (
                <div className="project-chat-pr-resolving" role="status" aria-live="polite">
                  <div className="project-chat-pr-resolving-head">
                    <span className="project-chat-task-spinner" aria-hidden="true" />
                    <span>Resolving conflicts with {prBase}…</span>
                  </div>
                  <div className="project-chat-pr-resolving-step">{resolving.step}</div>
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
                  ) : (
                    <div className="project-chat-pr-resolving-done">All conflicts resolved — verifying &amp; pushing…</div>
                  )}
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
              {progress?.action && progress.action !== "view" && !(pr?.state === "open" && pr.conflicted) && !resolving && (
                <p className="project-chat-details-muted">{progress.sentence}</p>
              )}
              {showRecommendationInPr && (
                <RecommendationLine recommendation={recommendation} />
              )}
              {progress?.action && progress.action !== "view" && (
                <div className="project-chat-pr-actions">
                  {progress.action === "ship" && (
                    <>
                      <button
                        type="button"
                        className={mergeBtnClass}
                        data-testid="pr-ship-btn"
                        data-recommended={recommendsMerge ? "true" : undefined}
                        disabled={!canAct}
                        onClick={() => void act("ship")}
                      >
                        {label("ship", "Ship & Merge")}
                      </button>
                      <button type="button" className="project-chat-pill-btn" disabled={!canAct} onClick={() => void act("open")}>
                        {label("open", "Open PR")}
                      </button>
                    </>
                  )}
                  {progress.action === "merge" && (
                    <button
                      type="button"
                      className={mergeBtnClass}
                      data-testid="pr-merge-btn"
                      data-recommended={recommendsMerge ? "true" : undefined}
                      disabled={!canAct}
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
                      data-recommended={recommendation?.action === "resolve_conflicts" && !recommendation.blocked ? "true" : undefined}
                      disabled={!canAct}
                      onClick={() => void act("resolve")}
                    >
                      {label("resolve", "Resolve conflicts")}
                    </button>
                  )}
                  {pr?.url && pr.state === "open" && (
                    <a className="project-chat-pill-btn" href={pr.url} target="_blank" rel="noreferrer">View PR</a>
                  )}
                </div>
              )}
              {actionError && <p className="project-chat-sessions-error" role="alert">{actionError}</p>}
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
                      #{pr.number} ({pr.state === "open" && pr.conflicted ? "conflict" : pr.state})
                    </a>
                  ) : "None yet"}
                </dd>
              </dl>
              {cleanupError && (
                <div className="project-chat-pr-conflict" role="alert" data-testid="task-cleanup-error">
                  <div className="project-chat-pr-conflict-head">
                    <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
                    <div className="project-chat-pr-conflict-summary">
                      <span>Worktree cleanup failed: {cleanupError}</span>
                      <span className="project-chat-pr-behind">
                        {status.task.landed
                          ? `Leftover files were kept in ${status.task.folder ?? "the task folder"}. Remove them manually if no longer needed.`
                          : "Cleanup retries automatically every 30 minutes, or close the task to remove its copy now."}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              <DetailsDisclosureList
                taskId={status.task.id}
                storageKey={COMMITS_EXPANDED_KEY}
                title="Commits"
                count={status.task.commits.length}
                emptyText={isMerged ? "Merged." : "No commits yet."}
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
          title={reviewStatus.pillLabel}
        >
          {reviewStatus.kind === "running" ? (
            <span className="project-chat-task-spinner project-chat-section-review-spinner" aria-hidden="true" />
          ) : (
            <span className="project-chat-section-review-dot" data-state={reviewStatus.kind} aria-hidden="true" />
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
          recommendation={recommendation}
          showRecommendation={showRecommendationInReview}
          availableModels={models}
          onSendFindings={onInsertComposerText}
          deferSendBackUntilSent={Boolean(onInsertComposerText)}
          onSummaryChange={handleReviewSummaryChange}
          onSummaryRelease={handleReviewSummaryRelease}
          onReviewerAvailableChange={handleReviewerAvailableChange}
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

  return (
    <aside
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
        {showRecommendationAtRailTop && (
          <RecommendationLine
            recommendation={recommendation}
            className="project-chat-recommendation-rail-top"
          />
        )}
        {sections.length > 0 && (
          <RightRailSectionStack
            sections={sections}
            focusRequest={focusRequest}
            reducedMotion={reducedMotion}
            onCollapsedChange={setSectionCollapsed}
          />
        )}
      </div>
      {prConfirmDialog}
    </aside>
  );
}
