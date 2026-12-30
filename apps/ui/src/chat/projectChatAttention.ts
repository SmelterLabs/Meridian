import { isProjectChatSession, type ChatSessionSummary } from "./chatClient";

export type ProjectChatTabAttention = "needs-attention" | "unread" | null;

export interface ProjectChatTabTracker {
  running: boolean;
  messageCount: number;
  lastAssistantMessageId: string | null;
  hasAssistantIdField: boolean;
  needsAttention: boolean;
  unread: boolean;
  /** True once the user has viewed this tab during its current `needsAttention` episode. */
  attentionSeen: boolean;
}

export type ProjectChatAttentionMap = ReadonlyMap<string, ProjectChatTabTracker>;

export interface ProjectChatAttentionSummary {
  /** Number of Project Chat tabs with an unseen needs-attention state (e.g. waiting on approval/input). */
  needsAttentionCount: number;
  /** Number of Project Chat tabs with unread messages (excluding tabs already needing attention). */
  unreadOnlyCount: number;
  /** Total distinct Project Chat tabs that are unread or need attention. */
  totalCount: number;
  /** Highest-priority indicator kind across all Project Chat tabs for this project. */
  kind: ProjectChatTabAttention;
}

export function projectChatTabKey(projectKey: string, sessionId: string): string {
  return `${projectKey}\u0000${sessionId}`;
}

function sameTracker(a: ProjectChatTabTracker | undefined, b: ProjectChatTabTracker): boolean {
  return a !== undefined &&
    a.running === b.running &&
    a.messageCount === b.messageCount &&
    a.lastAssistantMessageId === b.lastAssistantMessageId &&
    a.hasAssistantIdField === b.hasAssistantIdField &&
    a.needsAttention === b.needsAttention &&
    a.unread === b.unread &&
    a.attentionSeen === b.attentionSeen;
}

/**
 * Reconciles polled session summaries into the per-tab unread/needs-attention tracker map.
 * - First sighting of a tab establishes its baseline without spuriously marking historical messages unread.
 * - An active, visible tab never becomes unread and marks any active `needsAttention` as seen.
 * - A background tab becomes unread when a new assistant reply arrives (`lastAssistantMessageId` changes),
 *   a running turn finishes (`running: true -> false`), or (when `lastAssistantMessageId` is absent) `messageCount` grows.
 * - Closed tabs are pruned automatically so their badges disappear from the sidebar aggregate.
 */
export function reconcileProjectChatAttention(
  prev: ProjectChatAttentionMap,
  sessionsByProject: Record<string, readonly ChatSessionSummary[]>,
  activeTabKey: string | null,
): ProjectChatAttentionMap {
  let next: Map<string, ProjectChatTabTracker> | null = null;
  const ensureNext = () => {
    if (!next) next = new Map(prev);
    return next;
  };

  for (const [projectKey, rows] of Object.entries(sessionsByProject)) {
    const liveKeys = new Set<string>();
    for (const row of rows) {
      if (!isProjectChatSession(row)) continue;
      const key = projectChatTabKey(projectKey, row.id);
      liveKeys.add(key);

      const isActive = key === activeTabKey;
      const running = Boolean(row.running);
      const messageCount = row.messageCount ?? 0;
      const hasAssistantIdField = row.lastAssistantMessageId !== undefined;
      const lastAssistantMessageId = row.lastAssistantMessageId ?? null;
      const needsAttention = Boolean(row.needsAttention);
      const old = prev.get(key);

      let entry: ProjectChatTabTracker;
      if (!old) {
        entry = {
          running,
          messageCount,
          lastAssistantMessageId,
          hasAssistantIdField,
          needsAttention,
          unread: false,
          attentionSeen: isActive && needsAttention,
        };
      } else if (isActive) {
        entry = {
          running,
          messageCount,
          lastAssistantMessageId,
          hasAssistantIdField,
          needsAttention,
          unread: false,
          attentionSeen: needsAttention,
        };
      } else {
        const assistantChanged = hasAssistantIdField &&
          lastAssistantMessageId !== null &&
          lastAssistantMessageId !== old.lastAssistantMessageId;
        const turnFinished = old.running && !running;
        const countGrewFallback = !hasAssistantIdField && messageCount > old.messageCount;
        const hasNewReply = assistantChanged || turnFinished || countGrewFallback;
        entry = {
          running,
          messageCount,
          lastAssistantMessageId,
          hasAssistantIdField,
          needsAttention,
          unread: old.unread || hasNewReply,
          attentionSeen: needsAttention ? old.attentionSeen : false,
        };
      }

      if (!sameTracker(old, entry)) {
        ensureNext().set(key, entry);
      }
    }

    const prefix = `${projectKey}\u0000`;
    for (const key of prev.keys()) {
      if (key.startsWith(prefix) && !liveKeys.has(key)) {
        ensureNext().delete(key);
      }
    }
  }

  return next ?? prev;
}

