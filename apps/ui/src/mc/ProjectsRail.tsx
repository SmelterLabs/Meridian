import { useEffect, useRef, useState } from "react";
// Browser-served: no native dialog plugin (it stayed in Atlas). Folder picks
// go through the daemon's native picker via runBrowserBrowse, and the delete
// confirm is in-app.
import { getTransport } from "../transport";
import { useProjectActions } from "./projectActions";
import {
  buildProjectRows,
  projectRowsOnly,
  type ProjectRow,
  type ProjectSessionRow,
} from "./projectRows";
import {
  type Project,
  type ProjectsLoadError,
  isProtectedProject,
  normPath,
} from "./projectModel";
import { type WorkspaceState } from "./workspaces";
import { workersFromProject } from "./builderFolders";
import {
  railLabel,
  runningProfileId,
  seatDisplay,
  type McSession,
} from "./railLabel";
import {
  getCachedSeatRoster,
  subscribeSeatRoster,
  type SeatRosterSnapshot,
} from "./seatPresentation";
import {
  getCachedUsageRoster,
  subscribeUsageRoster,
} from "./UsageStrip";
import { tileAccountForProfile } from "./usageRoster";
import { fleetEligibilityDetails } from "./fleetEligibilityLabels";
import {
  OVERFLOW_MENU_LABEL,
  overflowMenu,
  type OverflowAction,
} from "./overflowMenu";
import {
  recentSessionRows,
  type RecentSession,
  type RecentSessionRow,
} from "./sessionHistory";
// Side-effect import ON PURPOSE: ProjectsRail owns these styles, and the rail
// mounts in both the main Builder and surface-hosted contexts.
import "./projectsRail.css";

const transport = getTransport();

/**
 * What the Bridge's failure discriminator means for the person staring at a
 * blank rail. `missing` and `unparseable` call for opposite recoveries —
 * create the registry vs. repair the file that is already sitting there — so
 * the field is read and rendered, not merely carried.
 */
const LOAD_FAILURE_REMEDY: Record<string, string> = {
  "no-registry-path": "No registry path is configured, so there was no file to read.",
  missing:
    "The file is not there. An absent registry is not an empty one, so nothing was assumed in its place.",
  unreadable:
    "The file is there but could not be read — check its permissions, and whether another process is holding it.",
  unparseable:
    "The file is there but is not valid JSON. It was left untouched; repair or restore it.",
  "not-an-array": "The file parsed, but its top level is not a list of projects.",
  "row-not-an-object": "The file parsed, but at least one row in it is not a project object.",
};

function toMcSession(row: ProjectSessionRow): McSession {
  return {
    id: row.id,
    harness: typeof row.harness === "string" ? row.harness : "",
    folder: row.folder,
    model: row.model,
    profileId: row.profileId,
  };
}

/** Shared seat identity at paint time. Ignores a frozen `label` whenever
 *  workers or a harness are present so the primary rail cannot drift from
 *  the tab / fallback rows. */
function projectSessionIdentity(
  session: ProjectSessionRow,
  siblings: ProjectSessionRow[],
  project: Project | undefined,
  roster: SeatRosterSnapshot,
  usageRoster: ReturnType<typeof getCachedUsageRoster>,
): { label: string; primary: string; secondary: string; details: string } {
  const workers = workersFromProject(project);
  const mc = toMcSession(session);
  const ctx = {
    workers,
    profiles: roster.profiles,
  };
  const label =
    workers.length > 0 || mc.harness
      ? railLabel(mc, siblings.map(toMcSession), ctx)
      : session.label;
  const worker = workers.find(
    (seat) =>
      typeof seat.folder === "string" &&
      seat.folder.length > 0 &&
      normPath(seat.folder) === normPath(session.folder),
  );
  const display =
    typeof worker?.id === "string" && worker.id.length > 0
      ? seatDisplay(
          {
            id: worker.id,
            number: typeof worker.number === "number" ? worker.number : null,
            label: typeof worker.label === "string" ? worker.label : null,
            lastProfileId:
              typeof worker.lastProfileId === "string"
                ? worker.lastProfileId
                : null,
            harness:
              typeof worker.harness === "string" ? worker.harness : null,
            model: typeof worker.model === "string" ? worker.model : null,
          },
          ctx,
          {
            profileId: mc.profileId ?? null,
            harness: mc.harness,
            model: mc.model,
          },
        )
      : null;
  let details = display ? fleetEligibilityDetails(display) : label;
  const profileId =
    runningProfileId(mc, ctx) ??
    (typeof worker?.lastProfileId === "string" ? worker.lastProfileId : null);
  const account =
    usageRoster && profileId
      ? tileAccountForProfile(usageRoster, profileId, Date.now())
      : null;
  if (
    account?.title &&
    !details.toLowerCase().includes(account.title.toLowerCase())
  ) {
    details = `${details} · ${account.title}`;
  }
  return {
    label,
    primary: display?.primary ?? label,
    secondary: display?.secondary ?? "",
    details,
  };
}

