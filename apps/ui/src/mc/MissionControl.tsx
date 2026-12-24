import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ACTIVE_WORKSPACE_EVENT, ACTIVE_WORKSPACE_KEY, PROJECTS_CHANGED_EVENT, notifyProjectsChanged, readStoredActiveWorkspace, storageOrNull, type StorageLike } from "./workspaceStorage";
import type { TermParams } from "./TerminalPanel";
import { McRail } from "./McRail";
import type { NewTerminalLaunch } from "./NewTerminalDialog";
import { rememberTerminalPlace } from "./terminalPlaces";
import { TerminalStage } from "./TerminalStage";
import type { TerminalStageHandle } from "./TerminalStage";
import { stageHiddenAttr, workspaceStageStyle } from "../builderWrapperStyle";
import { reattachOnMount } from "./reattach";
import { resurrectWorkspace } from "./resurrect";
import { useTerminalLifecycle } from "./useTerminalLifecycle";
import { closeTerminal, terminalCloseError } from "./terminalClose";
import {
  EMPTY_WORKSPACES,
  WorkspaceState,
  openWorkspace,
  closeWorkspace,
  hasWorkspace,
  isActive,
} from "./workspaces";
import {
  describeProjectsLoadError,
  isListedProject,
  type ProjectsLoadError,
  Project,
  normPath,
} from "./projectModel";
import { harnessLaunchSpec } from "./launchDefaults";
import { clampRailWidth, readRailWidth, writeRailWidth } from "./railWidth";
import { type McSession } from "./railLabel";
import { type ProjectSessionRow } from "./projectRows";
import { refreshStageTiles } from "./refreshSeam";
import { getTransport } from "../transport";
import { type TerminalKind } from "./TerminalPanel";
import { LocalModeBanner, resolveLocalMode } from "./localMode";
import { UsageStrip } from "./UsageStrip";
import { createPortal } from "react-dom";
import { SettingsWindow } from "../settings/SettingsWindow";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { getSettingsState, subscribeSettings } from "../settings/settingsStore";
import "./missionControl.css";

const transport = getTransport();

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
  terminalRole?: string;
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

const LAST_PROJECT_WORKSPACE_KEY = "meridian.lastProjectWorkspace";

export function initialWorkspaceState(_view: SurfaceView, stored: string | null): WorkspaceState {
  // Only a folder path is restored. With nothing stored no project is open: there is no
  // built-in workspace, and the first registered project is opened once the list loads.
  const isPath = !!stored && /^[a-zA-Z]:[\\/]/.test(stored);
  return isPath ? { activeFolder: stored!, openFolders: [stored!] } : EMPTY_WORKSPACES;
}

/**
 * What the screen shows once the project list has been read. A workspace whose folder is not a
 * registered project is a leftover (a removed project, a stale stored value): it is dropped, and
 * when that leaves nothing on screen the first listed project is opened. With no listed project
 * the result is no workspace at all. Returns the same object when nothing changes.
 */
