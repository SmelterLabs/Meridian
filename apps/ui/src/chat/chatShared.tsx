import type { ReactNode } from "react";
import type { ProjectChatAttachment, ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { draftStart } from "../../../../shared/draft-start.js";
import { imageTypeOf } from "../../../../shared/image-type.js";
import { DRAFT_READY } from "../../../../shared/task-preview.js";
import type { ConfirmOptions } from "../components/ConfirmDialog";
import { formatModelDisplayName } from "../mc/modelDisplayName";
import { isProtectedProject, normPath, type Project } from "../mc/projectModel";
import { ACTIVE_WORKSPACE_EVENT, readStoredActiveWorkspace } from "../mc/workspaceStorage";
import { keepSentImage } from "./chatImages";
import { DraftStore } from "./draftStore";
import {
  ChatSessionError, MAIN_SESSION, closeChatSession, isProjectChatSession,
  taskStatus, taskStatusText, type TaskStatus,
  type ChatSessionSummary, type IgnoredEntry,
} from "./chatClient";
import type { ProjectChatAttentionSummary, ProjectChatTabAttention } from "./projectChatAttention";

export const MAX_FILES = 6;
export const MAX_BYTES = 4 * 1024 * 1024;
export function attachmentError(files: File[]): string | null {
  if (files.length > MAX_FILES || files.reduce((bytes, file) => bytes + file.size, 0) > MAX_BYTES) {
    return `Attach up to ${MAX_FILES} files, 4 MB total.`;
  }
  const invalid = files.find(file => file.type.startsWith("image/") &&
    (!file.size || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type)));
  return invalid ? `Cannot attach ${invalid.name}. Choose a nonempty PNG, JPEG, GIF or WebP image.` : null;
}

export const WIDTH_KEY = "meridian.chatWidth";
export const WIDE_KEY = "meridian.chatWide";
export const SESSIONS_OPEN_KEY = "meridian.chatSessionsOpen";
export const SESSION_KEY_PREFIX = "meridian.chatSession.";
export const SELECTED_TASK_KEY = "meridian.selectedTask";
export const TASK_SIDEBAR_FILTER_KEY = "meridian.taskSidebarFilter";
export const TASK_SIDEBAR_GROUP_BY_KEY = "meridian.taskSidebarGroupBy";
export const TASK_SIDEBAR_SORT_BY_KEY = "meridian.taskSidebarSortBy";
export const TASK_SIDEBAR_CATEGORY_PROJECTS_KEY = "meridian.taskSidebarCategoryProjects";
export const TASK_DETAILS_OPEN_KEY = "meridian.taskDetailsOpen";
export const DETAILS_WIDTH_KEY = "meridian.projectChat.detailsWidth";
export const DETAILS_MIN_WIDTH = 240;
export const DETAILS_DEFAULT_WIDTH = 292;
export const DETAILS_EXPANDED_WIDTH = 480;
export const DETAILS_MAX_WIDTH = 680;
export const DETAILS_CHAT_MIN_WIDTH = 360;
export const DETAILS_RESIZE_STEP = 24;
export const TASK_SIDEBAR_WIDTH_KEY = "meridian.taskSidebarWidth";
/** Which projects are folded shut in the task sidebar: "p:<project>". */
export const TASK_COLLAPSED_KEY = "meridian.taskCollapsed";
export const SESSION_POLL_MS = 4000;
export const DETAILS_POLL_MS = 2500;
/** How soon Details reads a task's status again while the Bridge is still asking GitHub about its pull
 *  request, and how many such reads in a row it makes before going back to its usual pace. */
export const DETAILS_GITHUB_POLL_MS = 1000;
export const DETAILS_GITHUB_QUICK_READS = 10;

/** When Details reads a task's status next. The status read does not wait for GitHub: it says GitHub is
 *  still being asked (`githubPending`), and the answer is on the next read. So that read is made a second
 *  later instead of a poll period later, for as many reads as a slow GitHub may reasonably take; a GitHub
 *  that never answers falls back to the usual pace. */
