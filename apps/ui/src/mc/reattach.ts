import { getTransport } from "../transport";
import type { TerminalStageHandle } from "./TerminalStage";
import { normPath, projectForCwd, type Project } from "./projectModel";
import { HOME_BASE_FOLDER } from "./homeBase";
import { terminalPlaceFor } from "./terminalPlaces";
import {
  type RegisteredSeatIdentity,
  type TerminalKind,
  parseSeatIntent,
} from "./registeredSeat";

const transport = getTransport();

export type SessionInfo = {
  id: string;
  harness: string;
  folder: string;
  model: string;
  profileId?: string | null;
  profile_id?: string | null;
  accountId?: string | null;
  account_id?: string | null;
  seatRole?: string | null;
  bufferB64: string;
  alive?: boolean;
  generation?: string;
  registeredSeat?: RegisteredSeatIdentity | { projectFolder: string; seatId: string } | null;
  registered_seat?: { project_folder: string; seat_id: string } | null;
  terminalKind?: TerminalKind | null;
  terminal_kind?: TerminalKind | null;
};

export function reattachPlan(live: SessionInfo[], existingIds: Set<string>): SessionInfo[] {
  return live.filter((session) => session.alive !== false && !existingIds.has(session.id));
}

/**
 * The project whose screen owns one session, by folder. A terminal opened in a
 * task's copy belongs to the project it was opened from (terminalPlaces).
 */
export function resolveSessionProject(
  session: { folder?: string | null },
  projects?: readonly Project[] | null,
): Project | null {
  const folder = typeof session.folder === "string" ? session.folder : "";
  if (!folder.trim()) return null;
  const owner = projectForCwd(folder, [...(projects ?? [])]);
  if (owner) return owner;
  const place = terminalPlaceFor(folder);
  if (!place) return null;
  const target = normPath(place.projectFolder);
  return (projects ?? []).find((project) => project && normPath(project.folder) === target) ?? null;
}

export type StaggerHandle = { cancel: () => void };

type IdleRequester = (cb: () => void, opts?: { timeout: number }) => number;

// A cold project switch used to mount every restored tile in one synchronous
// burst, blocking paint. requestIdleCallback yields to the browser between
// tiles; the bounded timeout guarantees each tile still runs even under
// sustained load. In the non-DOM test/node environment (no requestIdleCallback)
// this falls back to a 0ms setTimeout, which fake timers drive deterministically.
const IDLE_TIMEOUT_MS = 200;

function scheduleIdle(run: () => void): () => void {
  const g = globalThis as unknown as {
    requestIdleCallback?: IdleRequester;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof g.requestIdleCallback === "function") {
    const handle = g.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
    return () => g.cancelIdleCallback?.(handle);
  }
  const handle = setTimeout(run, 0) as unknown as number;
  return () => clearTimeout(handle);
}

/**
 * Run an ordered list of work items across idle slices instead of one
 * synchronous burst. The FIRST item runs immediately (useful first paint); each
 * remaining item is scheduled only after the previous one finishes, via
 * requestIdleCallback (bounded timeout) or a setTimeout fallback so the work can
 * never starve. `shouldRun` is re-checked before every item, so a stale
 * generation / disposed stage cancels the remainder. Each item is wrapped so a
 * throw isolates to that item and never blocks the ones after it. Returns a
 * handle whose `cancel()` drops all not-yet-run work.
 */
export function scheduleStaggered(
  items: Array<() => void>,
  shouldRun: () => boolean = () => true,
): StaggerHandle {
  let index = 0;
  let cancelled = false;
  let cancelPending: (() => void) | null = null;

  const pump = () => {
    cancelPending = null;
    if (cancelled || index >= items.length) return;
    if (!shouldRun()) {
      cancelled = true;
      return;
    }
    const item = items[index++];
    try {
      item();
    } catch (err) {
      console.error("[stagger] restore item failed", err);
    }
    if (index < items.length) {
      cancelPending = scheduleIdle(pump);
    }
  };

  // Kick off synchronously: the first item paints now, the rest are deferred.
  pump();

  return {
    cancel: () => {
      cancelled = true;
      cancelPending?.();
      cancelPending = null;
    },
  };
}

// The WebSocket owns replay, including the ordering boundary with live output.

// Claude: call reattachOnMount from MissionControl mount.
// Returns the live session list (same snapshot used for attach) so the
// caller can feed resurrectWorkspace without a second daemon round-trip.
export async function reattachOnMount(
  stage: Pick<TerminalStageHandle, "addTerminal">,
  existingIds: Set<string>,
  isCurrent: () => boolean,
  projects: Project[],
  workspaceFolder: string,
): Promise<SessionInfo[]> {
  const listed = (await transport.call<SessionInfo[]>("pty_list_sessions").catch(() => [])) ?? [];
  const live = listed.filter((session) => session.alive !== false);
  // A StrictMode/HMR remount may have superseded this pass while we awaited the
  // session list. Adding now would double every still-live tile, so bail.
  if (!isCurrent()) return live;

  // Plan synchronously, then stagger the tile mounts across idle slices so a
  // cold switch with many live terminals does not block paint. Each mount is idempotent (addTerminal's attach-guard focuses an
  // already-staged session) and gated on isCurrent, so a superseding remount
  // cancels the not-yet-mounted remainder.
  const mounts: Array<() => void> = [];
  for (const session of reattachPlan(live, existingIds)) {
    // Sessions route to their project's screen by folder, else to Home Base.
    // One started under a registered identity by another client is shown the
    // same way, with that identity carried so the tile adopts it, and as an
    // observer: this tab did not start it, so it controls it only on Take over.
    const targetProject = resolveSessionProject(session, projects);
    const intent = parseSeatIntent(session as Record<string, unknown>);
    const isHomeBaseWorkspace = normPath(workspaceFolder) === normPath(HOME_BASE_FOLDER);
    const shouldReattach = targetProject
      ? normPath(targetProject.folder) === normPath(workspaceFolder)
      : isHomeBaseWorkspace;

    if (!shouldReattach) continue;

    mounts.push(() => {
      const profileId = session.profileId ?? session.profile_id;
      // The Runtime reports the account the pty runs under; titles read it,
      // so a reattached tile still says "· Work".
      const accountId = session.accountId ?? session.account_id;
      stage.addTerminal(session.harness, session.folder, session.model, {
        sessionId: session.id,
        attach: true,
        ...(profileId ? { profileId } : {}),
        ...(accountId ? { accountId } : {}),
        seatRole: session.seatRole ?? undefined,
        ...(intent.registeredSeat
          ? { registeredSeat: intent.registeredSeat, attachmentIntent: "observe" as const }
          : {}),
        ...(intent.terminalKind ? { terminalKind: intent.terminalKind } : {}),
        ...(session.generation ? { generation: session.generation } : {}),
      });
    });
  }

  scheduleStaggered(mounts, isCurrent);
  return live;
}