export function reconcileWorkspaces(state: WorkspaceState, projects: readonly Project[]): WorkspaceState {
  const known = new Set(projects.map((p) => normPath(p.folder)));
  const openFolders = state.openFolders.filter((folder) => known.has(normPath(folder)));
  const activeKept = hasWorkspace(state) && known.has(normPath(state.activeFolder));
  if (activeKept && openFolders.length === state.openFolders.length) return state;
  if (activeKept) return { ...state, openFolders };
  const fallback = openFolders.at(-1) ?? projects.find(isListedProject)?.folder;
  if (fallback === undefined) return state.openFolders.length === 0 && !hasWorkspace(state) ? state : EMPTY_WORKSPACES;
  return openWorkspace({ ...state, openFolders }, fallback);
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

/** Both views feed the same registry to useProjectActions, which owns list visibility. */
export function railProjectsFor(_view: SurfaceView, projects: Project[]): Project[] {
  return projects;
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
  // True once a read of the project list has succeeded. An empty list before that says nothing.
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  // A failed read is an answer, not a list: null = last read succeeded (even
  // a genuinely empty one), non-null = the Bridge's fail-closed diagnostic.
  const [projectsLoadError, setProjectsLoadError] = useState<ProjectsLoadError | null>(null);
  const [railError, setRailError] = useState<string | null>(null);
  const [localMode, setLocalMode] = useState(false);
  const settingsOpen = useSyncExternalStore(subscribeSettings, getSettingsState, getSettingsState).open;
  const projectsPromiseRef = useRef<Promise<Project[]>>(undefined as any);
  const projectsReadVersionRef = useRef(0);

  const refreshProjects = useCallback(() => {
    const version = ++projectsReadVersionRef.current;
    // Only the current read may publish. Older completions cannot clear a
    // newer pending read or overwrite its registry/error state.
    const p = transport.call<Project[]>("projects_list")
      .then((list) => {
        const rows = list ?? [];
        // The list and "it has loaded" are published together: a render that saw one without
        // the other would reconcile the open workspaces against a list that is not the real one.
        if (version === projectsReadVersionRef.current) {
          setProjectsLoadError(null);
          setProjects(rows);
          setProjectsLoaded(true);
        }
        return rows;
      })
      .catch((err) => {
        console.error("Failed to load projects", err);
        if (version === projectsReadVersionRef.current) {
          setProjectsLoadError(describeProjectsLoadError(err));
          setProjects([]);
        }
        return [] as Project[];
      });
    projectsPromiseRef.current = p;
    return p;
  }, []);

  // Start the projects fetch EAGERLY, at first render — child stage mount
  // effects (bootstrap/reattach) run BEFORE this component's own effects, and
  // reattach routes every terminal via the projects list: an unset promise meant
  // terminals were matched against an empty list on browser boot and none was
  // put back, leaving the visible workspace blank. The ref guard keeps this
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

  // Registry reconciliation for the stored active workspace: once a read of the
  // project list has succeeded, an open folder that matches NO registry project
  // is a poisoned leftover. It is dropped and the first listed project shown, so
  // the visible stage is always a real workspace, or none when there is no project.
  // A failed read proves nothing about the list and changes nothing.
  useEffect(() => {
    if (!projectsLoaded || projectsLoadError) return;
    setWorkspaceState((s) => reconcileWorkspaces(s, projects));
  }, [projects, projectsLoaded, projectsLoadError]);

  const stagesRef = useRef<Map<string, TerminalStageHandle>>(new Map());
  const stageHandle = useRef<TerminalStageHandle | null>(null);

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

  const workspaceSessionsRef = useRef<Map<string, McSession[]>>(new Map());
  const [sessionsByWorkspaceState, setSessionsByWorkspaceState] = useState<Map<string, McSession[]>>(new Map());
  const workspaceActiveIdRef = useRef<Map<string, string | null>>(new Map());


  /** The project on screen, or undefined when no project is open. */
  function activeProject(): Project | undefined {
    if (!hasWorkspace(workspaceState)) return undefined;
    const activeFolder = workspaceState.activeFolder;
    const existing = projects.find((p) => normPath(p.folder) === normPath(activeFolder));
    if (existing) return existing;

    // Shown before the project list has loaded: the stored folder, named by its last part.
    const parts = activeFolder.replace(/[\\/]+$/, "").split(/[\\/]/);
    return {
      name: parts[parts.length - 1] || activeFolder,
      folder: activeFolder,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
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
          // ProjectsRail paints identity at render from harness/model and
          // the live accounts. Do not freeze a railLabel string here.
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
    // `folder` is the stage-map key: the project's screen, not the terminal's own folder.
    if (normPath(owned.folder) !== normPath(workspaceState.activeFolder)) {
      switchWorkspace(owned.folder);
    }
    owned.panel.api.setActive();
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

  async function closeProjectWorkspace(folder: string, failurePrefix = "") {
    setRailError(null);
    if (workspaceSessionsRef.current.get(normPath(folder))?.length) {
      const error = await closeFolderSessions(folder);
      if (error) {
        setRailError(failurePrefix + error);
        return false;
      }
    }
    dropClosedWorkspace(folder);
    return true;
  }

  const handleCloseProject = (folder: string) => closeProjectWorkspace(folder);

  const handleDeleteProject = async (folder: string) => {
    if (!await closeProjectWorkspace(folder, "Could not delete this project because a terminal is still running: ")) return;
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

  /** New terminal: a plain terminal in the active project's folder or in one
   *  of its tasks' copies. Nothing is registered; the tile lives on the
   *  project's screen whichever folder it runs in. */
  const handleNewTerminal = (launch: NewTerminalLaunch) => {
    const project = activeProject();
    const stage = project ? stageFor(project.folder) ?? stageHandle.current : null;
    if (!stage) {
      setRailError("This project's terminals are not on screen yet, so nothing was opened. Try again in a moment.");
      return;
    }
    if (launch.place) rememberTerminalPlace(launch.folder, launch.place);
    stage.addTerminal(launch.harness, launch.folder, launch.model, launch.opts);
    setRailError(null);
  };

  return (
    <div className="mc-root" ref={rootRef}>
      <McRail
        rows={sessions}
        activeId={activeId}
        onFocus={focusOwnedPanel}
        onClose={closeOwnedPanel}
        onTidy={tidy}
        width={railWidth}
        railError={railError}
        projects={railProjectsFor(surfaceView, projects)}
        projectsLoadError={projectsLoadError}
        sessionsByWorkspace={sessionsByWorkspace}
        workspaceState={workspaceState}
        onSwitchWorkspace={switchWorkspace}
        onCloseProject={handleCloseProject}
        onDeleteProject={handleDeleteProject}
        onRefreshProjects={refreshProjects}
        onNewTerminal={handleNewTerminal}
        onResumeConversation={handleResumeConversation}
        activeProject={activeProject()}
      />
      <div
        className={`mc-rail-resizer${railDragging ? " dragging" : ""}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the rail"
        title="Drag to resize the rail"
        onMouseDown={startRailDrag}
      />
      {settingsOpen && typeof document !== "undefined" && createPortal(
        <SettingsWindow projects={<ProjectsSettings
          projects={railProjectsFor(surfaceView, projects)}
          activeFolder={workspaceState.activeFolder}
          loadError={projectsLoadError?.message ?? null}
          actionError={railError}
          onRefreshProjects={refreshProjects}
          onCloseProject={handleCloseProject}
          onDeleteProject={handleDeleteProject}
        />} />,
        document.body,
      )}
      <div className="mc-stage-column">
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
                bootstrap={async (h, { isCurrent }) => {
                  const folderNorm = normPath(folder);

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
                  // here: reattach would find no project for any terminal.
                  const activeProjects = await projectsPromiseRef.current;

                  const live = await reattachOnMount(
                    h,
                    existing,
                    isCurrent,
                    activeProjects,
                    folder,
                  );
                  if (!isCurrent()) return;
                  // Daemon restart left this workspace empty → put its terminals back
                  // from the boot-snapshot manifest (memoized; shared across
                  // workspaces so the first respawn can't erase the rest).
                  // A list that could not be read is said, never taken for "nothing was open".
                  await resurrectWorkspace(
                    h,
                    folder,
                    activeProjects,
                    live,
                    isCurrent,
                  ).catch((error: unknown) => {
                    if (isCurrent()) setRailError(error instanceof Error ? error.message : String(error));
                  });
                }}
              />
            </div>
          );
        }),
        // No project is open: say so, and say how to open one. Before the first read of the
        // list there is nothing to say yet, and a failed read is reported by the rail.
        terminals && !hasWorkspace(workspaceState) && projectsLoaded && !projectsLoadError ? (
          <div key="mc-no-workspace" className="mc-no-workspace" role="status">
            <p className="mc-no-workspace-title">No project open</p>
            <p>
              {projects.some(isListedProject)
                ? "Choose a project in the list on the left to open its terminals."
                : "Add a project to open terminals in it: use the + beside Projects on the left, or Add project in Tasks."}
            </p>
          </div>
        ) : null,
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
