import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { groupTaskSeries, indexTaskSeries, type SeriesMember } from "./taskSeries";
import type { ProjectChatModel } from "../../../../shared/contracts/project-chat";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { useContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { formatProviderModelLabel } from "../mc/modelDisplayName";
import type { DropPlacement } from "../mc/projectActions";
import { openSettings } from "../settings/settingsStore";
import {
  MAIN_SESSION, cleanupNotice, compareFinishedTasks, createChatSession, isProjectChatSession, isTaskDone, isTaskReviewing,
  planProgressLabel, renameChatSession, setChatSessionDone, taskProgress, taskStatus, taskStatusText,
  type ChatSessionSummary,
} from "./chatClient";
import { ChatModelPicker, ProviderIcon } from "./ChatModelPicker";
import { isSidebarRowUnread, sidebarState, type SidebarState } from "./needsYou";
import { STEP_STATUS_LABELS, stepStatusGlyph } from "./PlanStepInspector";
import { selectPlanStep, usePlanStepSelection } from "./planStepSelection";
import {
  summarizeProjectChatAttention,
  type ProjectChatAttentionMap, type ProjectChatAttentionSummary, type TaskReadMap,
} from "./projectChatAttention";
import {
  DEFAULT_SIDEBAR_GROUP_BY, DEFAULT_SIDEBAR_SORT_BY, SIDEBAR_GROUP_OPTIONS, SIDEBAR_SORT_OPTIONS, SidebarViewMenu,
  type SidebarGroupBy, type SidebarSortBy,
} from "./SidebarViewMenu";
import { IconQuickPrompt, QUICK_PROMPT_SHORTCUT_LABEL } from "./QuickTaskPopover";
import { projectMenuItems, sidebarRowMenuItems, sidebarRowMenuLabel, type SidebarMenuHandlers } from "./sidebarMenus";
import { UpdatesIndicator } from "./UpdatesIndicator";
import {
  IconCheck, IconChevron, IconClose, IconDraft, IconMerge, IconMore, IconPlus, IconReview, IconSearch, IconStar, IconWaiting,
  ProjectChatAttentionBadges, SELECTED_TASK_KEY, SessionStand, TASK_COLLAPSED_KEY,
  TASK_SIDEBAR_FILTER_KEY, TASK_SIDEBAR_GROUP_BY_KEY, TASK_SIDEBAR_SORT_BY_KEY, TASK_SIDEBAR_WIDTH_KEY,
  TaskStatusIcon, closeTaskAsking, draftStartBusyKey, shortModel, sidebarSessionRows,
  type RegisteredProject,
} from "./chatShared";

function readCollapsed(): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(TASK_COLLAPSED_KEY) ?? "[]");
    if (Array.isArray(parsed)) return new Set(parsed.filter((key): key is string => typeof key === "string"));
  } catch {
    // ignore corrupt storage
  }
  return new Set();
}

