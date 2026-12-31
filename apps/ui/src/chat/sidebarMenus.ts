import { draftHasChoice } from "../../../../shared/draft-start.js";
import { menuSections as sections, type ContextMenuItem } from "../components/ContextMenu";
import { MAIN_SESSION, isTaskDone, isTaskMerged, type ChatSessionSummary } from "./chatClient";
import { canMoveProjectBy, draftStartsAreOff, DRAFT_HOLD_LABELS, type RegisteredProject } from "./chatShared";
import { QUICK_TASK_SHORTCUT_LABEL } from "./QuickTaskPopover";

/**
 * The item lists of the sidebar's menus: one list per kind of row (project, task, draft).
 *
 * A right-click on a row and the row's own "more actions" button open the same list, so there is one place
 * that says what a row can do. Every item calls a handler that a button on the row, or in the task's own
 * screen, already calls; a list adds no action of its own.
 */

/** The sidebar's existing actions, as the menus call them. */
export type SidebarMenuHandlers = {
  onOpenQuickTask: (projectKey: string) => void;
  onOpenNewTask: (projectKey: string) => void;
  onSelectTask: (projectKey: string, sessionId: string, projectFolder?: string) => void;
  onOpenProjectTerminals: (proj: RegisteredProject) => void;
  onToggleProjectPin: (proj: RegisteredProject) => void;
  onMoveProjectBy: (proj: RegisteredProject, delta: -1 | 1) => void;
  onCopyProjectPath: (proj: RegisteredProject) => void;
  onOpenProjectSettings: () => void;
  onRemoveProject: (proj: RegisteredProject) => void;
  onRenameTask: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onPreviewTask: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onCopyTaskBranch: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onToggleTaskDone: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onCloseTask: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  onStartDraft: (proj: RegisteredProject, row: ChatSessionSummary) => void;
  /** Saves "Wait for me" (`true`) or "Start by itself" on a draft, as its editor does. */
  onHoldDraft: (proj: RegisteredProject, row: ChatSessionSummary, hold: boolean) => void;
  onOpenProjectAutomation: (proj: RegisteredProject) => void;
};

/** What a list needs to know about the sidebar beyond the row itself. */
export type SidebarMenuState = {
  /** All projects in sidebar order: Move up and Move down exist only where there is somewhere to move. */
  projects: readonly RegisteredProject[];
  /** A sidebar action is in flight; the row's own buttons are disabled while it is. */
  busy: boolean;
  /** This draft is being started. */
  startingDraft?: boolean;
};

export function projectMenuItems(
  proj: RegisteredProject,
  state: Pick<SidebarMenuState, "projects">,
  handlers: SidebarMenuHandlers,
): ContextMenuItem[] {
  const index = state.projects.findIndex((item) => item.key === proj.key);
  return sections(
    [
      {
        key: "quick-task",
        label: "Quick Task",
        shortcut: QUICK_TASK_SHORTCUT_LABEL,
        onSelect: () => handlers.onOpenQuickTask(proj.key),
      },
      { key: "new-task", label: "New task", onSelect: () => handlers.onOpenNewTask(proj.key) },
      {
        key: "project-chat",
        label: "Open Project Chat",
        onSelect: () => handlers.onSelectTask(proj.key, MAIN_SESSION, proj.folder),
      },
      { key: "terminals", label: "Open Terminals", onSelect: () => handlers.onOpenProjectTerminals(proj) },
    ],
    [
      !proj.protected && {
        key: "pin",
        label: proj.pinned ? "Unpin" : "Pin to top",
        onSelect: () => handlers.onToggleProjectPin(proj),
      },
      canMoveProjectBy(state.projects, index, -1) && {
        key: "move-up",
        label: "Move up",
        onSelect: () => handlers.onMoveProjectBy(proj, -1),
      },
      canMoveProjectBy(state.projects, index, 1) && {
        key: "move-down",
        label: "Move down",
        onSelect: () => handlers.onMoveProjectBy(proj, 1),
      },
    ],
    [
      { key: "copy-path", label: "Copy folder path", onSelect: () => handlers.onCopyProjectPath(proj) },
      { key: "settings", label: "Project settings…", onSelect: () => handlers.onOpenProjectSettings() },
    ],
    [
      !proj.protected && {
        key: "remove",
        label: "Remove from Meridian…",
        danger: true,
        onSelect: () => handlers.onRemoveProject(proj),
      },
    ],
  );
}