export function detailsPollDelay(working: boolean, githubPending: boolean, quickReads: number): number {
  if (githubPending && quickReads < DETAILS_GITHUB_QUICK_READS) return DETAILS_GITHUB_POLL_MS;
  return working ? DETAILS_POLL_MS : 15_000;
}
export const MAX_CONFLICT_FILES = 6;
/** Unsent text and attachments per task, so switching tasks does not lose a half-written message. The text
 *  also survives a reload or a cold start (`DraftStore`); attachments live only as long as the page. */
export const drafts = new DraftStore();
export const draftFiles = new Map<string, File[]>();
/** Per-draft key while a draft is being started; the sidebar row and the draft editor both read it. */
export const draftStartBusyKey = (projectKey: string, sessionId: string) => `${projectKey}:${sessionId}:start`;

export function draftDependencyState(dependency?: string) {
  if (!dependency) return;
  return dependency === DRAFT_READY ? "ready" : "waiting";
}

/** What a waiting draft says of itself, and how it is coloured: `next` is Meridian's to start. The sidebar row and
 *  the editor both draw this, and the menu and Details read the same shared answer (`draftStart`). */
export interface DraftWords { text: string; says: string; state: "waiting" | "ready" | "next" | "failed" }

export function draftWords(row: ChatSessionSummary): DraftWords | null {
  const start = draftStart(row);
  if (!start) return row.draftDependency ? { text: row.draftDependency, says: row.draftDependency, state: draftDependencyState(row.draftDependency)! } : null;
  return {
    text: start.label, says: start.says,
    state: row.draftStart?.stayed?.why === "failed" ? "failed" : start.who === "meridian" ? "next" : draftDependencyState(row.draftDependency) ?? "waiting",
  };
}

/** Meridian is starting this draft now: every control that would start or change it rests. */
export function startedByMeridian(row: ChatSessionSummary): boolean {
  return row.draftStart?.state === "starting" && draftStart(row)?.who === "meridian";
}

export const DRAFT_HOLD_LABELS = { start: "Start by itself", hold: "Wait for me" } as const;

/** Nothing starts by itself where the setting is off, whatever is chosen on the draft. */
export function draftStartsAreOff(row: ChatSessionSummary): boolean {
  return row.automation?.values.autoStartDrafts !== "on";
}

/** The list with the row a save or a start answered with in place of the one it had. An answer that says nothing of
 *  automation (a Bridge of an earlier version) changed nothing about it: the row keeps what the list last said. */
export function withAnsweredRow(rows: ChatSessionSummary[], answered: ChatSessionSummary): ChatSessionSummary[] {
  return rows.map((row) => row.id !== answered.id ? row : answered.automation ? answered : {
    ...answered,
    ...(row.automation ? { automation: row.automation } : {}),
    ...(row.automationPaused ? { automationPaused: row.automationPaused } : {}),
  });
}

export function draftStartConfirmation(row: ChatSessionSummary): ConfirmOptions | undefined {
  if (draftDependencyState(row.draftDependency) !== "waiting") return;
  return {
    title: `Start “${row.title}” anyway?`,
    detail: `${row.draftDependency}\n\nStarting now creates a worktree without waiting for these prerequisites.`,
    confirmLabel: "Start anyway",
    tone: "danger",
  };
}

/** Past this many ignored files, the close is not offered from here: nobody reads a list that long. */
export const MAX_CONFIRM_IGNORED = 40;
export const LEGACY_RESTART_NOTICE = "Bridge restarted while this turn was running.";
export { RESUME_INTERRUPTED_PROMPT } from "../../../../shared/review-recommendation.js";

export function isInterruptedNotice(message: ProjectChatMessage): boolean {
  return message.role === "notice" && (message.status === "interrupted" || message.text === LEGACY_RESTART_NOTICE);
}

/**
 * Closes a task after asking. The Bridge refuses a close that would lose something and says what. Each kind
 * is agreed to once, by name; a second refusal of the same kind (something changed meanwhile) is thrown as
 * the error it is. `started` runs once the first question is answered yes. False when any answer was no.
 */