/** Synchronously clears unread and marks any current needs-attention as seen when a tab becomes active/visible. */
export function markProjectChatTabRead(
  prev: ProjectChatAttentionMap,
  activeTabKey: string | null,
): ProjectChatAttentionMap {
  if (!activeTabKey) return prev;
  const old = prev.get(activeTabKey);
  if (!old) return prev;
  const attentionSeen = old.needsAttention ? true : old.attentionSeen;
  if (!old.unread && old.attentionSeen === attentionSeen) return prev;
  const next = new Map(prev);
  next.set(activeTabKey, { ...old, unread: false, attentionSeen });
  return next;
}

/** Keeps the active visible tab's baseline synced with live SSE stream events so switching away before the next poll
 *  never spuriously badges already-seen replies as unread, while still catching turns that finish after switching away. */
export function syncActiveProjectChatActivity(
  prev: ProjectChatAttentionMap,
  activeTabKey: string | null,
  activity: {
    running: boolean;
    messageCount: number;
    lastAssistantMessageId: string | null;
    needsAttention: boolean;
  },
): ProjectChatAttentionMap {
  if (!activeTabKey) return prev;
  const old = prev.get(activeTabKey);
  const entry: ProjectChatTabTracker = {
    running: activity.running,
    messageCount: activity.messageCount,
    lastAssistantMessageId: activity.lastAssistantMessageId,
    hasAssistantIdField: true,
    needsAttention: activity.needsAttention,
    unread: false,
    attentionSeen: activity.needsAttention,
  };
  if (sameTracker(old, entry)) return prev;
  const next = new Map(prev);
  next.set(activeTabKey, entry);
  return next;
}

/** Returns the visual attention badge state for a single Project Chat tab. */
export function getProjectChatTabAttention(
  map: ProjectChatAttentionMap,
  projectKey: string,
  sessionId: string,
  isActive: boolean,
): ProjectChatTabAttention {
  if (isActive) return null;
  const entry = map.get(projectChatTabKey(projectKey, sessionId));
  if (!entry) return null;
  if (entry.needsAttention && !entry.attentionSeen) return "needs-attention";
  if (entry.unread) return "unread";
  return null;
}

/** Aggregates unread and needs-attention state across all Project Chat tabs of a project for the left sidebar row. */
export function summarizeProjectChatAttention(
  map: ProjectChatAttentionMap,
  projectKey: string,
  rows: readonly ChatSessionSummary[],
  activeTabKey: string | null,
): ProjectChatAttentionSummary {
  let needsAttentionCount = 0;
  let unreadOnlyCount = 0;
  for (const row of rows) {
    if (!isProjectChatSession(row)) continue;
    const isActive = projectChatTabKey(projectKey, row.id) === activeTabKey;
    const kind = getProjectChatTabAttention(map, projectKey, row.id, isActive);
    if (kind === "needs-attention") needsAttentionCount++;
    else if (kind === "unread") unreadOnlyCount++;
  }
  return attentionSummary(needsAttentionCount, unreadOnlyCount);
}

function attentionSummary(needsAttentionCount: number, unreadOnlyCount: number): ProjectChatAttentionSummary {
  const totalCount = needsAttentionCount + unreadOnlyCount;
  const kind: ProjectChatTabAttention = needsAttentionCount > 0
    ? "needs-attention"
    : unreadOnlyCount > 0
      ? "unread"
      : null;
  return { needsAttentionCount, unreadOnlyCount, totalCount, kind };
}

/** What a folded group of projects hides: its rows' own summaries added together, and the same in words. */
export function combineProjectChatAttention(
  projects: ReadonlyArray<{ name: string; summary: ProjectChatAttentionSummary }>,
): { summary: ProjectChatAttentionSummary; words: string } {
  const part = (count: (summary: ProjectChatAttentionSummary) => number, say: (total: number) => string) => {
    const waiting = projects.filter(({ summary }) => count(summary) > 0);
    const total = waiting.reduce((sum, { summary }) => sum + count(summary), 0);
    const names = waiting.map(({ name }) => name);
    const listed = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
    return { total, words: total > 0 ? `${say(total)} in ${listed}` : "" };
  };
  const needs = part((summary) => summary.needsAttentionCount, (n) => n === 1 ? "1 chat needs you" : `${n} chats need you`);
  const unread = part((summary) => summary.unreadOnlyCount, (n) => n === 1 ? "1 unread reply" : `${n} unread replies`);
  return {
    summary: attentionSummary(needs.total, unread.total),
    words: [needs.words, unread.words].filter(Boolean).join(", "),
  };
}