/**
 * Whether the sidebar can offer Preview for a task: the project has a preview command saved, and the task
 * still has a copy to serve (the same condition as the Preview button in the task's Pull Request section).
 * A command that would only be detected from the copy's `package.json` is not known to the page before a
 * preview is started, so the sidebar does not offer it; the button in the task's own screen still does.
 */
export function canPreviewFromSidebar(proj: RegisteredProject, row: ChatSessionSummary): boolean {
  return Boolean(proj.previewCommand?.trim()) && Boolean(row.branch) && !row.draft && !isTaskMerged(row);
}

export function taskMenuItems(
  proj: RegisteredProject,
  row: ChatSessionSummary,
  state: Pick<SidebarMenuState, "busy">,
  handlers: SidebarMenuHandlers,
): ContextMenuItem[] {
  // The same condition that disables the row's checkbox and its close button.
  const locked = state.busy || Boolean(row.running) || Boolean(row.merging);
  return sections(
    [
      { key: "rename", label: "Rename", onSelect: () => handlers.onRenameTask(proj, row) },
      canPreviewFromSidebar(proj, row) && {
        key: "preview",
        label: "Preview",
        onSelect: () => handlers.onPreviewTask(proj, row),
      },
      Boolean(row.branch) && {
        key: "copy-branch",
        label: "Copy branch name",
        onSelect: () => handlers.onCopyTaskBranch(proj, row),
      },
    ],
    [
      {
        key: "done",
        label: isTaskDone(row) ? "Reopen" : "Mark done",
        disabled: locked,
        onSelect: () => handlers.onToggleTaskDone(proj, row),
      },
    ],
    [
      {
        key: "close",
        label: "Close task",
        danger: true,
        disabled: locked,
        onSelect: () => handlers.onCloseTask(proj, row),
      },
    ],
  );
}

export function draftMenuItems(
  proj: RegisteredProject,
  row: ChatSessionSummary,
  state: Pick<SidebarMenuState, "busy" | "startingDraft">,
  handlers: SidebarMenuHandlers,
): ContextMenuItem[] {
  const starting = Boolean(state.startingDraft);
  const choice = draftHasChoice(row);
  const hold = Boolean(row.draftStart?.hold);
  const failed = row.draftStart?.stayed?.why === "failed";
  return sections(
    [
      {
        key: "start",
        label: "Start draft",
        disabled: starting || state.busy,
        onSelect: () => handlers.onStartDraft(proj, row),
      },
      // Opening a draft is editing it: the draft's row opens its editor.
      { key: "edit", label: "Edit", onSelect: () => handlers.onSelectTask(proj.key, row.id, proj.folder) },
    ],
    [
      choice && { key: "start-by-itself", label: DRAFT_HOLD_LABELS.start, checked: !hold, disabled: starting, onSelect: () => handlers.onHoldDraft(proj, row, false) },
      choice && { key: "wait-for-me", label: DRAFT_HOLD_LABELS.hold, checked: hold, disabled: starting, onSelect: () => handlers.onHoldDraft(proj, row, true) },
      // The choice above has no effect while the setting is off, so the menu says so and leads there.
      choice && draftStartsAreOff(row) && { key: "auto-start-setting", label: "Starting by itself is off: settings…", onSelect: () => handlers.onOpenProjectAutomation(proj) },
      // Not a choice any more, but an answer to a start that failed: the draft goes back to rest.
      failed && { key: "wait-for-me", label: DRAFT_HOLD_LABELS.hold, disabled: starting, onSelect: () => handlers.onHoldDraft(proj, row, true) },
    ],
    [
      {
        key: "discard",
        label: "Discard draft",
        danger: true,
        disabled: starting || state.busy || Boolean(row.running) || Boolean(row.merging),
        onSelect: () => handlers.onCloseTask(proj, row),
      },
    ],
  );
}

/** The list for one sidebar row: a Project Chat row is its project, a draft is a draft, anything else a task. */
export function sidebarRowMenuItems(
  proj: RegisteredProject,
  row: ChatSessionSummary,
  state: SidebarMenuState,
  handlers: SidebarMenuHandlers,
): ContextMenuItem[] {
  if (row.id === MAIN_SESSION) return projectMenuItems(proj, state, handlers);
  if (row.draft) return draftMenuItems(proj, row, state, handlers);
  return taskMenuItems(proj, row, state, handlers);
}

/** The menu's accessible name, which says which row it belongs to. */
export function sidebarRowMenuLabel(proj: RegisteredProject, row: ChatSessionSummary): string {
  return row.id === MAIN_SESSION ? `${proj.name} actions` : `${row.title} actions`;
}
