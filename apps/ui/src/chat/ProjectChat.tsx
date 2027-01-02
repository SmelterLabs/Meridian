import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type KeyboardEvent, type MouseEvent, type MutableRefObject, type PointerEvent, type ReactNode, type TouchEvent, type UIEvent, type WheelEvent,
} from "react";
import type { ProjectChatAttachment, ProjectChatModel, ProjectChatPrRevertResponse } from "../../../../shared/contracts/project-chat";
import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import { draftsAfter } from "../../../../shared/draft-start.js";
import { taskPreview } from "../../../../shared/task-preview.js";
import { startTaskPreview } from "../transport/preview";
import { notifyTaskPreviewChanged, previewFailureMessage } from "./TaskPreview";
import { meridianPath } from "../appPath";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { persistProjectOrder, reorderPinnedProjects, type DropPlacement } from "../mc/projectActions";
import { isListedProject, normPath } from "../mc/projectModel";
import {
  ACTIVE_WORKSPACE_EVENT, ACTIVE_WORKSPACE_KEY, PROJECTS_CHANGED_EVENT, notifyProjectsChanged,
  readStoredActiveWorkspace, type ProjectsChangedDetail,
} from "../mc/workspaceStorage";
import { getTransport } from "../transport";
import { PERIODIC_READ_TIMEOUT_MS, requestBridge } from "../transport/http";
import { isDocumentVisible, onPageResume } from "../visibility";
import { getOpenRequest, openRequestDone, subscribeOpenRequest } from "../notifications/openTask";
import { startListPoll } from "./listPoll";
import { NEW_TASK_DRAFT_KEY, readNewTaskProject, writeNewTaskProject } from "./draftStore";
import { sentReviewHeader } from "../../../../shared/review-recommendation.js";
import {
  ChatSession, MAIN_SESSION, closeChatSession, createChatSession, isProjectChatSession,
  isTaskDone, isTaskMerged, keepUnchangedRows, listChatSessions, renameChatSession, sendChatMessage, setChatSessionDone, updateDraftSession,
  startDraftSession, taskStatus, waitingForTestsText,
  type ChatSessionSummary,
} from "./chatClient";
import { providerName } from "./ChatModelPicker";
import { chatEffort } from "../../../../shared/chat-effort.js";
import { useComposerModel } from "./modelPicker";
import {
  getProjectChatTabAttention, markProjectChatTabRead, markTaskRead, projectChatTabKey, pruneTaskReadMap,
  readTaskReadMap, reconcileProjectChatAttention, summarizeProjectChatAttention, syncActiveProjectChatActivity,
  taskReadStamp, writeTaskReadMap,
  type ProjectChatAttentionMap, type TaskReadMap,
} from "./projectChatAttention";
import { createNeedsYouDingTracker, needsYouStates, projectsToPollForDing } from "./needsYou";
import { getDingEnabled, playDing } from "../sound/ding";
import { extractSubagents, sameSubagents, type LiveSubagent } from "./subagents";
import { AddProjectDialog } from "./AddProjectDialog";
import { ChatComposer, DraftTaskComposer, DraftTaskEditor, DropOverlay, useFileDrop, useImagePreviews, type OpenDraftStartHandle } from "./ChatComposer";
import { TaskDetailsDrawer, type DetailsArrival, type LiveRowChecks, type RunRecommended } from "./DetailsRail";
import { PhoneNextStepBar, useKeyboardOpen, usePhoneScreen } from "./PhoneNextStepBar";
import {
  createPhoneArrivalTracker, phoneNextStep, phoneOpenDestination, phoneSwitchBlocked, probePhoneBusy, stepInDetails,
  type ChatTarget, type DetailsSection, type DetailsStepFacts,
} from "./phoneNextStep";
import { CONVERSATION_NOT_READY, type SendMessage } from "./askTask";
import { showChatTarget } from "./chatTarget";
import { ProjectSidebar, SessionList, readSavedTask } from "./ProjectSidebar";
import { QuickTaskPopover, clearQuickTask, isQuickTaskShortcut, prepareQuickTask, quickTaskTarget } from "./QuickTaskPopover";
import { baseFixBrief } from "./baseTrouble";
import { PhonePaneBar, type PhonePane } from "./PhonePaneBar";
import { PlanProgressTrack } from "./PlanProgressTrack";
import { PlanStepInspector } from "./PlanStepInspector";
import { clearPlanStepSelection, selectPlanStep, useSelectedPlanStep } from "./planStepSelection";
import { useSessionContextMenu, type SessionContextMenuHandler } from "./sessionMenus";
import { EarlierSessions } from "./EarlierSessions";
import { ClearChatNudge } from "./ClearChatNudge";
import { CLEAR_AFTER_REPLY } from "./contextUsage";
import { olderReview, REVIEW_SEND_BACK_PREFIX } from "./TaskReviewPanel";
import {
  ImageLightbox, LandedFooter, MessageRow, ToolActivity, TranscriptView, groupTranscript, withoutSettledCommitWaits,
  type ShownImage, type TranscriptItem,
} from "./TranscriptView";
import { isCommitHold } from "./commitBlocked";
import { commitBeingFixed } from "./commitRefusal";
import { meridianStep, withLiveReview } from "./taskAnswer";
import {
  Header, IconArrowDown, IconClearChat, IconCollapse, IconExpand, IconList, IconPanelRight, IconPlus, IconStar,
  attachmentError, ProjectChatTabs, RESUME_INTERRUPTED_PROMPT, SELECTED_TASK_KEY, SESSIONS_OPEN_KEY,
  SESSION_KEY_PREFIX, TASK_DETAILS_OPEN_KEY, TASK_SIDEBAR_WIDTH_KEY, WIDE_KEY, WIDTH_KEY,
  canMoveProjectBy, closeTaskAsking, draftFiles, draftStartBusyKey, draftStartConfirmation, drafts, isInterruptedNotice, nextProjectChatTitle, prefersReducedMotion,
  readAttachments, registeredProject, retileStage, selectedFolder, shortModel, sortRegisteredProjects, subscribeReducedMotion,
  subscribeSelection, withAnsweredRow,
  type RegisteredProject,
} from "./chatShared";
import "./projectChat.css";

export {
  ImageLightbox, MessageRow, TaskDetailsDrawer, ToolActivity, groupTranscript,
  prefersReducedMotion, shortModel, subscribeReducedMotion,
  type ShownImage, type TranscriptItem,
};

// A lost create reply must not turn a retry into another task. The selected array
// survives dismissal, and replacing any attachment produces a new array.
const quickAttempts = new Map<string, { files: File[]; signature: string; requestId: string }>();

/** How long a pane switch stays written in the live region: long enough to be read out, then cleared. */
const PHONE_ANNOUNCEMENT_MS = 4000;

function quickRequestId(project: string, files: File[], signature: string) {
  const prior = quickAttempts.get(project);
  if (prior?.signature === signature && prior.files === files) return prior.requestId;
  const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  quickAttempts.set(project, { files, signature, requestId });
  return requestId;
}

const lastReviewInsertByDraft = new Map<string, { text: string; reviewId?: string }>();

export function mergeComposerInsert(
  prev: string,
  incoming: string,
  isReviewSendBack = false,
  previousInsertedText?: string | null,
): string {
  if (!prev.trim()) return incoming;
  if (isReviewSendBack || incoming.trimStart().startsWith(REVIEW_SEND_BACK_PREFIX)) {
    if (previousInsertedText) {
      const exactIdx = prev.indexOf(previousInsertedText);
      if (exactIdx >= 0) {
        return prev.slice(0, exactIdx) + incoming + prev.slice(exactIdx + previousInsertedText.length);
      }
    }
    const trimmedStart = prev.trimStart();
    if (trimmedStart.startsWith(REVIEW_SEND_BACK_PREFIX)) {
      return incoming;
    }
    const markerIdx = prev.indexOf(`\n${REVIEW_SEND_BACK_PREFIX}`);
    if (markerIdx >= 0) {
      const prefix = prev.slice(0, markerIdx).trimEnd();
      return prefix ? `${prefix}\n\n${incoming}` : incoming;
    }
  }
  return `${prev.trimEnd()}\n\n${incoming}`;
}

export function ProjectChat({ onClose, mode = "docked" }: { onClose: () => void; mode?: "main" | "docked" }) {
  if (mode === "main") {
    return (
      <main className="project-chat" data-main="true" data-wide="true" aria-label="Tasks">
        <AllProjectsWorkspace onOpenTerminals={onClose} />
      </main>
    );
  }
  const folder = useSyncExternalStore(subscribeSelection, selectedFolder, () => "");
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH_KEY)) || 460);
  // Expanded, the chat covers the cockpit like T3 Code's main view; the tiles keep their layout underneath.
  const [wide, setWide] = useState(() => localStorage.getItem(WIDE_KEY) === "1");
  const toggleWide = useCallback(() => setWide((value) => {
    localStorage.setItem(WIDE_KEY, value ? "0" : "1");
    return !value;
  }), []);
  // Tiles are floating and only re-arrange when told the stage width changed (the rail's resize
  // handle does the same). Without this they keep their old places and cover the panel.
  useEffect(() => {
    const timer = setTimeout(retileStage);
    return () => {
      clearTimeout(timer);
      setTimeout(retileStage);
    };
  }, []);
  return (
    <aside
      className="project-chat"
      data-wide={wide ? "true" : undefined}
      aria-label="Project chat"
      style={wide ? undefined : { width }}
    >
      {!wide && <div
        className="project-chat-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize chat"
        onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          setWidth(Math.round(Math.min(Math.max(window.innerWidth - event.clientX, 340), window.innerWidth * 0.65)));
        }}
        onPointerUp={() => {
          localStorage.setItem(WIDTH_KEY, String(width));
          retileStage();
        }}
      />}
      {folder ? <SelectedProjectChat key={folder} folder={folder} onClose={onClose} wide={wide} onToggleWide={toggleWide} /> : (
        <>
          <Header title="Chat" onClose={onClose} />
          <div className="project-chat-empty">
            <p className="project-chat-notice" role="status">Select a project in the list to start a PM chat.</p>
          </div>
        </>
      )}
    </aside>
  );
}

function composerDefaults(
  main: ChatSessionSummary | undefined, kind: "task" | "chat", models: ProjectChatModel[], model: string, effort?: string,
) {
  const preferred = kind === "task" ? main?.defaultTaskModel : main?.defaultProjectChatModel;
  const level = kind === "task" ? main?.defaultTaskEffort : main?.defaultProjectChatEffort;
  if (preferred) return { model: preferred, effort: level };
  // An effort-only setting is validated against the inherited Claude provider.
  if (level && model.startsWith("claude:")) {
    return { model, effort: chatEffort(models.find(entry => entry.id === model), level) };
  }
  return { model, effort };
}