/* ------------------------------------------------------------------ */
/*  Per-task read state (unread `Replied` -> calm `Idle` once viewed)  */
/* ------------------------------------------------------------------ */

export const TASK_READ_STATE_KEY = "meridian.taskReadState";

export interface TaskReadStamp {
  updatedAt: string | null;
  messageCount: number;
  lastAssistantMessageId: string | null;
}

export type TaskReadMap = Readonly<Record<string, TaskReadStamp>>;

export function taskReadKey(projectKey: string, sessionId: string): string {
  return `${projectKey}:${sessionId}`;
}

export function taskReadStamp(
  row: Pick<ChatSessionSummary, "updatedAt" | "messageCount" | "lastAssistantMessageId">,
): TaskReadStamp {
  return {
    updatedAt: row.updatedAt ?? null,
    messageCount: row.messageCount ?? 0,
    lastAssistantMessageId: row.lastAssistantMessageId ?? null,
  };
}

function sameReadStamp(a: TaskReadStamp | undefined, b: TaskReadStamp): boolean {
  return a !== undefined &&
    a.updatedAt === b.updatedAt &&
    a.messageCount === b.messageCount &&
    a.lastAssistantMessageId === b.lastAssistantMessageId;
}

export function readTaskReadMap(): TaskReadMap {
  try {
    const raw = localStorage.getItem(TASK_READ_STATE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, TaskReadStamp> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      result[key] = {
        updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : null,
        messageCount: typeof obj.messageCount === "number" && Number.isFinite(obj.messageCount) ? obj.messageCount : 0,
        lastAssistantMessageId: typeof obj.lastAssistantMessageId === "string" ? obj.lastAssistantMessageId : null,
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function writeTaskReadMap(map: TaskReadMap): void {
  try {
    localStorage.setItem(TASK_READ_STATE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

/**
 * True when a plain idle task has an unread reply (updated since the user last viewed it).
 * Actionable states (approval, open PR, unshipped commits) are handled separately by `taskStatus`.
 */
export function isTaskUnread(
  readMap: TaskReadMap,
  projectKey: string,
  row: Pick<
    ChatSessionSummary,
    "id" | "kind" | "running" | "merging" | "landed" | "done" | "updatedAt" | "messageCount" | "lastAssistantMessageId"
  >,
  isActive: boolean,
): boolean {
  if (isActive || isProjectChatSession(row) || row.running || row.merging || row.landed || row.done) return false;
  const hasReply = Boolean(row.lastAssistantMessageId) ||
    (row.messageCount ?? 0) > 0 ||
    (row.messageCount === undefined && Boolean(row.updatedAt));
  if (!hasReply) return false;
  const seen = readMap[taskReadKey(projectKey, row.id)];
  if (!seen) return true;
  if (row.lastAssistantMessageId && row.lastAssistantMessageId !== seen.lastAssistantMessageId) return true;
  if (typeof row.messageCount === "number" && row.messageCount > seen.messageCount) return true;
  if (row.updatedAt && row.updatedAt !== seen.updatedAt) {
    const rowTs = Date.parse(row.updatedAt);
    const seenTs = seen.updatedAt ? Date.parse(seen.updatedAt) : 0;
    if (!Number.isFinite(rowTs) || !Number.isFinite(seenTs) || rowTs > seenTs) return true;
  }
  return false;
}

/** Marks a task as read at its current stamp, returning the same reference if unchanged. */
export function markTaskRead(
  prev: TaskReadMap,
  projectKey: string,
  sessionId: string,
  stamp: TaskReadStamp,
): TaskReadMap {
  const key = taskReadKey(projectKey, sessionId);
  const old = prev[key];
  const merged: TaskReadStamp = {
    updatedAt: stamp.updatedAt ?? old?.updatedAt ?? null,
    messageCount: Math.max(stamp.messageCount, old?.messageCount ?? 0),
    lastAssistantMessageId: stamp.lastAssistantMessageId ?? old?.lastAssistantMessageId ?? null,
  };
  if (sameReadStamp(old, merged)) return prev;
  return { ...prev, [key]: merged };
}

/** Prunes read entries for tasks that no longer exist in a project's loaded session list. */
export function pruneTaskReadMap(
  prev: TaskReadMap,
  sessionsByProject: Record<string, readonly ChatSessionSummary[]>,
): TaskReadMap {
  let next: Record<string, TaskReadStamp> | null = null;
  for (const [projectKey, rows] of Object.entries(sessionsByProject)) {
    const prefix = `${projectKey}:`;
    const liveIds = new Set(rows.map((r) => r.id));
    for (const key of Object.keys(prev)) {
      if (key.startsWith(prefix) && !liveIds.has(key.slice(prefix.length))) {
        if (!next) next = { ...prev };
        delete next[key];
      }
    }
  }
  return next ?? prev;
}