export function ProjectsRail({
  projects,
  projectsLoadError,
  sessionsByWorkspace,
  workspaceState,
  onSwitch,
  onFocusSession,
  onCloseSession,
  onCloseProject,
  onDeleteProject,
  onRefreshProjects,
  onResumeConversation,
}: {
  projects: Project[];
  /** The Bridge's fail-closed diagnostic for the last failed read; null when
   *  the last read succeeded. Rendered INSTEAD of the list, so the rail never
   *  shows a project list it cannot stand behind. */
  projectsLoadError?: ProjectsLoadError | null;
  sessionsByWorkspace: Map<string, ProjectSessionRow[]>;
  workspaceState: WorkspaceState;
  onSwitch: (folder: string) => void;
  onFocusSession: (id: string) => void;
  onCloseSession: (id: string) => void;
  onCloseProject: (folder: string) => void;
  onDeleteProject: (folder: string) => void;
  onRefreshProjects: () => void;
  onResumeConversation: (folder: string, claudeSessionId: string) => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [recentByFolder, setRecentByFolder] = useState<Record<string, {
    loading: boolean;
    sessions: RecentSession[];
  }>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  // Which project row has its overflow menu open, and which item holds focus
  // (-1 = opened by pointer, so nothing is focused yet).
  const [rowMenu, setRowMenu] = useState<{ folder: string; index: number } | null>(
    null,
  );
  const [seatRoster, setSeatRoster] = useState(getCachedSeatRoster);
  const [usageRoster, setUsageRoster] = useState(getCachedUsageRoster);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [draggedFolder, setDraggedFolder] = useState<string | null>(null);
  const [dragOverFolder, setDragOverFolder] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  // React drag state can lag the native drop event.
  const dragSourceRef = useRef<string | null>(null);
  const { visibleProjects, error, setError, moveProject, togglePin, createProject, openExisting,
    setPendingDelete, deleteConfirmation } = useProjectActions(
    projects, Boolean(projectsLoadError), onRefreshProjects, onSwitch, onDeleteProject,
  );
  const rows = buildProjectRows(visibleProjects, sessionsByWorkspace, workspaceState);
  const projectRows = projectRowsOnly(rows);
  const currentProject = projectRows.find((row) => row.isActive);

  useEffect(
    () => subscribeSeatRoster(() => setSeatRoster(getCachedSeatRoster())),
    [],
  );
  useEffect(
    () => subscribeUsageRoster(() => setUsageRoster(getCachedUsageRoster())),
    [],
  );

  const dragSourceFor = (event: { dataTransfer?: DataTransfer | null }): string => {
    if (dragSourceRef.current) return dragSourceRef.current;
    const dt = event.dataTransfer;
    if (dt && typeof dt.getData === "function") {
      try {
        return dt.getData("text/plain") || "";
      } catch {
        return "";
      }
    }
    return "";
  };

  const clearDragChrome = () => {
    dragSourceRef.current = null;
    setDraggedFolder(null);
    setDragOverFolder(null);
  };

  const fetchRecentSessions = async (folder: string) => {
    setRecentByFolder((prev) => ({
      ...prev,
      [folder]: { loading: true, sessions: prev[folder]?.sessions ?? [] },
    }));
    try {
      const sessions = await transport.call<RecentSession[]>("claude_recent_sessions", { folder, limit: 5 });
      setRecentByFolder((prev) => ({
        ...prev,
        [folder]: { loading: false, sessions },
      }));
    } catch (err: any) {
      setRecentByFolder((prev) => ({
        ...prev,
        [folder]: { loading: false, sessions: prev[folder]?.sessions ?? [] },
      }));
      console.error("Failed to load Claude session history", err);
    }
  };

  const toggleExpand = (folder: string) => {
    const opening = !expanded[folder];
    setExpanded((prev) => ({ ...prev, [folder]: !prev[folder] }));
    if (opening) {
      void fetchRecentSessions(folder);
    }
  };

  const handleCreateNew = async () => {
    if (await createProject(newName)) {
      setNewName("");
      setCreating(false);
    }
  };

  /**
   * Close and delete read as two different outcomes, and the label says which
   * is which: one keeps the folders on disk, the other erases them. Delete only
   * arms the confirmation — the irreversible call still fires from exactly one
   * place, the confirm row's button.
   *
   * A permanent registry entry is never offered delete: it is a protected
   * checkout. The exemption keys off the registry entry, not a folder path.
   */
  const projectActions = (row: ProjectRow): OverflowAction[] => {
    const actions: OverflowAction[] = [
      {
        key: "close-project",
        label: "Close project — keeps its files",
        hint: `Closes ${row.name}'s terminals and takes it off the rail. Nothing on disk is deleted, and you can open it again.`,
        onSelect: () => onCloseProject(row.folder),
      },
    ];
    const project = visibleProjects.find(
      (candidate) => normPath(candidate.folder) === normPath(row.folder),
    );
    if (!isProtectedProject(project)) {
      actions.push({
        key: "delete-project",
        label: "Delete project — erases its files",
        hint: `Permanently removes ${row.name} from PROJECTS and deletes its folders on disk. This cannot be undone.`,
        danger: true,
        onSelect: () => setPendingDelete(row.folder),
      });
    }
    return actions;
  };

  const renderLiveSessionRow = (s: ProjectSessionRow, row: ProjectRow) => {
    const project = visibleProjects.find(
      (candidate) => normPath(candidate.folder) === normPath(row.folder),
    );
    const identity = projectSessionIdentity(
      s,
      row.sessions,
      project,
      seatRoster,
      usageRoster,
    );
    return (
      <div
        key={s.id}
        className={`mc-project-subrow${s.status === "dead" ? " dead" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          onFocusSession(s.id);
        }}
      >
        <span className={`mc-project-subdot${s.status === "dead" ? " dead" : " live"}`} />
        <span
          className="mc-project-sublabel"
          title={identity.details}
          aria-label={identity.details}
        >
          <span className="mc-project-subprimary">
            {identity.primary}
          </span>
          {identity.secondary ? (
            <span className="mc-project-subsecondary">{identity.secondary}</span>
          ) : null}
        </span>
        <button
          className="mc-project-subclose"
          title="Close — ends this terminal"
          aria-label={`Close ${identity.label} — ends this terminal`}
          onClick={(e) => {
            e.stopPropagation();
            onCloseSession(s.id);
          }}
        >
          ×
        </button>
      </div>
    );
  };

  const renderHistoryRow = (folder: string, session: RecentSessionRow) => (
    <div
      key={session.id}
      className="mc-project-history-row"
      title={session.preview}
      onClick={(e) => {
        e.stopPropagation();
        onResumeConversation(folder, session.id);
      }}
    >
      <span className="mc-project-history-icon" aria-hidden="true">{"\u{1f558}"}</span>
      <span className="mc-project-history-age">{session.age}</span>
      <span className="mc-project-history-sep">·</span>
      <span className={`mc-project-history-preview${session.preview ? "" : " mc-project-history-empty"}`}>
        {session.preview}
      </span>
    </div>
  );

  const renderExpandedContent = (row: ProjectRow) => {
    const recentState = recentByFolder[row.folder] ?? { loading: false, sessions: [] };
    const historyRows = recentSessionRows(
      recentState.sessions,
      row.sessions.map((session) => session.id),
    );
    const showHistory = historyRows.length > 0;
    const showLive = row.sessions.length > 0;

    if (!showLive && !showHistory) {
      return null;
    }

    return (
      <div className="mc-project-sublist">
        {row.sessions.map((session) => renderLiveSessionRow(session, row))}
        {showHistory && (
          <>
            <div className="mc-project-history-divider" />
            {historyRows.map((session) => renderHistoryRow(row.folder, session))}
          </>
        )}
      </div>
    );
  };

  return (
    <div className="mc-projects-section" onClick={() => error && setError(null)}>
      <div className="mc-projects-header">
        <span className="mc-projects-title">PROJECTS</span>
        <div className="mc-projects-actions">
          <button
            className="mc-projects-add-btn"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((o) => !o);
            }}
            title="Add project"
          >
            +
          </button>
          {menuOpen && (
            <div className="mc-projects-dropdown">
              <button
                className="mc-projects-dropdown-item"
                onClick={(e) => {
                  e.stopPropagation();
                  setCreating(true);
                  setMenuOpen(false);
                }}
              >
                Create new
              </button>
              <button
                className="mc-projects-dropdown-item"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(false);
                  void openExisting();
                }}
              >
                Open existing
              </button>
            </div>
          )}
        </div>
      </div>

      {creating && (
        <div className="mc-projects-create-row" onClick={(e) => e.stopPropagation()}>
          <input
            type="text"
            className="mc-projects-input"
            placeholder="Project name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCreateNew();
              if (e.key === "Escape") setCreating(false);
            }}
            autoFocus
          />
          <button className="mc-projects-confirm" onClick={handleCreateNew} title="Confirm">
            ✓
          </button>
          <button className="mc-projects-cancel" onClick={() => setCreating(false)} title="Cancel">
            ✕
          </button>
        </div>
      )}

      {!projectsLoadError && (
        // Suppressed under a load error: both branches of this line talk about
        // a list ("Current: X" / "Choose one below"), and a failed read has
        // none — the error block below is the whole answer.
        <div
          className="mc-projects-current"
          data-testid="mc-projects-current"
        >
          {currentProject
            ? `Current: ${currentProject.name}`
            : "No project selected. Choose one below, or use + to create or open a project."}
        </div>
      )}

      {error && (
        <div
          className="mc-projects-error"
          onClick={(e) => {
            e.stopPropagation();
            setError(null);
          }}
          title="Click to dismiss, then try again"
        >
          {error}
          <div className="mc-projects-error-hint">Click to dismiss, then try again.</div>
        </div>
      )}

      {projectsLoadError ? (
        // A read the Bridge could not stand behind. Names the file it
        // consulted — the diagnostic the 2026-09-15 blackout lacked — and
        // offers a re-read instead of a reload. Visually a bordered error,
        // never a project row, never the dashed empty state.
        <div className="mc-projects-load-error" data-testid="mc-projects-load-error">
          <div className="mc-projects-load-error-title">
            Project list unavailable
          </div>
          <div
            className="mc-projects-load-error-detail"
            title={projectsLoadError.message}
          >
            {projectsLoadError.message}
          </div>
          {projectsLoadError.registryPath !== undefined && (
            <div
              className="mc-projects-load-error-path"
              data-testid="mc-projects-load-error-path"
            >
              Registry: {projectsLoadError.registryPath}
            </div>
          )}
          {projectsLoadError.failure !== undefined &&
            LOAD_FAILURE_REMEDY[projectsLoadError.failure] !== undefined && (
              <div
                className="mc-projects-load-error-detail mc-projects-load-error-remedy"
                data-testid="mc-projects-load-error-remedy"
              >
                {LOAD_FAILURE_REMEDY[projectsLoadError.failure]}
              </div>
            )}
          <button
            className="mc-projects-load-error-retry"
            title="Read the registry again"
            onClick={onRefreshProjects}
          >
            Try again
          </button>
        </div>
      ) : projectRows.length === 0 ? (
        <div className="mc-projects-empty" data-testid="mc-projects-empty">
          No projects yet. Use + to create a new project or open an existing folder.
        </div>
      ) : null}

      <div className="mc-projects-list">
        {projectRows.map((row) => {
          const isExpanded = !!expanded[row.folder];
          const isBeingDragged = draggedFolder === row.folder;
          const isDropTarget = dragOverFolder === row.folder && !isBeingDragged;

          return (
            <div key={row.folder} className={`mc-project-item-wrap${row.isActive ? " active" : ""}`}>
              <div
                className={`mc-project-row${row.isActive ? " active" : ""}${isBeingDragged ? " dragging" : ""}${isDropTarget ? " drop-target" : ""}`}
                draggable={true}
                onDragStart={(e) => {
                  // Record the source SYNCHRONOUSLY so drop has a reliable value
                  // even before React commits draggedFolder.
                  dragSourceRef.current = row.folder;
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", row.folder);
                  setDraggedFolder(row.folder);
                  setIsDragging(true);
                }}
                onDragOver={(e) => {
                  // preventDefault FIRST — that is what makes the row a valid
                  // drop target; gating it behind committed state drops reorders.
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dragOverFolder !== row.folder) {
                    setDragOverFolder(row.folder);
                  }
                }}
                onDragEnd={() => {
                  clearDragChrome();
                  // Suppress the synthetic click that browsers fire after a
                  // successful drag without blocking later intentional clicks.
                  setTimeout(() => setIsDragging(false), 50);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const targetFolder = row.folder;
                  const sourceFolder = dragSourceFor(e);
                  if (sourceFolder) moveProject(sourceFolder, targetFolder);
                  clearDragChrome();
                }}
                onClick={() => {
                  if (isDragging) return;
                  onSwitch(row.folder);
                }}
              >
                <button
                  className="mc-project-expand-btn"
                  onDragStart={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpand(row.folder);
                  }}
                  // undefined, NEVER "visible": explicit visible defeats the Builder
                  // surface's visibility-hidden and bleeds through other surfaces
                  // (the 2026-07-04 two-dots-on-Kanban bug).
                >
                  {isExpanded ? "▾" : "▸"}
                </button>

                <span className={`mc-project-dot ${row.dot}`} />

                <span className="mc-project-name" title={row.folder}>
                  {row.name}
                </span>

                {row.sessionCount > 0 && (
                  <span className="mc-project-count">({row.sessionCount})</span>
                )}

                {!row.permanent && (
                  <>
                    <button
                      className={`mc-project-pin-btn${row.pinned ? " pinned" : ""}`}
                      title={row.pinned ? "Unpin project" : "Pin project"}
                      aria-label={row.pinned ? "Unpin project" : "Pin project"}
                      onDragStart={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePin(row.folder);
                      }}
                    >
                      {"\u{1f4cc}"}
                    </button>
                    {overflowMenu({
                      id: `mc-project-actions-${normPath(row.folder).replace(/[^a-z0-9]+/gi, "-")}`,
                      ariaLabel: `${OVERFLOW_MENU_LABEL} for ${row.name}`,
                      open: rowMenu?.folder === row.folder,
                      activeIndex:
                        rowMenu?.folder === row.folder ? rowMenu.index : -1,
                      actions: projectActions(row),
                      onOpen: (index) => setRowMenu({ folder: row.folder, index }),
                      onClose: () => setRowMenu(null),
                      onActiveIndex: (index) =>
                        setRowMenu({ folder: row.folder, index }),
                      className: "mc-project-overflow",
                    })}
                  </>
                )}
              </div>

              {deleteConfirmation(row.folder)}

              {isExpanded && renderExpandedContent(row)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
