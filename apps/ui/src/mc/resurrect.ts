import { getTransport } from "../transport";
import { projectForCwd, normPath, type Project } from "./projectModel";
import { HOME_BASE_FOLDER } from "./homeBase";
import { resolveSessionProject } from "./reattach";
import { harnessLaunchSpec } from "./launchDefaults";
import type { TerminalKind } from "./TerminalPanel";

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
  terminalRole?: string | null;
  terminal_role?: string | null;
  generation?: string | null;
  terminalKind?: TerminalKind | null;
  terminal_kind?: TerminalKind | null;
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
      terminalRole?: string;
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

/** Home Base terminals have their own ensure/dedup machinery — never resurrect them. */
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

  for (const entry of mine) {
    if (!isCurrent()) return;

    const panels = stage.getApi()?.panels ?? [];
    const rawKind = entry.terminalKind ?? entry.terminal_kind;
    if (rawKind !== undefined && rawKind !== null && rawKind !== "freeform") {
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    // 1. Explicit freeform intent
    if (rawKind === "freeform") {
      const { model, opts } = harnessLaunchSpec(entry.harness);
      const profileId = entry.profileId ?? entry.profile_id ?? undefined;
      const profileOpts = profileId ? { profileId } : {};
      const terminalRole = entry.terminalRole ?? entry.terminal_role ?? undefined;
      const accountId = entry.accountId ?? entry.account_id ?? undefined;

      stage.addTerminal(entry.harness, entry.folder, model, {
        ...opts,
        ...profileOpts,
        ...(accountId ? { accountId } : {}),
        ...(terminalRole ? { terminalRole } : {}),
        terminalKind: "freeform",
        ...(entry.generation ? { generation: entry.generation } : {}),
      });
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    // 2. Legacy entry (no terminalKind present)
    if (hasPanelForFolderHarness(panels, entry.harness, entry.folder)) {
      consumedRecoveryIds.add(entry.id);
      continue;
    }

    const { model, opts } = harnessLaunchSpec(entry.harness);
    const profileId = entry.profileId ?? entry.profile_id ?? undefined;
    const profileOpts = profileId ? { profileId } : {};
    const terminalRole = entry.terminalRole ?? entry.terminal_role ?? undefined;
    const accountId = entry.accountId ?? entry.account_id ?? undefined;

    stage.addTerminal(entry.harness, entry.folder, model, {
      ...opts,
      ...profileOpts,
      ...(accountId ? { accountId } : {}),
      ...(terminalRole ? { terminalRole } : {}),
      ...(entry.generation ? { generation: entry.generation } : {}),
    });
    consumedRecoveryIds.add(entry.id);
  }
}