export async function closeTaskAsking(
  confirm: (options: ConfirmOptions) => Promise<boolean>,
  projectKey: string,
  row: ChatSessionSummary,
  started: () => void,
): Promise<boolean> {
  if (row.draft) {
    started();
    await closeChatSession(projectKey, row.id);
    return true;
  }
  const asked = row.landed
    ? await confirm({
      title: `Remove “${row.title}” from the list?`,
      detail: "Its conversation is deleted. Its copy of the project went when its pull request was merged.",
      confirmLabel: "Remove task",
      tone: "danger",
    })
    : await confirm({
      title: `Close “${row.title}”?`,
      detail: "Its copy of the project and its branch are deleted.",
      ...(row.branch ? { path: row.branch } : {}),
      confirmLabel: "Close task",
      tone: "danger",
    });
  if (!asked) return false;
  started();
  const agreed: { ignored?: IgnoredEntry[]; commits?: string; ignoreProcesses?: boolean } = {};
  for (;;) {
    try {
      await closeChatSession(projectKey, row.id, agreed);
      return true;
    } catch (failure) {
      if (!(failure instanceof ChatSessionError)) throw failure;
      if (failure.processCheckBlocked && !agreed.ignoreProcesses) {
        if (!await confirm({
          title: `Close “${row.title}” anyway?`,
          detail: `${failure.message} Closing anyway skips the running-process check and attempts to delete the copy.`,
          ...(row.folder ? { path: row.folder } : {}),
          confirmLabel: "Close anyway",
          tone: "danger",
        })) return false;
        agreed.ignoreProcesses = true;
      } else if (failure.commits && !agreed.commits) {
        const { subjects, count, stamp } = failure.commits;
        const heading = subjects.length < count ? `The newest ${subjects.length} of them:` : count === 1 ? "It is:" : "They are:";
        if (!await confirm({
          title: `Delete ${count === 1 ? "an unpushed commit" : `${count} unpushed commits`} and close the task?`,
          detail: `Closing “${row.title}” deletes ${count} commit${count === 1 ? "" : "s"} that no other branch has and that were never pushed. ${heading}`,
          path: subjects.join("\n"),
          confirmLabel: count === 1 ? "Delete it and close" : `Delete all ${count} and close`,
          tone: "danger",
        })) return false;
        agreed.commits = stamp;
      } else if ((failure.ignored || failure.ignoredCount !== undefined) && !agreed.ignored) {
        // Ignored files (build output, scratch) are deleted only when every one has been seen and agreed to.
        const count = failure.ignored?.length ?? failure.ignoredCount ?? 0;
        if (!failure.ignored || count > MAX_CONFIRM_IGNORED) {
          throw new Error(`This task's copy holds ${count} files or folders git ignores that Meridian did not put there. Remove them from ${row.folder ?? "its folder"} first, then close the task.`);
        }
        if (!await confirm({
          title: "Delete ignored files and close the task?",
          detail: `Closing “${row.title}” deletes these files and folders, which git ignores and Meridian did not put there:`,
          path: failure.ignored.map(({ path }) => path).join("\n"),
          confirmLabel: "Delete them and close",
          tone: "danger",
        })) return false;
        agreed.ignored = failure.ignored;
      } else {
        throw failure;
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Compact crisp SVG icons (14-16px stroke)                           */
/* ------------------------------------------------------------------ */

export function IconClose() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function IconPanelRight() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M10.5 2.5v11" />
    </svg>
  );
}

export function IconRefresh() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.7h-2.7" />
    </svg>
  );
}

export function IconMore() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  );
}

export function IconFolder() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z" />
    </svg>
  );
}

/** An eraser: clearing a chat. Never a plus, which opens a new tab. */
export function IconClearChat() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.3 13.2 2.8 9.7a1.2 1.2 0 0 1 0-1.7l5.5-5.5a1.2 1.2 0 0 1 1.7 0l3.2 3.2a1.2 1.2 0 0 1 0 1.7l-5.8 5.8H6.3zM5.6 5.2l4.9 4.9M7.4 13.2h6.4" />
    </svg>
  );
}

export function IconPlus() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

export function IconViewOptions() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3" />
    </svg>
  );
}

export function IconFilter() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.25 3.25h11.5L9.5 8.2v4.05l-3 1.25V8.2L2.25 3.25Z" />
    </svg>
  );
}

export function IconExpand() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" />
    </svg>
  );
}

