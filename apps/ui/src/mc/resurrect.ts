import { getTransport } from "../transport";
import { projectForCwd, normPath, type Project } from "./projectModel";
import { HOME_BASE_FOLDER } from "./homeBase";
import { resolveSessionProject } from "./attentionNavigation";
import { harnessLaunchSpec } from "./launchDefaults";
import { readRememberedAccountId } from "./accountChoice";
import { resolveSeatLaunch } from "./seatLaunch";
import type { TermParams } from "./TerminalPanel";
import {
  type RegisteredSeatIdentity,
  type TerminalKind,
  type SafeWinningLaunch,
  parseSeatIntent,
  isSameRegisteredSeat,
} from "./registeredSeat";

const transport = getTransport();

/** One row from the daemon's Local sessions-manifest.json (boot snapshot). */
export type ManifestEntry = {
  id: string;
  harness: string;
  folder: string;
  model: string;
  /** New manifests carry camelCase; keep the snake_case alias readable for
   * older daemon snapshots without making profile identity mandatory. */
  profileId?: string | null;
  profile_id?: string | null;
  accountId?: string | null;
  account_id?: string | null;
  seatRole?: string | null;
  seat_role?: string | null;
  generation?: string | null;
  registeredSeat?: RegisteredSeatIdentity | { projectFolder: string; seatId: string } | null;
  registered_seat?: { project_folder: string; seat_id: string } | null;
  terminalKind?: TerminalKind | null;
  terminal_kind?: TerminalKind | null;
  launch?: SafeWinningLaunch | null;
};

export type LiveSessionLike = {
  id: string;
  harness: string;
  folder: string;
  model?: string;
  profileId?: string | null;
};

/** Minimal stage surface for resurrection (avoids full DockviewApi in tests). */
export type ResurrectStage = {
  addTerminal: (
    harness: string,
    folder: string,
    model?: string,
    opts?: {
      effort?: string;
      permissionMode?: string;
      profileId?: string;
      accountId?: string;
      seatRole?: string;
      registeredSeat?: RegisteredSeatIdentity;
      terminalKind?: TerminalKind;
      generation?: string;
    },
  ) => void;
  getApi: () => { panels?: readonly { params?: unknown }[] } | null;
};

/** Module-level memo: every workspace must share the SAME boot snapshot.
 *  The first workspace's respawns rewrite the on-disk file (new sessions
 *  register), which would erase other workspaces' dead entries if each
 *  workspace re-read the file. */
let bootManifestPromise: Promise<ManifestEntry[]> | null = null;
/** Boot rows already restored this page session. A later close/reopen must not relaunch them. */
const consumedRecoveryIds = new Set<string>();

/** Load the boot manifest once per app process. Fail-open → `[]`. */
export function loadBootManifest(): Promise<ManifestEntry[]> {
  if (!bootManifestPromise) {
    bootManifestPromise = transport.call<ManifestEntry[]>("fleet_manifest").catch(() => []);
  }
  return bootManifestPromise;
}

/** Test-only: clear the memo so each suite starts clean. */
export function resetBootManifestForTests(): void {
  bootManifestPromise = null;
  consumedRecoveryIds.clear();
}

function pathKey(p: string): string {
  return normPath(p);
}

/** Does this session cwd belong to the given workspace? */
function belongsToWorkspace(
  sessionFolder: string,
  workspaceFolder: string,
  projects: Project[],
): boolean {
  // The same owner reattach uses, so a terminal in a task's copy counts as
  // live on its project's screen and not as a Home Base orphan.
  const target = resolveSessionProject({ folder: sessionFolder }, projects);
  if (target) {
    return pathKey(target.folder) === pathKey(workspaceFolder);
  }
  // Orphans fall to Home Base (same rule as reattach).
  return pathKey(workspaceFolder) === pathKey(HOME_BASE_FOLDER);
}

/** Home Base seats have their own ensure/dedup machinery — never resurrect them. */
function isHomeBaseEntry(entry: ManifestEntry, projects: Project[]): boolean {
  if (pathKey(entry.folder) === pathKey(HOME_BASE_FOLDER)) return true;
  const proj = projectForCwd(entry.folder, projects);
  return !!proj && pathKey(proj.folder) === pathKey(HOME_BASE_FOLDER);
}

function hasPanelForFolderHarness(
  panels: readonly { params?: unknown }[],
  harness: string,
  folder: string,
): boolean {
  const want = pathKey(folder);
  return panels.some((p) => {
    const prm = p.params as { harness?: string; folder?: string } | undefined;
    return (
      !!prm &&
      prm.harness === harness &&
      typeof prm.folder === "string" &&
      pathKey(prm.folder) === want
    );
  });
}

/**
 * After reattachOnMount for a workspace: if the daemon died (no live sessions
 * for this workspace), respawn what the boot-snapshot says was alive here.
 */
function consumeLiveCachedEntries(snapshot: ManifestEntry[], liveSessions: LiveSessionLike[]) {
  for (const entry of snapshot) {
    if (consumedRecoveryIds.has(entry.id)) continue;
    if (liveSessions.some((session) => pathKey(session.folder) === pathKey(entry.folder))) {
      consumedRecoveryIds.add(entry.id);
    }
  }
}