function AllProjectsWorkspace({ onOpenTerminals }: { onOpenTerminals: () => void }) {
  const [projects, setProjects] = useState<RegisteredProject[] | null>(null);
  const [projectsError, setProjectsError] = useState(false);
  const [sessionsByProject, setSessionsByProject] = useState<Record<string, ChatSessionSummary[]>>({});
  const [selected, setSelected] = useState<{ projectKey: string; sessionId: string } | null>(() => readSavedTask());
  const [models, setModels] = useState<ProjectChatModel[]>([]);
  const [currentModel, setCurrentModel] = useState("");
  const [currentEffort, setCurrentEffort] = useState<string>();
  // The New task composer comes back after a reload or a cold start only when something was written in it.
  const [draftProjectKey, setDraftProjectKeyState] = useState<string | null>(
    () => drafts.get(NEW_TASK_DRAFT_KEY) ? readNewTaskProject() : null,
  );
  const setDraftProjectKey = useCallback((key: string | null) => {
    setDraftProjectKeyState(key);
    writeNewTaskProject(key);
  }, []);
  const [busy, setBusy] = useState<string | null>(null);
  const [startingDrafts, setStartingDrafts] = useState<ReadonlySet<string>>(() => new Set());
  const pendingDraftStartsRef = useRef<Map<string, { projectKey: string; row: ChatSessionSummary }>>(new Map());
  const openDraftEditorRef = useRef<{ key: string; handle: OpenDraftStartHandle } | null>(null);
  const refreshSeqRef = useRef(0);
  const lastLiveReview = useRef<{ projectKey: string; sessionId: string } | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const [error, setError] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(() => localStorage.getItem(TASK_DETAILS_OPEN_KEY) === "1");
  // A phone shows one pane at a time (`PhonePaneBar`). It opens on the conversation, as a reload does.
  const [phonePane, setPhonePane] = useState<PhonePane>("chat");
  const phone = usePhoneScreen();
  const keyboardOpen = useKeyboardOpen(phone);
  // What Details recommends for the open task, for the bar above the message box on a phone.
  const [detailsStep, setDetailsStep] = useState<DetailsStepFacts | null>(null);
  const runRecommendedRef = useRef<RunRecommended | null>(null);
  const [detailsArrival, setDetailsArrival] = useState<DetailsArrival>({ nonce: 0 });
  const [phoneAnnouncement, setPhoneAnnouncement] = useState("");
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const stored = Number(localStorage.getItem(TASK_SIDEBAR_WIDTH_KEY));
    return stored >= 210 && stored <= 460 ? stored : 272;
  });
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  // The Quick Task composer: which project it targets while it is open, and its own model, busy and error state,
  // so that it never disturbs the tab underneath it.
  const [quickProjectKey, setQuickProjectKey] = useState<string | null>(null);
  const [quickDock, setQuickDock] = useState<HTMLDivElement | null>(null);
  const [quickFloating, setQuickFloating] = useState(false);
  const [quickSubmitted, setQuickSubmitted] = useState(0);
  const [quickBusy, setQuickBusy] = useState<"go" | "draft" | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  const [chatAttention, setChatAttention] = useState<ProjectChatAttentionMap>(() => new Map());
  const [taskReadMap, setTaskReadMap] = useState<TaskReadMap>(() => readTaskReadMap());
  const [liveSubagents, setLiveSubagents] = useState<{ key: string; items: LiveSubagent[] }>({ key: "", items: [] });
  const [composerInsert, setComposerInsert] = useState<{ key: string; text: string; seq: number; reviewId?: string } | null>(null);
  const composerInsertSeqRef = useRef(0);
  const pendingSelectFolderRef = useRef<string | null>(null);
  const bulkDoneInFlightRef = useRef(false);

  const updateTaskReadMap = useCallback((updater: (prev: TaskReadMap) => TaskReadMap) => {
    setTaskReadMap((prev) => {
      const next = updater(prev);
      if (next !== prev) writeTaskReadMap(next);
      return next;
    });
  }, []);

  const selectTask = useCallback((projectKey: string, sessionId: string, projectFolder?: string) => {
    setDraftProjectKey(null);
    setComposerInsert(null);
    setSelected({ projectKey, sessionId });
    setChatAttention((prev) => markProjectChatTabRead(prev, projectChatTabKey(projectKey, sessionId)));
    // Saved on every selection: after a reload, or a cold start when a phone discarded the page, the app
    // opens on this project and this task (`readSavedTask`), not on a start screen.
    try {
      localStorage.setItem(SELECTED_TASK_KEY, JSON.stringify({ projectKey, sessionId }));
      if (projectFolder) {
        localStorage.setItem(ACTIVE_WORKSPACE_KEY, projectFolder);
        window.dispatchEvent(new Event(ACTIVE_WORKSPACE_EVENT));
      }
    } catch {
      // ignore storage errors
    }
  }, [setDraftProjectKey]);

  useEffect(() => {
    const onProjectsChanged = (event: Event) => {
      const selectFolder = (event as CustomEvent<ProjectsChangedDetail>).detail?.selectFolder;
      if (typeof selectFolder === "string" && selectFolder.trim()) {
        pendingSelectFolderRef.current = selectFolder;
      }
      retry((n) => n + 1);
    };
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
  }, []);

  const showDetails = (next: boolean) => {
    setDetailsOpen(next);
    try { localStorage.setItem(TASK_DETAILS_OPEN_KEY, next ? "1" : "0"); } catch { /* ignore */ }
    // On a phone Details is a screen of its own: opening it goes there, closing it returns to the conversation.
    setPhonePane(next ? "details" : "chat");
  };
  const toggleDetails = () => showDetails(!detailsOpen);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await requestBridge(meridianPath("/projects"), { signal: controller.signal });
        const rows: unknown = await result.json();
        if (!Array.isArray(rows)) throw new Error("Missing project registry");
        const valid: RegisteredProject[] = [];
        const seen = new Set<string>();
        for (const row of rows) {
          const project = registeredProject(row);
          // The rule the terminal and Settings lists use: the registry says which rows are not shown.
          if (!project || seen.has(project.key) || !isListedProject(row)) continue;
          seen.add(project.key);
          valid.push(project);
        }
        if (controller.signal.aborted) return;
        const sorted = sortRegisteredProjects(valid);
        setProjects(sorted);
        setProjectsError(false);
        const pendingFolder = pendingSelectFolderRef.current;
        if (pendingFolder) {
          const match = sorted.find((p) => normPath(p.folder) === normPath(pendingFolder));
          if (match) {
            pendingSelectFolderRef.current = null;
            selectTask(match.key, MAIN_SESSION, match.folder);
          }
        }
      } catch {
        if (!controller.signal.aborted) setProjectsError(true);
      }
    })();
    return () => controller.abort();
  }, [attempt, selectTask]);

  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const sessionsByProjectRef = useRef(sessionsByProject);
  sessionsByProjectRef.current = sessionsByProject;
  const lastFullPollAtRef = useRef(Number.NEGATIVE_INFINITY);
  const listStreamConnectedRef = useRef(false);
  const listSignalListenersRef = useRef(new Set<() => void>());
  const pendingHiddenProjectsRef = useRef<Set<string> | "all" | null>(null);

  const handleListStreamConnected = useCallback((connected: boolean) => {
    listStreamConnectedRef.current = connected;
  }, []);

  const handleListChanged = useCallback((projectKey?: string) => {
    if (isDocumentVisible() || !getDingEnabled()) return;
    if (!projectKey || pendingHiddenProjectsRef.current === "all") {
      pendingHiddenProjectsRef.current = "all";
    } else if (pendingHiddenProjectsRef.current === null) {
      pendingHiddenProjectsRef.current = new Set([projectKey]);
    } else {
      pendingHiddenProjectsRef.current.add(projectKey);
    }
    for (const nudge of listSignalListenersRef.current) nudge();
  }, []);

  const refreshAll = useCallback(async (list: readonly RegisteredProject[], signal?: AbortSignal, options?: { timeoutMs?: number }): Promise<boolean> => {
    if (list.length === 0) return true;
    const startedAt = Date.now();
    const seq = ++refreshSeqRef.current;
    const before = lastLiveReview.current;
    const entries = await Promise.all(list.map(async (proj) => {
      try {
        const rows = await listChatSessions(proj.key, signal, options);
        return [proj.key, rows] as const;
      } catch {
        return null;
      }
    }));
    const answered = entries.some((entry) => entry !== null);
    if (signal?.aborted || !answered) return false;
    if (seq !== refreshSeqRef.current) return true;
    const allProjects = projectsRef.current;
    if (allProjects && allProjects.length > 0 && list.length === allProjects.length) {
      lastFullPollAtRef.current = Math.max(lastFullPollAtRef.current, startedAt);
    }
    const pushed = before !== lastLiveReview.current ? lastLiveReview.current : null;
    if (
      !pushed &&
      pendingDraftStartsRef.current.size === 0 &&
      entries.every((entry) => !entry || entry[1] === sessionsByProjectRef.current[entry[0]])
    ) {
      return true;
    }
    setSessionsByProject((prev) => {
      const next = { ...prev };
      for (const entry of entries) {
        if (!entry) continue;
        const [projKey, polledRows] = entry;
        if (polledRows === prev[projKey] && pushed?.projectKey !== projKey && pendingDraftStartsRef.current.size === 0) {
          continue;
        }
        const prevRows = prev[projKey] ?? [];
        // A review stream can finish a round during a slow multi-project list read.
        // Keep its revision, but let a later HEAD comparison for that revision through.
        const previous = new Map(prevRows.map((row) => [row.id, row]));
        let merged = polledRows.map((row) => {
          const review = previous.get(row.id)?.latestReview;
          if (!review || row.workUnknown) return row;
          const changedDuringRead = pushed?.projectKey === projKey && pushed.sessionId === row.id;
          if ((row.latestReview && olderReview(row.latestReview, review)) ||
              (changedDuringRead && (!row.latestReview || !olderReview(review, row.latestReview)))) {
            return withLiveReview(row, review);
          }
          return row;
        });
        for (const pending of pendingDraftStartsRef.current.values()) {
          if (pending.projectKey !== projKey) continue;
          if (merged.some((r) => r.id === pending.row.id)) continue;
          const existingIdx = prevRows.findIndex((r) => r.id === pending.row.id);
          const retained = existingIdx >= 0 ? prevRows[existingIdx]! : pending.row;
          const insertAt = existingIdx >= 0 && existingIdx <= merged.length
            ? existingIdx
            : merged.reduce((idx, r, i) => isProjectChatSession(r) ? i + 1 : idx, 1);
          merged.splice(Math.min(insertAt, merged.length), 0, retained);
        }
        next[projKey] = keepUnchangedRows(prev[projKey], merged);
      }
      // A round that found nothing new keeps the state it had: nothing that reads the lists re-renders.
      return Object.keys(next).every((key) => next[key] === prev[key]) ? prev : next;
    });
    return true;
  }, []);

  useEffect(() => {
    if (!projects?.length) return;
    lastFullPollAtRef.current = Number.NEGATIVE_INFINITY;
    pendingHiddenProjectsRef.current = null;
    // A hidden page stops completely when the "Needs you" sound is off. With the sound on, the open chat stream
    // pushes `list-changed` so work started and finished elsewhere dings at once with zero idle polling between
    // once-a-minute external-git safety checks; while no `list=1` stream is connected (for example on the New
    // task or Draft screen, or during a reconnect), it falls back to the 4 s period.
    const hiddenProjects = (consume: boolean): readonly RegisteredProject[] => {
      if (!getDingEnabled()) {
        if (consume) pendingHiddenProjectsRef.current = null;
        return [];
      }
      if (!listStreamConnectedRef.current) {
        if (consume) pendingHiddenProjectsRef.current = null;
        return projects;
      }
      const base = projectsToPollForDing(projects, sessionsByProjectRef.current, {
        elapsedSinceFullPollMs: Date.now() - lastFullPollAtRef.current,
      });
      const hinted = pendingHiddenProjectsRef.current;
      if (consume) pendingHiddenProjectsRef.current = null;
      if (!hinted) return base;
      if (hinted === "all" || base === projects) return projects;
      const wanted = new Set(base.map((p) => p.key));
      for (const key of hinted) wanted.add(key);
      return projects.filter((p) => wanted.has(p.key));
    };
    const restorePending = (taken: Set<string> | "all" | null) => {
      if (!taken) return;
      const cur = pendingHiddenProjectsRef.current;
      if (!cur) pendingHiddenProjectsRef.current = taken === "all" ? "all" : new Set(taken);
      else if (cur === "all" || taken === "all") pendingHiddenProjectsRef.current = "all";
      else for (const key of taken) cur.add(key);
    };
    return startListPoll({
      read: async (signal) => {
        if (isDocumentVisible()) {
          pendingHiddenProjectsRef.current = null;
          await refreshAll(projects, signal, { timeoutMs: PERIODIC_READ_TIMEOUT_MS });
          return;
        }
        const taken = pendingHiddenProjectsRef.current === "all"
          ? "all"
          : pendingHiddenProjectsRef.current ? new Set(pendingHiddenProjectsRef.current) : null;
        const targets = hiddenProjects(true);
        const answered = await refreshAll(targets, signal, { timeoutMs: PERIODIC_READ_TIMEOUT_MS });
        if (!answered) restorePending(taken);
      },
      whileHidden: () => hiddenProjects(false).length > 0,
      subscribe: (nudge) => {
        listSignalListenersRef.current.add(nudge);
        return () => { listSignalListenersRef.current.delete(nudge); };
      },
    });
  }, [projects, refreshAll]);

  // A project list that failed to load (the network was not back yet) is asked for again on return.
  useEffect(() => {
    if (!projectsError) return;
    return onPageResume(() => retry((n) => n + 1));
  }, [projectsError]);

  // Pick an initial project/task once the registry loads if nothing valid is selected.
  useEffect(() => {
    if (!projects?.length) return;
    const validSelection = selected && projects.some((p) => p.key === selected.projectKey);
    if (validSelection) {
      setQuickProjectKey((key) => projects.some(p => p.key === key) ? key : selected.projectKey);
      return;
    }
    const activeFolder = normPath(readStoredActiveWorkspace() ?? "");
    const match = projects.find((p) => normPath(p.folder) === activeFolder) ?? projects[0]!;
    selectTask(match.key, MAIN_SESSION, match.folder);
  }, [projects, selected, selectTask]);

  const activeProject = projects?.find((p) => p.key === selected?.projectKey) ?? projects?.[0] ?? null;
  const activeSessions = activeProject ? sessionsByProject[activeProject.key] : undefined;
  const activeSessionId = selected && activeProject && selected.projectKey === activeProject.key
    ? selected.sessionId : MAIN_SESSION;
  const currentTask = activeSessions?.find((row) => row.id === activeSessionId);
  const isViewingProjectChat = activeSessionId === MAIN_SESSION || Boolean(currentTask && isProjectChatSession(currentTask));
  const activeProjectChatKey = draftProjectKey === null && activeProject && isViewingProjectChat
    ? projectChatTabKey(activeProject.key, activeSessionId)
    : null;
  const activeConversationKey = draftProjectKey === null && activeProject
    ? `${activeProject.key}\u0000${activeSessionId}`
    : "";
  useEffect(() => {
    setChatAttention((prev) => reconcileProjectChatAttention(prev, sessionsByProject, activeProjectChatKey));
  }, [sessionsByProject, activeProjectChatKey]);
  useEffect(() => {
    if (draftProjectKey !== null || !activeProject || !currentTask || isProjectChatSession(currentTask)) return;
    updateTaskReadMap((prev) => markTaskRead(prev, activeProject.key, currentTask.id, taskReadStamp(currentTask)));
  }, [draftProjectKey, activeProject, currentTask, updateTaskReadMap]);
  useEffect(() => {
    updateTaskReadMap((prev) => pruneTaskReadMap(prev, sessionsByProject));
  }, [sessionsByProject, updateTaskReadMap]);
  // The ding for a task arriving in "Needs you". It reads the sidebar's own state for every task of every
  // project, so it sounds for rows that are folded, filtered out or in another project, and in a background tab.
  const needsYouDingRef = useRef<ReturnType<typeof createNeedsYouDingTracker> | null>(null);
  const activeProjectKey = activeProject?.key ?? null;
  useEffect(() => {
    if (!projects) return;
    const tracker = needsYouDingRef.current ??= createNeedsYouDingTracker({ play: playDing });
    const activeRow = draftProjectKey === null && activeProjectKey
      ? { projectKey: activeProjectKey, sessionId: activeSessionId }
      : null;
    tracker.update(
      needsYouStates(projects.map((proj) => proj.key), sessionsByProject, taskReadMap, activeRow),
      getDingEnabled(),
    );
  }, [projects, sessionsByProject, taskReadMap, draftProjectKey, activeProjectKey, activeSessionId]);
  // A phone shows one pane, so the next step of the open task is said above the message box, and the pane
  // changes by itself only where that cannot interrupt (`phoneNextStep.ts` has the rules).
  const openTaskRow = draftProjectKey === null && activeProject && currentTask && !isProjectChatSession(currentTask) && !currentTask.draft
    ? currentTask : undefined;
  const nextStep = phone && openTaskRow
    ? phoneNextStep({ row: openTaskRow, details: detailsStep?.sessionKey === activeConversationKey ? detailsStep : null })
    : null;
  const needsYouCount = useMemo(() => {
    if (!phone || !projects) return 0;
    const activeRow = draftProjectKey === null && activeProjectKey ? { projectKey: activeProjectKey, sessionId: activeSessionId } : null;
    let count = 0;
    for (const waiting of needsYouStates(projects.map((proj) => proj.key), sessionsByProject, taskReadMap, activeRow).values()) {
      if (waiting) count++;
    }
    return count;
  }, [phone, projects, sessionsByProject, taskReadMap, draftProjectKey, activeProjectKey, activeSessionId]);
  const goToDetails = useCallback((section: DetailsSection | null = null) => {
    setPhonePane("details");
    setDetailsArrival((prev) => ({ nonce: prev.nonce + 1, section }));
  }, []);
  /** A task picked from the list opens where its next step is. */
  const openTaskPane = (projectKey: string, sessionId: string, rows = sessionsByProject[projectKey]) => {
    const destination = phone
      ? phoneOpenDestination(rows?.find((row) => row.id === sessionId))
      : { pane: "chat" as const };
    if (destination.pane === "details") goToDetails(destination.section);
    else setPhonePane("chat");
  };
  // A pressed notification opens its task as if it was picked from the list. A page that was in the background
  // still holds the lists of before: on a phone the task is read again, because where it opens depends on what it
  // needs now, and everywhere when the list does not have it yet.
  const openRequest = useSyncExternalStore(subscribeOpenRequest, getOpenRequest, getOpenRequest);
  useEffect(() => {
    if (!openRequest || !projects) return;
    const project = "list" in openRequest ? undefined : projects.find((entry) => entry.key === openRequest.project);
    if ("list" in openRequest || !project) {
      setPhonePane("tasks");
      openRequestDone(openRequest);
      return;
    }
    const { session } = openRequest;
    const known = sessionsByProjectRef.current[project.key];
    const missing = known !== undefined && !known.some((row) => row.id === session);
    let current = true;
    if (!missing) selectTask(project.key, session, project.folder);
    void (async () => {
      const rows = phone || missing
        ? await listChatSessions(project.key, undefined, { timeoutMs: PERIODIC_READ_TIMEOUT_MS }).catch(() => undefined) : undefined;
      if (!current) return;
      openRequestDone(openRequest);
      if (missing) {
        const row = rows?.find((entry) => entry.id === session);
        if (!row) {
          setPhonePane("tasks");
          setError(rows ? "The task of that notification is no longer in the list." : "The task of that notification could not be read. Choose it from the list.");
          return;
        }
        setSessionsByProject((prev) => prev[project.key]?.some((entry) => entry.id === session) ? prev : { ...prev, [project.key]: [...prev[project.key] ?? [], row] });
        selectTask(project.key, session, project.folder);
      }
      openTaskPane(project.key, session, rows);
    })();
    return () => { current = false; };
  }, [openRequest, projects, phone]);
  // A finger on the page: the pane is not changed under it.
  const touchRef = useRef({ touching: false, lastMovedAt: 0 });
  useEffect(() => {
    if (!phone || typeof window === "undefined") return;
    const down = () => { touchRef.current = { touching: true, lastMovedAt: Date.now() }; };
    const up = () => { touchRef.current = { touching: false, lastMovedAt: Date.now() }; };
    const moved = () => { touchRef.current.lastMovedAt = Date.now(); };
    const options = { capture: true, passive: true } as const;
    window.addEventListener("touchstart", down, options);
    window.addEventListener("touchmove", moved, options);
    window.addEventListener("touchend", up, options);
    window.addEventListener("touchcancel", up, options);
    window.addEventListener("wheel", moved, options);
    return () => {
      window.removeEventListener("touchstart", down, options);
      window.removeEventListener("touchmove", moved, options);
      window.removeEventListener("touchend", up, options);
      window.removeEventListener("touchcancel", up, options);
      window.removeEventListener("wheel", moved, options);
    };
  }, [phone]);
  const phoneArrivalRef = useRef<ReturnType<typeof createPhoneArrivalTracker> | null>(null);
  const phoneViewRef = useRef({ phone, pane: phonePane, keyboardOpen });
  phoneViewRef.current = { phone, pane: phonePane, keyboardOpen };
  useEffect(() => {
    const tracker = phoneArrivalRef.current ??= createPhoneArrivalTracker();
    // Read on every width, so a window narrowed to a phone's does not take old news for new.
    const arrived = tracker.update(openTaskRow ? activeConversationKey : null, openTaskRow);
    const view = phoneViewRef.current;
    // Only while that task's conversation is what the person is looking at.
    if (!arrived || !view.phone || view.pane !== "chat") return;
    const busy = phoneSwitchBlocked(probePhoneBusy(workspaceRef.current, { keyboardOpen: view.keyboardOpen, ...touchRef.current }));
    if (busy) return;
    goToDetails(arrived.section);
    setPhoneAnnouncement(arrived.announcement);
  }, [openTaskRow, activeConversationKey, goToDetails]);
  // The words are taken away again shortly after they are said: the next switch may say the same words, and
  // a live region only speaks when its text changes.
  useEffect(() => {
    if (!phoneAnnouncement) return;
    const timer = setTimeout(() => setPhoneAnnouncement(""), PHONE_ANNOUNCEMENT_MS);
    return () => clearTimeout(timer);
  }, [phoneAnnouncement]);
  const focusChatTarget = (target: ChatTarget) => {
    showChatTarget(workspaceRef.current, target, prefersReducedMotion());
  };
  /** The open conversation's own send, for a message a button in Details sends. */
  const sendMessageRef = useRef<SendMessage | null>(null);
  const sendToOpenTask = useCallback<SendMessage>(
    async (text) => sendMessageRef.current ? sendMessageRef.current(text) : CONVERSATION_NOT_READY,
    [],
  );
  const actOnNextStep = () => {
    if (!nextStep || nextStep.kind === "quiet") return;
    if (nextStep.kind === "chat") focusChatTarget(nextStep.target);
    // The button in Details is pressed, so its confirmations and refusals are its own. If it has gone in
    // the meantime, Details is opened where it was.
    else if (nextStep.kind === "details" || !runRecommendedRef.current?.()) goToDetails(nextStep.section);
  };
  const activeActivityRef = useRef<{ sessionId: string; messageCount: number; running: boolean }>({
    sessionId: "", messageCount: 0, running: false,
  });
  const onConversationActivity = useCallback((
    sessionId: string,
    messageCount: number,
    running: boolean,
    live?: { connected: boolean; lastAssistantMessageId: string | null; needsAttention: boolean },
  ) => {
    activeActivityRef.current = { sessionId, messageCount, running };
    if (live?.connected && activeProjectChatKey && sessionId === activeSessionId) {
      setChatAttention((prev) => syncActiveProjectChatActivity(prev, activeProjectChatKey, {
        running,
        messageCount,
        lastAssistantMessageId: live.lastAssistantMessageId,
        needsAttention: live.needsAttention,
      }));
    } else if (live?.connected && activeProject && !isViewingProjectChat && sessionId === activeSessionId && !running) {
      updateTaskReadMap((prev) => markTaskRead(prev, activeProject.key, sessionId, {
        updatedAt: currentTask?.updatedAt ?? null,
        messageCount,
        lastAssistantMessageId: live.lastAssistantMessageId,
      }));
    }
  }, [activeProjectChatKey, activeProject, isViewingProjectChat, activeSessionId, currentTask?.updatedAt, updateTaskReadMap]);
  const onConversationSubagents = useCallback((sessionId: string, items: LiveSubagent[]) => {
    if (!activeProject) return;
    const key = `${activeProject.key}\u0000${sessionId}`;
    setLiveSubagents((prev) => prev.key === key && prev.items === items ? prev : { key, items });
  }, [activeProject]);
  const handleInsertComposerText = useCallback((text: string, reviewId?: string) => {
    if (!activeConversationKey) return;
    setComposerInsert({
      key: activeConversationKey,
      text,
      seq: ++composerInsertSeqRef.current,
      ...(reviewId ? { reviewId } : {}),
    });
  }, [activeConversationKey]);
  const handleComposerInsertConsumed = useCallback((seq: number) => {
    setComposerInsert((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);
  const handleRevertCompleted = useCallback((result: ProjectChatPrRevertResponse) => {
    if (projects) void refreshAll(projects);
    if (result.status === "conflict" && result.conflictTask && activeProject) {
      const conflictTask = result.conflictTask;
      setSessionsByProject((prev) => {
        const list = prev[activeProject.key] ?? [];
        const filtered = list.filter((item) => item.id !== conflictTask.id);
        return { ...prev, [activeProject.key]: [conflictTask, ...filtered] };
      });
      selectTask(activeProject.key, conflictTask.id, activeProject.folder);
      setComposerInsert({
        key: `${activeProject.key}\u0000${conflictTask.id}`,
        text: "Resolve the merge conflicts from reverting this pull request, run `git add` and `git revert --continue`, run targeted tests, and summarize what you resolved.",
        seq: ++composerInsertSeqRef.current,
      });
    }
  }, [projects, refreshAll, activeProject, selectTask]);

  const projectChatTabs = useMemo<ChatSessionSummary[]>(() => {
    if (!activeProject || !isViewingProjectChat) return [];
    const list = (activeSessions ?? []).filter(isProjectChatSession);
    if (list.length > 0) return list;
    return [{
      id: MAIN_SESSION, title: "Project chat", model: currentModel, provider: "", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    }];
  }, [activeProject, activeSessions, isViewingProjectChat, currentModel]);

  // Fall back to the project's main conversation if the selected task was closed.
  useEffect(() => {
    if (activeProject && activeSessions && !activeSessions.some((row) => row.id === activeSessionId)) {
      selectTask(activeProject.key, MAIN_SESSION, activeProject.folder);
    }
  }, [activeProject, activeSessions, activeSessionId, selectTask]);

  const onModels = useCallback((list: ProjectChatModel[], chosenModel: string, effort?: string) => {
    setCurrentEffort(effort);
    setModels(list);
    setCurrentModel(chosenModel);
  }, []);

  // The model list arrives on a conversation's stream. A New task composer restored on a cold start is on screen
  // before any conversation has opened, so it reads that project's chat just long enough to learn the models;
  // without them it could neither start nor save what was written.
  // The same holds for a Quick Task composer opened before any conversation has.
  const modelsProjectKey = draftProjectKey ?? (quickFloating || currentTask?.draft ? quickProjectKey : null);
  const needsModels = modelsProjectKey !== null && models.length === 0;
  useEffect(() => {
    if (!needsModels || !modelsProjectKey) return;
    const session = new ChatSession(modelsProjectKey, () => true);
    const unsubscribe = session.subscribe(() => {
      const state = session.getState();
      if (!state.models.length) return;
      onModels(state.models, state.model, state.effort);
      session.close();
    });
    session.connect();
    return () => { unsubscribe(); session.close(); };
  }, [needsModels, modelsProjectKey, onModels]);

  const onTitle = useCallback((nextTitle: string) => {
    if (!activeProject || activeSessionId === MAIN_SESSION) return;
    const projectKey = activeProject.key;
    const sessionId = activeSessionId;
    setSessionsByProject((prev) => {
      const rows = prev[projectKey];
      if (!rows) return prev;
      let changed = false;
      const nextRows = rows.map((row) => {
        if (row.id !== sessionId || row.title === nextTitle) return row;
        changed = true;
        return { ...row, title: nextTitle };
      });
      return changed ? { ...prev, [projectKey]: nextRows } : prev;
    });
  }, [activeProject, activeSessionId]);

  // Keep this callback stable so TaskReviewPanel only syncs on actual snapshot changes and never
  // re-pushes a stale snapshot over a newer 4 s session poll.
  const handleTaskReviewSummaryChange = useCallback((
    projectKey: string,
    sessionId: string,
    summary: TaskReviewSummary | null,
    checks?: LiveRowChecks,
  ) => {
    lastLiveReview.current = { projectKey, sessionId };
    setSessionsByProject((prev) => {
      const rows = prev[projectKey];
      if (!rows) return prev;
      const idx = rows.findIndex((r) => r.id === sessionId);
      if (idx < 0) return prev;
      const existing = rows[idx]!.latestReview ?? null;
      if (existing !== null && summary === null) {
        return prev;
      }
      if (existing && summary && olderReview(summary, existing)) return prev;
      const row = rows[idx]!;
      const updated = withLiveReview(row, summary);
      if (checks && checks.pr?.number === row.pr?.number && checks.pr?.state === row.pr?.state) {
        Object.assign(updated, checks, { workUnknown: false });
      }
      if (JSON.stringify(row) === JSON.stringify(updated)) return prev;
      const nextRows = rows.slice();
      nextRows[idx] = updated;
      return { ...prev, [projectKey]: nextRows };
    });
  }, []);

  const targetProjectKey = draftProjectKey || activeProject?.key || projects?.[0]?.key || "";
  const taskDefaults = composerDefaults(sessionsByProject[targetProjectKey]?.[0], "task", models, currentModel, currentEffort);
  const taskChoice = useComposerModel("task", models, taskDefaults.model, taskDefaults.effort, targetProjectKey);
  const quickDefaults = composerDefaults(sessionsByProject[quickProjectKey ?? ""]?.[0], "task", models, currentModel, currentEffort);
  const quickChoice = useComposerModel("quick", models, quickDefaults.model, quickDefaults.effort, quickProjectKey ?? "");
  const { model: chosenModel, effort: chosenEffort } = taskChoice;

  /** The message a task was just started with: its conversation shows it until the chat itself has loaded. */
  const [firstMessage, setFirstMessage] = useState<{ key: string; text: string; attachments: ProjectChatAttachment[] } | null>(null);

  function openNewTask(projectKey: string) {
    setError(null);
    setDraftProjectKey(projectKey);
  }

  async function submitDraftTask(promptText: string, attachments: ProjectChatAttachment[]) {
    const trimmed = promptText.trim();
    if ((!trimmed && !attachments.length) || !chosenModel || !targetProjectKey || busy) return;
    setBusy("create");
    setError(null);
    try {
      // The preview names the branch. Leave the title blank so the first reply can name the task.
      const created = await createChatSession(targetProjectKey, "", chosenModel, {
        effort: chosenEffort,
        prompt: taskPreview(trimmed, attachments[0]?.name ?? "New task"),
      });
      const proj = projects?.find((p) => p.key === targetProjectKey);
      setSessionsByProject((prev) => {
        const rows = prev[targetProjectKey];
        if (!rows || rows.some((r) => r.id === created.id)) return prev;
        return { ...prev, [targetProjectKey]: [rows[0]!, created, ...rows.slice(1)] };
      });
      await sendChatMessage(targetProjectKey, created.id, trimmed, attachments);
      setFirstMessage({ key: `${targetProjectKey}\u0000${created.id}`, text: trimmed, attachments });
      setDraftProjectKey(null);
      taskChoice.select();
      selectTask(targetProjectKey, created.id, proj?.folder);
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t start the task.");
    } finally {
      setBusy(null);
    }
  }

  async function saveNewDraftTask(promptText: string, attachments: ProjectChatAttachment[]) {
    const trimmed = promptText.trim();
    if ((!trimmed && !attachments.length) || !chosenModel || !targetProjectKey || busy) return;
    setBusy("create");
    setError(null);
    try {
      const created = await createChatSession(targetProjectKey, taskPreview(trimmed, attachments[0]?.name ?? "Draft task"), chosenModel, {
        ...(attachments.length ? { attachments } : {}),
        effort: chosenEffort,
        draft: true,
        prompt: trimmed,
      });
      const proj = projects?.find((p) => p.key === targetProjectKey);
      setSessionsByProject((prev) => {
        const rows = prev[targetProjectKey];
        if (!rows || rows.some((r) => r.id === created.id)) return prev;
        return { ...prev, [targetProjectKey]: [rows[0]!, created, ...rows.slice(1)] };
      });
      drafts.delete(NEW_TASK_DRAFT_KEY);
      setDraftProjectKey(null);
      taskChoice.select();
      selectTask(targetProjectKey, created.id, proj?.folder);
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t save the draft task.");
    } finally {
      setBusy(null);
    }
  }

  const quickPending = useRef(false);
  const openQuickTask = useCallback((source: Parameters<typeof quickTaskTarget>[0]) => {
    if (quickPending.current) return;
    const target = quickTaskTarget(source, activeProjectKey);
    if (!target) return;
    setQuickError(null);
    setQuickProjectKey(target);
    setQuickFloating(true);
  }, [activeProjectKey]);
  const closeQuickTask = useCallback(() => {
    setQuickFloating(false);
  }, []);

  // Ctrl+Q opens the Quick Task composer for the active project. It is not taken from a terminal, which may
  // give the chord its own meaning, nor from under a dialog; while a quick task is being created it does nothing.
  const quickShortcutBlocked = quickBusy !== null || quickFloating || addProjectOpen;
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || !isQuickTaskShortcut(event) || quickShortcutBlocked) return;
      const target = event.target as { closest?: (selector: string) => unknown } | null;
      if (target?.closest?.(".xterm")) return;
      if ((document as { querySelector?: (selector: string) => unknown }).querySelector?.('[aria-modal="true"]')) return;
      event.preventDefault();
      openQuickTask({ kind: "shortcut" });
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [openQuickTask, quickShortcutBlocked]);

  // The right-click menu of the Tasks view. Quick Task is offered where Ctrl+Q would open it, and the Details
  // panel where its header button is shown.
  const sessionMenu = useSessionContextMenu({
    onQuickTask: activeProjectKey && !quickShortcutBlocked
      ? () => openQuickTask({ kind: "shortcut" })
      : undefined,
    onToggleDetails: draftProjectKey === null && activeProject ? toggleDetails : undefined,
    detailsOpen,
  });

  /** Go and Save as Draft from the Quick Task composer. Both are the one create call: `start` makes the Bridge
   *  send the prompt as the opening turn, `draft` parks it, and `context` has the Bridge add its project context
   *  brief. The new row is added to the sidebar and the view stays where it is. */
  async function submitQuickTask(kind: "go" | "draft", promptText: string, files: File[]) {
    const projectKey = quickProjectKey;
    const trimmed = promptText.trim();
    const { model: chosen, effort } = quickChoice;
    if (!projectKey || (!trimmed && !files.length) || !chosen || quickPending.current) return;
    quickPending.current = true;
    setQuickBusy(kind);
    setQuickError(null);
    try {
      const attachments = files.length ? await readAttachments(files).catch(() => {
        throw new Error("Couldn’t read an attachment. Remove it or try again.");
      }) : [];
      const created = await createChatSession(projectKey,
        "", chosen, {
          effort, prompt: promptText, context: true,
          ...(kind === "go" ? { start: true } : { draft: true }),
          requestId: quickRequestId(projectKey, files, JSON.stringify([kind, promptText, chosen, effort])),
          ...(attachments.length ? { attachments } : {}),
        });
      refreshSeqRef.current++;
      setSessionsByProject((prev) => {
        const rows = prev[projectKey];
        if (!rows || rows.some((row) => row.id === created.id)) return prev;
        const insertAt = rows.reduce((idx, row, i) => isProjectChatSession(row) ? i + 1 : idx, 1);
        return { ...prev, [projectKey]: [...rows.slice(0, insertAt), created, ...rows.slice(insertAt)] };
      });
      if (kind === "go") setFirstMessage({ key: `${projectKey}\u0000${created.id}`, text: promptText, attachments });
      quickAttempts.delete(projectKey);
      clearQuickTask(projectKey);
      quickChoice.select();
      setQuickSubmitted(n => n + 1);
      setQuickFloating(false);
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setQuickError(failure instanceof Error
        ? failure.message
        : kind === "go" ? "Couldn’t start the task." : "Couldn’t save the draft task.");
    } finally {
      quickPending.current = false;
      setQuickBusy(null);
    }
  }

  function handleDraftUpdated(proj: RegisteredProject, updated: ChatSessionSummary) {
    setSessionsByProject((prev) => {
      const rows = prev[proj.key];
      if (!rows) return prev;
      return { ...prev, [proj.key]: withAnsweredRow(rows, updated) };
    });
  }

  const activeDraftEditorKey = draftProjectKey === null && activeProject && currentTask?.draft
    ? `${activeProject.key}\u0000${currentTask.id}`
    : null;
  const registerOpenDraftStartHandle = useCallback((handle: OpenDraftStartHandle | null) => {
    if (!activeDraftEditorKey) return;
    if (handle) openDraftEditorRef.current = { key: activeDraftEditorKey, handle };
    else if (openDraftEditorRef.current?.key === activeDraftEditorKey) openDraftEditorRef.current = null;
  }, [activeDraftEditorKey]);

  /** `select: false` leaves the view where it is: a draft started from its sidebar row must not pull the user out of
   *  the task they are reading. A draft that was open simply becomes its conversation, since its row is no longer a draft. */
  function handleDraftStarted(proj: RegisteredProject, started: ChatSessionSummary, sentPrompt: string, opts: { select?: boolean } = {}) {
    refreshSeqRef.current++;
    setSessionsByProject((prev) => {
      const rows = prev[proj.key];
      if (!rows) return prev;
      if (rows.some((row) => row.id === started.id)) {
        return { ...prev, [proj.key]: withAnsweredRow(rows, started) };
      }
      const insertAt = rows.reduce((idx, r, i) => isProjectChatSession(r) ? i + 1 : idx, 1);
      return { ...prev, [proj.key]: [...rows.slice(0, insertAt), started, ...rows.slice(insertAt)] };
    });
    if (sentPrompt.trim()) {
      setFirstMessage({ key: `${proj.key}\u0000${started.id}`, text: sentPrompt.trim(), attachments: [] });
    }
    if (opts.select !== false) selectTask(proj.key, started.id, proj.folder);
    if (projects) void refreshAll(projects);
  }

  /** The one request that turns a draft into a running task, whichever control asked: the draft editor's Start task or
   *  the pencil on the draft's sidebar row. Pending starts are tracked per draft so overlapping starts cannot clear
   *  each other's double-click guard, and session polls retain pending drafts while the Bridge hides `creating` rows. */
  async function requestDraftStart(
    proj: RegisteredProject,
    row: ChatSessionSummary,
    fields?: { title?: string; prompt?: string; model?: string; effort?: string | undefined },
  ): Promise<{ started: ChatSessionSummary; sentPrompt: string } | null> {
    const key = draftStartBusyKey(proj.key, row.id);
    if (pendingDraftStartsRef.current.has(key)) return null;
    pendingDraftStartsRef.current.set(key, { projectKey: proj.key, row });
    setStartingDrafts((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    let succeeded = false;
    try {
      let effectiveFields: { title?: string; prompt?: string; model?: string; effort?: string | undefined };
      let sentPrompt = fields?.prompt ?? row.draftPrompt ?? "";
      const openEditor = openDraftEditorRef.current;
      if (openEditor && openEditor.key === `${proj.key}\u0000${row.id}`) {
        const preparedOrPromise = openEditor.handle.prepareForStart();
        const prepared = "then" in preparedOrPromise ? await preparedOrPromise : preparedOrPromise;
        if (!prepared.ok) throw new Error(prepared.error);
        effectiveFields = fields ?? prepared.fields;
        sentPrompt = effectiveFields.prompt ?? prepared.fields.prompt;
      } else {
        effectiveFields = fields ?? (row.model && !row.quickContext ? { model: row.model } : {});
      }
      const started = await startDraftSession(proj.key, row.id, effectiveFields);
      succeeded = true;
      return { started, sentPrompt };
    } finally {
      pendingDraftStartsRef.current.delete(key);
      setStartingDrafts((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (!succeeded) {
        refreshSeqRef.current++;
        setSessionsByProject((prev) => {
          const rows = prev[proj.key];
          if (!rows || rows.some((item) => item.id === row.id)) return prev;
          const insertAt = rows.reduce((idx, r, i) => isProjectChatSession(r) ? i + 1 : idx, 1);
          return { ...prev, [proj.key]: [...rows.slice(0, insertAt), row, ...rows.slice(insertAt)] };
        });
      }
    }
  }

  /** Starts a draft from its sidebar row: uses the open editor's current edits when open (awaiting any in-flight save),
   *  otherwise lets the Bridge resolve a Quick Task draft and pins the saved model for ordinary drafts. */
  async function startDraftFromSidebar(proj: RegisteredProject, row: ChatSessionSummary) {
    if (!row.draft || busy || pendingDraftStartsRef.current.has(draftStartBusyKey(proj.key, row.id))) return;
    const question = draftStartConfirmation(row);
    if (question && !await confirm(question)) return;
    setError(null);
    try {
      const result = await requestDraftStart(proj, row);
      if (!result) return;
      handleDraftStarted(proj, result.started, result.sentPrompt, { select: false });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t start the task.");
    }
  }

  /** The row menu's "Wait for me" and "Start by itself". The row shows what the Bridge saved. */
  async function holdDraft(proj: RegisteredProject, row: ChatSessionSummary, hold: boolean) {
    setError(null);
    try {
      handleDraftUpdated(proj, await updateDraftSession(proj.key, row.id, { hold }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t save the draft.");
    }
  }

  function handleDraftDeleted(proj: RegisteredProject, sessionId: string) {
    setSessionsByProject((prev) => {
      const rows = prev[proj.key];
      if (!rows) return prev;
      return { ...prev, [proj.key]: rows.filter((row) => row.id !== sessionId) };
    });
    if (activeProject?.key === proj.key && activeSessionId === sessionId) {
      selectTask(proj.key, MAIN_SESSION, proj.folder);
    }
    if (projects) void refreshAll(projects);
  }

  async function openNewProjectChatTab(proj: RegisteredProject) {
    if (busy) return;
    setBusy("create-tab");
    setError(null);
    try {
      const title = nextProjectChatTitle(projectChatTabs);
      const initial = composerDefaults(sessionsByProject[proj.key]?.[0], "chat", models, currentModel, currentEffort);
      const created = await createChatSession(proj.key, title, initial.model, { projectChat: true, effort: initial.effort });
      setSessionsByProject((prev) => {
        const rows = prev[proj.key];
        if (!rows || rows.some((r) => r.id === created.id)) return prev;
        const insertAt = rows.reduce((idx, row, i) => isProjectChatSession(row) ? i + 1 : idx, 1);
        return { ...prev, [proj.key]: [...rows.slice(0, insertAt), created, ...rows.slice(insertAt)] };
      });
      selectTask(proj.key, created.id, proj.folder);
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t open a new project chat tab.");
    } finally {
      setBusy(null);
    }
  }

  async function closeProjectChatTab(proj: RegisteredProject, tab: ChatSessionSummary) {
    if (busy || tab.id === MAIN_SESSION) return;
    const live = activeActivityRef.current.sessionId === tab.id ? activeActivityRef.current : null;
    const hasMessages = (live ? live.messageCount > 0 : false) || (tab.messageCount ?? 0) > 0;
    const isRunning = (live ? live.running : false) || tab.running;
    if (hasMessages || isRunning) {
      const ok = await confirm({
        title: `Close “${tab.title}”?`,
        detail: isRunning
          ? "This chat is still running. Closing it stops the reply and deletes its conversation."
          : "Its conversation will be deleted.",
        confirmLabel: "Close tab",
        tone: "danger",
      });
      if (!ok) return;
    }
    setBusy(`${proj.key}:${tab.id}`);
    setError(null);
    try {
      await closeChatSession(proj.key, tab.id);
      setSessionsByProject((prev) => {
        const rows = prev[proj.key];
        if (!rows) return prev;
        return { ...prev, [proj.key]: rows.filter((r) => r.id !== tab.id) };
      });
      if (activeProject?.key === proj.key && activeSessionId === tab.id) {
        selectTask(proj.key, MAIN_SESSION, proj.folder);
      }
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t close the chat tab.");
    } finally {
      setBusy(null);
    }
  }

  async function closeTask(proj: RegisteredProject, row: ChatSessionSummary) {
    if (busy || pendingDraftStartsRef.current.has(draftStartBusyKey(proj.key, row.id))) return;
    try {
      const closed = await closeTaskAsking(confirm, proj.key, row, () => {
        setBusy(`${proj.key}:${row.id}`);
        setError(null);
      });
      if (closed && projects) void refreshAll(projects);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t close the task.");
    } finally {
      setBusy(null);
    }
  }

  async function renameTask(proj: RegisteredProject, row: ChatSessionSummary) {
    const next = window.prompt("Rename task", row.title);
    if (!next || !next.trim() || next.trim() === row.title) return;
    try {
      await renameChatSession(proj.key, row.id, next.trim());
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t rename the task.");
    }
  }

  async function toggleTaskDone(proj: RegisteredProject, row: ChatSessionSummary) {
    if (busy || row.running || row.merging) return;
    const nextDone = !isTaskDone(row);
    setBusy(`${proj.key}:${row.id}:done`);
    setError(null);
    setSessionsByProject((prev) => {
      const list = prev[proj.key];
      if (!list) return prev;
      return { ...prev, [proj.key]: list.map((item) => item.id === row.id ? { ...item, done: nextDone } : item) };
    });
    try {
      await setChatSessionDone(proj.key, row.id, nextDone);
      if (projects) void refreshAll(projects);
    } catch (failure) {
      setSessionsByProject((prev) => {
        const list = prev[proj.key];
        if (!list) return prev;
        return { ...prev, [proj.key]: list.map((item) => item.id === row.id ? { ...item, done: row.done } : item) };
      });
      setError(failure instanceof Error ? failure.message : (nextDone ? "Couldn’t mark the task done." : "Couldn’t reopen the task."));
    } finally {
      setBusy(null);
    }
  }

  async function markTasksDone(items: ReadonlyArray<{ proj: RegisteredProject; row: ChatSessionSummary }>) {
    if (busy || bulkDoneInFlightRef.current) return;
    const targets = items.filter(({ row }) => !row.running && !row.merging && !row.draft && !isTaskDone(row));
    if (targets.length === 0) return;
    bulkDoneInFlightRef.current = true;
    setBusy("bulk:done");
    setError(null);
    const targetIdsByProject = new Map<string, Set<string>>();
    for (const { proj, row } of targets) {
      let ids = targetIdsByProject.get(proj.key);
      if (!ids) {
        ids = new Set();
        targetIdsByProject.set(proj.key, ids);
      }
      ids.add(row.id);
    }
    setSessionsByProject((prev) => {
      const next = { ...prev };
      for (const [projKey, ids] of targetIdsByProject) {
        const list = next[projKey];
        if (!list) continue;
        next[projKey] = list.map((item) => ids.has(item.id) ? { ...item, done: true } : item);
      }
      return next;
    });
    try {
      const results = await Promise.allSettled(
        targets.map(({ proj, row }) => setChatSessionDone(proj.key, row.id, true)),
      );
      const failed: Array<{ proj: RegisteredProject; row: ChatSessionSummary; reason: unknown }> = [];
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          failed.push({ ...targets[index]!, reason: result.reason });
        }
      });
      if (failed.length > 0) {
        const revertByProject = new Map<string, Map<string, boolean | undefined>>();
        for (const item of failed) {
          let map = revertByProject.get(item.proj.key);
          if (!map) {
            map = new Map();
            revertByProject.set(item.proj.key, map);
          }
          map.set(item.row.id, item.row.done);
        }
        setSessionsByProject((prev) => {
          const next = { ...prev };
          for (const [projKey, revertMap] of revertByProject) {
            const list = next[projKey];
            if (!list) continue;
            next[projKey] = list.map((item) =>
              revertMap.has(item.id) ? { ...item, done: revertMap.get(item.id) } : item,
            );
          }
          return next;
        });
        const firstReason = failed[0]!.reason;
        const detail = firstReason instanceof Error && firstReason.message ? firstReason.message : "";
        setError(
          failed.length === 1
            ? (detail || "Couldn’t mark the task done.")
            : detail
              ? `Couldn’t mark ${failed.length} of ${targets.length} merged tasks done: ${detail}`
              : `Couldn’t mark ${failed.length} of ${targets.length} merged tasks done.`,
        );
      }
      if (projects) void refreshAll(projects);
    } finally {
      bulkDoneInFlightRef.current = false;
      setBusy(null);
    }
  }

  async function toggleProjectPin(proj: RegisteredProject) {
    if (proj.protected) return;
    setError(null);
    const nextPinned = !proj.pinned;
    setProjects((prev) => prev
      ? sortRegisteredProjects(prev.map((item) => item.key === proj.key ? { ...item, pinned: nextPinned } : item))
      : prev);
    try {
      await getTransport().call("projects_set_pinned", { folder: proj.folder, pinned: nextPinned });
      notifyProjectsChanged();
    } catch (failure) {
      setProjects((prev) => prev
        ? sortRegisteredProjects(prev.map((item) => item.key === proj.key ? { ...item, pinned: Boolean(proj.pinned) } : item))
        : prev);
      setError(failure instanceof Error ? failure.message : `Couldn’t ${proj.pinned ? "unpin" : "pin"} ${proj.name}.`);
    }
  }

  async function moveProjectBy(proj: RegisteredProject, delta: -1 | 1) {
    if (!projects) return;
    const idx = projects.findIndex((p) => p.key === proj.key);
    if (!canMoveProjectBy(projects, idx, delta)) return;
    setError(null);
    const list = [...projects];
    const [moved] = list.splice(idx, 1);
    list.splice(idx + delta, 0, moved!);
    const ordered = list.map((item, index) => ({ ...item, order: index }));
    setProjects(ordered);
    try {
      await persistProjectOrder(ordered.map((p) => p.folder));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t reorder projects.");
      retry((n) => n + 1);
    }
  }

  async function reorderPinnedProject(sourceKey: string, targetKey: string, placement: DropPlacement) {
    if (!projects) return;
    const next = reorderPinnedProjects(projects, sourceKey, targetKey, placement);
    if (!next) return;
    setError(null);
    setProjects(next);
    try {
      await persistProjectOrder(next.map((p) => p.folder));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t reorder projects.");
      retry((n) => n + 1);
    }
  }

  async function removeProject(proj: RegisteredProject) {
    if (!await confirm({
      title: `Remove “${proj.name}” from Meridian?`,
      detail: "Its files on disk are not deleted.",
      path: proj.folder,
      confirmLabel: "Remove project",
      tone: "danger",
    })) return;
    setError(null);
    try {
      await getTransport().call("projects_delete", { folder: proj.folder, deleteFiles: false });
      notifyProjectsChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : `Couldn’t remove ${proj.name}.`);
    }
  }

  function openProjectTerminals(proj: RegisteredProject) {
    try {
      localStorage.setItem(ACTIVE_WORKSPACE_KEY, proj.folder);
      window.dispatchEvent(new Event(ACTIVE_WORKSPACE_EVENT));
    } catch { /* ignore */ }
    onOpenTerminals();
  }

  function copyProjectPath(proj: RegisteredProject) {
    void navigator.clipboard?.writeText(proj.folder).catch(() => {});
  }

  function copyTaskBranch(_proj: RegisteredProject, row: ChatSessionSummary) {
    if (row.branch) void navigator.clipboard?.writeText(row.branch).catch(() => {});
  }

  /** Preview from a task's sidebar menu: the start call the Preview button in the task's Pull Request section
   *  makes. The task is opened as well, because that section is where the preview's state and its link are shown. */
  async function previewTaskFromSidebar(proj: RegisteredProject, row: ChatSessionSummary) {
    setError(null);
    selectTask(proj.key, row.id, proj.folder);
    try {
      await startTaskPreview(proj.key, row.id);
    } catch (failure) {
      setError(previewFailureMessage(failure, "start"));
    } finally {
      notifyTaskPreviewChanged();
    }
  }

  const addProjectDialog = addProjectOpen ? (
    <AddProjectDialog
      open
      onClose={() => setAddProjectOpen(false)}
      onCreated={(warning) => {
        if (warning) setError(warning);
        else setError(null);
      }}
    />
  ) : null;

  const quickProject = quickProjectKey ? projects?.find((p) => p.key === quickProjectKey) ?? null : null;

  if (projects === null) {
    return (
      <div className="project-chat-empty">
        {projectsError ? (
          <div className="project-chat-notice" role="alert">
            <p>Couldn’t load projects.</p>
            <button type="button" className="project-chat-pill-btn" onClick={() => retry((n) => n + 1)}>Retry</button>
          </div>
        ) : <p className="project-chat-notice" role="status">Loading tasks…</p>}
      </div>
    );
  }

  if (!projects.length) {
    return (
      <div className="project-chat-empty">
        <p className="project-chat-notice" role="status">No projects registered yet.</p>
        <button type="button" className="project-chat-pill-btn" onClick={() => setAddProjectOpen(true)}>
          <IconPlus />
          <span>Project</span>
        </button>
        {addProjectDialog}
      </div>
    );
  }

  const detailsAvailable = draftProjectKey === null && Boolean(activeProject);
  // Details that is closed, or has nothing to describe, is not a screen to be on.
  // A phone keeps Details mounted behind the conversation: it is where the next step is read from, and one
  // tap away. Wider screens mount it only while it is open, as before.
  const detailsMounted = detailsAvailable && (detailsOpen || phone);
  const shownPhonePane: PhonePane = phonePane === "details" && !detailsMounted ? "chat" : phonePane;
  // On a phone the header's Details button goes to Details; elsewhere it shows and hides the panel.
  const pressDetailsButton = phone ? () => { showDetails(true); goToDetails(); } : toggleDetails;
  // The plan track's Allow and commit, or Send to task: the same press as in Details, beside what it is about.
  // With Details closed it opens Details there instead, so nothing is settled that is not on the screen.
  const settleCommitFromTrack = (step: "allow_commit" | "commit_refused") => { if (!runRecommendedRef.current?.(step)) showDetails(true); };
  // What already has its button on this screen: on the card while Details is beside the conversation, and on the
  // bar above the message box on a phone.
  const carriedStep = detailsMounted && detailsStep?.sessionKey === activeConversationKey && (!phone || nextStep?.kind === "action")
    ? detailsStep.card : null;

  return (
    <div ref={workspaceRef} className="project-chat-workspace" data-phone-pane={shownPhonePane} onContextMenu={sessionMenu.onContextMenu}>
      <ProjectSidebar
        quickDockRef={setQuickDock}
        projects={projects}
        sessionsByProject={sessionsByProject}
        activeProject={activeProject}
        activeSessionId={activeSessionId}
        isViewingProjectChat={isViewingProjectChat}
        activeProjectChatKey={activeProjectChatKey}
        draftProjectKey={draftProjectKey}
        busy={busy}
        startingDrafts={startingDrafts}
        error={error}
        sidebarWidth={sidebarWidth}
        chatAttention={chatAttention}
        taskReadMap={taskReadMap}
        onResizeWidth={setSidebarWidth}
        onSelectTask={(...task) => { selectTask(...task); openTaskPane(task[0], task[1]); }}
        onOpenNewTask={(...target) => { openNewTask(...target); setPhonePane("chat"); }}
        onOpenQuickTask={(projectKey) => openQuickTask({ kind: "row", projectKey })}
        onPrepareBaseFix={(trouble) => {
          // The brief is put in the composer and nothing is started: the person reads it and presses Go.
          prepareQuickTask(trouble.projectKey, baseFixBrief(trouble));
          openQuickTask({ kind: "row", projectKey: trouble.projectKey });
        }}
        onRenameTask={(proj, row) => void renameTask(proj, row)}
        onPreviewTask={(proj, row) => void previewTaskFromSidebar(proj, row)}
        onCopyTaskBranch={copyTaskBranch}
        onToggleTaskDone={(proj, row) => void toggleTaskDone(proj, row)}
        onMarkTasksDone={(items) => void markTasksDone(items)}
        onCloseTask={(proj, row) => void closeTask(proj, row)}
        onStartDraft={(proj, row) => void startDraftFromSidebar(proj, row)}
        onHoldDraft={(proj, row, hold) => void holdDraft(proj, row, hold)}
        onToggleProjectPin={(proj) => void toggleProjectPin(proj)}
        onMoveProjectBy={(proj, delta) => void moveProjectBy(proj, delta)}
        onReorderPinnedProject={(sourceKey, targetKey, placement) => void reorderPinnedProject(sourceKey, targetKey, placement)}
        onRemoveProject={(proj) => void removeProject(proj)}
        onOpenProjectTerminals={openProjectTerminals}
        onCopyProjectPath={copyProjectPath}
        onAddProject={() => setAddProjectOpen(true)}
      />
      {draftProjectKey !== null ? (
        <DraftTaskComposer
          projects={projects}
          projectKey={targetProjectKey}
          models={models}
          model={chosenModel}
          busy={busy === "create"}
          error={error}
          onChangeProject={openNewTask}
          effort={chosenEffort}
          onSelectModel={taskChoice.select}
          onCancel={() => { taskChoice.select(); drafts.delete(NEW_TASK_DRAFT_KEY); setDraftProjectKey(null); setError(null); }}
          onSubmit={(text, attachments) => void submitDraftTask(text, attachments)}
          onSaveDraft={(text, attachments) => void saveNewDraftTask(text, attachments)}
        />
      ) : activeProject && currentTask?.draft ? (
        <DraftTaskEditor
          key={`${activeProject.key}\u0000${currentTask.id}`}
          project={activeProject}
          task={currentTask}
          models={models}
          onUpdated={(updated) => handleDraftUpdated(activeProject, updated)}
          onStarted={(started, sentPrompt) => handleDraftStarted(activeProject, started, sentPrompt)}
          startRequest={async (fields) => {
            const result = await requestDraftStart(activeProject, currentTask, fields);
            return result?.started ?? null;
          }}
          startingElsewhere={startingDrafts.has(draftStartBusyKey(activeProject.key, currentTask.id))}
          onRegisterStartHandle={registerOpenDraftStartHandle}
          onDeleted={() => handleDraftDeleted(activeProject, currentTask.id)}
          headerActions={(
            <button
              type="button"
              className="project-chat-icon-btn"
              aria-pressed={detailsOpen}
              aria-label={detailsOpen ? "Hide task details" : "Show task details"}
              title={detailsOpen ? "Hide task details" : "Show task details & project status"}
              onClick={pressDetailsButton}
            >
              <IconPanelRight />
            </button>
          )}
        />
      ) : activeProject && (
        <Conversation
          key={`${activeProject.key}\u0000${activeSessionId}`}
          project={activeProject}
          session={activeSessionId}
          taskTitle={isViewingProjectChat ? undefined : currentTask?.title}
          task={isViewingProjectChat ? undefined : currentTask}
          branch={isViewingProjectChat ? null : currentTask?.branch ?? null}
          firstMessage={firstMessage?.key === `${activeProject.key}\u0000${activeSessionId}`
            ? { text: firstMessage.text, attachments: firstMessage.attachments }
            : undefined}
          onModels={onModels}
          pinned={Boolean(activeProject.pinned)}
          onTogglePin={activeProject.protected ? undefined : () => void toggleProjectPin(activeProject)}
          onActivity={onConversationActivity}
          onSubagents={onConversationSubagents}
          onTitle={onTitle}
          onPlanUpdated={(updated) => handleDraftUpdated(activeProject, updated)}
          onSettleCommit={phone ? undefined : settleCommitFromTrack}
          carriedStep={carriedStep}
          onListChanged={handleListChanged}
          onListStreamConnected={handleListStreamConnected}
          composerInsert={composerInsert?.key === activeConversationKey ? composerInsert : undefined}
          onComposerInsertConsumed={handleComposerInsertConsumed}
          sendMessageRef={sendMessageRef}
          onSessionContextMenu={sessionMenu.onContextMenu}
          composerNotice={nextStep ? (
            <PhoneNextStepBar
              step={nextStep}
              compact={keyboardOpen}
              onAct={actOnNextStep}
              onDetails={() => goToDetails(nextStep.kind === "action" ? nextStep.section : null)}
            />
          ) : undefined}
          headerTabs={isViewingProjectChat ? (
            <ProjectChatTabs
              tabs={projectChatTabs}
              activeId={activeSessionId}
              busy={busy !== null}
              tabAttention={(tabId) => getProjectChatTabAttention(chatAttention, activeProject.key, tabId, tabId === activeSessionId)}
              onSelect={(id) => selectTask(activeProject.key, id, activeProject.folder)}
              onAdd={() => void openNewProjectChatTab(activeProject)}
              onCloseTab={(tab) => void closeProjectChatTab(activeProject, tab)}
            />
          ) : undefined}
          headerActions={(
            <button
              type="button"
              className="project-chat-icon-btn"
              aria-pressed={detailsOpen}
              aria-label={detailsOpen ? "Hide task details" : "Show task details"}
              title={detailsOpen ? "Hide task details" : "Show task details & project status"}
              onClick={pressDetailsButton}
            >
              <IconPanelRight />
            </button>
          )}
        />
      )}
      {detailsMounted && activeProject && (
        <TaskDetailsDrawer
          project={activeProject}
          sessionId={activeSessionId}
          task={isViewingProjectChat || currentTask?.draft ? undefined : currentTask}
          models={models}
          follows={currentTask && activeSessions ? draftsAfter(currentTask.id, activeSessions) : undefined}
          subagents={liveSubagents.key === activeConversationKey ? liveSubagents.items : []}
          otherProjectTaskMerging={Boolean(activeSessions?.some((row) => row.id !== activeSessionId && row.merging))}
          taskActionBusy={busy !== null}
          signalKey={`${currentTask?.commits ?? 0}:${currentTask?.pr?.state ?? ""}:${currentTask?.pr?.conflicted ? 1 : 0}:${currentTask?.pr?.revertedAt ?? ""}:${currentTask?.running ? 1 : 0}:${currentTask?.merging ? 1 : 0}:${currentTask?.landed ? 1 : 0}`}
          sidebarWidth={sidebarWidth}
          phone={phone}
          arrival={phone ? detailsArrival : null}
          onNextStep={setDetailsStep}
          runRecommendedRef={runRecommendedRef}
          onPlanUpdated={(updated) => handleDraftUpdated(activeProject, updated)}
          onInsertComposerText={handleInsertComposerText}
          onReviewSummaryChange={handleTaskReviewSummaryChange}
          onRevertCompleted={handleRevertCompleted}
          onAutomationChanged={() => { if (projects) void refreshAll(projects); }}
          onMarkTaskDone={currentTask && !isViewingProjectChat && !currentTask.draft && !isTaskDone(currentTask)
            ? () => void toggleTaskDone(activeProject, currentTask)
            : undefined}
          onCloseTask={currentTask && !isViewingProjectChat && !currentTask.draft
            ? () => void closeTask(activeProject, currentTask)
            : undefined}
          onSendMessage={sendToOpenTask}
          onFocusChat={(target) => {
            // On a phone the conversation is another page: it is shown first, then the place in it.
            if (!phone) { focusChatTarget(target); return; }
            showDetails(false);
            setTimeout(() => focusChatTarget(target), 0);
          }}
          onClose={phone ? () => showDetails(false) : toggleDetails}
        />
      )}
      {quickProject && quickDock && (
        <QuickTaskPopover
          dock={quickDock}
          floating={quickFloating}
          submitted={quickSubmitted}
          onPopOut={() => setQuickFloating(true)}
          project={quickProject}
          projects={projects ?? [quickProject]}
          models={models}
          model={quickChoice.model}
          busy={quickBusy}
          error={quickError}
          onSelectProject={(projectKey) => {
            setQuickError(null);
            setQuickProjectKey(projectKey);
          }}
          effort={quickChoice.effort}
          onSelectModel={quickChoice.select}
          onGo={(text, files) => void submitQuickTask("go", text, files)}
          onSaveDraft={(text, files) => void submitQuickTask("draft", text, files)}
          onClose={closeQuickTask}
        />
      )}
      <PhonePaneBar
        pane={shownPhonePane}
        detailsAvailable={detailsAvailable}
        needsYou={needsYouCount}
        detailsStep={stepInDetails(nextStep)}
        onSelect={(pane) => {
          if (pane !== "details") return setPhonePane(pane);
          showDetails(true);
          // Arriving in Details lands on the section with the recommended button.
          goToDetails();
        }}
        onQuickTask={activeProjectKey && !quickShortcutBlocked ? () => openQuickTask({ kind: "shortcut" }) : undefined}
      />
      {/* Said when the pane changes by itself, so a screen reader user knows where they are. */}
      <div className="phone-visually-hidden" role="status" aria-live="polite" data-testid="phone-announcement">{phoneAnnouncement}</div>
      {confirmDialog}
      {addProjectDialog}
      {sessionMenu.element}
    </div>
  );
}

function SelectedProjectChat({ folder, onClose, wide, onToggleWide }: {
  folder: string; onClose: () => void; wide: boolean; onToggleWide: () => void;
}) {
  const [attempt, retry] = useState(0);
  const [project, setProject] = useState<RegisteredProject | "unavailable" | "error" | null>(null);
  useEffect(() => {
    const onProjectsChanged = () => retry((value) => value + 1);
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await requestBridge(meridianPath("/projects"), { signal: controller.signal });
        const rows: unknown = await result.json();
        if (!Array.isArray(rows)) throw new Error("Missing project registry");
        const matches = rows.filter((row) => typeof row?.folder === "string" && normPath(row.folder) === folder);
        const [row] = matches;
        const key = row?.key;
        if (controller.signal.aborted) return;
        const found = matches.length === 1 && rows.filter((candidate) => candidate?.key === key).length === 1 ? registeredProject(row) : null;
        setProject(found ?? "unavailable");
      } catch {
        if (!controller.signal.aborted) setProject("error");
      }
    })();
    return () => controller.abort();
  }, [folder, attempt]);

  const togglePin = useCallback(async () => {
    if (!project || typeof project === "string" || project.protected) return;
    const nextPinned = !project.pinned;
    setProject((prev) => prev && typeof prev !== "string" ? { ...prev, pinned: nextPinned } : prev);
    try {
      await getTransport().call("projects_set_pinned", { folder: project.folder, pinned: nextPinned });
      notifyProjectsChanged();
    } catch {
      setProject((prev) => prev && typeof prev !== "string" ? { ...prev, pinned: Boolean(project.pinned) } : prev);
    }
  }, [project]);

  if (project === null || project === "unavailable" || project === "error") {
    return (
      <>
        <Header title="Chat" onClose={onClose} />
        <div className="project-chat-empty">
          {project === null ? <p className="project-chat-notice" role="status">Looking up the selected project…</p> : (
            <div className="project-chat-notice" role="alert">
              <p>{project === "error" ? "Couldn’t load the project registry." : "Chat is unavailable for this project."}</p>
              <button type="button" className="project-chat-pill-btn" onClick={() => { setProject(null); retry((value) => value + 1); }}>Retry</button>
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <SessionWorkspace
      project={project}
      onClose={onClose}
      wide={wide}
      onToggleWide={onToggleWide}
      onTogglePin={project.protected ? undefined : () => void togglePin()}
    />
  );
}

function SessionWorkspace({ project, onClose, wide, onToggleWide, onTogglePin }: {
  project: { key: string; name: string; pinned?: boolean }; onClose: () => void; wide: boolean; onToggleWide: () => void;
  onTogglePin?: (() => void) | undefined;
}) {
  const storageKey = SESSION_KEY_PREFIX + project.key;
  const [selected, setSelected] = useState(() => localStorage.getItem(storageKey) || MAIN_SESSION);
  const [sessions, setSessions] = useState<ChatSessionSummary[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [models, setModels] = useState<ProjectChatModel[]>([]);
  const [currentModel, setCurrentModel] = useState("");
  const [currentEffort, setCurrentEffort] = useState<string>();
  const [listOpen, setListOpen] = useState(() => localStorage.getItem(SESSIONS_OPEN_KEY) !== "0");
  const [chatAttention, setChatAttention] = useState<ProjectChatAttentionMap>(() => new Map());
  const showList = wide || listOpen;

  // Only the newest request may set the list: an older answer could predate a task just created here
  // and bounce the selection back to the project chat.
  const listRequest = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal, options?: { timeoutMs?: number }) => {
    const mine = ++listRequest.current;
    try {
      const rows = await listChatSessions(project.key, signal, options);
      if (!signal?.aborted && mine === listRequest.current) {
        setSessions(rows);
        setListFailed(false);
      }
    } catch {
      // The list keeps its last rows; with none yet, it says so instead of loading forever.
      if (!signal?.aborted && mine === listRequest.current) setListFailed(true);
    }
  }, [project.key]);

  useEffect(() => {
    return startListPoll({ read: (signal) => refresh(signal, { timeoutMs: PERIODIC_READ_TIMEOUT_MS }) });
  }, [refresh]);

  const select = useCallback((id: string) => {
    setSelected(id);
    setChatAttention((prev) => markProjectChatTabRead(prev, projectChatTabKey(project.key, id)));
    localStorage.setItem(storageKey, id);
  }, [project.key, storageKey]);

  // A task closed elsewhere (or a stale saved choice) falls back to the project chat.
  useEffect(() => {
    if (sessions && !sessions.some(({ id }) => id === selected)) select(MAIN_SESSION);
  }, [sessions, selected, select]);

  const current = sessions?.find(({ id }) => id === selected);
  const isViewingProjectChat = selected === MAIN_SESSION || Boolean(current && isProjectChatSession(current));
  const activeProjectChatKey = isViewingProjectChat ? projectChatTabKey(project.key, selected) : null;
  useEffect(() => {
    if (!sessions) return;
    setChatAttention((prev) => reconcileProjectChatAttention(prev, { [project.key]: sessions }, activeProjectChatKey));
  }, [sessions, project.key, activeProjectChatKey]);
  const [tabBusy, setTabBusy] = useState(false);
  const { confirm: confirmTab, dialog: tabConfirmDialog } = useConfirmDialog();
  const activeActivityRef = useRef<{ sessionId: string; messageCount: number; running: boolean }>({
    sessionId: "", messageCount: 0, running: false,
  });
  const onConversationActivity = useCallback((
    sessionId: string,
    messageCount: number,
    running: boolean,
    live?: { connected: boolean; lastAssistantMessageId: string | null; needsAttention: boolean },
  ) => {
    activeActivityRef.current = { sessionId, messageCount, running };
    if (live?.connected && activeProjectChatKey && sessionId === selected) {
      setChatAttention((prev) => syncActiveProjectChatActivity(prev, activeProjectChatKey, {
        running,
        messageCount,
        lastAssistantMessageId: live.lastAssistantMessageId,
        needsAttention: live.needsAttention,
      }));
    }
  }, [activeProjectChatKey, selected]);
  const projectChatTabs = useMemo<ChatSessionSummary[]>(() => {
    if (!isViewingProjectChat) return [];
    const list = (sessions ?? []).filter(isProjectChatSession);
    if (list.length > 0) return list;
    return [{
      id: MAIN_SESSION, title: "Project chat", model: currentModel, provider: "", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    }];
  }, [isViewingProjectChat, sessions, currentModel]);
  const onModels = useCallback((list: ProjectChatModel[], model: string, effort?: string) => {
    setCurrentEffort(effort);
    setModels(list);
    setCurrentModel(model);
  }, []);

  const taskDefaults = composerDefaults(sessions?.[0], "task", models, currentModel, currentEffort);

  async function openNewProjectChatTab() {
    if (tabBusy) return;
    setTabBusy(true);
    try {
      const initial = composerDefaults(sessions?.[0], "chat", models, currentModel, currentEffort);
      const created = await createChatSession(project.key, nextProjectChatTitle(projectChatTabs), initial.model, { projectChat: true, effort: initial.effort });
      listRequest.current++;
      setSessions((rows) => {
        if (!rows || rows.some(({ id }) => id === created.id)) return rows;
        const insertAt = rows.reduce((idx, row, i) => isProjectChatSession(row) ? i + 1 : idx, 1);
        return [...rows.slice(0, insertAt), created, ...rows.slice(insertAt)];
      });
      select(created.id);
      void refresh();
    } catch {
      // ignore; user can retry
    } finally {
      setTabBusy(false);
    }
  }

  async function closeProjectChatTab(tab: ChatSessionSummary) {
    if (tabBusy || tab.id === MAIN_SESSION) return;
    const live = activeActivityRef.current.sessionId === tab.id ? activeActivityRef.current : null;
    const hasMessages = (live ? live.messageCount > 0 : false) || (tab.messageCount ?? 0) > 0;
    const isRunning = (live ? live.running : false) || tab.running;
    if (hasMessages || isRunning) {
      const ok = await confirmTab({
        title: `Close “${tab.title}”?`,
        detail: isRunning
          ? "This chat is still running. Closing it stops the reply and deletes its conversation."
          : "Its conversation will be deleted.",
        confirmLabel: "Close tab",
        tone: "danger",
      });
      if (!ok) return;
    }
    setTabBusy(true);
    try {
      await closeChatSession(project.key, tab.id);
      listRequest.current++;
      setSessions((rows) => rows ? rows.filter((r) => r.id !== tab.id) : rows);
      if (selected === tab.id) select(MAIN_SESSION);
      void refresh();
    } catch {
      // ignore; user can retry
    } finally {
      setTabBusy(false);
    }
  }

  const onTitle = useCallback((nextTitle: string) => {
    if (selected === MAIN_SESSION) return;
    setSessions((rows) => {
      if (!rows) return rows;
      let changed = false;
      const nextRows = rows.map((row) => {
        if (row.id !== selected || row.title === nextTitle) return row;
        changed = true;
        return { ...row, title: nextTitle };
      });
      return changed ? nextRows : rows;
    });
  }, [selected]);

  return (
    <div className="project-chat-workspace">
      {showList && (
        <SessionList
          project={project}
          sessions={sessions}
          selected={isViewingProjectChat ? MAIN_SESSION : selected}
          projectChatAttention={summarizeProjectChatAttention(chatAttention, project.key, sessions ?? [], activeProjectChatKey)}
          models={models}
          defaultModel={taskDefaults.model}
          defaultEffort={taskDefaults.effort}
          onSelect={select}
          listFailed={listFailed}
          onCreated={(row) => {
            // Drop any answer still in flight, then add the task before selecting it, so the
            // stale-selection check cannot bounce back.
            listRequest.current++;
            setSessions((rows) => rows && !rows.some(({ id }) => id === row.id) ? [rows[0]!, row, ...rows.slice(1)] : rows);
            select(row.id);
            void refresh();
          }}
          onChanged={() => void refresh()}
        />
      )}
      {current?.draft ? (
        <DraftTaskEditor
          key={current.id}
          project={project}
          task={current}
          models={models}
          onClose={onClose}
          onUpdated={(updated) => {
            setSessions((rows) => rows ? withAnsweredRow(rows, updated) : rows);
          }}
          onStarted={(started) => {
            setSessions((rows) => rows ? withAnsweredRow(rows, started) : rows);
            void refresh();
          }}
          onDeleted={() => {
            setSessions((rows) => rows ? rows.filter((row) => row.id !== current.id) : rows);
            select(MAIN_SESSION);
            void refresh();
          }}
        />
      ) : (
        <Conversation
          key={selected}
          project={project}
          session={selected}
          taskTitle={isViewingProjectChat ? undefined : current?.title}
          task={isViewingProjectChat ? undefined : current}
          branch={isViewingProjectChat ? null : current?.branch ?? null}
          onClose={onClose}
          onModels={onModels}
          pinned={Boolean(project.pinned)}
          onTogglePin={onTogglePin}
          onActivity={onConversationActivity}
          onTitle={onTitle}
          headerTabs={isViewingProjectChat ? (
            <ProjectChatTabs
              tabs={projectChatTabs}
              activeId={selected}
              busy={tabBusy}
              tabAttention={(tabId) => getProjectChatTabAttention(chatAttention, project.key, tabId, tabId === selected)}
              onSelect={select}
              onAdd={() => void openNewProjectChatTab()}
              onCloseTab={(tab) => void closeProjectChatTab(tab)}
            />
          ) : undefined}
          headerActions={(
            <>
              {!wide && (
                <button
                  type="button"
                  className="project-chat-icon-btn"
                  aria-pressed={listOpen}
                  aria-label={listOpen ? "Hide tasks" : "Show tasks"}
                  title={listOpen ? "Hide tasks" : "Show tasks"}
                  onClick={() => setListOpen((open) => {
                    localStorage.setItem(SESSIONS_OPEN_KEY, open ? "0" : "1");
                    return !open;
                  })}
                >
                  <IconList />
                </button>
              )}
              <button
                type="button"
                className="project-chat-icon-btn"
                aria-pressed={wide}
                aria-label={wide ? "Dock chat beside the tiles" : "Expand chat"}
                title={wide ? "Dock chat beside the tiles" : "Expand chat"}
                onClick={onToggleWide}
              >
                {wide ? <IconCollapse /> : <IconExpand />}
              </button>
            </>
          )}
        />
      )}
      {tabConfirmDialog}
    </div>
  );
}

const NEAR_BOTTOM_PX = 48;
const SCROLL_UP_EPSILON_PX = 1;
const USER_SCROLL_INTENT_MS = 400;
const CONTENT_CLICK_SUPPRESS_MS = 300;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isDisclosureTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    closest?: (selector: string) => Element | null;
    getAttribute?: (name: string) => string | null;
    attributes?: Map<string, string>;
  };
  if (typeof el.closest === "function") return el.closest("[aria-expanded]") !== null;
  if (typeof el.getAttribute === "function") return el.getAttribute("aria-expanded") !== null;
  return Boolean(el.attributes?.has("aria-expanded"));
}

