import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ACTIVE_WORKSPACE_EVENT, ACTIVE_WORKSPACE_KEY, PROJECTS_CHANGED_EVENT, notifyProjectsChanged, readStoredActiveWorkspace, storageOrNull, type StorageLike } from "./workspaceStorage";
import type { TermParams } from "./TerminalPanel";
import { McRail } from "./McRail";
import type { NewTerminalLaunch } from "./NewTerminalDialog";
import { rememberTerminalPlace } from "./terminalPlaces";
import { TerminalStage } from "./TerminalStage";
import type { TerminalStageHandle } from "./TerminalStage";
import { stageHiddenAttr, workspaceStageStyle } from "../builderWrapperStyle";
import { reattachOnMount, reopenPlan } from "./reattach";
import { resurrectWorkspace } from "./resurrect";
import {
  attentionIntentFor,
  beginAttentionNav,
  clearAttentionNav,
  INITIAL_ATTENTION_NAV,
  sessionMatchesIntent,
  sessionWorkspaceFolder,
  supersedeAttentionNav,
  type AttentionNavState,
} from "./attentionNavigation";
import { fillDefaultFleet } from "./defaultFleet";
import { findPanelBySessionId } from "./panelLookup";
import { useTerminalLifecycle } from "./useTerminalLifecycle";
import { closeTerminal, terminalCloseError } from "./terminalClose";
import { HOME_BASE_FOLDER } from "./homeBase";
import {
  WorkspaceState,
  openWorkspace,
  closeWorkspace,
  isActive,
} from "./workspaces";
import {
  describeProjectsLoadError,
  type ProjectsLoadError,
  Project,
  normPath,
  projectForCwd,
  projectRoutingKey,
} from "./projectModel";
import {
  eligibleSeats,
  supportsWorkerSeats,
  type SeatReviewerRole,
  type WorkerSeatLite,
  workersFromProject,
} from "./builderFolders";
import {
  getCachedSeatRoster,
  migrateLocalLaunchPrefsOnce,
  requestSeatOpen,
  saveFastLane,
  saveSeatAccountChoice,
  seatOpenRouteMissing,
  type TransportCall,
} from "./seatPresentation";
import type { SeatOpenIdentity } from "../../../../shared/seat-launch.js";
import { harnessLaunchSpec } from "./launchDefaults";
import { FAST_CAPABLE_HARNESSES, fastModeStorageKey, readFastMode } from "./fastMode";
import {
  readSeatAccountId,
  resolveAccountId,
} from "./accountChoice";
import { resolveSeatLaunch } from "./seatLaunch";
import { clampRailWidth, readRailWidth, writeRailWidth } from "./railWidth";
import { type McSession } from "./railLabel";
import { type ProjectSessionRow } from "./projectRows";
import { refreshStageTiles } from "./refreshSeam";
import { getTransport } from "../transport";
import { getProfiles } from "../transport/profiles";
import { type RegisteredSeatIdentity, type TerminalKind } from "./registeredSeat";
import { LocalModeBanner, resolveLocalMode } from "./localMode";
import { UsageStrip } from "./UsageStrip";
import { SeatChangesEntry, selectedWorkerSeat } from "./SeatChangesPanel";
import { ProjectOverlapsEntry } from "./ProjectOverlapsEntry";
import { reloadProjectsBridge } from "../settings/bridgeClient";
import { createPortal } from "react-dom";
import { AccountSettings } from "../settings/AccountSettings";
import { SettingsWindow } from "../settings/SettingsWindow";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { getSettingsState, subscribeSettings } from "../settings/settingsStore";
import "./missionControl.css";

const transport = getTransport();
const transportCall: TransportCall = (name, args) => transport.call(name, args);

export type SurfaceView = "projects";
type PendingTerminalOptions = {
  sessionId?: string;
  attach?: boolean;
  serialized?: string;
  effort?: string;
  permissionMode?: string;
  resume?: string;
  profileId?: string | null;
  accountId?: string | null;
  seatRole?: string;
  registeredSeat?: RegisteredSeatIdentity;
  terminalKind?: TerminalKind;
  attachmentIntent?: "normal" | "observe";
  generation?: string;
};
type PendingTerminal = {
  harness: string;
  folder: string;
  model: string;
  opts?: PendingTerminalOptions;
};

export type PendingSeedEntry = { launch: PendingTerminal; folderNorm: string };

/**
 * Flush the pending seeds for one folder into its stage. Every flushed entry
 * is dropped — a failed flush must not retry forever on every stage remount,
 * and a success must not leave a stale seed. Exported for behavioural tests
 * (S0-J decision 4); the component's flushPendingForFolder delegates here.
 */
export function flushPendingSeeds(
  pending: Map<string, PendingSeedEntry>,
  folderNorm: string,
  h: Pick<TerminalStageHandle, "getApi" | "addTerminal">,
): void {
  if (!h.getApi()) return;
  for (const [sessionId, item] of pending.entries()) {
    if (item.folderNorm === folderNorm) {
      try {
        h.addTerminal(item.launch.harness, item.launch.folder, item.launch.model, item.launch.opts);
      } finally {
        pending.delete(sessionId);
      }
    }
  }
}

const MERIDIAN_PROJECT: Project = {
  key: "meridian",
  name: "Meridian",
  folder: "C:\\Projects\\Meridian",
  createdAt: "",
  lastActiveAt: "",
};
const LAST_PROJECT_WORKSPACE_KEY = "meridian.lastProjectWorkspace";
/** Gap between tiles opened by Default fleet so paint keeps up. */
const OPEN_ALL_STAGGER_MS = 150;

export function initialWorkspaceState(_view: SurfaceView, stored: string | null): WorkspaceState {
  const isPath = !!stored && /^[a-zA-Z]:[\\/]/.test(stored);
  const activeFolder = isPath && normPath(stored!) !== normPath(HOME_BASE_FOLDER) ? stored! : HOME_BASE_FOLDER;
  return { activeFolder, openFolders: [activeFolder] };
}


export { readStoredActiveWorkspace };

export function persistActiveWorkspace(_view: SurfaceView, folder: string, storage?: StorageLike): void {
  try {
    storageOrNull(storage)?.setItem(ACTIVE_WORKSPACE_KEY, folder);
  } catch {
    // storage blocked: the active workspace simply does not persist
  }
  if (!storage && typeof window !== "undefined") window.dispatchEvent(new Event(ACTIVE_WORKSPACE_EVENT));
}