export function IconCollapse() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5 14 2M6.5 9.5 2 14" />
    </svg>
  );
}

export function IconList() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
    </svg>
  );
}

export function IconPaperclip() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.2 7.5L7.55 13.15a3.5 3.5 0 01-4.95-4.95l5.9-5.9a2.3 2.3 0 013.25 3.25l-5.7 5.7a1.1 1.1 0 01-1.56-1.56l5.2-5.2" />
    </svg>
  );
}

export function IconImage() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <circle cx="5.75" cy="6.25" r="1.15" />
      <path d="M2.5 11.5l3.25-3 2.5 2.25 2.25-2 3 2.75" />
    </svg>
  );
}

export function IconCamera() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 6a1.5 1.5 0 011.5-1.5h1.4l1-1.75h4.2l1 1.75h1.4A1.5 1.5 0 0114 6v5.25a1.5 1.5 0 01-1.5 1.5h-9a1.5 1.5 0 01-1.5-1.5V6z" />
      <circle cx="8" cy="8.5" r="2.4" />
    </svg>
  );
}

export function IconSend() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12.75V3.25M4.25 6.75L8 3l3.75 3.75" />
    </svg>
  );
}

export function IconStop() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="1.75" />
    </svg>
  );
}

export function IconChevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 2.75L7.75 6 4.5 9.25" />
    </svg>
  );
}

export function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 6.3L4.9 8.7 9.5 3.5" />
    </svg>
  );
}

export function IconPullRequest() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="3" cy="2.75" r="1.4" />
      <circle cx="3" cy="9.25" r="1.4" />
      <circle cx="9" cy="9.25" r="1.4" />
      <path d="M3 4.15v3.7M9 7.85V5.25a1.5 1.5 0 0 0-1.5-1.5H6.25" />
    </svg>
  );
}

export function IconMerge() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="3" cy="2.75" r="1.4" />
      <circle cx="3" cy="9.25" r="1.4" />
      <circle cx="9" cy="8.5" r="1.4" />
      <path d="M3 4.15v3.7M3 4.15c0 2.3 1.4 4.35 4.6 4.35" />
    </svg>
  );
}

export function IconReview() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="5.25" cy="5.25" r="3.25" />
      <path d="M7.75 7.75L10.5 10.5" />
    </svg>
  );
}

/** Two arrows going round: Meridian has the next step and takes it by itself. It stands still on purpose; only
 *  something that is running moves. */
export function IconNext() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 5.25A4.6 4.6 0 0 1 9.6 3.1L10.5 4.1M10.5 1.4v2.7H7.8" />
      <path d="M10.5 6.75A4.6 4.6 0 0 1 2.4 8.9L1.5 7.9M1.5 10.6V7.9h2.7" />
    </svg>
  );
}

export function IconWaiting() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <path d="M2.5 1.5h7A1.5 1.5 0 0 1 11 3v4a1.5 1.5 0 0 1-1.5 1.5H6.4L3.6 10.8a.4.4 0 0 1-.66-.3V8.5H2.5A1.5 1.5 0 0 1 1 7V3a1.5 1.5 0 0 1 1.5-1.5z" />
    </svg>
  );
}

export function IconIdle() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="6" cy="6" r="3.25" />
    </svg>
  );
}

export function IconDraft() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 1.75l1.75 1.75-6 6H2.5V7.75l6-6z" />
    </svg>
  );
}

export function IconError() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M3.25 3.25l5.5 5.5M8.75 3.25l-5.5 5.5" />
    </svg>
  );
}

export function IconInterrupted() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.25 14 13H2L8 2.25z" />
      <path d="M8 6.5v3" />
      <circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconFile() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 2H4.5A1.5 1.5 0 003 3.5v9A1.5 1.5 0 004.5 14h7a1.5 1.5 0 001.5-1.5V5.5L9.5 2z" />
      <path d="M9.5 2v3.5H13" />
    </svg>
  );
}

export function IconCopy() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.75A1.25 1.25 0 009.25 2.5h-5.5A1.25 1.25 0 002.5 3.75v5.5a1.25 1.25 0 001.25 1.25H5.5" />
    </svg>
  );
}

