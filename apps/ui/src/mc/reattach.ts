import { getTransport } from "../transport";
import type { TerminalStageHandle } from "./TerminalStage";
import { normPath, type Project } from "./projectModel";
import { resolveSessionProject, sessionMatchesIntent } from "./attentionNavigation";
import type { WorkerSeatLite } from "./builderFolders";
import { HOME_BASE_FOLDER } from "./homeBase";
import { readRememberedAccountId } from "./accountChoice";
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
 * Reconcile registered worker seats against live sessions.
 *
 * Seats with a live session reattach via reattachPlan / reattachOnMount;
 * registered seats WITHOUT a live session form the reopen set so the rail
 * can offer them back after refresh without minting a new seat/worktree.
 */
export function reopenPlan(
  registered: WorkerSeatLite[],
  live: SessionInfo[],
  existingIds?: Set<string>,
): WorkerSeatLite[] {
  const liveFolders = new Set(live.filter((s) => s.alive !== false).map((s) => normPath(s.folder)));
  const liveIds = new Set(live.filter((s) => s.alive !== false).map((s) => s.id));
  const seen = new Set<string>();
  const reopen: WorkerSeatLite[] = [];

  for (const worker of registered) {
    if (!worker || worker.retiring) continue;
    const folder = worker.folder ? normPath(worker.folder) : "";
    const id = worker.id ?? "";
    const key = id || folder;
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const isLive =
      (folder && liveFolders.has(folder)) ||
      (id && liveIds.has(id));
    const isExisting =
      existingIds &&
      ((id && existingIds.has(id)) || (folder && existingIds.has(folder)));

    if (!isLive && !isExisting) {
      reopen.push(worker);
    }
  }

  return reopen;
}

export type StaggerHandle = { cancel: () => void };

/**
 * Attention-originated cold bootstrap guard: mount ONLY the exact intended
 * process (id + incarnation when known), and only while the caller's
 * `stillWanted` says the intent is still current. No arbitrary same-folder
 * replacement may be mounted — let alone implicitly focused — for an
 * attention navigation.
 */
export type ReattachOnlyTarget = {
  readonly sessionId: string;
  readonly generation?: string;
  readonly registeredSeat?: RegisteredSeatIdentity | null;
  readonly stillWanted?: () => boolean;
};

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
  attachmentIntent?: "normal" | "observe",
  only?: ReattachOnlyTarget,
): Promise<SessionInfo[]> {
  const listed = (await transport.call<SessionInfo[]>("pty_list_sessions").catch(() => [])) ?? [];
  const live = listed.filter((session) => session.alive !== false);
  // A StrictMode/HMR remount may have superseded this pass while we awaited the
  // session list. Adding now would double every still-live tile, so bail.
  if (!isCurrent()) return live;
  // Attention-originated cold bootstrap: validate cancellation after the
  // awaits too — a cleared intent mounts nothing, not even its own target.
  if (only && only.stillWanted && !only.stillWanted()) return live;

  // Plan synchronously, then stagger the tile mounts across idle slices so a
  // cold switch with many live seats does not
  // block paint. Each mount is idempotent (addTerminal's attach-guard focuses an
  // already-staged session) and gated on isCurrent, so a superseding remount
  // cancels the not-yet-mounted remainder.
  const mounts: Array<() => void> = [];
  for (const session of reattachPlan(live, existingIds)) {
    // Attention guard/filter BEFORE any addTerminal: only the exact intended
    // incarnation may mount, so no same-folder replacement can be mounted —
    // let alone implicitly focused — for an attention navigation.
    if (only && !sessionMatchesIntent(only, session)) continue;

    // Registered sessions route by their exact registeredSeat project folder
    // (nested/sibling worktrees included); freeform sessions keep the
    // established folder/Home Base policy. An explicit registered identity
    // whose project is not in the registry never enters the freeform Home
    // Base fallback — it simply does not mount here.
    const targetProject = resolveSessionProject(session, projects);
    const intent = parseSeatIntent(session as Record<string, unknown>);
    const isHomeBaseWorkspace = normPath(workspaceFolder) === normPath(HOME_BASE_FOLDER);
    const shouldReattach = targetProject
      ? normPath(targetProject.folder) === normPath(workspaceFolder)
      : !intent.registeredSeat && isHomeBaseWorkspace;

    if (!shouldReattach) continue;

    mounts.push(() => {
      // Validate cancellation INSIDE every scheduled mount: clearing the
      // intent must stop late staggered work from attaching anything.
      if (only?.stillWanted && !only.stillWanted()) return;
      const profileId = session.profileId ?? session.profile_id;
      // The runtime reports the account the pty runs under; an older runtime
      // does not, so the remembered choice for the seat folder stands in.
      // Titles read this, so a reattached tile still says "· Work".
      const accountId =
        session.accountId ??
        session.account_id ??
        readRememberedAccountId(session.folder, session.harness);
      stage.addTerminal(session.harness, session.folder, session.model, {
        sessionId: session.id,
        attach: true,
        ...(attachmentIntent ? { attachmentIntent } : {}),
        ...(profileId ? { profileId } : {}),
        ...(accountId ? { accountId } : {}),
        seatRole: session.seatRole ?? undefined,
        ...(intent.registeredSeat ? { registeredSeat: intent.registeredSeat } : {}),
        ...(intent.terminalKind ? { terminalKind: intent.terminalKind } : {}),
        ...(session.generation ? { generation: session.generation } : {}),
      });
    });
  }

  scheduleStaggered(mounts, isCurrent);
  return live;
}
