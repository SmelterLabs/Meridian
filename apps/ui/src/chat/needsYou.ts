import { isProjectChatSession, isTaskDone, taskStatus, type ChatSessionSummary } from "./chatClient";
import { isTaskUnread, type TaskReadMap } from "./projectChatAttention";

export type SidebarState = "Working" | "Needs you" | "Draft" | "Idle" | "Merged" | "Done";

/** The group a task's row belongs to in the sidebar, and the state its filter pill counts. This is the one
 *  definition of "Needs you": the sidebar's sections and pills, the phone's badge and the arrival ding all
 *  read it. A row is there only when a person has something to do: one whose only next step is its pull
 *  request's checks finishing is in "Working", with its own words and colour, until they finish. */
export function sidebarState(row: ChatSessionSummary, unread = false): SidebarState {
  if (isTaskDone(row)) return "Done";
  const status = taskStatus(row, { unread });
  if (status.waitsOn === "checks") return "Working";
  switch (status.kind) {
    case "working": case "reviewing": case "merging": return "Working";
    case "draft": return "Draft";
    case "done": return "Merged";
    case "idle": return "Idle";
    default: return "Needs you";
  }
}

/** The task whose conversation is on screen; `null` while the New task composer covers it. */
export type ActiveTaskRow = { projectKey: string; sessionId: string } | null;

/** Whether a task's row counts as unread: never the one on screen. */
export function isSidebarRowUnread(
  readMap: TaskReadMap, projectKey: string, row: ChatSessionSummary, active: ActiveTaskRow,
): boolean {
  return isTaskUnread(readMap, projectKey, row, active?.projectKey === projectKey && active.sessionId === row.id);
}

/** Every task row of the listed projects, keyed by project and task, with whether it is in "Needs you" now.
 *  Search text and the selected pill are left out on purpose: they hide rows, they do not change a row's state. */
export function needsYouStates(
  projectKeys: readonly string[],
  sessionsByProject: Record<string, readonly ChatSessionSummary[]>,
  readMap: TaskReadMap,
  active: ActiveTaskRow,
): Map<string, boolean> {
  const states = new Map<string, boolean>();
  for (const projectKey of projectKeys) {
    for (const row of sessionsByProject[projectKey] ?? []) {
      if (isProjectChatSession(row)) continue;
      const state = sidebarState(row, isSidebarRowUnread(readMap, projectKey, row, active));
      states.set(`${projectKey}\u0000${row.id}`, state === "Needs you");
    }
  }
  return states;
}

/** How often an idle hidden tab with the "Needs you" sound on checks every project, so work started from
 *  another tab, another device or automation is still noticed and can ding. */
export const HIDDEN_DING_HEARTBEAT_MS = 60_000;

/** Which projects a hidden page still asks for so the "Needs you" ding can sound when work ends. Empty while
 *  everything is at rest until `HIDDEN_DING_HEARTBEAT_MS` has elapsed since the last full check, so an idle
 *  hidden page makes one light `304` round a minute instead of polling every four seconds, while still catching
 *  work started elsewhere. While a Project Chat reply is running it can start a task in any project, so every
 *  project is watched; otherwise only projects with a working task of their own are asked for between heartbeats. */
export function projectsToPollForDing<T extends { key: string }>(
  projects: readonly T[],
  sessionsByProject: Record<string, readonly ChatSessionSummary[]>,
  opts?: { elapsedSinceFullPollMs?: number; heartbeatMs?: number },
): readonly T[] {
  if (
    opts?.elapsedSinceFullPollMs !== undefined &&
    opts.elapsedSinceFullPollMs >= (opts.heartbeatMs ?? HIDDEN_DING_HEARTBEAT_MS)
  ) {
    return projects;
  }
  for (const project of projects) {
    const rows = sessionsByProject[project.key];
    if (rows?.some((row) => isProjectChatSession(row) && row.running && !row.needsAttention)) return projects;
  }
  return projects.filter((project) =>
    sessionsByProject[project.key]?.some((row) => !isProjectChatSession(row) && sidebarState(row) === "Working"),
  );
}

/** How long after one ding further arrivals stay silent, so a burst is heard once. */
export const NEEDS_YOU_DING_SHARE_MS = 1000;

/**
 * Decides when rows arriving in "Needs you" make a sound. `update` is given every row's current state each
 * time the task list changes:
 * - a row seen for the first time only sets its baseline, so loading or reloading the page is silent;
 * - a row that was in another state and is now in "Needs you" is an arrival; staying and leaving are not;
 * - arrivals in one update, or within `shareMs` of the last ding, share that ding;
 * - with the sound off the states are still tracked, so switching it on does not announce old arrivals.
 * The share window compares clock readings and needs no timer: browsers slow the timers of a background tab.
 */
export function createNeedsYouDingTracker({ play, now = Date.now, shareMs = NEEDS_YOU_DING_SHARE_MS }: {
  play: () => void;
  now?: () => number;
  shareMs?: number;
}): { update: (states: ReadonlyMap<string, boolean>, enabled: boolean) => void } {
  const seen = new Map<string, boolean>();
  let lastDingAt = Number.NEGATIVE_INFINITY;
  return {
    update(states, enabled) {
      let arrived = false;
      for (const [key, needsYou] of states) {
        if (needsYou && seen.get(key) === false) arrived = true;
        seen.set(key, needsYou);
      }
      for (const key of seen.keys()) {
        if (!states.has(key)) seen.delete(key);
      }
      if (!arrived || !enabled) return;
      const at = now();
      if (at - lastDingAt < shareMs) return;
      lastDingAt = at;
      play();
    },
  };
}