export function readSavedTask(): { projectKey: string; sessionId: string } | null {
  try {
    const raw = localStorage.getItem(SELECTED_TASK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { projectKey?: unknown; sessionId?: unknown };
    if (typeof parsed.projectKey === "string" && typeof parsed.sessionId === "string") {
      return { projectKey: parsed.projectKey, sessionId: parsed.sessionId };
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

const TASK_FILTERS = [
  { id: "active", label: "Active", state: "Working", foldKey: "s:working", empty: "No active tasks right now." },
  { id: "needs-you", label: "Needs you", state: "Needs you", foldKey: "s:needs-you", empty: "Nothing waiting on you." },
  { id: "draft", label: "Draft", state: "Draft", foldKey: "s:drafts", empty: "No draft tasks." },
  { id: "idle", label: "Idle", state: "Idle", foldKey: "s:idle", empty: "No idle tasks." },
] as const;
type TaskFilter = typeof TASK_FILTERS[number]["id"];
type SidebarFilter = "all" | TaskFilter;
type DateBucketId = "today" | "yesterday" | "week" | "older";

const DATE_BUCKETS: readonly { id: DateBucketId; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "week", label: "This week" },
  { id: "older", label: "Older" },
];

function readSidebarFilter(): SidebarFilter {
  try {
    const raw = localStorage.getItem(TASK_SIDEBAR_FILTER_KEY);
    return TASK_FILTERS.find(({ id }) => id === raw)?.id ?? "all";
  } catch {
    // ignore storage errors
  }
  return "all";
}

function readSidebarGroupBy(): SidebarGroupBy {
  try {
    const raw = localStorage.getItem(TASK_SIDEBAR_GROUP_BY_KEY);
    const saved = SIDEBAR_GROUP_OPTIONS.find((option) => option.value === raw);
    if (saved) return saved.value;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_SIDEBAR_GROUP_BY;
}

function readSidebarSortBy(): SidebarSortBy {
  try {
    const raw = localStorage.getItem(TASK_SIDEBAR_SORT_BY_KEY);
    const saved = SIDEBAR_SORT_OPTIONS.find((option) => option.value === raw);
    if (saved) return saved.value;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_SIDEBAR_SORT_BY;
}

type TaskWithProject = {
  proj: RegisteredProject;
  row: ChatSessionSummary;
  projectChatTabCount: number;
  unread?: boolean;
};

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

/** What Recent ordering, the tiebreak of the other orderings and the Date buckets go by: when the session's
 *  latest turn started or ended, which nothing inside a turn changes, so working rows hold their places.
 *  A session saved before `lastTurnAt` existed falls back to `updatedAt`, then `createdAt`. */
function recentTimestamp(row: ChatSessionSummary): number {
  return parseTimestamp(row.lastTurnAt ?? row.updatedAt ?? row.createdAt);
}

function statusSortRank(row: ChatSessionSummary, unread = false): number {
  if (row.merging) return 0;
  if (row.needsAttention) return 1;
  if (row.running) return 2;
  if (isTaskReviewing(row)) return 3;
  const status = taskStatus(row, { unread });
  if (status.kind === "done") return 8;
  if (row.pr?.state === "open" && row.pr.conflicted) return 4;
  if (status.kind === "waiting" || status.kind === "pr" || status.kind === "replied") return 5;
  if (status.kind === "draft") return 6;
  if (status.kind === "idle") return 7;
  return 8;
}

function compareTasks(a: TaskWithProject, b: TaskWithProject, sortBy: SidebarSortBy): number {
  const aRecent = recentTimestamp(a.row);
  const bRecent = recentTimestamp(b.row);
  switch (sortBy) {
    case "recent": {
      if (bRecent !== aRecent) return bRecent - aRecent;
      return a.row.title.localeCompare(b.row.title, undefined, { sensitivity: "base" });
    }
    case "status": {
      const rankDiff = statusSortRank(a.row, a.unread) - statusSortRank(b.row, b.unread);
      if (rankDiff !== 0) return rankDiff;
      if (bRecent !== aRecent) return bRecent - aRecent;
      return a.row.title.localeCompare(b.row.title, undefined, { sensitivity: "base" });
    }
    case "project": {
      const pinDiff = Number(Boolean(b.proj.pinned)) - Number(Boolean(a.proj.pinned));
      if (pinDiff !== 0) return pinDiff;
      if (a.proj.pinned && b.proj.pinned) {
        const ordA = typeof a.proj.order === "number" ? a.proj.order : Number.MAX_SAFE_INTEGER;
        const ordB = typeof b.proj.order === "number" ? b.proj.order : Number.MAX_SAFE_INTEGER;
        if (ordA !== ordB) return ordA - ordB;
      }
      const nameDiff = a.proj.name.localeCompare(b.proj.name, undefined, { sensitivity: "base" });
      if (nameDiff !== 0) return nameDiff;
      if (bRecent !== aRecent) return bRecent - aRecent;
      return a.row.title.localeCompare(b.row.title, undefined, { sensitivity: "base" });
    }
    case "title": {
      const titleDiff = a.row.title.localeCompare(b.row.title, undefined, { sensitivity: "base" });
      if (titleDiff !== 0) return titleDiff;
      return bRecent - aRecent;
    }
    case "created": {
      const createdDiff = parseTimestamp(b.row.createdAt) - parseTimestamp(a.row.createdAt);
      if (createdDiff !== 0) return createdDiff;
      if (bRecent !== aRecent) return bRecent - aRecent;
      return a.row.title.localeCompare(b.row.title, undefined, { sensitivity: "base" });
    }
  }
}

function dateBucketForTask(row: ChatSessionSummary, nowMs: number): DateBucketId {
  const ts = recentTimestamp(row);
  if (!ts) return "older";
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  if (ts >= startOfToday) return "today";
  if (ts >= startOfToday - dayMs) return "yesterday";
  if (ts >= startOfToday - 6 * dayMs) return "week";
  return "older";
}

function rowMatchesSearch(row: ChatSessionSummary, query: string): boolean {
  if (row.title.toLowerCase().includes(query)) return true;
  if (row.branch && row.branch.toLowerCase().includes(query)) return true;
  if (row.pr) {
    const num = String(row.pr.number);
    if (num.includes(query) || `#${num}`.includes(query) || `pr #${num}`.includes(query) || `pr ${num}`.includes(query)) {
      return true;
    }
  }
  return false;
}

function computeDropPlacement(
  event: { clientY?: number; currentTarget?: { getBoundingClientRect?: () => { top: number; height: number } } },
  fallback: DropPlacement = "before",
): DropPlacement {
  const rect = event.currentTarget?.getBoundingClientRect?.();
  if (!rect || typeof event.clientY !== "number" || rect.height <= 0) return fallback;
  return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
}

function TaskStepChip({ current, series, stateOf, onSelect }: {
  current: SeriesMember;
  series: SeriesMember[];
  stateOf: (row: ChatSessionSummary) => string;
  onSelect: (id: string) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => setAnchor(null);
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      dismiss();
      button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("scroll", outside, true);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("scroll", outside, true);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor]);

  const { name, label } = current.step;
  const above = anchor && anchor.top > window.innerHeight - anchor.bottom;
  const width = anchor ? Math.min(320, window.innerWidth - 16) : 0;
  return (
    <>
      <button
        type="button"
        ref={button}
        className="project-chat-step-chip"
        aria-label={`Show steps for ${name}, step ${label}`}
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget.getBoundingClientRect())}
      >
        {label}
      </button>
      {anchor && createPortal(
        <div
          className="project-chat-group-menu project-chat-step-list"
          role="dialog"
          aria-label={`Steps for ${name}`}
          ref={panel}
          style={{
            width,
            left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)),
            ...(above ? { bottom: window.innerHeight - anchor.top + 4 } : { top: anchor.bottom + 4 }),
            maxHeight: (above ? anchor.top : window.innerHeight - anchor.bottom) - 12,
          }}
        >
          <strong>{name}</strong>
          {series.map(({ step, row }) => (
            <button
              key={row.id}
              type="button"
              aria-current={row === current.row ? "step" : undefined}
              autoFocus={row === current.row}
              onClick={() => { setAnchor(null); onSelect(row.id); }}
            >
              <b>{step.label}</b>
              <span>{step.description}</span>
              <span>{stateOf(row)}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}

export function ProjectSidebar({
  projects,
  sessionsByProject,
  activeProject,
  activeSessionId,
  isViewingProjectChat,
  activeProjectChatKey,
  draftProjectKey,
  busy,
  startingDrafts,
  error,
  sidebarWidth,
  chatAttention,
  taskReadMap,
  onResizeWidth,
  onSelectTask,
  onOpenNewTask,
  onOpenQuickPrompt,
  onRenameTask,
  onPreviewTask,
  onCopyTaskBranch,
  onToggleTaskDone,
  onMarkTasksDone,
  onCloseTask,
  onStartDraft,
  onToggleProjectPin,
  onMoveProjectBy,
  onReorderPinnedProject,
  onRemoveProject,
  onOpenProjectTerminals,
  onCopyProjectPath,
  onAddProject,
}: {
  projects: RegisteredProject[];
  sessionsByProject: Record<string, ChatSessionSummary[]>;
  activeProject: RegisteredProject | null;
  activeSessionId: string;
  isViewingProjectChat: boolean;
  activeProjectChatKey: string | null;
  draftProjectKey: string | null;
  busy: string | null;
  startingDrafts: ReadonlySet<string>;
  error: string | null;
  sidebarWidth: number;
  chatAttention: ProjectChatAttentionMap;
  taskReadMap: TaskReadMap;
  onResizeWidth: (width: number) => void;
  onSelectTask: (projectKey: string, sessionId: string, projectFolder?: string) => void;
  onOpenNewTask: (projectKey: string) => void;
  /** Opens the Quick Prompt composer for that project, over whatever tab is showing. */
  onOpenQuickPrompt: (projectKey: string) => void;
  onRenameTask: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  /** Starts the task's preview, as the Preview button in the task's Pull Request section does. */
  onPreviewTask: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onCopyTaskBranch: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onToggleTaskDone: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onMarkTasksDone: (items: ReadonlyArray<{ proj: RegisteredProject; row: ChatSessionSummary }>) => void;
  onCloseTask: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onStartDraft: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onToggleProjectPin: (proj: RegisteredProject) => void;
  onMoveProjectBy: (proj: RegisteredProject, delta: -1 | 1) => void;
  onReorderPinnedProject?: (sourceKey: string, targetKey: string, placement: DropPlacement) => void;
  onRemoveProject: (proj: RegisteredProject) => void;
  onOpenProjectTerminals: (proj: RegisteredProject) => void;
  onCopyProjectPath: (proj: RegisteredProject) => void;
  onAddProject: () => void;
}) {
  const [completedOpen, setCompletedOpen] = useState<Record<string, boolean>>({});
  const [expandedPlans, setExpandedPlans] = useState<Record<string, boolean>>({});
  const openPlanStep = usePlanStepSelection();
  const [moreProjectsOpen, setMoreProjectsOpen] = useState(false);
  const [sidebarFilter, setSidebarFilter] = useState<SidebarFilter>(readSidebarFilter);
  const [groupBy, setGroupBy] = useState<SidebarGroupBy>(readSidebarGroupBy);
  const [sortBy, setSortBy] = useState<SidebarSortBy>(readSidebarSortBy);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsed, setCollapsed] = useState(readCollapsed);
  // One themed menu for the whole sidebar: a right-click on a row and a project's "actions" button both open it.
  const menu = useContextMenu();
  /** The project whose "actions" button opened the menu, for that button's `aria-expanded`. */
  const [menuButtonKey, setMenuButtonKey] = useState<string | null>(null);
  const [draggingProjectKey, setDraggingProjectKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; placement: DropPlacement } | null>(null);
  const dragSourceKeyRef = useRef<string | null>(null);
  const dropTargetRef = useRef<{ key: string; placement: DropPlacement } | null>(null);
  const dragBlockedRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setSidebarWidth = onResizeWidth;

  useEffect(() => () => {
    if (suppressClickTimerRef.current !== null) clearTimeout(suppressClickTimerRef.current);
  }, []);

  const pinnedProjectCount = projects.reduce((count, proj) => count + (proj.pinned ? 1 : 0), 0);
  const canDragPinned = pinnedProjectCount > 1 && Boolean(onReorderPinnedProject);

  const clearPinnedDragState = useCallback((suppressClick = false) => {
    dragSourceKeyRef.current = null;
    dropTargetRef.current = null;
    dragBlockedRef.current = false;
    setDraggingProjectKey(null);
    setDropTarget(null);
    if (suppressClick) {
      suppressClickRef.current = true;
      if (suppressClickTimerRef.current !== null) clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = setTimeout(() => {
        suppressClickRef.current = false;
        suppressClickTimerRef.current = null;
      }, 50);
    }
  }, []);

  const isClickSuppressed = () => suppressClickRef.current;

  const isActionDragTarget = (target: EventTarget | null) =>
    Boolean((target as HTMLElement | null)?.closest?.(".project-chat-group-actions, .project-chat-row-end, .project-chat-draft-start"));

  const pinnedDragSourceProps = (proj: RegisteredProject) => {
    if (!proj.pinned || !canDragPinned) return {};
    return {
      draggable: true,
      "data-draggable-pin": "true",
      "data-dragging": draggingProjectKey === proj.key ? "true" : undefined,
      onPointerDown: (event: { target: EventTarget | null }) => {
        dragBlockedRef.current = isActionDragTarget(event.target);
      },
      onMouseDown: (event: { target: EventTarget | null }) => {
        dragBlockedRef.current = isActionDragTarget(event.target);
      },
      onPointerUp: () => {
        dragBlockedRef.current = false;
      },
      onMouseUp: () => {
        dragBlockedRef.current = false;
      },
      onDragStart: (event: DragEvent<HTMLElement>) => {
        const pointerTarget = (event.clientX || event.clientY)
          ? document.elementFromPoint?.(event.clientX, event.clientY) ?? null
          : null;
        if (dragBlockedRef.current || isActionDragTarget(event.target) || isActionDragTarget(pointerTarget)) {
          dragBlockedRef.current = false;
          event.preventDefault();
          return;
        }
        menu.close();
        dragSourceKeyRef.current = proj.key;
        dropTargetRef.current = null;
        setDraggingProjectKey(proj.key);
        setDropTarget(null);
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-meridian-pinned-project", proj.key);
        }
      },
      onDragEnd: () => {
        clearPinnedDragState(true);
      },
    };
  };

  const pinnedDropTargetProps = (proj: RegisteredProject) => {
    if (!proj.pinned || !canDragPinned) return {};
    return {
      "data-drop-position": dropTarget?.key === proj.key ? dropTarget.placement : undefined,
      onDragOver: (event: DragEvent<HTMLElement>) => {
        const sourceKey = dragSourceKeyRef.current;
        if (!sourceKey || sourceKey === proj.key) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const placement = computeDropPlacement(event);
        const prev = dropTargetRef.current;
        if (!prev || prev.key !== proj.key || prev.placement !== placement) {
          const next = { key: proj.key, placement };
          dropTargetRef.current = next;
          setDropTarget(next);
        }
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        const related = event.relatedTarget as Node | null;
        if (related && event.currentTarget.contains?.(related)) return;
        if (dropTargetRef.current?.key === proj.key) {
          dropTargetRef.current = null;
          setDropTarget(null);
        }
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const sourceKey = dragSourceKeyRef.current;
        if (!sourceKey || sourceKey === proj.key) {
          clearPinnedDragState(true);
          return;
        }
        event.preventDefault();
        const fallback = dropTargetRef.current?.key === proj.key ? dropTargetRef.current.placement : "before";
        const placement = computeDropPlacement(event, fallback);
        clearPinnedDragState(true);
        onReorderPinnedProject?.(sourceKey, proj.key, placement);
      },
    };
  };

  const menuHandlers: SidebarMenuHandlers = {
    onOpenQuickPrompt,
    onOpenNewTask,
    onSelectTask,
    onOpenProjectTerminals,
    onToggleProjectPin,
    onMoveProjectBy,
    onCopyProjectPath,
    onOpenProjectSettings: () => openSettings("projects"),
    onRemoveProject,
    onRenameTask,
    onPreviewTask,
    onCopyTaskBranch,
    onToggleTaskDone,
    onCloseTask,
    onStartDraft,
  };

  /** Answers a right-click on a row. `menu.open` decides between the themed menu and the browser's own
   *  (Shift held), and nothing here selects, opens or folds the row. */
  const openRowMenu = (event: ReactMouseEvent<HTMLElement>, items: ContextMenuItem[], label: string) => {
    // React sends a portal's events to the component that rendered it: a right-click in a popup that a row
    // rendered elsewhere on the page (a task's step list) is not a right-click on the row.
    const target = event.target as Node | null;
    if (target && event.currentTarget.contains && !event.currentTarget.contains(target)) return;
    if (menu.open(event, items, label)) setMenuButtonKey(null);
  };

  const toggleCollapsed = (key: string) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    try { localStorage.setItem(TASK_COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* ignore */ }
    return next;
  });

  const changeSidebarFilter = useCallback((next: SidebarFilter) => {
    setSidebarFilter(next);
    try { localStorage.setItem(TASK_SIDEBAR_FILTER_KEY, next); } catch { /* ignore */ }
  }, []);

  const changeGroupBy = useCallback((next: SidebarGroupBy) => {
    setGroupBy(next);
    try { localStorage.setItem(TASK_SIDEBAR_GROUP_BY_KEY, next); } catch { /* ignore */ }
  }, []);

  const changeSortBy = useCallback((next: SidebarSortBy) => {
    setSortBy(next);
    try { localStorage.setItem(TASK_SIDEBAR_SORT_BY_KEY, next); } catch { /* ignore */ }
  }, []);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isSearching = normalizedQuery.length > 0;
  const selectedFilter = TASK_FILTERS.find(({ id }) => id === sidebarFilter);
  const showAll = !selectedFilter;
  /** The Quick Prompt button of a project row. It is a button of its own beside the project's name, never inside
   *  the name's button, so the name keeps selecting or folding the project. */
  const quickPromptButton = (proj: RegisteredProject, className: string) => {
    const label = `Quick prompt for ${proj.name}`;
    return (
      <button
        type="button"
        className={`project-chat-icon-btn ${className}`}
        aria-label={label}
        title={activeProject?.key === proj.key ? `${label} (${QUICK_PROMPT_SHORTCUT_LABEL})` : label}
        onClick={(event) => { event.stopPropagation(); onOpenQuickPrompt(proj.key); }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <IconQuickPrompt />
      </button>
    );
  };
  const activeRow = draftProjectKey === null && activeProject
    ? { projectKey: activeProject.key, sessionId: activeSessionId }
    : null;
  const isRowUnread = (projectKey: string, row: ChatSessionSummary) =>
    isSidebarRowUnread(taskReadMap, projectKey, row, activeRow);

  const seriesIndex = indexTaskSeries(sessionsByProject);
  const groupRows = (rows: ChatSessionSummary[]) => groupTaskSeries(rows, (row) => row, seriesIndex, recentTimestamp);
  const groupItems = (items: TaskWithProject[]) => groupTaskSeries(items, (item) => item.row, seriesIndex, recentTimestamp);

  // Count the same rows that populate Status sections, after search but before selecting a pill.
  const groups: Record<Exclude<SidebarState, "Done">, TaskWithProject[]> = {
    Working: [], "Needs you": [], Draft: [], Idle: [], Merged: [],
  };
  const compareVisible = (a: TaskWithProject, b: TaskWithProject) => compareTasks(a, b, sortBy);
  const projectEntries = projects.map((proj) => {
    const rawRows = sessionsByProject[proj.key] ?? [];
    const projectChatTabCount = rawRows.filter(isProjectChatSession).length;
    const projChatAttention = summarizeProjectChatAttention(chatAttention, proj.key, rawRows, activeProjectChatKey);
    const matchProject = !isSearching || proj.name.toLowerCase().includes(normalizedQuery);
    const visibleTasks: TaskWithProject[] = [];
    const visibleCompleted: ChatSessionSummary[] = [];
    let visibleMain: ChatSessionSummary | null = null;
    let waitingCount = 0;

    for (const row of sidebarSessionRows(rawRows)) {
      if (!matchProject && !rowMatchesSearch(row, normalizedQuery)) continue;
      if (isProjectChatSession(row)) {
        if (showAll) visibleMain = row;
        continue;
      }
      const unread = isRowUnread(proj.key, row);
      const state = sidebarState(row, unread);
      if (state === "Done") {
        if (showAll) visibleCompleted.push(row);
        continue;
      }

      const item = { proj, row, projectChatTabCount, unread };
      groups[state].push(item);
      if (selectedFilter && state !== selectedFilter.state) continue;
      visibleTasks.push(item);
      // The folded project's full summary also includes merges awaiting check-off.
      if (state === "Needs you" || state === "Merged") waitingCount++;
    }

    if (groupBy === "project") visibleTasks.sort(compareVisible);
    visibleCompleted.sort(compareFinishedTasks);
    const visiblePrimaryRows = visibleTasks.map(({ row }) => row);
    if (visibleMain) visiblePrimaryRows.unshift(visibleMain);
    const mergingCount = visiblePrimaryRows.filter((row) => row.merging).length;
    const workingCount = visiblePrimaryRows.filter((row) => row.running && !row.merging && (showAll || !row.needsAttention)).length;
    const reviewingCount = visiblePrimaryRows.filter((row) => isTaskReviewing(row) && !row.merging && !row.running && !row.needsAttention).length;

    return {
      proj,
      projectChatTabCount,
      projChatAttention,
      visibleMain,
      visibleTasks,
      visiblePrimaryRows,
      visibleCompleted,
      visible: (showAll && matchProject) || visiblePrimaryRows.length > 0 || visibleCompleted.length > 0,
      mergingCount,
      workingCount,
      reviewingCount,
      waitingCount,
    };
  });

  const visibleProjectEntries = projectEntries.filter((entry) => entry.visible);
  const visibleProjectChats = projectEntries.filter((entry) => entry.visibleMain !== null);
  const allVisibleActiveTasks = projectEntries.flatMap((entry) => entry.visibleTasks);
  if (groupBy === "date" || groupBy === "none") allVisibleActiveTasks.sort(compareVisible);
  const allVisibleCompletedTasks: TaskWithProject[] = projectEntries
    .flatMap((entry) => entry.visibleCompleted.map((row) => ({
      proj: entry.proj,
      row,
      projectChatTabCount: entry.projectChatTabCount,
    })))
    .sort((a, b) => compareFinishedTasks(a.row, b.row));

  return (
      <nav className="project-chat-sessions" aria-label="All project tasks" style={{ width: sidebarWidth }}>
        <div
          className="project-chat-sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize task sidebar"
          onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            setSidebarWidth(Math.round(Math.min(Math.max(event.clientX, 210), 460)));
          }}
          onPointerUp={() => {
            try { localStorage.setItem(TASK_SIDEBAR_WIDTH_KEY, String(sidebarWidth)); } catch { /* ignore */ }
          }}
        />
        <div className="project-chat-sessions-head">
          <span>Projects</span>
          <div className="project-chat-head-controls">
            <SidebarViewMenu groupBy={groupBy} sortBy={sortBy} onGroupBy={changeGroupBy} onSortBy={changeSortBy} />
            <button
              type="button"
              className="project-chat-icon-btn"
              aria-label="New task"
              title="New task"
              aria-pressed={draftProjectKey !== null}
              onClick={() => onOpenNewTask(activeProject?.key ?? projects[0]!.key)}
            >
              <IconPlus />
            </button>
          </div>
        </div>
        <div className="project-chat-sidebar-controls">
          <div className="project-chat-filter-pills" role="group" aria-label="Filter tasks by status">
            <button
              type="button"
              className="project-chat-filter-pill"
              aria-pressed={showAll}
              onClick={() => changeSidebarFilter("all")}
            >
              <span>All</span>
            </button>
            {TASK_FILTERS.map(({ id, label, state }) => (
              <button
                key={id}
                type="button"
                className="project-chat-filter-pill"
                aria-pressed={sidebarFilter === id}
                onClick={() => changeSidebarFilter(id)}
              >
                <span>{label}</span>
                <span className="project-chat-filter-count">{groups[state].length}</span>
              </button>
            ))}
          </div>
          <div className="project-chat-search-wrap">
            <span className="project-chat-search-icon" aria-hidden="true"><IconSearch /></span>
            <input
              type="text"
              className="project-chat-search-input"
              aria-label="Filter projects or tasks"
              placeholder="Filter projects or tasks…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="project-chat-icon-btn project-chat-search-clear"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <IconClose />
              </button>
            )}
          </div>
        </div>
        {error && draftProjectKey === null && <p className="project-chat-sessions-error" role="alert">{error}</p>}
        <div className="project-chat-groups" data-group-by={groupBy}>
          {(() => {
            const renderRow = (
              proj: RegisteredProject,
              row: ChatSessionSummary,
              projectChatTabCount: number,
              opts?: { showProjectBadge?: boolean; projectChatRow?: boolean },
            ) => {
              const isMain = row.id === MAIN_SESSION;
              const isSelected = activeProject?.key === proj.key &&
                (activeSessionId === row.id || (isMain && isViewingProjectChat));
              const unread = !isMain && isRowUnread(proj.key, row);
              const status = taskStatus(row, { unread });
              const progress = taskProgress(row).label;
              const checked = isTaskDone(row);
              const checkable = !isMain;
              const showPinBtn = Boolean(opts?.projectChatRow && !proj.protected);
              const showProjectBadge = Boolean(opts?.showProjectBadge && !isMain);
              const chatAttentionSummary = isMain
                ? summarizeProjectChatAttention(chatAttention, proj.key, sessionsByProject[proj.key] ?? [], activeProjectChatKey)
                : null;
              const hasPr = !isMain && Boolean(row.pr && row.pr.state !== "closed");
              const isConflicted = Boolean(row.pr?.state === "open" && row.pr.conflicted);
              const standKind = status.kind === "merging" || status.kind === "reviewing"
                ? status.kind
                : isConflicted
                  ? "conflict"
                  : status.kind;
              const standText = isMain
                ? [
                    row.running ? "Working" : "",
                    projectChatTabCount > 1 ? `${projectChatTabCount} tabs` : "",
                  ].filter(Boolean).join(" · ")
                : status.kind === "merging"
                  ? (row.pr && row.pr.state !== "closed" ? status.label : progress ? `${status.label} · ${progress}` : status.label)
                  : taskStatusText(status, progress);
              const entry = seriesIndex.get(row);
              const displayTitle = entry ? `${entry.step.name}: ${entry.step.description}` : opts?.projectChatRow ? proj.name : row.title;
              const isDraft = !isMain && Boolean(row.draft);
              const plan = !isMain ? row.plan : undefined;
              const planKey = `${proj.key}:${row.id}`;
              const planExpanded = Boolean(plan && expandedPlans[planKey]);
              const startingDraft = isDraft && startingDrafts.has(draftStartBusyKey(proj.key, row.id));
              const rowTooltip = opts?.projectChatRow
                ? `${proj.name} — Project chat (works in the project folder)`
                : row.draft
                  ? "Draft task (not started yet)"
                  : row.branch
                    ? `Branch ${row.branch}`
                    : "Works in the project folder";
              return (
                <li
                  key={`${proj.key}:${row.id}`}
                  className={`project-chat-task${isMain ? " project-chat-task-main" : ""}`}
                  data-checkable={checkable ? "true" : undefined}
                  data-draft={row.draft ? "true" : undefined}
                  data-done={checked ? "true" : undefined}
                  data-landed={row.landed ? "true" : undefined}
                  data-pinned={showPinBtn && proj.pinned ? "true" : undefined}
                  data-status={status.kind}
                  data-attention={chatAttentionSummary?.kind ?? undefined}
                  {...(opts?.projectChatRow && proj.pinned ? { ...pinnedDragSourceProps(proj), ...pinnedDropTargetProps(proj) } : {})}
                  onContextMenu={(event) => openRowMenu(
                    event,
                    sidebarRowMenuItems(proj, row, { projects, busy: busy !== null, startingDraft }, menuHandlers),
                    sidebarRowMenuLabel(proj, row),
                  )}
                >
                  <div className="project-chat-session-row">
                    <button
                      type="button"
                      className="project-chat-session"
                      aria-current={isSelected ? "true" : undefined}
                      data-attention={chatAttentionSummary?.kind ?? undefined}
                      title={rowTooltip}
                      onClick={() => { if (isClickSuppressed()) return; onSelectTask(proj.key, row.id, proj.folder); }}
                      onDoubleClick={() => { if (!isMain) onRenameTask(proj, row); }}
                    >
                      <span className="project-chat-row-line1">
                        {isDraft
                          // The pencil is the start button below: a button cannot sit inside this one, so this keeps its place.
                          ? <span className="project-chat-task-status" aria-hidden="true" />
                          : <TaskStatusIcon row={row} unread={unread} />}
                        {entry && <span className="project-chat-step-space" aria-hidden="true" data-step={entry.step.label} />}
                        <span className="project-chat-session-title">{displayTitle}</span>
                        {plan && (
                          <span
                            className="project-chat-plan-badge"
                            data-state={plan.state}
                            title={`Plan: ${planProgressLabel(plan)} (${plan.state})`}
                          >
                            {planProgressLabel(plan)}
                          </span>
                        )}
                        {chatAttentionSummary && <ProjectChatAttentionBadges summary={chatAttentionSummary} />}
                        {hasPr && row.pr && (
                          <span
                            className="project-chat-pr-pill"
                            data-state={row.merging ? "merging" : isConflicted ? "conflict" : row.pr.state}
                            title={`PR #${row.pr.number}`}
                          >
                            #{row.pr.number}
                          </span>
                        )}
                        {isConflicted && row.pr && (
                          <span
                            className="project-chat-conflict-badge"
                            role="img"
                            aria-label={`Pull request #${row.pr.number} has merge conflicts`}
                            title={`Pull request #${row.pr.number} has merge conflicts`}
                          >!</span>
                        )}
                        {!isConflicted && row.cleanupError && (
                          <span
                            className="project-chat-conflict-badge"
                            data-testid="sidebar-cleanup-error-badge"
                            role="img"
                            aria-label={cleanupNotice(row.cleanupError)}
                            title={cleanupNotice(row.cleanupError)}
                          >!</span>
                        )}
                      </span>
                      {isDraft && row.draftDependency && (
                        <span className="project-chat-draft-dependency" title={row.draftDependency}>
                          {row.draftDependency}
                        </span>
                      )}
                      <span className="project-chat-row-line2">
                        {showProjectBadge && (
                          <span className="project-chat-project-badge" title={proj.name}>{proj.name}</span>
                        )}
                        {row.model && (
                          <>
                            {showProjectBadge && <span className="project-chat-row-sep" aria-hidden="true">·</span>}
                            <span className="project-chat-session-meta" title={shortModel(row.model)}>
                              <ProviderIcon model={row.model} size={12} />
                              <span>{shortModel(row.model)}</span>
                            </span>
                          </>
                        )}
                        {standText && (
                          <>
                            {(showProjectBadge || row.model) && <span className="project-chat-row-sep" aria-hidden="true">·</span>}
                            <span className="project-chat-task-stand" data-kind={standKind} data-review={isMain ? undefined : status.review}>{standText}</span>
                          </>
                        )}
                      </span>
                    </button>
                    {entry && (
                      <TaskStepChip
                        current={{ row, step: entry.step }}
                        series={entry.series}
                        stateOf={(item) => sidebarState(item, isRowUnread(proj.key, item))}
                        onSelect={(id) => onSelectTask(proj.key, id, proj.folder)}
                      />
                    )}
                    {isDraft && (
                      <button
                        type="button"
                        className="project-chat-icon-btn project-chat-draft-start"
                        aria-label={startingDraft ? `Starting ${row.title}…` : `Start draft ${row.title}`}
                        title={startingDraft ? "Starting task…" : "Start this draft"}
                        aria-busy={startingDraft ? "true" : undefined}
                        disabled={startingDraft || busy !== null}
                        onClick={(event) => { event.stopPropagation(); onStartDraft(proj, row); }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        {startingDraft ? <span className="project-chat-task-spinner" /> : <IconDraft />}
                      </button>
                    )}
                    {/* The right end of the row: one slot in the row's layout, so its controls never share a spot.
                        Controls that show only on hover or focus come first; the ones always on screen keep the outer edge. */}
                    <div className="project-chat-row-end">
                      {checkable && (
                        <div
                          className="project-chat-row-actions"
                          data-checked={checked ? "true" : undefined}
                          data-landed={row.landed ? "true" : undefined}
                        >
                          {!row.draft && (
                            <input
                              type="checkbox"
                              className="project-chat-task-check"
                              checked={checked}
                              disabled={busy !== null || row.running || row.merging}
                              aria-label={checked ? `Mark ${row.title} not done` : `Mark ${row.title} done`}
                              title={checked ? "Mark not done" : "Mark done"}
                              onChange={() => onToggleTaskDone(proj, row)}
                            />
                          )}
                          <button
                            type="button"
                            className="project-chat-icon-btn project-chat-session-close"
                            aria-label={row.draft ? `Delete draft ${row.title}` : `Close ${row.title}`}
                            title={row.draft ? "Delete draft" : "Close task"}
                            disabled={busy !== null || row.running || row.merging || startingDraft}
                            onClick={() => onCloseTask(proj, row)}
                          >
                            <IconClose />
                          </button>
                        </div>
                      )}
                      {opts?.projectChatRow && quickPromptButton(proj, "project-chat-row-quick")}
                      {showPinBtn && (
                        <button
                          type="button"
                          className="project-chat-icon-btn project-chat-row-pin"
                          aria-pressed={Boolean(proj.pinned)}
                          aria-label={proj.pinned ? `Unpin ${proj.name}` : `Pin ${proj.name}`}
                          title={proj.pinned ? `Unpin ${proj.name}` : `Pin ${proj.name}`}
                          onClick={() => onToggleProjectPin(proj)}
                        >
                          <IconStar filled={Boolean(proj.pinned)} />
                        </button>
                      )}
                      {plan && (
                        <button
                          type="button"
                          className="project-chat-icon-btn project-chat-plan-toggle"
                          aria-expanded={planExpanded}
                          aria-label={planExpanded ? `Hide plan steps for ${row.title}` : `Show plan steps for ${row.title}`}
                          title={planExpanded ? "Hide plan steps" : "Show plan steps"}
                          onClick={(event) => {
                            event.stopPropagation();
                            setExpandedPlans((prev) => ({ ...prev, [planKey]: !prev[planKey] }));
                          }}
                          onDoubleClick={(event) => event.stopPropagation()}
                        >
                          <span className={`project-chat-plan-chevron${planExpanded ? " is-open" : ""}`} aria-hidden="true">
                            <IconChevron />
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                  {plan && planExpanded && (
                    <ol
                      className="project-chat-plan-drawer"
                      data-testid={`plan-drawer-${row.id}`}
                      aria-label={`Steps for ${row.title}`}
                    >
                      {plan.steps.map((step, idx) => {
                        const stepSummary = (
                          <>
                            <span className="project-chat-plan-drawer-glyph" aria-hidden="true">{stepStatusGlyph(step.status)}</span>
                            <span className="project-chat-plan-drawer-num">{idx + 1}/{plan.steps.length}</span>
                            <span className="project-chat-plan-drawer-title" title={step.title}>{step.title}</span>
                          </>
                        );
                        // A draft's steps have not run and its pane has no step view: its rows are plain text.
                        if (isDraft) {
                          return (
                            <li key={step.id} className="project-chat-plan-drawer-step" data-status={step.status}>{stepSummary}</li>
                          );
                        }
                        // Marked only while this task is the one on screen: the highlight says what the pane shows.
                        const stepOpen = isSelected && openPlanStep?.project === proj.key && openPlanStep.session === row.id && openPlanStep.stepIndex === idx;
                        return (
                          <li key={step.id}>
                            {/* Opens the task and, in its pane, this step's own view. */}
                            <button
                              type="button"
                              className={`project-chat-plan-drawer-step${stepOpen ? " is-selected" : ""}`}
                              data-status={step.status}
                              aria-current={stepOpen ? "true" : undefined}
                              aria-label={`Step ${idx + 1} of ${plan.steps.length}: ${step.title} (${STEP_STATUS_LABELS[step.status]})`}
                              title={`Open step ${idx + 1}: ${step.title}`}
                              onClick={() => {
                                if (isClickSuppressed()) return;
                                selectPlanStep(proj.key, row.id, idx);
                                onSelectTask(proj.key, row.id, proj.folder);
                              }}
                            >
                              {stepSummary}
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </li>
              );
            };

            const isEmpty = groupBy === "project"
              ? visibleProjectEntries.length === 0
              : visibleProjectChats.length === 0
                && allVisibleActiveTasks.length === 0
                && allVisibleCompletedTasks.length === 0;

            if (isEmpty) {
              const emptyMessage = isSearching
                ? "No matching projects or tasks."
                : selectedFilter?.empty ?? "No projects or tasks.";
              return (
                <div className="project-chat-filter-empty" role="status">
                  <p>{emptyMessage}</p>
                  {isSearching ? (
                    <button
                      type="button"
                      className="project-chat-filter-empty-link"
                      onClick={() => {
                        setSearchQuery("");
                        if (sidebarFilter !== "all") changeSidebarFilter("all");
                      }}
                    >
                      {sidebarFilter !== "all" ? "Clear search & show all" : "Clear search"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="project-chat-filter-empty-link"
                      onClick={() => changeSidebarFilter("all")}
                    >
                      Show all
                    </button>
                  )}
                </div>
              );
            }

            if (groupBy !== "project") {
              const projectChatsFoldKey = "g:project-chats";
              const projectChatsFolded = !isSearching && collapsed.has(projectChatsFoldKey);
              const collapseUnpinnedChats = showAll && !isSearching && visibleProjectChats.length > 6;
              const directProjectChats = collapseUnpinnedChats
                ? visibleProjectChats.filter((entry) => entry.proj.pinned)
                : visibleProjectChats;
              const overflowProjectChats = collapseUnpinnedChats
                ? visibleProjectChats.filter((entry) => !entry.proj.pinned)
                : [];

              const projectChatsSection = visibleProjectChats.length > 0 ? (
                <section key="project-chats" className="project-chat-group project-chat-section-chats" aria-label="Project Chats">
                  <div className="project-chat-group-head">
                    <button
                      type="button"
                      className="project-chat-group-toggle"
                      aria-expanded={!projectChatsFolded}
                      onClick={() => toggleCollapsed(projectChatsFoldKey)}
                    >
                      <IconChevron />
                      <span className="project-chat-group-name">Project Chats</span>
                      <span className="project-chat-group-count">{visibleProjectChats.length}</span>
                    </button>
                  </div>
                  {!projectChatsFolded && (
                    <>
                      {directProjectChats.length > 0 && (
                        <ul className="project-chat-session-list">
                          {directProjectChats.map((entry) => renderRow(entry.proj, entry.visibleMain!, entry.projectChatTabCount, { projectChatRow: true }))}
                        </ul>
                      )}
                      {overflowProjectChats.length > 0 && (
                        <div className="project-chat-more-projects">
                          <button
                            type="button"
                            className="project-chat-completed-toggle project-chat-more-projects-toggle"
                            aria-expanded={moreProjectsOpen}
                            onClick={() => setMoreProjectsOpen((open) => !open)}
                          >
                            <span>{moreProjectsOpen ? "▾" : "▸"} More projects ({overflowProjectChats.length})</span>
                          </button>
                          {moreProjectsOpen && (
                            <ul className="project-chat-session-list">
                              {overflowProjectChats.map((entry) => renderRow(entry.proj, entry.visibleMain!, entry.projectChatTabCount, { projectChatRow: true }))}
                            </ul>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </section>
              ) : null;

              const renderBucketSection = (foldKey: string, label: string, items: TaskWithProject[], headerAction?: ReactNode) => {
                if (items.length === 0) return null;
                const folded = !isSearching && collapsed.has(foldKey);
                return (
                  <section key={foldKey} className="project-chat-group project-chat-section-bucket" aria-label={label}>
                    <div className="project-chat-group-head">
                      <button
                        type="button"
                        className="project-chat-group-toggle"
                        aria-expanded={!folded}
                        onClick={() => { if (isClickSuppressed()) return; toggleCollapsed(foldKey); }}
                      >
                        <IconChevron />
                        <span className="project-chat-group-name">{label}</span>
                        <span className="project-chat-group-count">{items.length}</span>
                      </button>
                      {headerAction && (
                        <div className="project-chat-group-actions">
                          {headerAction}
                        </div>
                      )}
                    </div>
                    {!folded && (
                      <ul className="project-chat-session-list">
                        {groupItems(items).map((item) => renderRow(item.proj, item.row, item.projectChatTabCount, { showProjectBadge: true }))}
                      </ul>
                    )}
                  </section>
                );
              };

              let taskSections: ReactNode = null;
              if (groupBy === "status") {
                const mergedTasks = showAll ? groups.Merged.sort((a, b) => compareFinishedTasks(a.row, b.row)) : [];
                taskSections = (
                  <>
                    {TASK_FILTERS.map(({ id, state, foldKey }) =>
                      (showAll || sidebarFilter === id) &&
                      renderBucketSection(foldKey, state === "Draft" ? "Drafts" : state, groups[state].sort(compareVisible)),
                    )}
                    {renderBucketSection(
                      "s:merged",
                      "Merged",
                      mergedTasks,
                      <button
                        type="button"
                        className="project-chat-icon-btn project-chat-group-clear-merged"
                        aria-label="Mark all merged tasks done"
                        title="Clear all merged"
                        disabled={busy !== null}
                        onClick={(event) => {
                          event.stopPropagation();
                          onMarkTasksDone(mergedTasks);
                        }}
                      >
                        <IconCheck />
                      </button>,
                    )}
                  </>
                );
              } else if (groupBy === "date") {
                const nowMs = Date.now();
                const buckets = new Map<DateBucketId, TaskWithProject[]>(DATE_BUCKETS.map((b) => [b.id, []]));
                for (const item of allVisibleActiveTasks) {
                  buckets.get(dateBucketForTask(item.row, nowMs))!.push(item);
                }
                taskSections = DATE_BUCKETS.map((bucket) =>
                  renderBucketSection(`d:${bucket.id}`, bucket.label, buckets.get(bucket.id)!),
                );
              } else {
                taskSections = allVisibleActiveTasks.length > 0 ? (
                  <section key="flat-tasks" className="project-chat-group project-chat-flat-group" aria-label="Tasks">
                    <ul className="project-chat-session-list project-chat-flat-list">
                      {groupItems(allVisibleActiveTasks).map((item) => renderRow(item.proj, item.row, item.projectChatTabCount, { showProjectBadge: true }))}
                    </ul>
                  </section>
                ) : null;
              }

              const isAllCompletedOpen = Boolean(completedOpen["__all__"]) || (isSearching && allVisibleCompletedTasks.length > 0);
              const doneSection = allVisibleCompletedTasks.length > 0 ? (
                <div className="project-chat-completed project-chat-completed-flat">
                  <button
                    type="button"
                    className="project-chat-completed-toggle"
                    aria-expanded={isAllCompletedOpen}
                    onClick={() => setCompletedOpen((prev) => ({ ...prev, __all__: !prev.__all__ }))}
                  >
                    <span>{isAllCompletedOpen ? "▾" : "▸"} Done ({allVisibleCompletedTasks.length})</span>
                  </button>
                  {isAllCompletedOpen && (
                    <ul className="project-chat-session-list project-chat-session-list-completed">
                      {groupItems(allVisibleCompletedTasks).map((item) => renderRow(item.proj, item.row, item.projectChatTabCount, { showProjectBadge: true }))}
                    </ul>
                  )}
                </div>
              ) : null;

              return (
                <>
                  {projectChatsSection}
                  {taskSections}
                  {doneSection}
                </>
              );
            }

            return visibleProjectEntries.map((entry) => {
              const {
                proj,
                projectChatTabCount,
                projChatAttention,
                visiblePrimaryRows,
                visibleCompleted,
                mergingCount,
                workingCount,
                reviewingCount,
                waitingCount,
              } = entry;
              const actionsLabel = `${proj.name} actions`;
              const isCompletedOpen = Boolean(completedOpen[proj.key]) || (isSearching && visibleCompleted.length > 0);
              const menuOpen = menu.isOpen && menuButtonKey === proj.key;
              const foldKey = `p:${proj.key}`;
              const folded = !isSearching && collapsed.has(foldKey);
              return (
                <section key={proj.key} className="project-chat-group" data-pinned={proj.pinned ? "true" : undefined} aria-label={proj.name} {...pinnedDropTargetProps(proj)}>
                  <div
                    className="project-chat-group-head"
                    {...pinnedDragSourceProps(proj)}
                    onContextMenu={(event) => openRowMenu(event, projectMenuItems(proj, { projects }, menuHandlers), actionsLabel)}
                  >
                    <button
                      type="button"
                      className="project-chat-group-toggle"
                      aria-expanded={!folded}
                      title={proj.folder}
                      onClick={() => { if (isClickSuppressed()) return; toggleCollapsed(foldKey); }}
                    >
                      <IconChevron />
                      <span className="project-chat-group-name">{proj.name}</span>
                      {folded && (mergingCount > 0 || workingCount > 0 || reviewingCount > 0 || waitingCount > 0 || (showAll && projChatAttention.totalCount > 0)) && (
                        <span className="project-chat-group-summary">
                          {showAll && projChatAttention.totalCount > 0 && <ProjectChatAttentionBadges summary={projChatAttention} />}
                          {mergingCount > 0 && (
                            <span data-kind="merging" title={`${mergingCount} merging`} aria-label={`${mergingCount} merging`}>
                              <IconMerge />{mergingCount}
                            </span>
                          )}
                          {workingCount > 0 && (
                            <span data-kind="working" title={`${workingCount} working`} aria-label={`${workingCount} working`}>
                              <span className="project-chat-task-spinner" aria-hidden="true" />{workingCount}
                            </span>
                          )}
                          {reviewingCount > 0 && (
                            <span data-kind="reviewing" title={`${reviewingCount} reviewing`} aria-label={`${reviewingCount} reviewing`}>
                              <IconReview />{reviewingCount}
                            </span>
                          )}
                          {waitingCount > 0 && (
                            <span data-kind="waiting" title={`${waitingCount} waiting on you`} aria-label={`${waitingCount} waiting on you`}>
                              <IconWaiting />{waitingCount}
                            </span>
                          )}
                        </span>
                      )}
                    </button>
                    <div className="project-chat-group-actions">
                      {!proj.protected && (
                        <button
                          type="button"
                          className="project-chat-icon-btn project-chat-group-pin"
                          aria-pressed={Boolean(proj.pinned)}
                          aria-label={proj.pinned ? `Unpin ${proj.name}` : `Pin ${proj.name}`}
                          title={proj.pinned ? `Unpin ${proj.name}` : `Pin ${proj.name}`}
                          onClick={() => onToggleProjectPin(proj)}
                        >
                          <IconStar filled={Boolean(proj.pinned)} />
                        </button>
                      )}
                      {quickPromptButton(proj, "project-chat-group-quick")}
                      <button
                        type="button"
                        className="project-chat-icon-btn project-chat-group-add"
                        aria-label={`New task in ${proj.name}`}
                        title={`New task in ${proj.name}`}
                        onClick={() => onOpenNewTask(proj.key)}
                      >
                        <IconPlus />
                      </button>
                      <button
                        type="button"
                        className="project-chat-icon-btn project-chat-group-add"
                        aria-label={actionsLabel}
                        title={actionsLabel}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={(event) => {
                          // The same list a right-click on this row opens. A second click closes it.
                          setMenuButtonKey(proj.key);
                          menu.openAt(event.currentTarget, projectMenuItems(proj, { projects }, menuHandlers), actionsLabel);
                        }}
                      >
                        <IconMore />
                      </button>
                    </div>
                  </div>
                  {!folded && (
                    <ul className="project-chat-session-list">
                      {groupRows(visiblePrimaryRows).map((row) => renderRow(proj, row, projectChatTabCount))}
                    </ul>
                  )}
                  {!folded && visibleCompleted.length > 0 && (
                    <div className="project-chat-completed">
                      <button
                        type="button"
                        className="project-chat-completed-toggle"
                        aria-expanded={isCompletedOpen}
                        onClick={() => setCompletedOpen((prev) => ({ ...prev, [proj.key]: !prev[proj.key] }))}
                      >
                        <span>{isCompletedOpen ? "▾" : "▸"} Done ({visibleCompleted.length})</span>
                      </button>
                      {isCompletedOpen && (
                        <ul className="project-chat-session-list project-chat-session-list-completed">
                          {groupRows(visibleCompleted).map((row) => renderRow(proj, row, projectChatTabCount))}
                        </ul>
                      )}
                    </div>
                  )}
                </section>
              );
            });
          })()}
        </div>
        <div className="project-chat-sidebar-footer">
          <UpdatesIndicator />
          <button
            type="button"
            className="project-chat-add-project-btn"
            aria-label="Add project"
            title="Add project"
            onClick={onAddProject}
          >
            <IconPlus />
            <span>Project</span>
          </button>
        </div>
        {menu.element}
      </nav>
  );
}

export function SessionList({ project, sessions, selected, projectChatAttention, models, defaultModel, onSelect, onCreated, onChanged, listFailed }: {
  project: { key: string; name: string };
  sessions: ChatSessionSummary[] | null;
  selected: string;
  projectChatAttention?: ProjectChatAttentionSummary | undefined;
  models: ProjectChatModel[];
  defaultModel: string;
  onSelect: (id: string) => void;
  onCreated: (row: ChatSessionSummary) => void;
  onChanged: () => void;
  listFailed: boolean;
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [completedOpen, setCompletedOpen] = useState(false);
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const chosen = model || defaultModel;

  async function start() {
    if (!title.trim() || !chosen || busy) return;
    setBusy("create");
    setError(null);
    try {
      const created = await createChatSession(project.key, title.trim(), chosen);
      setCreating(false);
      setTitle("");
      setModel("");
      onCreated(created);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t start the task.");
    } finally {
      setBusy(null);
    }
  }

  async function close(row: ChatSessionSummary) {
    if (busy) return;
    try {
      const closed = await closeTaskAsking(confirm, project.key, row, () => {
        setBusy(row.id);
        setError(null);
      });
      if (closed) onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t close the task.");
    } finally {
      setBusy(null);
    }
  }

  async function rename(row: ChatSessionSummary) {
    const next = window.prompt("Rename task", row.title);
    if (!next || !next.trim() || next.trim() === row.title) return;
    try {
      await renameChatSession(project.key, row.id, next.trim());
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t rename the task.");
    }
  }

  async function toggleDone(row: ChatSessionSummary) {
    if (busy || row.running || row.merging) return;
    const nextDone = !isTaskDone(row);
    setBusy(`${row.id}:done`);
    setError(null);
    try {
      await setChatSessionDone(project.key, row.id, nextDone);
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : (nextDone ? "Couldn’t mark the task done." : "Couldn’t reopen the task."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <nav className="project-chat-sessions" aria-label={`${project.name} tasks`}>
      <div className="project-chat-sessions-head">
        <span>Tasks</span>
        <button
          type="button"
          className="project-chat-icon-btn"
          aria-label="New task"
          title="New task"
          aria-expanded={creating}
          disabled={models.length === 0}
          onClick={() => { setCreating((open) => !open); setError(null); }}
        >
          <IconPlus />
        </button>
      </div>
      {creating && (
        <form
          className="project-chat-newtask"
          onSubmit={(event) => { event.preventDefault(); void start(); }}
        >
          <input
            className="project-chat-newtask-title"
            aria-label="Task"
            placeholder="What should this task do?"
            value={title}
            maxLength={120}
            autoFocus
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setCreating(false); }}
          />
          {chosen && <ChatModelPicker models={models} model={chosen} disabled={busy !== null} onSelect={setModel} />}
          <div className="project-chat-newtask-actions">
            <button type="submit" className="project-chat-new-btn" disabled={!title.trim() || busy !== null}>
              {busy === "create" ? "Starting…" : "Start task"}
            </button>
            <button type="button" className="project-chat-pill-btn" onClick={() => setCreating(false)}>Cancel</button>
          </div>
          <p className="project-chat-newtask-hint">Each task works in its own copy of the project, on its own branch.</p>
        </form>
      )}
      {error && <p className="project-chat-sessions-error" role="alert">{error}</p>}
      {sessions === null ? (
        <p className="project-chat-sessions-empty" role={listFailed ? "alert" : "status"}>
          {listFailed ? "Couldn’t load the tasks. Retrying…" : "Loading tasks…"}
        </p>
      ) : (() => {
        const visible = sidebarSessionRows(sessions);
        const active = visible.filter((row) => !isTaskDone(row));
        const completed = visible.filter((row) => isTaskDone(row)).sort(compareFinishedTasks);
        const renderRow = (row: ChatSessionSummary) => {
          const checked = isTaskDone(row);
          const chatAttentionSummary = row.id === MAIN_SESSION ? projectChatAttention : undefined;
          return (
            <li key={row.id} className="project-chat-session-row" data-draft={row.draft ? "true" : undefined} data-done={checked ? "true" : undefined} data-landed={row.landed ? "true" : undefined} data-status={taskStatus(row).kind} data-attention={chatAttentionSummary?.kind ?? undefined}>
              {row.id !== MAIN_SESSION && !row.draft && (
                <input
                  type="checkbox"
                  className="project-chat-task-check"
                  checked={checked}
                  disabled={busy !== null || row.running || row.merging}
                  aria-label={checked ? `Mark ${row.title} not done` : `Mark ${row.title} done`}
                  title={checked ? "Mark not done" : "Mark done"}
                  onChange={() => void toggleDone(row)}
                />
              )}
              <button
                type="button"
                className="project-chat-session"
                aria-current={row.id === selected ? "true" : undefined}
                data-attention={chatAttentionSummary?.kind ?? undefined}
                title={row.branch ? `Branch ${row.branch}` : "Works in the project folder"}
                onClick={() => onSelect(row.id)}
                onDoubleClick={() => { if (row.id !== MAIN_SESSION) void rename(row); }}
              >
                <span
                  className="project-chat-session-dot"
                  data-running={row.running ? "true" : undefined}
                  data-merging={row.merging ? "true" : undefined}
                  data-reviewing={!row.running && !row.merging && isTaskReviewing(row) ? "true" : undefined}
                  aria-hidden="true"
                />
                <span className="project-chat-session-text">
                  <span className="project-chat-session-title">{row.title}</span>
                  <span className="project-chat-session-meta">{formatProviderModelLabel(row.model)}</span>
                  <SessionStand row={row} />
                </span>
                {chatAttentionSummary && <ProjectChatAttentionBadges summary={chatAttentionSummary} />}
              </button>
              {row.id !== MAIN_SESSION && (
                <button
                  type="button"
                  className="project-chat-icon-btn project-chat-session-close"
                  aria-label={`Close ${row.title}`}
                  title="Close task"
                  disabled={busy !== null || row.running || row.merging}
                  onClick={() => void close(row)}
                >
                  <IconClose />
                </button>
              )}
            </li>
          );
        };
        return (
          <>
            <ul className="project-chat-session-list">{active.map(renderRow)}</ul>
            {completed.length > 0 && (
              <div className="project-chat-completed">
                <button
                  type="button"
                  className="project-chat-completed-toggle"
                  aria-expanded={completedOpen}
                  onClick={() => setCompletedOpen((open) => !open)}
                >
                  <span>{completedOpen ? "▾" : "▸"} Completed ({completed.length})</span>
                </button>
                {completedOpen && (
                  <ul className="project-chat-session-list project-chat-session-list-completed">{completed.map(renderRow)}</ul>
                )}
              </div>
            )}
          </>
        );
      })()}
      {confirmDialog}
    </nav>
  );
}