export function IconArrowDown() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3.25v9.5M4.25 9.25L8 13l3.75-3.75" />
    </svg>
  );
}

export function IconStar({ filled }: { filled: boolean }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.1l1.78 3.61 3.98.58-2.88 2.81.68 3.96L8 11.19l-3.56 1.87.68-3.96L2.24 6.29l3.98-.58L8 2.1z" />
    </svg>
  );
}

export function IconSearch() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  );
}

export function selectedFolder(): string {
  return normPath(readStoredActiveWorkspace() ?? "");
}

export function subscribeSelection(listener: () => void): () => void {
  window.addEventListener(ACTIVE_WORKSPACE_EVENT, listener);
  return () => window.removeEventListener(ACTIVE_WORKSPACE_EVENT, listener);
}

export function retileStage(): void {
  window.dispatchEvent(new Event("meridian:rail-resized"));
}


export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function shortenPath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return raw;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function extractPastedImages(clipboard: DataTransfer | null | undefined, existingCount: number): File[] {
  if (!clipboard) return [];
  const fromFiles = Array.from(clipboard.files ?? []).filter((file) => file.type.startsWith("image/"));
  if (fromFiles.length) return fromFiles;
  const fromItems: File[] = [];
  let seq = existingCount;
  for (const item of Array.from(clipboard.items ?? [])) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const raw = item.getAsFile();
    if (!raw) continue;
    if (raw.name && raw.name !== "image.png") {
      fromItems.push(raw);
    } else {
      seq++;
      const ext = raw.type === "image/jpeg" ? "jpg" : raw.type === "image/webp" ? "webp" : raw.type === "image/gif" ? "gif" : "png";
      fromItems.push(new File([raw], `screenshot-${seq}.${ext}`, { type: raw.type }));
    }
  }
  return fromItems;
}

export type ShownImage = { src: string; name: string };

export async function readAttachments(selectedFiles: File[]): Promise<ProjectChatAttachment[]> {
  return Promise.all(selectedFiles.map(async (file) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    // The page that sends a picture shows its own copy of it and does not read it back from the Bridge.
    void keepSentImage(file, bytes);
    // The browser goes by the file's extension, so a JPEG saved as .png is called a PNG. The Bridge refuses a
    // picture that is not what it is sent as, so it is sent as what it is.
    const mediaType = (file.type.startsWith("image/") && imageTypeOf(bytes)) || file.type || "application/octet-stream";
    return { name: file.name, mediaType, base64: btoa(binary) };
  }));
}

export { prefersReducedMotion, subscribeReducedMotion } from "../reducedMotion";

export function sidebarSessionRows(rows: readonly ChatSessionSummary[]): ChatSessionSummary[] {
  const anyProjectChatRunning = rows.some((row) => isProjectChatSession(row) && row.running);
  const out: ChatSessionSummary[] = [];
  for (const row of rows) {
    if (row.id !== MAIN_SESSION && isProjectChatSession(row)) continue;
    out.push(row.id === MAIN_SESSION && anyProjectChatRunning && !row.running ? { ...row, running: true } : row);
  }
  return out;
}