function isScrollbarPointerDown(area: HTMLDivElement, event: PointerEvent<HTMLDivElement>): boolean {
  if (event.target !== area) return false;
  if (typeof area.getBoundingClientRect !== "function") return true;
  const rect = area.getBoundingClientRect();
  if (rect.width - area.clientWidth <= 0) return false;
  return event.clientX >= rect.left + area.clientWidth || event.clientX < rect.left;
}

function Conversation({ project, session: sessionId = MAIN_SESSION, taskTitle, task, branch = null, firstMessage, onClose, onModels, pinned, onTogglePin, onActivity, onSubagents, onTitle, onPlanUpdated, onSettleCommit, carriedStep, onListChanged, onListStreamConnected, composerInsert, onComposerInsertConsumed, sendMessageRef, onSessionContextMenu, composerNotice, headerTabs, headerActions }: {
  project: { key: string; name: string };
  session?: string;
  taskTitle?: string | undefined;
  /** The task's row from the list, which says where its work stands; none for the project chat. */
  task?: ChatSessionSummary | undefined;
  branch?: string | null;
  /** The message this task was just started with, shown while its chat loads. */
  firstMessage?: { text: string; attachments?: ProjectChatAttachment[] } | undefined;
  onClose?: (() => void) | undefined;
  onModels?: (models: ProjectChatModel[], model: string, effort?: string) => void;
  pinned?: boolean;
  onTogglePin?: (() => void) | undefined;
  onActivity?: (
    sessionId: string,
    messageCount: number,
    running: boolean,
    live?: { connected: boolean; lastAssistantMessageId: string | null; needsAttention: boolean },
  ) => void;
  onSubagents?: (sessionId: string, subagents: LiveSubagent[]) => void;
  onTitle?: (title: string) => void;
  onPlanUpdated?: (session: ChatSessionSummary) => void;
  /** The plan track's button for a step that waits for the person's OK to commit. */
  onSettleCommit?: ((step: "allow_commit" | "commit_refused") => void) | undefined;
  /** The step that has its button elsewhere on this screen: the plan does not draw it again. */
  carriedStep?: DetailsStepFacts["card"];
  onListChanged?: ((projectKey?: string) => void) | undefined;
  onListStreamConnected?: ((connected: boolean) => void) | undefined;
  composerInsert?: { text: string; seq: number; reviewId?: string } | undefined;
  onComposerInsertConsumed?: ((seq: number) => void) | undefined;
  /** Filled with this conversation's send while it is open (`sendMessage` below). */
  sendMessageRef?: MutableRefObject<SendMessage | null> | undefined;
  /** Answers a right-click in this conversation; it is given the lookup for this conversation's messages. */
  onSessionContextMenu?: SessionContextMenuHandler | undefined;
  /** Drawn directly above the message box: on a phone, the task's next step. */
  composerNotice?: ReactNode;
  headerTabs?: ReactNode;
  headerActions?: ReactNode;
}) {
  const onListChangedRef = useRef(onListChanged);
  onListChangedRef.current = onListChanged;
  const [session] = useState(() => new ChatSession(
    project.key,
    () => true,
    sessionId,
    undefined,
    onListChanged ? (projectKey) => onListChangedRef.current?.(projectKey) : undefined,
  ));
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const draftKey = `${project.key}\u0000${sessionId}`;
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const pickedStep = useSelectedPlanStep(project.key, sessionId);
  /** The plan step whose inspector is shown in place of the transcript; null shows the plan's transcript. */
  const selectedStep = pickedStep !== null && task?.plan && pickedStep < task.plan.steps.length ? pickedStep : null;
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, prefersReducedMotion);
  const [draft, setDraftState] = useState(() => drafts.get(`${project.key}\u0000${sessionId}`) ?? "");
  const setDraft = useCallback((next: string | ((value: string) => string)) => {
    if (typeof next === "string") {
      if (next) drafts.set(draftKey, next);
      else drafts.delete(draftKey);
    }
    setDraftState((value) => {
      const text = typeof next === "function" ? next(value) : next;
      if (text) drafts.set(draftKey, text);
      else drafts.delete(draftKey);
      return text;
    });
  }, [draftKey]);
  const [files, setFilesState] = useState<File[]>(() => draftFiles.get(`${project.key}\u0000${sessionId}`) ?? []);
  const setFiles = useCallback((next: File[] | ((value: File[]) => File[])) => {
    if (Array.isArray(next)) {
      if (next.length) draftFiles.set(draftKey, next);
      else draftFiles.delete(draftKey);
    }
    setFilesState((value) => {
      const list = typeof next === "function" ? next(value) : next;
      if (list.length) draftFiles.set(draftKey, list);
      else draftFiles.delete(draftKey);
      return list;
    });
  }, [draftKey]);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<ShownImage | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const previews = useImagePreviews(files);

  const fileInput = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const lastScrollTop = useRef(0);
  const lastScrollHeight = useRef(0);
  const lastClientHeight = useRef(0);
  const userScrollIntentUntil = useRef(0);
  const suppressContentSnapUntil = useRef(0);
  const pointerScrolling = useRef(false);
  const touchStartY = useRef<number | null>(null);
  const scrollFrame = useRef<number | null>(null);
  const focusFrame = useRef<number | null>(null);
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(false);
  const lastComposerInsertSeq = useRef(0);

  const clearReconcileTimer = useCallback(() => {
    if (reconcileTimer.current !== null) {
      clearTimeout(reconcileTimer.current);
      reconcileTimer.current = null;
    }
  }, []);

  const recordScrollMetrics = useCallback((area: HTMLDivElement) => {
    lastScrollTop.current = area.scrollTop;
    lastScrollHeight.current = area.scrollHeight;
    lastClientHeight.current = area.clientHeight;
  }, []);

  const hasActiveUserScrollIntent = useCallback(
    () => pointerScrolling.current || Date.now() <= userScrollIntentUntil.current,
    [],
  );

  const applyScrollToBottomRef = useRef<() => void>(() => {});

  const scheduleReconcile = useCallback((untilMs: number) => {
    clearReconcileTimer();
    const delay = Math.max(0, untilMs - Date.now()) + 1;
    reconcileTimer.current = setTimeout(() => {
      reconcileTimer.current = null;
      const area = transcript.current;
      if (!area) return;
      if (pinnedToBottom.current) {
        applyScrollToBottomRef.current();
      } else {
        const distanceFromBottom = area.scrollHeight - area.scrollTop - area.clientHeight;
        if (distanceFromBottom <= SCROLL_UP_EPSILON_PX) {
          pinnedToBottom.current = true;
          userScrollIntentUntil.current = 0;
          pointerScrolling.current = false;
          suppressContentSnapUntil.current = 0;
          setAtBottom(true);
          recordScrollMetrics(area);
        } else if (distanceFromBottom >= NEAR_BOTTOM_PX) {
          setAtBottom(false);
        }
      }
    }, delay);
  }, [clearReconcileTimer, recordScrollMetrics]);

  const applyScrollToBottom = useCallback(() => {
    const area = transcript.current;
    if (!area || !pinnedToBottom.current) return;
    const now = Date.now();
    const intentActive = pointerScrolling.current || now <= userScrollIntentUntil.current;
    const suppressActive = now <= suppressContentSnapUntil.current;
    if (intentActive || suppressActive) {
      if (!pointerScrolling.current) {
        const deadline = Math.max(
          now <= userScrollIntentUntil.current ? userScrollIntentUntil.current : 0,
          suppressActive ? suppressContentSnapUntil.current : 0,
        );
        if (deadline > 0) scheduleReconcile(deadline);
      }
      return;
    }
    clearReconcileTimer();
    area.scrollTop = area.scrollHeight;
    recordScrollMetrics(area);
  }, [clearReconcileTimer, recordScrollMetrics, scheduleReconcile]);

  applyScrollToBottomRef.current = applyScrollToBottom;

  const scrollToTail = useCallback(() => {
    if (!pinnedToBottom.current || scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      applyScrollToBottom();
    });
  }, [applyScrollToBottom]);

  const snapToBottom = useCallback(() => {
    pinnedToBottom.current = true;
    userScrollIntentUntil.current = 0;
    pointerScrolling.current = false;
    suppressContentSnapUntil.current = 0;
    clearReconcileTimer();
    setAtBottom(true);
    if (scrollFrame.current !== null) {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    }
    applyScrollToBottom();
  }, [applyScrollToBottom, clearReconcileTimer]);

  const markUserScrollIntent = useCallback(() => {
    const area = transcript.current;
    if (!area || !pinnedToBottom.current) return;
    if (area.scrollHeight <= area.clientHeight || area.scrollTop <= 0) return;
    userScrollIntentUntil.current = Date.now() + USER_SCROLL_INTENT_MS;
    if (scrollFrame.current !== null) {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    }
  }, []);

  const handleTranscriptScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const area = event.currentTarget;
    const distanceFromBottom = area.scrollHeight - area.scrollTop - area.clientHeight;
    const nearBottom = distanceFromBottom < NEAR_BOTTOM_PX;
    const scrolledUp = area.scrollTop < lastScrollTop.current - SCROLL_UP_EPSILON_PX;
    const scrolledDown = area.scrollTop > lastScrollTop.current + SCROLL_UP_EPSILON_PX;
    const layoutChanged =
      area.scrollHeight !== lastScrollHeight.current ||
      area.clientHeight !== lastClientHeight.current;
    recordScrollMetrics(area);

    if (pinnedToBottom.current) {
      const hasUserIntent = hasActiveUserScrollIntent();
      // Only re-snap when layout dimensions changed (e.g. a same-frame shrink-then-grow clamp or
      // streaming growth) with no user scroll intent. Pure upward scrolls with unchanged layout
      // (focus traversal, scrollIntoView, find-in-page, drag-select, keys) unlock normally.
      if (layoutChanged && !hasUserIntent) {
        if (!nearBottom) {
          applyScrollToBottom();
        }
        return;
      }
      if (scrolledUp && !nearBottom) {
        pinnedToBottom.current = false;
        userScrollIntentUntil.current = 0;
        if (scrollFrame.current !== null) {
          cancelAnimationFrame(scrollFrame.current);
          scrollFrame.current = null;
        }
        setAtBottom(false);
      }
      return;
    }

    if (nearBottom && (scrolledDown || distanceFromBottom <= SCROLL_UP_EPSILON_PX)) {
      pinnedToBottom.current = true;
      userScrollIntentUntil.current = 0;
      pointerScrolling.current = false;
      setAtBottom(true);
    } else if (!nearBottom) {
      setAtBottom(false);
    }
  }, [applyScrollToBottom, hasActiveUserScrollIntent, recordScrollMetrics]);

  const handleTranscriptWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey) return;
    if (event.deltaY < 0) markUserScrollIntent();
  }, [markUserScrollIntent]);

  const handleTranscriptKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;
    const isScrollUpKey =
      event.key === "Home" ||
      (!event.ctrlKey && (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        (event.key === " " && event.shiftKey)
      ));
    if (isScrollUpKey) {
      markUserScrollIntent();
    }
  }, [markUserScrollIntent]);

  const handleTranscriptPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const area = event.currentTarget;
    const isScrollbarClick = isScrollbarPointerDown(area, event);
    const isMiddleClick = event.button === 1;
    if (!isScrollbarClick && !isMiddleClick) return;
    if (area.scrollHeight <= area.clientHeight || area.scrollTop <= 0) return;
    pointerScrolling.current = true;
    markUserScrollIntent();
  }, [markUserScrollIntent]);

  const handleTranscriptContentClickCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!isDisclosureTarget(event.target)) return;
    suppressContentSnapUntil.current = Date.now() + CONTENT_CLICK_SUPPRESS_MS;
  }, []);

  const handleTranscriptTouchStart = useCallback((event: TouchEvent<HTMLDivElement>) => {
    touchStartY.current = event.touches[0]?.clientY ?? null;
  }, []);

  const handleTranscriptTouchMove = useCallback((event: TouchEvent<HTMLDivElement>) => {
    const startY = touchStartY.current;
    const currentY = event.touches[0]?.clientY;
    if (startY !== null && typeof currentY === "number" && currentY > startY + 4) {
      markUserScrollIntent();
    }
  }, [markUserScrollIntent]);

  useEffect(() => {
    const clearPointer = () => {
      if (!pointerScrolling.current) return;
      pointerScrolling.current = false;
      if (pinnedToBottom.current) applyScrollToBottomRef.current();
    };
    window.addEventListener("pointerup", clearPointer);
    window.addEventListener("pointercancel", clearPointer);
    window.addEventListener("blur", clearPointer);
    return () => {
      window.removeEventListener("pointerup", clearPointer);
      window.removeEventListener("pointercancel", clearPointer);
      window.removeEventListener("blur", clearPointer);
    };
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    session.connect();
    return () => {
      mounted.current = false;
      session.close();
      clearReconcileTimer();
      if (scrollFrame.current !== null) {
        cancelAnimationFrame(scrollFrame.current);
        scrollFrame.current = null;
      }
      if (focusFrame.current !== null) {
        cancelAnimationFrame(focusFrame.current);
        focusFrame.current = null;
      }
    };
  }, [clearReconcileTimer, session]);

  useLayoutEffect(() => {
    const area = transcript.current;
    const content = transcriptContent.current;
    if (!area || !content || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      const distanceFromBottom = area.scrollHeight - area.scrollTop - area.clientHeight;
      if (pinnedToBottom.current) {
        if (Date.now() <= suppressContentSnapUntil.current) {
          if (distanceFromBottom >= NEAR_BOTTOM_PX) {
            pinnedToBottom.current = false;
            setAtBottom(false);
          }
          recordScrollMetrics(area);
          return;
        }
        applyScrollToBottom();
      } else if (distanceFromBottom <= SCROLL_UP_EPSILON_PX) {
        pinnedToBottom.current = true;
        userScrollIntentUntil.current = 0;
        pointerScrolling.current = false;
        suppressContentSnapUntil.current = 0;
        setAtBottom(true);
        recordScrollMetrics(area);
      } else if (distanceFromBottom >= NEAR_BOTTOM_PX) {
        setAtBottom(false);
      }
    });
    observer.observe(content);
    observer.observe(area);
    return () => observer.disconnect();
  }, [applyScrollToBottom, recordScrollMetrics]);

  // Ask reviewer is submitted from the rail. Reveal the new exchange as for a composer send,
  // then respect scrolling away while the answer is pending.
  const tail = state.messages.at(-1);
  const pendingAnswer = tail?.role === "notice" && tail.status === "reviewer-pending" ? tail.id : null;
  useLayoutEffect(() => {
    if (pendingAnswer) snapToBottom();
  }, [pendingAnswer, snapToBottom]);

  useLayoutEffect(() => {
    scrollToTail();
  }, [scrollToTail, state.messages, state.turnId]);

  const connected = state.connection === "connected";
  const { permission, turnId } = state;
  // A merged task is finished (even if its local copy still exists on disk with ignored files):
  // its conversation is there to read, and nothing new can be asked of it.
  const readOnly = isTaskMerged(task);
  const canSend = connected && !state.pending && !state.interrupting && !reading && !readOnly;
  const idle = canSend && turnId === null && !permission;
  const isMerging = Boolean(task?.merging);
  const mergingLabel = task?.merging ? taskStatus(task).label : "Merging…";
  const commitWaits = isCommitHold(task?.commitFailure);
  // The conversation knows of a turn before the list does.
  const liveTask = task ? { ...task, running: task.running || turnId !== null } : null;
  const fixingCommit = liveTask ? commitBeingFixed(liveTask) : false;
  const items = useMemo(() => groupTranscript(withoutSettledCommitWaits(state.messages, commitWaits)), [state.messages, commitWaits]);
  const resumableNoticeId = idle && !isMerging && tail && isInterruptedNotice(tail)
    ? tail.id
    : null;
  const resumeInterrupted = useCallback(() => {
    if (!idle || isMerging) return;
    snapToBottom();
    void session.act({ route: "send", body: { text: RESUME_INTERRUPTED_PROMPT, attachments: [] } });
  }, [idle, isMerging, session, snapToBottom]);
  /**
   * Sends one message for a button elsewhere on the task's screen, as if it had been typed and sent here: the
   * same request, the same place in the conversation. What is in the message box is neither sent nor changed.
   * It starts a turn or does nothing, so unlike the message box it never adds to a reply that is under way.
   * Resolves to `null` once the Bridge has the message, or to why it was not sent.
   */
  const sendMessage: SendMessage = async (text) => {
    // Read now and not as last drawn: a second press can come before the first is on the screen.
    const now = session.getState();
    if (readOnly) return "This task is merged, so nothing more can be sent to it.";
    if (isMerging) return "Meridian is merging this task. Nothing was sent.";
    if (now.connection !== "connected") return CONVERSATION_NOT_READY;
    if (now.turnId !== null || now.permission) return "The task is already working. Nothing was sent.";
    if (now.pending || now.interrupting || reading) return "Something else is being sent to the task. Try again in a moment.";
    snapToBottom();
    if (await session.act({ route: "send", body: { text, attachments: [] } })) return null;
    return session.getState().error ?? "Couldn’t send the message. Try again.";
  };
  useEffect(() => {
    if (!sendMessageRef) return;
    sendMessageRef.current = sendMessage;
    return () => { sendMessageRef.current = null; };
  });
  const activeProvider = providerName(state.model);
  const lastAssistantMessageId = useMemo(() => {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (state.messages[i]!.role === "assistant") return state.messages[i]!.id;
    }
    return null;
  }, [state.messages]);
  // Every chunk of a reply is a new list of messages, and the list goes up to the page, which draws the sidebar
  // and rails again when it changes: hand up the same list for as long as it says the same thing.
  const heldSubagents = useRef<LiveSubagent[]>([]);
  const liveSubagents = useMemo(() => {
    const next = extractSubagents(state.messages, turnId !== null);
    if (!sameSubagents(heldSubagents.current, next)) heldSubagents.current = next;
    return heldSubagents.current;
  }, [state.messages, turnId]);
  useEffect(() => {
    if (state.models.length) onModels?.(state.models, state.model, state.effort);
  }, [onModels, state.models, state.model, state.effort]);
  useEffect(() => {
    if (!onListStreamConnected) return;
    onListStreamConnected(connected);
    return () => onListStreamConnected(false);
  }, [connected, onListStreamConnected]);
  useEffect(() => {
    onActivity?.(sessionId, state.messages.length, turnId !== null, {
      connected,
      lastAssistantMessageId,
      needsAttention: Boolean(permission),
    });
  }, [onActivity, sessionId, state.messages.length, turnId, connected, lastAssistantMessageId, permission]);
  useEffect(() => {
    onSubagents?.(sessionId, liveSubagents);
  }, [onSubagents, sessionId, liveSubagents]);

  useEffect(() => {
    if (state.title) onTitle?.(state.title);
  }, [onTitle, state.title]);

  useEffect(() => {
    if (!composerInsert || composerInsert.seq === lastComposerInsertSeq.current) return;
    lastComposerInsertSeq.current = composerInsert.seq;
    onComposerInsertConsumed?.(composerInsert.seq);
    if (readOnly) return;
    const isReviewSendBack = Boolean(composerInsert.reviewId) || composerInsert.text.trimStart().startsWith(REVIEW_SEND_BACK_PREFIX);
    const prevInserted = isReviewSendBack ? (lastReviewInsertByDraft.get(draftKey)?.text ?? null) : null;
    setDraft((prev) => mergeComposerInsert(prev, composerInsert.text, isReviewSendBack, prevInserted));
    if (isReviewSendBack) {
      lastReviewInsertByDraft.set(draftKey, composerInsert);
    }
    const focusComposer = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus?.();
      if (typeof el.setSelectionRange === "function") {
        const end = el.value.length;
        el.setSelectionRange(end, end);
      }
    };
    focusComposer();
    if (typeof requestAnimationFrame === "function") {
      if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
      focusFrame.current = requestAnimationFrame(() => {
        focusFrame.current = null;
        focusComposer();
      });
    }
  }, [composerInsert, draftKey, onComposerInsertConsumed, readOnly, setDraft]);

  useEffect(() => {
    if (!draft.trim()) {
      lastReviewInsertByDraft.delete(draftKey);
    }
  }, [draft, draftKey]);

  function addFiles(incoming: File[]) {
    if (readOnly || !incoming.length) return;
    const all = [...files, ...incoming];
    const issue = attachmentError(all);
    if (issue) {
      setFileError(issue);
      return;
    }
    setFiles(all);
    setFileError(null);
  }

  const { dragging, dragHandlers } = useFileDrop(addFiles);

  async function send() {
    if (!canSend || (!draft.trim() && !files.length)) return;
    if (turnId !== null && (files.length || !draft.trim())) {
      setFileError("Attachments can be sent once this turn ends. Remove them to steer with text now.");
      return;
    }
    const text = draft;
    const insert = lastReviewInsertByDraft.get(draftKey);
    const reviewId = insert?.reviewId && sessionId !== MAIN_SESSION &&
      sentReviewHeader(text) === sentReviewHeader(insert.text) ? insert.reviewId : undefined;
    if (reviewId && turnId !== null) {
      setFileError("Wait for the task to finish before sending review findings.");
      return;
    }
    snapToBottom();
    setReading(true);
    setFileError(null);
    const selectedFiles = files;
    let attachments: ProjectChatAttachment[];
    try {
      attachments = await readAttachments(selectedFiles);
    } catch {
      if (mounted.current) {
        setReading(false);
        setFileError("Couldn’t read an attachment. Remove it or try again.");
      }
      return;
    }
    if (!mounted.current) return;
    snapToBottom();
    drafts.delete(draftKey);
    draftFiles.delete(draftKey);
    lastReviewInsertByDraft.delete(draftKey);
    setDraft("");
    setFiles([]);
    setReading(false);
    if (!(await session.act({ route: "send", body: { text, attachments, ...(reviewId ? { reviewId } : {}) } }))) {
      // A rejected send restores its draft — even if the user switched tasks while the POST was in flight.
      if (insert && !drafts.get(draftKey)) lastReviewInsertByDraft.set(draftKey, insert);
      if (mounted.current) {
        setDraft((current) => current || text);
        setFiles((current) => current.length ? current : selectedFiles);
      } else {
        if (!drafts.get(draftKey) && text) drafts.set(draftKey, text);
        if (!draftFiles.get(draftKey)?.length && selectedFiles.length) draftFiles.set(draftKey, selectedFiles);
      }
    }
  }

  const hasDraft = Boolean(draft.trim() || files.length);
  const earlierTexts = useRef(new Map<string, string>());
  const noteEarlierMessages = useCallback((loaded: ReadonlyArray<{ id: string; text: string }>) => {
    for (const message of loaded) earlierTexts.current.set(message.id, message.text);
  }, []);

  // Clear chat is Project Chat's: a task keeps one conversation, because its reviews read it.
  const canClearChat = !readOnly && (sessionId === MAIN_SESSION || Boolean(headerTabs));
  /** Said wherever Clear chat is shown but cannot be pressed because a reply is under way. */
  const clearWhen = turnId !== null || permission ? CLEAR_AFTER_REPLY : undefined;
  /** Every way to clear the chat comes here: the header button, the right-click item, the context ring's
   *  detail and the line shown when the chat is nearly full. An empty conversation has nothing to keep,
   *  so it is not asked about. */
  async function clearChat() {
    if (!idle) return;
    if (state.messages.length > 0 && !(await confirm({
      title: `Clear the chat in ${project.name}?`,
      detail: [
        "The conversation is kept. It stays at the top of this chat, folded, for you to open and read.",
        "The assistant starts fresh: it does not remember this chat, and it reads the project's guide and work list again.",
        "Your tasks and the project's files are not touched.",
      ].join("\n\n"),
      confirmLabel: "Clear chat",
    }))) return;
    snapToBottom();
    void session.act({ route: "new" });
  }

  // What Copy message copies: the message's text, as its own Copy button does. A message still streaming has
  // no Copy button yet and gets no item either.
  // A message of an earlier session that has been opened is copied the same way; those are read on demand
  // and held by their own view, so their text is noted here as each session loads.
  const messageTextForMenu = (id: string) =>
    state.streaming?.id === id ? null
      : state.messages.find((message) => message.id === id)?.text ?? earlierTexts.current.get(id) ?? null;

  return (
    <div
      className="project-chat-shell"
      data-dragging={dragging ? "true" : undefined}
      onContextMenu={onSessionContextMenu ? (event) => onSessionContextMenu(event, messageTextForMenu, canClearChat
        ? { onClearChat: () => void clearChat(), clearChatDisabled: !idle, clearChatWhen: clearWhen }
        : undefined) : undefined}
      {...dragHandlers}
    >
      <Header
        title={taskTitle ?? project.name}
        subtitle={taskTitle ? `${project.name}${branch ? ` · ${branch}` : ""}` : undefined}
        tabs={headerTabs}
        connection={state.connection}
        working={turnId !== null}
        merging={isMerging}
        mergingLabel={isMerging ? mergingLabel : undefined}
        onClose={onClose}
      >
        {(sessionId === MAIN_SESSION || Boolean(headerTabs)) && onTogglePin && (
          <button
            type="button"
            className="project-chat-icon-btn project-chat-pin-btn"
            aria-pressed={Boolean(pinned)}
            aria-label={pinned ? "Unpin Project Chat" : "Pin Project Chat"}
            title={pinned ? "Unpin Project Chat" : "Pin Project Chat"}
            onClick={onTogglePin}
          >
            <IconStar filled={Boolean(pinned)} />
          </button>
        )}
        {headerActions}
        {canClearChat && (
          <button
            type="button"
            className="project-chat-new-btn project-chat-clear-btn"
            disabled={!idle}
            title={clearWhen
              ? `Clear chat is available ${clearWhen}`
              : "Clear chat: keep this conversation to read, and start the assistant fresh"}
            aria-label={clearWhen ? `Clear chat (available ${clearWhen})` : "Clear chat"}
            onClick={() => void clearChat()}
          >
            <IconClearChat />
            {/* The second word gives way on a phone, where the header has no room for it. */}
            <span className="project-chat-clear-btn-label">Clear<span className="project-chat-new-btn-rest"> chat</span></span>
            {/* When it comes back is read on the button, not only in its tooltip. */}
            {clearWhen && <span className="project-chat-clear-btn-when">{clearWhen}</span>}
          </button>
        )}
      </Header>

      {task?.plan && (
        <PlanProgressTrack
          projectKey={project.key}
          sessionId={sessionId}
          plan={task.plan}
          runningTurn={turnId !== null}
          readOnly={readOnly}
          fixing={fixingCommit}
          next={liveTask ? meridianStep(liveTask)?.label : undefined}
          onPlanUpdated={onPlanUpdated}
          onSettleCommit={onSettleCommit}
          carried={carriedStep}
          selectedStepIndex={selectedStep}
          onSelectStep={(index) => index === null ? clearPlanStepSelection() : selectPlanStep(project.key, sessionId, index)}
        />
      )}

      {task?.plan && selectedStep !== null && (
        <PlanStepInspector
          projectKey={project.key}
          sessionId={sessionId}
          plan={task.plan}
          stepIndex={selectedStep}
          liveLog={state.planSteps[selectedStep]}
          runningTurn={turnId !== null}
          readOnly={readOnly}
          fixing={fixingCommit}
          carried={carriedStep === "plan" || task.plan.state === "failed"}
          onBack={clearPlanStepSelection}
          onPlanUpdated={onPlanUpdated}
        />
      )}

      <TranscriptView
        hidden={selectedStep !== null}
        projectName={project.name}
        connection={state.connection}
        messages={state.messages}
        items={items}
        firstMessage={firstMessage}
        activeProvider={activeProvider}
        streaming={state.streaming}
        reducedMotion={reducedMotion}
        resumableNoticeId={resumableNoticeId}
        turnId={turnId}
        isMerging={isMerging}
        interrupting={state.interrupting}
        mergingLabel={mergingLabel}
        transcriptRef={transcript}
        contentRef={transcriptContent}
        onScroll={handleTranscriptScroll}
        onWheel={handleTranscriptWheel}
        onKeyDown={handleTranscriptKeyDown}
        onPointerDown={handleTranscriptPointerDown}
        onTouchStart={handleTranscriptTouchStart}
        onTouchMove={handleTranscriptTouchMove}
        onContentClickCapture={handleTranscriptContentClickCapture}
        scrollToTail={scrollToTail}
        openImage={setLightbox}
        onResume={resumeInterrupted}
        lead={state.earlier.length > 0 && (
          <EarlierSessions projectKey={project.key} sessionId={sessionId} earlier={state.earlier} openImage={setLightbox} onLoaded={noteEarlierMessages} />
        )}
      />

      <div className="project-chat-bottom">
        {/* Inside the dock, so it sits just above it however tall the dock is (a banner, the pull request bar). */}
        {!atBottom && state.messages.length > 0 && selectedStep === null && (
          <button
            type="button"
            className="project-chat-scroll-bottom"
            aria-label="Jump to latest message"
            title="Jump to latest message"
            onClick={snapToBottom}
          >
            <IconArrowDown />
          </button>
        )}
        {state.turnNotice && <div className="project-chat-status" role="status">{state.turnNotice}</div>}
        {/* A dropped stream reopens by itself (the header says Reconnecting…); this bar is for when that has
            not worked for a while, or the Bridge refused the chat and said why. */}
        {(state.connection === "disconnected" || state.error) && (
          <div className="project-chat-status project-chat-status-error" role="alert">
            <span>{state.connection === "disconnected" ? (state.error ?? "Chat disconnected. Reconnect to check the conversation.") : state.error}</span>
            <button type="button" className="project-chat-pill-btn" onClick={session.reconnect}>Reconnect</button>
          </div>
        )}
        {permission && (
          // Keyed by request, so the next one never opens scrolled past its start.
          <section key={permission.id} className="project-chat-approval" aria-label="Approval requested">
            <p>{permission.title}</p>
            {permission.details?.map(({ label, text, omitted }, index) => {
              const lines = text.split("\n").length;
              return (
                <div key={index} className="project-chat-approval-detail">
                  {/* The size says there is more to read when the text is longer than its box. */}
                  <span>{label}{lines > 1 || text.length > 200 ? ` · ${lines} ${lines === 1 ? "line" : "lines"}, ${text.length} characters` : ""}</span>
                  {omitted ? <strong>{`Shortened: ${omitted} more characters are not shown here.`}</strong> : null}
                  <pre tabIndex={0} aria-label={label}>{text}</pre>
                </div>
              );
            })}
            <div className="project-chat-approval-actions">
              {permission.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="project-chat-pill-btn"
                  disabled={!connected || !!state.pendingPermission}
                  onClick={() => void session.act({ route: "permission", body: { id: permission.id, optionId: option.id } })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </section>
        )}

        {canClearChat && (
          // One line, and only when no other bar stands here: a reply, an approval and a connection
          // error each come first. A task has no such line; what stands above its message box is its own.
          <ClearChatNudge
            chatKey={`${project.key}\u0000${sessionId}`}
            earlierCount={state.earlier.length}
            context={state.context}
            quiet={!idle || Boolean(state.error) || Boolean(state.turnNotice) || selectedStep !== null}
            onClear={() => void clearChat()}
          />
        )}
        {task?.waitingForTests && <div className="project-chat-status" role="status">{waitingForTestsText(task.testSlots)}</div>}
        {!readOnly && composerNotice}
        <ChatComposer
          projectName={project.name}
          activeProvider={activeProvider}
          readOnly={readOnly}
          draft={draft}
          files={files}
          previews={previews}
          reading={reading}
          pendingSend={state.pending?.route === "send"}
          connected={connected}
          interrupting={state.interrupting}
          canSend={canSend}
          idle={idle}
          hasDraft={hasDraft}
          turnId={turnId}
          models={state.models}
          model={state.model}
          context={state.context}
          clearing={canClearChat
            ? { kind: "project", onClear: () => void clearChat(), disabled: !idle, when: clearWhen }
            : { kind: "task" }}
          lightboxOpen={Boolean(lightbox)}
          fileError={fileError}
          textareaRef={textareaRef}
          fileInputRef={fileInput}
          onChangeDraft={setDraft}
          onRemoveFile={(index) => { setFiles(files.filter((_, i) => i !== index)); setFileError(null); }}
          onAddFiles={addFiles}
          onOpenImage={setLightbox}
          effort={state.effort}
          onSelectModel={(model, effort) => { void session.act({ route: "model", body: { model, effort } }); }}
          onSend={() => void send()}
          onCancelTurn={(id) => void session.act({ route: "cancel", body: { turnId: id } })}
        />
        {readOnly && <LandedFooter task={task} />}
      </div>

      {confirmDialog}
      {dragging && <DropOverlay />}
      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}
