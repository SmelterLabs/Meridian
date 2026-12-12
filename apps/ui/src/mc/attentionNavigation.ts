/**
 * Attention navigation routing (slice I-WIRE-U).
 *
 * Pure helpers shared by the rail's attention summary and reattach: resolve a
 * daemon PTY session to its owning registered workspace, build per-project
 * attention rows from the validated process-global roster, and hold the ONE
 * pending cross-project navigation intent. No fetches, timers or store access
 * live here; callers supply the already-validated snapshot.
 */

import { HOME_BASE_FOLDER } from "./homeBase";
import {
  normPath,
  projectForCwd,
  type Project,
} from "./projectModel";
import { workersFromProject } from "./builderFolders";
import type { RegisteredSeatIdentity, TerminalKind } from "./registeredSeat";
import type { AttentionSessionRow } from "./attentionSummaryModel";
import { terminalPlaceFor } from "./terminalPlaces";

/** Minimal session shape the routing resolves; a real `PtySessionLite` fits. */
export type AttentionRoutableSession = {
  id?: string | null;
  folder?: string | null;
  alive?: boolean;
  registeredSeat?: RegisteredSeatIdentity | null;
  terminalKind?: TerminalKind | null;
};

/** Known worker ids of one project (exact registry ids, no inference). */
function knownWorkerIds(project: Project): Set<string> {
  const ids = new Set<string>();
  for (const worker of workersFromProject(project)) {
    if (typeof worker?.id === "string" && worker.id) ids.add(worker.id);
  }
  return ids;
}

/**
 * The workspace that owns one session, using reattach's routing policy:
 * a session with I-SEAT's explicit registered identity resolves ONLY for an
 * exact known project-folder PLUS known worker id pair — a missing or
 * unknown worker id maps nowhere (never the project, never Home Base, never
 * a basename guess). Freeform/legacy sessions resolve by folder, where
 * `projectForCwd` already covers project roots, sibling/nested worktree
 * layouts and worker folders.
 */
export function resolveSessionProject(
  session: AttentionRoutableSession,
  projects?: readonly Project[] | null,
): Project | null {
  const registered = session.registeredSeat;
  if (registered) {
    // Any explicit registered identity — even a degenerate one — never falls
    // through to folder routing: it resolves ONLY for an exact known
    // project-folder PLUS known worker id pair, or not at all.
    const projectFolderOk =
      typeof registered.projectFolder === "string" && registered.projectFolder.trim().length > 0;
    const seatIdOk =
      typeof registered.seatId === "string" && registered.seatId.trim().length > 0;
    if (projectFolderOk && seatIdOk) {
      const target = normPath(registered.projectFolder as string);
      for (const project of projects ?? []) {
        if (!project || normPath(project.folder) !== target) continue;
        if (!knownWorkerIds(project).has(registered.seatId as string)) continue;
        return project;
      }
    }
    // Registered identity is authoritative: no cwd or basename fallback.
    return null;
  }
  const folder = typeof session.folder === "string" ? session.folder : "";
  if (!folder.trim()) return null;
  const owner = projectForCwd(folder, [...(projects ?? [])]);
  if (owner) return owner;
  // A terminal opened in a task's copy: no project owns that folder, so the
  // project it was opened from is the one remembered for it (terminalPlaces).
  const place = terminalPlaceFor(folder);
  if (!place) return null;
  const target = normPath(place.projectFolder);
  return (projects ?? []).find((project) => project && normPath(project.folder) === target) ?? null;
}

/**
 * The workspace folder a navigation should switch to for one session: the
 * owning registered project, or the Home Base workspace for a freeform
 * terminal with no owning project (reattach's established policy). Null when
 * no honest route exists (a registered seat whose project is unavailable).
 */
export function sessionWorkspaceFolder(
  session: AttentionRoutableSession,
  projects?: readonly Project[] | null,
): string | null {
  const project = resolveSessionProject(session, projects);
  if (project) return project.folder;
  if (session.registeredSeat) return null;
  return HOME_BASE_FOLDER;
}

/**
 * Group validated PTY rows into per-project attention rows keyed by
 * normalized project folder. Authoritative dead rows are omitted before
 * deduplication by actual session id; a session without I-SEAT identity that
 * matches no project keeps its rows under its own folder key (the summary's
 * established leftover-row naming); a registered session whose project is
 * unavailable is dropped rather than guessed.
 */