/** Picks the next sequential tab title ("Chat 2", "Chat 3", ...) not already used in the tab strip. */
export function nextProjectChatTitle(tabs: readonly ChatSessionSummary[]): string {
  const used = new Set(tabs.map((tab) => tab.title.trim().toLowerCase()));
  for (let n = 2; ; n++) {
    const candidate = `Chat ${n}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** `silent` leaves out the badges' own words, for a line whose name and tooltip already say them. */
export function ProjectChatAttentionBadges({ summary, silent = false }: { summary: ProjectChatAttentionSummary; silent?: boolean }) {
  if (summary.totalCount === 0) return null;
  const spoken = (label: string) => silent ? {} : { role: "img", "aria-label": label, title: label };
  const attentionLabel = summary.needsAttentionCount === 1
    ? "1 Project Chat tab needs your attention"
    : `${summary.needsAttentionCount} Project Chat tabs need your attention`;
  const unreadLabel = summary.unreadOnlyCount === 1
    ? "1 Project Chat tab has a new unread message"
    : `${summary.unreadOnlyCount} Project Chat tabs have new unread messages`;
  return (
    <span className="project-chat-attention-badges" aria-hidden={silent ? "true" : undefined}>
      {summary.needsAttentionCount > 0 && (
        <span
          className="project-chat-attention-badge"
          data-kind="needs-attention"
          {...spoken(attentionLabel)}
        >
          {summary.needsAttentionCount > 1 ? summary.needsAttentionCount : "!"}
        </span>
      )}
      {summary.unreadOnlyCount > 0 && (
        <span
          className="project-chat-attention-badge"
          data-kind="unread"
          {...spoken(unreadLabel)}
        >
          {summary.unreadOnlyCount}
        </span>
      )}
    </span>
  );
}

export function ProjectChatTabs({
  tabs,
  activeId,
  busy,
  tabAttention,
  onSelect,
  onAdd,
  onCloseTab,
}: {
  tabs: readonly ChatSessionSummary[];
  activeId: string;
  busy: boolean;
  tabAttention?: ((tabId: string) => ProjectChatTabAttention) | undefined;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onCloseTab: (tab: ChatSessionSummary) => void;
}) {
  return (
    <div className="project-chat-tabs" role="tablist" aria-label="Project chat tabs">
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        const closable = tab.id !== MAIN_SESSION;
        const attention = active ? null : (tabAttention?.(tab.id) ?? null);
        const tabTitle = attention === "needs-attention"
          ? `${tab.title} — Needs your attention`
          : attention === "unread"
            ? `${tab.title} — New unread message`
            : tab.title;
        return (
          <div
            key={tab.id}
            className="project-chat-tab"
            data-active={active ? "true" : undefined}
            data-closable={closable ? "true" : undefined}
            data-attention={attention ?? undefined}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              className="project-chat-tab-btn"
              title={tabTitle}
              onClick={() => onSelect(tab.id)}
            >
              {attention === "needs-attention" ? (
                <span className="project-chat-tab-badge" data-kind="needs-attention" role="img" aria-label="Needs your attention">!</span>
              ) : (
                <>
                  {tab.running && <span className="project-chat-task-spinner project-chat-tab-spinner" aria-hidden="true" />}
                  {attention === "unread" && (
                    <span className="project-chat-tab-badge" data-kind="unread" role="img" aria-label="New unread message" />
                  )}
                </>
              )}
              <span className="project-chat-tab-label">{tab.title}</span>
            </button>
            {closable && (
              <button
                type="button"
                className="project-chat-tab-close"
                aria-label={`Close ${tab.title}`}
                title={`Close ${tab.title}`}
                disabled={busy}
                onClick={() => onCloseTab(tab)}
              >
                <IconClose />
              </button>
            )}
          </div>
        );
      })}
      <button
        type="button"
        className="project-chat-tab-add"
        aria-label="New project chat tab"
        title="Open another Project Chat tab"
        disabled={busy}
        onClick={onAdd}
      >
        <IconPlus />
      </button>
    </div>
  );
}

export function Header({
  title,
  subtitle,
  tabs,
  connection,
  working,
  merging,
  mergingLabel,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string | undefined;
  tabs?: ReactNode;
  connection?: "loading" | "connected" | "reconnecting" | "disconnected";
  working?: boolean;
  merging?: boolean;
  mergingLabel?: string | undefined;
  onClose?: (() => void) | undefined;
  children?: ReactNode;
}) {
  return (
    <header className="project-chat-header">
      <div className="project-chat-header-title">
        {connection && (
          <span
            className="project-chat-conn-dot"
            data-state={merging ? "merging" : connection === "reconnecting" ? connection : working ? "working" : connection}
            aria-hidden="true"
            title={merging ? (mergingLabel ?? "Merging…") : connection === "reconnecting" ? "Reconnecting…" : working ? "Working" : connection === "connected" ? "Connected" : connection === "loading" ? "Connecting…" : "Disconnected"}
          />
        )}
        <div className="project-chat-header-names">
          <h2 title={title}>{title}</h2>
          {subtitle && <span className="project-chat-header-subtitle" title={subtitle}>{subtitle}</span>}
        </div>
        {/* In the header so it moves nothing: the transcript and the composer stay exactly where they are. */}
        {connection === "reconnecting" && (
          <span className="project-chat-conn-label" role="status">Reconnecting…</span>
        )}
        {tabs}
      </div>
      <div className="project-chat-header-actions">
        {children}
        {onClose && (
          <button
            type="button"
            className="project-chat-icon-btn project-chat-close"
            onClick={onClose}
            aria-label="Close Chat"
            title="Close Chat"
          >
            <IconClose />
          </button>
        )}
      </div>
    </header>
  );
}

export type RegisteredProject = {
  key: string; name: string; folder: string; pinned?: boolean; order?: number; protected?: boolean;
  /** The preview command saved for the project in Settings, when there is one. */
  previewCommand?: string;
};

/** Pinning takes precedence over registry order, so only moves within a group are visible. */
export function canMoveProjectBy(projects: readonly RegisteredProject[], index: number, delta: -1 | 1): boolean {
  const project = projects[index];
  const neighbor = projects[index + delta];
  return !!project && !!neighbor && Boolean(project.pinned) === Boolean(neighbor.pinned);
}

/**
 * A row of the project registry as the Tasks list keeps it, or null for a row it cannot use. The one place
 * the list reads the server's names: a protected project is the one the registry calls `permanent`.
 */
export function registeredProject(row: unknown): RegisteredProject | null {
  const given = row && typeof row === "object" ? row as Record<string, unknown> : null;
  if (!given || typeof given.key !== "string" || !given.key || typeof given.name !== "string" || typeof given.folder !== "string") return null;
  const command = given.preview_command;
  return {
    key: given.key, name: given.name, folder: given.folder,
    pinned: Boolean(given.pinned),
    order: typeof given.order === "number" ? given.order : undefined,
    protected: isProtectedProject(given as Partial<Project>),
    previewCommand: typeof command === "string" && command.trim() ? command : undefined,
  };
}

export function sortRegisteredProjects(list: RegisteredProject[]): RegisteredProject[] {
  return [...list].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const ordA = typeof a.order === "number" ? a.order : Number.MAX_SAFE_INTEGER;
    const ordB = typeof b.order === "number" ? b.order : Number.MAX_SAFE_INTEGER;
    if (ordA !== ordB) return ordA - ordB;
    return a.name.localeCompare(b.name);
  });
}

/** Whose turn it is, for a screen reader: the icon says it by its shape alone. */
const TURN_SAID: Partial<Record<TaskStatus["kind"], string>> = {
  working: "The agent is working", next: "Meridian has the next step",
  waiting: "Your turn", failed: "Your turn", replied: "Your turn",
};

/** A task's one status as an icon, which is first of all whose turn it is: a spinner while the agent works, two
 *  arrows while Meridian has the next step, and a speech bubble or the pull request's mark when it is the
 *  person's. A task nothing is automatic for also has the pulsing review and merge icons, and each way of being
 *  at rest has its own mark. */
export function TaskStatusIcon({ status: { kind, label, detail, review, waitsOn } }: { status: TaskStatus }) {
  const turn = kind === "pr" && !waitsOn ? "Your turn" : TURN_SAID[kind];
  return (
    <span className="project-chat-task-status" data-kind={kind} data-review={review} role="img" aria-label={turn ? `${turn}: ${label}` : label} title={kind === "next" ? detail : label}>
      {kind === "merging" ? <IconMerge />
        : kind === "next" ? <IconNext />
        : kind === "working" ? <span className="project-chat-task-spinner" />
        : kind === "reviewing" ? <IconReview />
        : kind === "draft" ? <IconDraft />
        : kind === "done" ? <IconCheck />
        : kind === "pr" ? <IconPullRequest />
        : kind === "waiting" || kind === "failed" ? <IconWaiting />
        : kind === "replied" ? <span className="project-chat-task-unread-dot" />
        : <IconIdle />}
    </span>
  );
}

export function shortModel(model: string): string {
  return formatModelDisplayName(model, { includeFamilyPrefix: false });
}

export function SessionStand({ row, status = taskStatus(row) }: { row: ChatSessionSummary; status?: TaskStatus }) {
  return <span className="project-chat-session-stand" data-kind={status.kind} data-review={status.review}>
    {taskStatusText(status, row.commits)}
  </span>;
}