function persistLastProjectWorkspace(folder: string): void {
  try {
    storageOrNull()?.setItem(LAST_PROJECT_WORKSPACE_KEY, folder);
  } catch {
    // storage blocked: the last workspace simply does not persist
  }
}

/** The rail always shows the full registry — Meridian is the projects surface. */
export function railProjectsFor(_view: SurfaceView, projects: Project[]): Project[] {
  return projects;
}

export type WorkerTerminalLaunch = {
  harness: string;
  folder: string;
  model?: string;
  opts: PendingTerminalOptions & { fast: boolean };
};

/**
 * The cockpit's own resolution of a seat Open, from the cached roster and
 * this browser's localStorage. Open asks the Bridge (`serverWorkerTerminalLaunch`);
 * this is the fallback for a Bridge that predates `POST /seats/open`, and the
 * "old" side of the parity table in seatOpenParity.test.ts.
 */
export function workerTerminalLaunch(
  worker: WorkerSeatLite,
  project: Project,
): WorkerTerminalLaunch | null {
  const folder = worker.folder?.trim();
  if (!folder || !worker.id) return null;
  const roster = getCachedSeatRoster();
  const launch = resolveSeatLaunch(worker, project, roster.profiles);
  if (!launch) return null;
  const defaults = harnessLaunchSpec(launch.harness);
  // The seat's remembered account (Add worker / the roster row), else the
  // harness default; nothing for a harness without accounts.
  const accountId = resolveAccountId(roster.accounts, launch.harness, readSeatAccountId(folder));
  return {
    harness: launch.harness,
    folder,
    model: launch.model,
    opts: {
      ...defaults.opts,
      ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
      ...(launch.profileId ? { profileId: launch.profileId } : {}),
      ...(accountId ? { accountId } : {}),
      fast: readFastMode(launch.harness),
      registeredSeat: {
        projectFolder: project.folder,
        seatId: worker.id,
      },
    },
  };
}

/** A resolved identity in the shape `addTerminal` takes (the same fields workerTerminalLaunch fills). */
export function workerTerminalLaunchFromIdentity(
  launch: SeatOpenIdentity,
  folder: string,
  registeredSeat: RegisteredSeatIdentity,
): WorkerTerminalLaunch {
  const defaults = harnessLaunchSpec(launch.harness);
  return {
    harness: launch.harness,
    folder,
    model: launch.model,
    opts: {
      ...defaults.opts,
      ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
      ...(launch.profileId ? { profileId: launch.profileId } : {}),
      ...(launch.accountId ? { accountId: launch.accountId } : {}),
      fast: launch.fast,
      registeredSeat,
    },
  };
}

/**
 * Open's resolution: the Bridge's `POST /seats/open` dry run, so the cockpit
 * opens exactly what a phone, another browser or `open_seat.py` would. Null
 * for a row with no folder or id (nothing to ask about). A refusal throws the
 * Bridge's own sentence; a Bridge without the route falls back to
 * `workerTerminalLaunch` (seatOpenRouteMissing).
 */
export async function serverWorkerTerminalLaunch(
  worker: WorkerSeatLite,
  project: Project,
  call: TransportCall = transportCall,
): Promise<WorkerTerminalLaunch | null> {
  const folder = worker.folder?.trim();
  if (!folder || !worker.id) return null;
  let reply;
  try {
    reply = await requestSeatOpen(call, { seatId: worker.id, projectFolder: project.folder, folder });
  } catch (error) {
    if (seatOpenRouteMissing(error)) return workerTerminalLaunch(worker, project);
    throw error;
  }
  if (!reply || typeof reply.launch?.harness !== "string") {
    throw new Error("Meridian could not open this worker: the Bridge sent no launch for it.");
  }
  return workerTerminalLaunchFromIdentity(reply.launch, folder, {
    projectFolder: project.folder,
    seatId: worker.id,
  });
}

