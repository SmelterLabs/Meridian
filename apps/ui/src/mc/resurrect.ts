import { getTransport } from "../transport";
import { normPath, type Project } from "./projectModel";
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
  /** False for a session that ended and that the Runtime still holds. */
  alive?: boolean;
};

/** Minimal stage surface for resurrection (avoids full DockviewApi in tests). */
export type ResurrectStage = {
  addTerminal: (
    harness: string,
    folder: string,
    model?: string,
    opts?: {
      sessionId?: string;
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

/** How long to wait before each further try at reading the manifest. */
const MANIFEST_RETRY_MS = [1_000, 3_000];

/** The manifest, or an error when the answer is anything else. An answer that is not a list of terminals
 *  (the web page itself, when nothing forwards the request) says nothing about which were open. */
function parseManifest(body: unknown): ManifestEntry[] {
  const text = (value: unknown) => typeof value === "string";
  if (!Array.isArray(body) || !body.every((row) => row && typeof row === "object" && text(row.id) && row.id && text(row.harness) && text(row.folder))) {
    throw new Error("the answer was not a list of terminals");
  }
  return body as ManifestEntry[];
}

async function readManifest(): Promise<ManifestEntry[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return parseManifest(await transport.call<unknown>("fleet_manifest"));
    } catch (error) {
      const wait = MANIFEST_RETRY_MS[attempt];
      if (wait === undefined) {
        const why = error instanceof SyntaxError ? "the answer was not a list of terminals" : error instanceof Error && error.message ? error.message : String(error);
        throw new Error(`The terminals that were open before could not be restored: the list of them could not be read (${why.replace(/\.$/, "")}). Reload the page to try again.`);
      }
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}

/** Load the boot manifest once per app process. A list that cannot be read is tried again and then fails:
 *  it is never taken for "no terminals", and it is not remembered, so the next caller asks again. */
export function loadBootManifest(): Promise<ManifestEntry[]> {
  if (!bootManifestPromise) {
    const reading = readManifest();
    bootManifestPromise = reading;
    reading.catch(() => {
      if (bootManifestPromise === reading) bootManifestPromise = null;
    });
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
  // live on its project's screen. A folder no project owns belongs to no workspace.
  const target = resolveSessionProject({ folder: sessionFolder }, projects);
  return !!target && pathKey(target.folder) === pathKey(workspaceFolder);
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
 *
 * Each terminal is started under the id its row has. The Runtime gives an id to one start only, so two
 * windows that read the same list at the same moment cannot both open the same terminal: the second start
 * is refused, and that window's tile says so. Rejects when the list could not be read.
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
  knownSessions: LiveSessionLike[],
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const liveSessions = knownSessions.filter((session) => session.alive !== false);
  // A session that ended by itself is not one the Runtime lost: its row is on its way out of the list,
  // and its id is still taken.
  const ended = new Set(knownSessions.filter((session) => session.alive === false).map((session) => session.id));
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
      !consumedRecoveryIds.has(e.id) &&
      !ended.has(e.id),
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
        sessionId: entry.id,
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
      sessionId: entry.id,
      ...profileOpts,
      ...(accountId ? { accountId } : {}),
      ...(terminalRole ? { terminalRole } : {}),
      ...(entry.generation ? { generation: entry.generation } : {}),
    });
    consumedRecoveryIds.add(entry.id);
  }
}