export function attentionRowsByProject(
  sessions?: readonly AttentionRoutableSession[] | null,
  projects?: readonly Project[] | null,
): Map<string, AttentionSessionRow[]> {
  const map = new Map<string, AttentionSessionRow[]>();
  const seen = new Set<string>();
  for (const session of sessions ?? []) {
    if (!session || typeof session.id !== "string" || !session.id) continue;
    // Dead/closed rows are omitted BEFORE deduplication so a stale dead
    // duplicate cannot shadow the live session sharing its id.
    if (session.alive === false) continue;
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    const folder = typeof session.folder === "string" ? session.folder : "";
    const project = resolveSessionProject(session, projects);
    if (project) {
      const key = normPath(project.folder);
      const rows = map.get(key);
      if (rows) rows.push({ id: session.id, folder, status: "live" });
      else map.set(key, [{ id: session.id, folder, status: "live" }]);
    } else if (!session.registeredSeat && folder.trim()) {
      // Freeform terminal outside every project: keep it visible under its
      // own folder key; never invent a project for a registered seat.
      const key = normPath(folder);
      const rows = map.get(key);
      if (rows) rows.push({ id: session.id, folder, status: "live" });
      else map.set(key, [{ id: session.id, folder, status: "live" }]);
    }
  }
  return map;
}

/** One pending cross-project navigation: at most one exists at a time. */
export type AttentionNavIntent = {
  /** Monotonic token; a newer click or navigation supersedes older intents. */
  readonly token: number;
  /** The actual PTY session id (never a Dockview panel id). */
  readonly sessionId: string;
  /** Normalized workspace folder that owns the target. */
  readonly workspaceFolder: string;
  /** Incarnation snapshot from the clicked roster row, when it carried one.
   *  A same-id session with a different generation is NOT this target. */
  readonly generation?: string;
  /** Explicit registered identity snapshot from the clicked row, if any. */
  readonly registeredSeat?: RegisteredSeatIdentity | null;
};

/** The identity facts captured at click time, used to snapshot the intent. */
export type AttentionTargetSnapshot = {
  generation?: string;
  registeredSeat?: RegisteredSeatIdentity | null;
};

export type AttentionNavState = {
  readonly token: number;
  readonly intent: AttentionNavIntent | null;
};

export const INITIAL_ATTENTION_NAV: AttentionNavState = { token: 0, intent: null };

/** Begin (or replace) the single pending intent under a fresh token. */
export function beginAttentionNav(
  token: number,
  sessionId: string,
  workspaceFolder: string,
  snapshot?: AttentionTargetSnapshot,
): AttentionNavState {
  return {
    token,
    intent: {
      token,
      sessionId,
      workspaceFolder: normPath(workspaceFolder),
      ...(snapshot?.generation !== undefined ? { generation: snapshot.generation } : {}),
      ...(snapshot?.registeredSeat !== undefined
        ? { registeredSeat: snapshot.registeredSeat ? { ...snapshot.registeredSeat } : null }
        : {}),
    },
  };
}

/**
 * True when `session` is the exact incarnation the intent targets: the id
 * must match and every identity fact captured at click time must survive.
 * Legacy snapshots without a generation retain ID matching; a known
 * generation cannot be weakened into that fallback by a later response.
 */
export function sessionMatchesIntent(
  intent: Pick<AttentionNavIntent, "sessionId" | "generation" | "registeredSeat">,
  session: AttentionRoutableSession & { generation?: string | null },
): boolean {
  if (session.id !== intent.sessionId || session.alive === false) return false;
  if (intent.generation && session.generation !== intent.generation) return false;
  if (intent.registeredSeat !== undefined) {
    const expected = intent.registeredSeat;
    const actual = session.registeredSeat;
    if (expected == null) return actual == null;
    if (!actual || actual.seatId !== expected.seatId ||
        normPath(actual.projectFolder) !== normPath(expected.projectFolder)) return false;
  }
  return true;
}

/**
 * Ordinary navigation supersedes a pending intent unless it navigates TO the
 * intent's own workspace (which is how the intent's switch lands). A late
 * bootstrap from project A can never steal focus after the user picked B.
 */
export function supersedeAttentionNav(
  state: AttentionNavState,
  nextActiveFolder: string | null,
): AttentionNavState {
  const intent = state.intent;
  if (!intent || nextActiveFolder === null) return state;
  if (normPath(nextActiveFolder) === intent.workspaceFolder) return state;
  return { token: state.token, intent: null };
}

/** The still-current intent for one workspace folder, if any. */
export function attentionIntentFor(
  state: AttentionNavState,
  workspaceFolder: string,
): AttentionNavIntent | null {
  const intent = state.intent;
  if (!intent) return null;
  return intent.workspaceFolder === normPath(workspaceFolder) ? intent : null;
}

/** Clear the pending intent when it still carries `token`; a newer one stays. */
export function clearAttentionNav(
  state: AttentionNavState,
  token: number,
): AttentionNavState {
  if (!state.intent || state.intent.token !== token) return state;
  return { token: state.token, intent: null };
}