export function MissionControl({
  active,
  surfaceView = "projects",
  terminals = true,
}: {
  active?: boolean;
  surfaceView?: SurfaceView;
  /** False holds back the terminal stages and the terminal socket (a phone or tablet that has not opened
   *  the cockpit). The rail, Settings and the usage strip still mount. */
  terminals?: boolean;
} = {}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  // A failed read is an answer, not a list: null = last read succeeded (even
  // a genuinely empty one), non-null = the Bridge's fail-closed diagnostic.
  const [projectsLoadError, setProjectsLoadError] = useState<ProjectsLoadError | null>(null);
  // True until the current projects read settles either way: a pending registry
  // read (even with retained cache rows) is not a successful one, so coverage
  // cannot claim an all-clear over it.
  const [projectsReadPending, setProjectsReadPending] = useState(true);
  const [railError, setRailError] = useState<string | null>(null);
  const [fleetProgress, setFleetProgress] = useState<string | null>(null);
  const [defaultFleetBusy, setDefaultFleetBusy] = useState(false);
  const [localMode, setLocalMode] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const settingsOpen = useSyncExternalStore(subscribeSettings, getSettingsState, getSettingsState).open;
  const projectsPromiseRef = useRef<Promise<Project[]>>(undefined as any);
  const projectsReadVersionRef = useRef(0);
  // Fleet preference writes return the whole registry. Serialize them in user
  // intent order so a slower earlier request cannot overwrite or repaint a
  // later reorder. Each invocation captures its project folder synchronously.
  const fleetPrefsSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const defaultFleetInFlightRef = useRef(false);

  const refreshProjects = useCallback(() => {
    const version = ++projectsReadVersionRef.current;
    setProjectsReadPending(true);
    // Only the current read may publish. Older completions cannot clear a
    // newer pending read or overwrite its registry/error state.
    const p = transport.call<Project[]>("projects_list")
      .then((list) => {
        if (version === projectsReadVersionRef.current) setProjectsLoadError(null);
        return list ?? [];
      })
      .catch((err) => {
        console.error("Failed to load projects", err);
        if (version === projectsReadVersionRef.current) setProjectsLoadError(describeProjectsLoadError(err));
        return [] as Project[];
      })
      .finally(() => {
        if (version === projectsReadVersionRef.current) setProjectsReadPending(false);
      });
    projectsPromiseRef.current = p;
    p.then((list) => {
      if (version === projectsReadVersionRef.current) setProjects(list);
    });
    return p;
  }, []);

  // Start the projects fetch EAGERLY, at first render — child stage mount
  // effects (bootstrap/reattach) run BEFORE this component's own effects, and
  // reattach routes every seat via the projects list: an unset promise meant
  // seats mis-routed to the Home Base workspace on browser boot (empty-list
  // fallback), leaving the visible workspace blank. The ref guard keeps this
  // a single fetch across re-renders.
  if (projectsPromiseRef.current === undefined) {
    refreshProjects();
  }
  // Never trust the stored workspace blindly: garbage here becomes the
  // ACTIVE stage — an empty duplicate workspace over the real one. Registry
  // membership is reconciled once projects load (effect below).
  const [workspaceState, setWorkspaceState] = useState<WorkspaceState>(() =>
    initialWorkspaceState(surfaceView, readStoredActiveWorkspace()),
  );

  useEffect(() => {
    const onProjectsChanged = () => {
      refreshProjects();
    };
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
  }, []);

  // Registry reconciliation for the stored active workspace: once projects
  // load, an activeFolder that matches NO registry project is a poisoned
  // leftover — snap to the first registry project so the visible stage is
  // always a real, populated workspace.
  useEffect(() => {
    if (projects.length === 0) return;
    const known = new Set([normPath(HOME_BASE_FOLDER), ...projects.map((p) => normPath(p.folder))]);
    if (!known.has(normPath(workspaceState.activeFolder))) {
      const fallback = projects.find(supportsWorkerSeats)?.folder ?? HOME_BASE_FOLDER;
      setWorkspaceState((s) => openWorkspace(s, fallback));
    }
  }, [projects]);

  // UI-9: this browser's localStorage launch choices reach the Bridge once,
  // and every Fast toggle after that (the rail still writes localStorage and
  // fires a storage event), so a phone or open_seat.py Open sees them.
  useEffect(() => {
    void migrateLocalLaunchPrefsOnce(transportCall).catch((error) =>
      console.warn("[seats] launch prefs not copied to the Bridge yet", error),
    );
    const onStorage = (event: StorageEvent) => {
      const harness = FAST_CAPABLE_HARNESSES.find((h) => fastModeStorageKey(h) === event.key);
      if (!harness) return;
      void saveFastLane(transportCall, harness, readFastMode(harness)).catch((error) =>
        console.warn("[seats] could not save the fast lane on the Bridge", error),
      );
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const stagesRef = useRef<Map<string, TerminalStageHandle>>(new Map());
  const stageHandle = useRef<TerminalStageHandle | null>(null);

  /** Seat folders in the project's Worker eligibility order — the stage's tile order. */
  const seatOrderFor = (folder: string): string[] => {
    const project = projects.find((p) => normPath(p.folder) === normPath(folder));
    if (!project) return [];
    const workers = workersFromProject(project);
    return eligibleSeats(project)
      .map((seat) => workers.find((worker) => worker.id === seat.id)?.folder)
      .filter((seatFolder): seatFolder is string => typeof seatFolder === "string" && seatFolder.length > 0)
      .map((seatFolder) => normPath(seatFolder));
  };

  // The rail's width: dragged on its right edge, remembered, clamped. Tiles
  // re-tidy once on release (TerminalStage listens for meridian:rail-resized).
  const [railWidth, setRailWidth] = useState(() =>
    readRailWidth(typeof window !== "undefined" ? window.innerWidth : 1600),
  );
  const [railDragging, setRailDragging] = useState(false);
  const startRailDrag = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = railWidth;
    let latest = startWidth;
    const onMove = (move: MouseEvent) => {
      latest = clampRailWidth(startWidth + (move.clientX - startX), window.innerWidth);
      setRailWidth(latest);
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      setRailDragging(false);
      writeRailWidth(latest);
      window.dispatchEvent(new Event("meridian:rail-resized"));
    };
    setRailDragging(true);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  const activeNorm = normPath(workspaceState.activeFolder);
  const stageFor = (folder: string) => stagesRef.current.get(normPath(folder)) ?? null;
  stageHandle.current = stageFor(workspaceState.activeFolder);

  // The overlap entry scans the current REGISTERED project: resolved from
  // workspaceState.activeFolder against the exact registry row, keyed by its
  // routing key. Home Base / unregistered / legacy projects carry no valid
  // routing key, so their entry is disabled and sends no request.
  const registeredActiveProject =
    projects.find((p) => normPath(p.folder) === activeNorm) ?? null;
  const overlapRoutingKey = registeredActiveProject
    ? (projectRoutingKey(registeredActiveProject) ?? null)
    : null;
  const overlapProjectLabel = registeredActiveProject?.name ?? activeProject().name;

  const workspaceSessionsRef = useRef<Map<string, McSession[]>>(new Map());
  const [sessionsByWorkspaceState, setSessionsByWorkspaceState] = useState<Map<string, McSession[]>>(new Map());
  const workspaceActiveIdRef = useRef<Map<string, string | null>>(new Map());


  function activeProject(): Project {
    const activeFolder = workspaceState.activeFolder;
    const existing = projects.find((p) => normPath(p.folder) === normPath(activeFolder));
    if (existing) return existing;

    const parts = activeFolder.replace(/[\\/]+$/, "").split(/[\\/]/);
    return {
      name: parts[parts.length - 1] || activeFolder,
      folder: activeFolder,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      permanent: normPath(activeFolder) === normPath(HOME_BASE_FOLDER),
    };
  }

  const pendingSeedsRef = useRef<Map<string, { launch: PendingTerminal; folderNorm: string }>>(new Map());

  const {
    sessions,
    setSessions,
    activeId,
    setActiveId,
  } = useTerminalLifecycle({ stageHandle, onCloseError: setRailError, enabled: terminals });

  const flushPendingForFolder = useCallback((folderNorm: string, h: TerminalStageHandle) => {
    flushPendingSeeds(pendingSeedsRef.current, folderNorm, h);
  }, []);

  const switchWorkspace = (folder: string) => {
    setWorkspaceState((prev) => openWorkspace(prev, folder));
    persistActiveWorkspace(surfaceView, folder);
    persistLastProjectWorkspace(folder);
    transport.call("projects_touch", { folder }).catch((err) =>
      console.error("Failed to touch project", err)
    );

    const norm = normPath(folder);
    // Ordinary navigation supersedes a pending attention intent unless this
    // switch IS the intent's own landing (a late bootstrap of another project
    // can never steal focus after the user picked a different workspace).
    attentionNavRef.current = supersedeAttentionNav(attentionNavRef.current, norm);
    stageHandle.current = stagesRef.current.get(norm) ?? null;

    const nextSessions = workspaceSessionsRef.current.get(norm) ?? [];
    const nextActiveId = workspaceActiveIdRef.current.get(norm) ?? null;
    setSessions(nextSessions);
    setActiveId(nextActiveId);
  };

  const handleResumeConversation = (folder: string, claudeSessionId: string) => {
    switchWorkspace(folder);

    const folderNorm = normPath(folder);
    const defaults = harnessLaunchSpec("claude");
    const launch: PendingTerminal = {
      harness: "claude",
      folder,
      model: defaults.model,
      opts: { ...defaults.opts, resume: claudeSessionId },
    };

    const targetStage = stagesRef.current.get(folderNorm);
    if (targetStage && targetStage.getApi()) {
      targetStage.addTerminal(launch.harness, launch.folder, launch.model, launch.opts);
    } else {
      pendingSeedsRef.current.set(`resume:${folderNorm}:${claudeSessionId}`, {
        launch,
        folderNorm,
      });
    }
  };

  useEffect(() => {
    const handleSwitch = (e: Event) => {
      const ce = e as CustomEvent<{ folder: string }>;
      if (ce.detail?.folder) {
        switchWorkspace(ce.detail.folder);
      }
    };
    window.addEventListener("meridian:switch-workspace", handleSwitch as EventListener);
    return () => window.removeEventListener("meridian:switch-workspace", handleSwitch as EventListener);
  }, []);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      refreshStageTiles(stageFor(workspaceState.activeFolder)?.getApi()?.panels ?? []);
    });
    return () => cancelAnimationFrame(raf);
  }, [workspaceState.activeFolder]);

  // Terminal-host mode is decided once at boot and never changes mid-run, so a
  // single read at mount is authoritative — no polling, no event subscription.
  useEffect(() => {
    let cancelled = false;
    resolveLocalMode().then((local) => {
      if (!cancelled) setLocalMode(local);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSessionsChange = (folder: string, s: McSession[]) => {
    const norm = normPath(folder);
    workspaceSessionsRef.current.set(norm, s);
    setSessionsByWorkspaceState(new Map(workspaceSessionsRef.current));
    if (norm === activeNorm) {
      setSessions(s);
    }
    // Stage registration / reattach completion is the fulfillment signal for
    // a pending attention intent targeting this workspace — no timers.
    tryFulfillAttentionIntent(folder);
  };

  const handleActiveChange = (folder: string, id: string | null) => {
    const norm = normPath(folder);
    workspaceActiveIdRef.current.set(norm, id);
    if (norm === activeNorm) {
      setActiveId(id);
    }
  };

  const sessionsByWorkspace = useMemo(() => {
    const map = new Map<string, ProjectSessionRow[]>();
    projects.forEach((p) => {
      const norm = normPath(p.folder);
      const live = sessionsByWorkspaceState.get(norm) ?? [];
      map.set(
        norm,
        live.map((s) => ({
          id: s.id,
          // ProjectsRail paints identity at render from harness/model +
          // workers + the live roster. Do not freeze a railLabel string here.
          label: "",
          harness: s.harness,
          model: s.model,
          status: s.status || "live",
          folder: s.folder,
          profileId: s.profileId,
          accountId: s.accountId,
        })),
      );
    });
    return map;
  }, [projects, sessionsByWorkspaceState]);

  function panelOnStages(panelId: string) {
    for (const [folder, stage] of stagesRef.current) {
      const panel = stage.getApi()?.getPanel(panelId);
      if (panel) return { panel, folder };
    }
    return null;
  }

  const focusOwnedPanel = (id: string) => {
    const owned = panelOnStages(id);
    if (!owned) return;
    // `folder` is the stage-map key: the project workspace, not the worker cwd.
    if (normPath(owned.folder) !== normPath(workspaceState.activeFolder)) {
      switchWorkspace(owned.folder);
    }
    owned.panel.api.setActive();
  };

  // ---- Attention navigation (I-WIRE-U): focus an EXISTING PTY session,
  // possibly in another registered workspace. Navigation only — never a PTY
  // start, worker-activity mutation or ownership claim. The pending intent is
  // the single at-most-one cross-workspace navigation in flight; a newer
  // attention click or ordinary navigation supersedes it by token.
  const attentionNavRef = useRef<AttentionNavState>(INITIAL_ATTENTION_NAV);
  const [attentionNotice, setAttentionNotice] = useState<string | null>(null);
  /** Workspaces whose stage bootstrap has completed at least once: no further
   *  registration event is guaranteed after this, so a pending intent that
   *  still has no panel there must be settled honestly instead of dangling. */
  const bootstrappedFoldersRef = useRef<Set<string>>(new Set());

  /** The panel mounting exactly this PTY session id, on any open stage. */
  const panelForAttentionTarget = (
    sessionId: string,
  ): { panel: { id: string; api?: { setActive?: () => void } | null }; folderNorm: string } | null => {
    for (const [folderNorm, stage] of stagesRef.current.entries()) {
      const api = stage.getApi();
      if (!api) continue;
      const panel = findPanelBySessionId(api.panels, sessionId);
      if (panel) return { panel: panel as unknown as { id: string; api?: { setActive?: () => void } | null }, folderNorm };
    }
    return null;
  };

  /** Latest validated roster still lists the exact intended incarnation. */
  const attentionRowStillLive = (
    intent: NonNullable<AttentionNavState["intent"]>,
  ): boolean => {
    const row = (getCachedSeatRoster().ptySessions ?? []).find((r) => r.id === intent.sessionId);
    if (!row || row.alive === false) return false;
    const workspace = sessionWorkspaceFolder(row, projects);
    return sessionMatchesIntent(intent, row) && workspace !== null && normPath(workspace) === intent.workspaceFolder;
  };

  /** Switch to the owning workspace if needed and activate exactly that panel. */
  const activateAttentionPanel = (
    folderNorm: string,
    panel: { api?: { setActive?: () => void } | null },
  ): void => {
    if (folderNorm !== activeNorm) {
      const folder =
        workspaceState.openFolders.find((f) => normPath(f) === folderNorm) ?? folderNorm;
      switchWorkspace(folder);
    }
    panel.api?.setActive?.();
  };

  /** Try to finish the pending intent for `folder`; true when handled (fulfilled or failed). */
  const tryFulfillAttentionIntent = (folder: string): boolean => {
    const state = attentionNavRef.current;
    const intent = attentionIntentFor(state, folder);
    if (!intent) return false;
    // Revalidate identity at fulfillment: the row may have exited, been
    // removed, or been replaced by a new incarnation while bootstrapping.
    if (!attentionRowStillLive(intent)) {
      attentionNavRef.current = clearAttentionNav(state, intent.token);
      setAttentionNotice("That terminal has exited or is no longer listed.");
      return true;
    }
    const owned = panelForAttentionTarget(intent.sessionId);
    if (!owned) return false; // Staggered mounts may still land; no timers.
    // Exact mounted panel check: a panel of the same id but a DIFFERENT
    // generation is a replacement incarnation and never satisfies the intent.
    const panelGeneration = (owned.panel as { params?: { generation?: string } }).params?.generation;
    if (owned.folderNorm !== intent.workspaceFolder ||
        (intent.generation && panelGeneration !== intent.generation)) {
      settleUnfulfillableAttentionIntent(
        state,
        intent,
        "That terminal is no longer the same process; open it from the rail instead.",
      );
      return true;
    }
    attentionNavRef.current = clearAttentionNav(state, intent.token);
    setAttentionNotice(null);
    activateAttentionPanel(owned.folderNorm, owned.panel);
    return true;
  };

  /**
   * Settle an intent that no future lifecycle event can fulfill: the owning
   * stage is already mounted and bootstrapped, and no panel mounts the exact
   * session id (a replacement generation or a closed panel never inherits
   * focus). Bounded honest notice; nothing is started or resurrected.
   */
  const settleUnfulfillableAttentionIntent = (
    state: AttentionNavState,
    intent: NonNullable<AttentionNavState["intent"]>,
    reason: string,
  ): void => {
    attentionNavRef.current = clearAttentionNav(state, intent.token);
    setAttentionNotice(reason);
  };

  const handleFocusAttentionSession = (ptySessionId: string) => {
    const previousIntent = attentionNavRef.current.intent;
    const token = attentionNavRef.current.token + 1;
    attentionNavRef.current = { token, intent: null };
    setAttentionNotice(null);
    // Click-time resolution reads the LATEST validated process-global rows —
    // never the panel-id rail map.
    const rows = getCachedSeatRoster().ptySessions ?? [];
    const row = rows.find((r) => r.id === ptySessionId);
    if (!row) {
      setAttentionNotice("That terminal is no longer listed; it may have closed.");
      return;
    }
    if (row.alive === false) {
      setAttentionNotice("That terminal has exited.");
      return;
    }
    const workspaceFolder = sessionWorkspaceFolder(row, projects);
    if (!workspaceFolder) {
      // A registered seat whose project row is unavailable: no honest route.
      setAttentionNotice("That worker's project is not available right now, so it cannot be focused.");
      return;
    }
    const owned = panelForAttentionTarget(ptySessionId);
    if (owned) {
      // Exact mounted panel check on the direct path too: a panel of the
      // same id but a different generation is a replacement incarnation.
      const panelGeneration = (owned.panel as { params?: { generation?: string } }).params?.generation;
      const rowGeneration = row.generation ?? undefined;
      if (owned.folderNorm !== normPath(workspaceFolder) ||
          (rowGeneration && panelGeneration !== rowGeneration)) {
        setAttentionNotice("That terminal is no longer the same process; open it from the rail instead.");
        return;
      }
      // Already mounted (any workspace): activate exactly that panel; its
      // existing ownership mode is untouched.
      activateAttentionPanel(owned.folderNorm, owned.panel);
      return;
    }
    // Not mounted anywhere: snapshot the clicked incarnation (generation and
    // explicit registered identity) into the single pending intent, then
    // navigate. A same-id different-generation replacement can never satisfy
    // it, and the identity is never manufactured from a folder.
    const norm = normPath(workspaceFolder);
    attentionNavRef.current = beginAttentionNav(token, ptySessionId, norm, {
      generation: row.generation ?? undefined,
      registeredSeat: row.registeredSeat ?? null,
    });
    if (norm !== activeNorm) {
      switchWorkspace(workspaceFolder);
    }
    // When no future registration event can fulfill the intent — the owning
    // stage is already mounted AND bootstrapped with no matching panel —
    // settle honestly right now instead of leaving a dangling intent.
    const owningStage = stagesRef.current.get(norm);
    if (
      owningStage?.getApi() &&
      (bootstrappedFoldersRef.current.has(norm) || previousIntent?.workspaceFolder === norm) &&
      !panelForAttentionTarget(ptySessionId)
    ) {
      settleUnfulfillableAttentionIntent(
        attentionNavRef.current,
        (attentionNavRef.current.intent as NonNullable<AttentionNavState["intent"]>),
        "That terminal could not be focused: it is not mounted in its workspace.",
      );
    }
  };

  const closeOwnedPanel = async (id: string) => {
    const owned = panelOnStages(id);
    if (!owned) return;
    try {
      await closeTerminal(owned.panel, () => panelOnStages(id)?.panel);
    } catch (error) {
      setRailError(terminalCloseError(error));
    }
  };

  /** End every terminal on the project that owns them. Null when that succeeded. */
  async function closeFolderSessions(folder: string): Promise<string | null> {
    const norm = normPath(folder);
    const sessionsToClose = workspaceSessionsRef.current.get(norm) ?? [];
    if (sessionsToClose.length === 0) return null;
    const ownerStage = stagesRef.current.get(norm);
    const api = ownerStage?.getApi();
    if (!api) return "This project's stage is not open, so its terminals were left running.";
    const panels: typeof api.panels = [];
    for (const session of sessionsToClose) {
      const panel = api.getPanel(session.id);
      if (!panel) return "A terminal on this project could not be found to close.";
      panels.push(panel);
    }
    const settled = await Promise.allSettled(panels.map((panel) =>
      closeTerminal(panel, () => stagesRef.current.get(norm)?.getApi()?.getPanel(panel.id)),
    ));
    if (settled.some((result) => result.status === "rejected" || !result.value)) {
      return "A terminal did not close. Retry Close after checking the connection.";
    }
    const currentApi = stagesRef.current.get(norm)?.getApi();
    if (stagesRef.current.get(norm) !== ownerStage || !currentApi || currentApi.panels.some((panel) => !panels.includes(panel))) {
      return "This project's terminals changed while closing. Review them and retry Close.";
    }
    return null;
  }

  function dropClosedWorkspace(folder: string) {
    setWorkspaceState((prev) => {
      const nextState = closeWorkspace(prev, folder);
      persistActiveWorkspace(surfaceView, nextState.activeFolder);

      const nextNorm = normPath(nextState.activeFolder);
      stageHandle.current = stagesRef.current.get(nextNorm) ?? null;

      const nextSessions = workspaceSessionsRef.current.get(nextNorm) ?? [];
      const nextActiveId = workspaceActiveIdRef.current.get(nextNorm) ?? null;
      setSessions(nextSessions);
      setActiveId(nextActiveId);

      return nextState;
    });
  }

  const handleCloseProject = async (folder: string) => {
    const sessionsToClose = workspaceSessionsRef.current.get(normPath(folder)) ?? [];
    if (sessionsToClose.length > 0) {
      const error = await closeFolderSessions(folder);
      if (error) {
        setRailError(error);
        return;
      }
    }
    dropClosedWorkspace(folder);
  };

  const handleDeleteProject = async (folder: string) => {
    const sessionsToClose = workspaceSessionsRef.current.get(normPath(folder)) ?? [];
    if (sessionsToClose.length > 0) {
      const error = await closeFolderSessions(folder);
      if (error) {
        setRailError(`Could not delete this project because a terminal is still running: ${error}`);
        return;
      }
    }
    dropClosedWorkspace(folder);
    try {
      await transport.call("projects_delete", { folder, deleteFiles: true });
      notifyProjectsChanged();
    } catch (err) {
      console.error("Failed to delete project", err);
      const detail = err instanceof Error ? err.message : String(err ?? "Unknown error");
      setRailError(`Failed to delete project: ${detail}`);
    }
    refreshProjects();
  };

  const tidy = () => {
    // Resolve the stage FRESH by folder — the cached stageHandle ref can be
    // null/stale on browser boot ordering, which made the Tidy button a
    // silent no-op there.
    (stageFor(workspaceState.activeFolder) ?? stageHandle.current)?.tidy();
  };

  /** Open a registered seat as a terminal tile under its resolved identity
   *  (harness, model, profile). Returns false when nothing could open. */
  const openWorkerTile = async (worker: WorkerSeatLite, targetProject: Project): Promise<boolean> => {
    let launch: WorkerTerminalLaunch | null;
    try {
      launch = await serverWorkerTerminalLaunch(worker, targetProject);
    } catch (error) {
      // The Bridge's refusal is already the sentence the cockpit used to build here.
      setRailError(error instanceof Error && error.message ? error.message : "Meridian could not open this worker.");
      return false;
    }
    if (!launch) {
      // Name what the seat actually carries: a row with a concrete openable
      // identity opens on it, so the only rows left here are the stale ones —
      // a recorded profile the store no longer has, or one on a different
      // harness than the row.
      const configured = [worker.harness?.trim(), worker.model?.trim()]
        .filter((part): part is string => Boolean(part))
        .join(" · ");
      setRailError(
        !worker.folder?.trim()
          ? "Meridian could not open this worker: the seat has no folder on disk."
          : configured
            ? `Meridian could not open this worker: its row says ${configured}, and the store has no worker profile for that harness to open it on.`
            : "This seat has no harness on its row, so there is nothing to open it as.",
      );
      return false;
    }
    const stage = stageFor(targetProject.folder) ?? stageHandle.current;
    if (!stage) {
      setRailError("This project's stage is not available to open the worker.");
      return false;
    }
    stage.addTerminal(launch.harness, launch.folder, launch.model, launch.opts);
    return true;
  };

  const handleOpenWorker = (worker: WorkerSeatLite) => {
    const folder = worker.folder?.trim();
    const targetProject = (folder ? projectForCwd(folder, projects) : null) ?? activeProject();
    void openWorkerTile(worker, targetProject).then((opened) => {
      if (opened) setRailError(null);
    });
  };

  /** New terminal: a plain terminal in the active project's folder or in one
   *  of its tasks' copies. Nothing is registered; the tile lives on the
   *  project's screen whichever folder it runs in. */
  const handleNewTerminal = (launch: NewTerminalLaunch) => {
    const project = activeProject();
    const stage = stageFor(project.folder) ?? stageHandle.current;
    if (!stage) {
      setRailError("This project's terminals are not on screen yet, so nothing was opened. Try again in a moment.");
      return;
    }
    if (launch.place) rememberTerminalPlace(launch.folder, launch.place);
    stage.addTerminal(launch.harness, launch.folder, launch.model, launch.opts);
    setRailError(null);
  };

  /** Default fleet: create one prepared seat per default-fleet profile, then
   *  open every eligible (non-standby) seat that has no live tile yet. */
  const handleSpawnAll = async () => {
    if (defaultFleetInFlightRef.current) return;
    const project = activeProject();
    if (!supportsWorkerSeats(project)) return;
    defaultFleetInFlightRef.current = true;
    setDefaultFleetBusy(true);
    try {
      const profileResult = await getProfiles();
      const fill = await fillDefaultFleet({
        project,
        profiles: profileResult.profiles,
        defaultFleet: profileResult.defaultFleet ?? [],
        services: {
          call: (command, args) => transport.call(command, args),
          operationId: () => globalThis.crypto.randomUUID(),
        },
        onProgress: (step) => {
          if (step.phase === "opening") {
            const count = step.total ?? step.index ?? 0;
            setFleetProgress(`Default fleet: opening ${count} seat${count === 1 ? "" : "s"}…`);
          } else {
            // No guessed seat number: the Bridge picks it (folders on disk can shift it).
            const name = step.label || step.harness || step.profileId || "seat";
            const fraction = step.index && step.total ? ` (${step.index} of ${step.total})` : "";
            setFleetProgress(`Default fleet: creating ${name}${fraction}…`);
          }
        },
      });
      if (fill.error) setRailError(`Meridian could not finish creating the default fleet: ${fill.error}`);
      else setRailError(null);
      await reloadProjectsBridge();
      const refreshed = await refreshProjects();
      const refreshedProject = refreshed.find((candidate) => normPath(candidate.folder) === normPath(project.folder)) ?? project;
      const standby = new Set(
        eligibleSeats(refreshedProject).filter((seat) => seat.standby).map((seat) => seat.id),
      );
      const staged = new Set(
        (workspaceSessionsRef.current.get(normPath(refreshedProject.folder)) ?? []).map((s) => normPath(s.folder)),
      );
      const toOpen = workersFromProject(refreshedProject).filter(
        (worker) =>
          typeof worker.folder === "string" &&
          worker.folder.trim().length > 0 &&
          !worker.retiring &&
          !(typeof worker.id === "string" && standby.has(worker.id)) &&
          !staged.has(normPath(worker.folder)),
      );
      toOpen.forEach((worker, index) => {
        setTimeout(() => void openWorkerTile(worker, refreshedProject), index * OPEN_ALL_STAGGER_MS);
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error ?? "Unknown error");
      setRailError(`Meridian could not create the default fleet: ${detail}`);
    } finally {
      defaultFleetInFlightRef.current = false;
      setDefaultFleetBusy(false);
      setFleetProgress(null);
    }
  };

  /**
   * The roster row's Account pick for a seat: the choice is already stored by
   * the dialog; a tile open on that seat restarts under the new account.
   */
  const handleSeatAccountChange = (worker: WorkerSeatLite, accountId: string) => {
    const folder = worker.folder?.trim();
    if (!folder) return;
    // Every client's Open reads the pick from the Bridge (seat-launch-prefs.json).
    void saveSeatAccountChoice(transportCall, folder, accountId).catch((error) =>
      console.warn("[seats] could not save the seat's account on the Bridge", error),
    );
    const target = normPath(folder);
    for (const stage of stagesRef.current.values()) {
      const api = stage.getApi();
      if (!api) continue;
      for (const panel of api.panels) {
        const prm = panel.params as { folder?: string; sessionId?: string } | undefined;
        if (!prm?.folder || normPath(prm.folder) !== target) continue;
        void stage.restartTerminal(panel.id, { accountId });
        return;
      }
    }
  };

  const handleWorkerRemoved = (worker: WorkerSeatLite) => {
    const folder = worker.folder?.trim();
    if (!folder) return;
    const target = normPath(folder);
    for (const stage of stagesRef.current.values()) {
      const api = stage.getApi();
      if (!api) continue;
      for (const panel of [...api.panels]) {
        const panelFolder = (panel.params as TermParams | undefined)?.folder;
        if (panelFolder && normPath(panelFolder) === target) panel.api?.close();
      }
    }
  };

  const saveSeatEligibility = (
    folder: string, seats: { id: string; standby: boolean; reviewer?: SeatReviewerRole | null }[],
  ) => {
    const save = fleetPrefsSaveQueueRef.current
      .catch(() => undefined)
      .then(() =>
        transport.call<Project[]>("projects_set_seat_eligibility", {
          projectFolder: folder,
          seats,
        }),
      )
      .then(async (list) => {
        setRailError(null);
        projectsPromiseRef.current = Promise.resolve(list);
        setProjects(list);
        await refreshProjects();
      })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err ?? "Unknown error");
        setRailError(`Failed to save seat eligibility: ${detail}`);
        throw err;
      });
    fleetPrefsSaveQueueRef.current = save.catch(() => undefined);
    return save;
  };

  return (
    <div className="mc-root" ref={rootRef}>
      <McRail
        rows={sessions}
        activeId={activeId}
        onFocus={focusOwnedPanel}
        onClose={closeOwnedPanel}
        onTidy={tidy}
        onOpenAccounts={() => setAccountsOpen(true)}
        accountsOpen={accountsOpen}
        onSpawnAll={handleSpawnAll}
        onSeatAccountChange={handleSeatAccountChange}
        width={railWidth}
        railError={railError}
        railNotice={fleetProgress}
        defaultFleetBusy={defaultFleetBusy}
        projects={railProjectsFor(surfaceView, projects)}
        projectsLoadError={projectsLoadError}
        projectsPending={projectsReadPending}
        sessionsByWorkspace={sessionsByWorkspace}
        workspaceState={workspaceState}
        onSwitchWorkspace={switchWorkspace}
        onCloseProject={handleCloseProject}
        onDeleteProject={handleDeleteProject}
        onRefreshProjects={refreshProjects}
        onOpenWorker={handleOpenWorker}
        onNewTerminal={handleNewTerminal}
        onWorkerRemoved={handleWorkerRemoved}
        onResumeConversation={handleResumeConversation}
        onFocusAttentionSession={handleFocusAttentionSession}
        attentionNotice={attentionNotice}
        fleetProject={activeProject()}
        onSeatEligibilityChange={(seats) => saveSeatEligibility(activeProject().folder, seats)}
      />
      <div
        className={`mc-rail-resizer${railDragging ? " dragging" : ""}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the rail"
        title="Drag to resize the rail"
        onMouseDown={startRailDrag}
      />
      {accountsOpen && typeof document !== "undefined"
        ? createPortal(
            <AccountSettings open onClose={() => setAccountsOpen(false)} />,
            document.body,
          )
        : null}
      {settingsOpen && typeof document !== "undefined" && createPortal(
        <SettingsWindow projects={<ProjectsSettings
          projects={railProjectsFor(surfaceView, projects)}
          activeFolder={workspaceState.activeFolder}
          sessionsByWorkspace={sessionsByWorkspaceState}
          loadError={projectsLoadError?.message ?? null}
          actionError={railError}
          onRefreshProjects={refreshProjects}
          onCloseProject={handleCloseProject}
          onDeleteProject={handleDeleteProject}
          onSaveEligibility={saveSeatEligibility}
          onOpenWorker={handleOpenWorker}
          onWorkerRemoved={handleWorkerRemoved}
          onSeatAccountChange={handleSeatAccountChange}
        />} />,
        document.body,
      )}
      <div className="mc-stage-column">
      {/* Read-only per-seat Git changes for the active worker tile; fetched on open only. */}
      <SeatChangesEntry key="mc-seat-tools" seat={selectedWorkerSeat(projects, workspaceState.activeFolder, sessions, activeId)} />
      {/* Read-only project-wide shared changed paths for the current REGISTERED
          project, selected by workspace folder — never by the selected terminal
          or the Bridge process cwd. Unregistered/legacy projects get a disabled
          entry that sends no request. Remounted per project identity so a
          project change never shows the old project's scan under the new label. */}
      <div className="mc-seat-tools" key={`mc-overlaps-${overlapRoutingKey ?? "none"}`}>
        <ProjectOverlapsEntry projectKey={overlapRoutingKey} projectLabel={overlapProjectLabel} />
      </div>
      <div className="mc-stage-container" style={{ flex: 1, position: "relative", minWidth: 0, minHeight: 0 }}>
        {[...(terminals ? workspaceState.openFolders : []).map((folder) => {
          const isActiveWorkspace = isActive(workspaceState, folder);
          return (
            <div
              key={folder}
              style={workspaceStageStyle(isActiveWorkspace)}
              data-stage-hidden={stageHiddenAttr(isActiveWorkspace)}
            >
              <TerminalStage
                active={isActiveWorkspace && active}
                seatOrder={seatOrderFor(folder)}
                stageRef={(handle) => {
                  const norm = normPath(folder);
                  if (handle) {
                    stagesRef.current.set(norm, handle);
                    if (norm === activeNorm) {
                      stageHandle.current = handle;
                    }
                    flushPendingForFolder(norm, handle);
                  } else {
                    stagesRef.current.delete(norm);
                    if (norm === activeNorm) {
                      stageHandle.current = null;
                    }
                  }
                }}
                onSessionsChange={(s) => handleSessionsChange(folder, s)}
                onActiveChange={(id) => handleActiveChange(folder, id)}
                onStageError={(message) => setRailError(message)}
                checkOtherWorkspaceCollision={(sessionId) => {
                  const currentNorm = normPath(folder);
                  for (const [wsNorm, h] of stagesRef.current.entries()) {
                    if (wsNorm === currentNorm) continue;
                    const api = h.getApi();
                    if (api && findPanelBySessionId(api.panels, sessionId)) {
                      return true;
                    }
                  }
                  return false;
                }}
                bootstrap={async (h, { isCurrent }) => {
                  // Capture BOTH the origin and its token BEFORE the first
                  // await: the whole run keeps observer mode, exact-target
                  // mounting and resurrect suppression even if the intent is
                  // superseded mid-flight, while the token guard stops late
                  // work from attaching anything once the intent is cleared.
                  const folderNorm = normPath(folder);
                  const coldIntent = attentionIntentFor(attentionNavRef.current, folderNorm);
                  const attentionColdStart = Boolean(coldIntent);
                  const stillWanted = coldIntent
                    ? () => {
                        const current = attentionNavRef.current.intent;
                        return Boolean(
                          current &&
                            current.token === coldIntent.token &&
                            current.sessionId === coldIntent.sessionId,
                        );
                      }
                    : undefined;

                  // Flush pending seeds even if this stage is not the active/current one
                  flushPendingForFolder(folderNorm, h);

                  // On reload, re-attach any pty still running (ptys survive a webview
                  // reload — never pty_close on unmount). existingIds is empty on a fresh
                  // mount, so every live session re-attaches with its scrollback.
                  const api = h.getApi();
                  const existing = new Set(
                    (api?.panels ?? [])
                      .map((p) => (p.params as TermParams | undefined)?.sessionId)
                      .filter(Boolean) as string[],
                  );
                  // The eager init above guarantees this promise exists before
                  // any stage bootstraps — never fall back to an empty list
                  // here: reattach would mis-route every seat to Home Base.
                  const activeProjects = await projectsPromiseRef.current;
                  if (stillWanted && (!isCurrent() || !stillWanted())) return;

                  const live = await reattachOnMount(
                    h,
                    existing,
                    isCurrent,
                    activeProjects,
                    folder,
                    ...(attentionColdStart ? (["observe"] as const) : []),
                    ...(coldIntent
                      ? [
                          {
                            sessionId: coldIntent.sessionId,
                            registeredSeat: coldIntent.registeredSeat,
                            ...(coldIntent.generation !== undefined
                              ? { generation: coldIntent.generation }
                              : {}),
                            stillWanted: stillWanted!,
                          },
                        ]
                      : []),
                  );
                  if (!isCurrent()) return;
                  bootstrappedFoldersRef.current.add(folderNorm);
                  // Reattach may synchronously fulfill the intent, or a newer
                  // click may supersede it while awaiting the daemon. Neither
                  // permits this old answer to settle a different request.
                  if (stillWanted && !stillWanted()) return;
                  // Authoritative settlement for a cold navigation: when the
                  // daemon's own live answer does not carry the EXACT intended
                  // incarnation (all captured identity facts), no
                  // staggered mount can land and an older shared-roster row
                  // must not keep the intent alive. Settle with a bounded
                  // explanation; never resurrect or substitute a panel.
                  const settleIntent = attentionIntentFor(
                    attentionNavRef.current,
                    folderNorm,
                  );
                  if (settleIntent) {
                    // The daemon's authoritative live answer decides: when it
                    // does not carry the EXACT intended incarnation, no staggered mount
                    // can land — an older roster row or a same-id replacement
                    // must not keep the intent alive. Settle with a bounded
                    // explanation; never resurrect or substitute a panel.
                    if (!live.some((session) => sessionMatchesIntent(settleIntent, session))) {
                      settleUnfulfillableAttentionIntent(
                        attentionNavRef.current,
                        settleIntent,
                        "That terminal could not be focused: it is no longer running in that workspace.",
                      );
                    }
                  }
                  // Reconcile registered worker seats for this project against what's live:
                  // seats with a live session reattach; seats without a live session are
                  // recognized as reopenable and offered in the rail.
                  const targetProject =
                    activeProjects.find(
                      (p) => normPath(p.folder) === normPath(folder),
                    ) ??
                    (normPath(folder) === normPath(MERIDIAN_PROJECT.folder)
                      ? MERIDIAN_PROJECT
                      : undefined);
                  reopenPlan(workersFromProject(targetProject), live, existing);
                  // Daemon restart left this workspace empty → put fleet back
                  // from the boot-snapshot manifest (memoized; shared across
                  // workspaces so the first respawn can't erase the rest).
                  // Suppressed for this navigation intent (see above).
                  if (!attentionColdStart) {
                    await resurrectWorkspace(
                      h,
                      folder,
                      activeProjects,
                      live,
                      isCurrent,
                      (notice) => setRailError(notice),
                    );
                  }
                  // Bootstrap completed: past this point no registration event
                  // is guaranteed, so pending intents for this workspace are
                  // settled by direct checks instead of waiting for events.
                  bootstrappedFoldersRef.current.add(folderNorm);
                }}
              />
            </div>
          );
        }),
        // LAST child on purpose: workspaces are absolutely positioned with
        // inset:0, so only a later sibling paints above them. Kept in the SAME
        // flat child array (not a nested one) so tree walkers see it.
        <LocalModeBanner key="mc-local-mode" local={localMode} />]}
      </div>
      <UsageStrip key="mc-usage-strip" active={active} />
      </div>
    </div>
  );
}