export async function resurrectWorkspace(
  stage: ResurrectStage,
  workspaceFolder: string,
  projects: Project[],
  liveSessions: LiveSessionLike[],
  isCurrent: () => boolean = () => true,
  onNotice?: (message: string) => void,
): Promise<void> {
  // A later empty open of another project memoizes the boot list. Live rows
  // already in that cache must be consumed now, or closing them and reopening
  // relaunches the cached row. Do not fetch the manifest just to do this.
  if (bootManifestPromise) {
    const cached = await bootManifestPromise;
    if (!isCurrent()) return;
    consumeLiveCachedEntries(cached, liveSessions);
  }

  // Daemon survived → reattach already restored tiles. Do nothing else.
  const hasLive = liveSessions.some((s) =>
    belongsToWorkspace(s.folder, workspaceFolder, projects),
  );
  if (hasLive) return;

  const snapshot = await loadBootManifest();
  if (!isCurrent()) return;
  consumeLiveCachedEntries(snapshot, liveSessions);

  const mine = snapshot.filter(
    (e) =>
      belongsToWorkspace(e.folder, workspaceFolder, projects) &&
      !isHomeBaseEntry(e, projects) &&
      !consumedRecoveryIds.has(e.id),
  );

  const workspaceProject =
    projects.find((p) => pathKey(p.folder) === pathKey(workspaceFolder)) ??
    projectForCwd(workspaceFolder, projects);

  let hasNoticedLegacySkip = false;

  for (const entry of mine) {
    if (!isCurrent()) return;

    const panels = stage.getApi()?.panels ?? [];
    const project = workspaceProject ?? projectForCwd(entry.folder, projects);
    const intent = parseSeatIntent(entry as Record<string, unknown>);

    if (intent.invalid) {
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    const matchingWorker = project?.workers?.find(
      (w) => typeof w.folder === "string" && pathKey(w.folder) === pathKey(entry.folder),
    );
    const isWorkerFolder = Boolean(matchingWorker);

    // 1. Explicit registered intent
    if (intent.registeredSeat) {
      const seatAlreadyOpen = panels.some((p) => {
        const pSeat = (p.params as TermParams | undefined)?.registeredSeat;
        return pSeat && isSameRegisteredSeat(pSeat, intent.registeredSeat!);
      });
      if (seatAlreadyOpen) {
        consumedRecoveryIds.add(entry.id);
        continue;
      }

      const registeredWorker = project?.workers?.find(
        (w) => w.id === intent.registeredSeat!.seatId,
      ) ?? matchingWorker;

      const seatLaunch = registeredWorker
        ? resolveSeatLaunch(registeredWorker, project)
        : null;

      const harness = seatLaunch?.harness ?? entry.harness;
      const profileId =
        seatLaunch?.profileId ?? entry.profileId ?? entry.profile_id ?? undefined;
      const profileOpts = profileId ? { profileId } : {};
      const seatRole = entry.seatRole ?? entry.seat_role ?? undefined;
      const accountId =
        entry.accountId ?? entry.account_id ?? readRememberedAccountId(entry.folder, harness) ?? undefined;

      if (seatLaunch) {
        stage.addTerminal(seatLaunch.harness, entry.folder, seatLaunch.model, {
          ...(seatLaunch.effort !== undefined ? { effort: seatLaunch.effort } : {}),
          ...profileOpts,
          ...(accountId ? { accountId } : {}),
          ...(seatRole ? { seatRole } : {}),
          registeredSeat: intent.registeredSeat,
          ...(entry.generation ? { generation: entry.generation } : {}),
        });
      } else {
        const { model, opts } = harnessLaunchSpec(harness);
        stage.addTerminal(harness, entry.folder, model, {
          ...opts,
          ...profileOpts,
          ...(accountId ? { accountId } : {}),
          ...(seatRole ? { seatRole } : {}),
          registeredSeat: intent.registeredSeat,
          ...(entry.generation ? { generation: entry.generation } : {}),
        });
      }
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    // 2. Explicit freeform intent
    if (intent.terminalKind === "freeform") {
      const { model, opts } = harnessLaunchSpec(entry.harness);
      const profileId = entry.profileId ?? entry.profile_id ?? undefined;
      const profileOpts = profileId ? { profileId } : {};
      const seatRole = entry.seatRole ?? entry.seat_role ?? undefined;
      const accountId =
        entry.accountId ?? entry.account_id ?? readRememberedAccountId(entry.folder, entry.harness) ?? undefined;

      stage.addTerminal(entry.harness, entry.folder, model, {
        ...opts,
        ...profileOpts,
        ...(accountId ? { accountId } : {}),
        ...(seatRole ? { seatRole } : {}),
        terminalKind: "freeform",
        ...(entry.generation ? { generation: entry.generation } : {}),
      });
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    // 3. Legacy entry (neither registeredSeat nor terminalKind present)
    if (isWorkerFolder) {
      console.warn(
        `[resurrect] skipping legacy manifest entry ${entry.id} at registered worker folder ${entry.folder}; use Open / Reopen worker action to start.`,
      );
      if (!hasNoticedLegacySkip) {
        hasNoticedLegacySkip = true;
        onNotice?.(
          `Skipped legacy session at registered worker folder ${entry.folder}; use Open / Reopen worker action to start.`,
        );
      }
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    if (hasPanelForFolderHarness(panels, entry.harness, entry.folder)) {
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    const { model, opts } = harnessLaunchSpec(entry.harness);
    const profileId = entry.profileId ?? entry.profile_id ?? undefined;
    const profileOpts = profileId ? { profileId } : {};
    const seatRole = entry.seatRole ?? entry.seat_role ?? undefined;
    const accountId =
      entry.accountId ?? entry.account_id ?? readRememberedAccountId(entry.folder, entry.harness) ?? undefined;

    stage.addTerminal(entry.harness, entry.folder, model, {
      ...opts,
      ...profileOpts,
      ...(accountId ? { accountId } : {}),
      ...(seatRole ? { seatRole } : {}),
      ...(entry.generation ? { generation: entry.generation } : {}),
    });
    consumedRecoveryIds.add(entry.id);
  }
}
