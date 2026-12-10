import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { reloadProjectsBridge } from "./bridgeClient";
import { getTransport } from "../transport";
import {
  formatDiskBytes,
  notifyTaskDiskChanged,
  sweepTasks,
  type TaskDiskProjectEntry,
} from "../transport/diagnostics";
import { describeSweep, useTaskDisk } from "../diagnostics/TaskDiskPanel";
import { HOME_BASE_FOLDER } from "../mc/homeBase";
import { isProtectedProject, normPath, orderProjects, type Project } from "../mc/projectModel";
import { supportsWorkerSeats, workersFromProject, type SeatReviewerRole, type WorkerSeatLite } from "../mc/builderFolders";
import type { McSession } from "../mc/railLabel";
import { getCachedSeatRoster, subscribeSeatRoster } from "../mc/seatPresentation";
import { useProjectActions } from "../mc/projectActions";
import { WorkerEligibility } from "../mc/WorkerEligibility";
import { WorkerRosterDialog } from "../mc/WorkerRosterDialog";

type SeatOrder = { id: string; standby: boolean; reviewer?: SeatReviewerRole | null }[];
type Props = {
  projects: Project[];
  activeFolder: string;
  sessionsByWorkspace: ReadonlyMap<string, McSession[]>;
  loadError?: string | null;
  actionError?: string | null;
  onRefreshProjects: () => unknown;
  onCloseProject: (folder: string) => void;
  onDeleteProject: (folder: string) => void;
  onSaveEligibility: (folder: string, seats: SeatOrder) => Promise<void>;
  onOpenWorker: (worker: WorkerSeatLite) => void;
  onWorkerRemoved: (worker: WorkerSeatLite) => void;
  onSeatAccountChange: (worker: WorkerSeatLite, accountId: string) => void;
};

function ProjectPin({ project, onToggle }: { project: Project; onToggle: () => void }) {
  const label = `${project.pinned ? "Unpin" : "Pin"} ${project.name}`;
  return (
    <button type="button" className="settings-project-pin" aria-label={label} title={label}
      aria-pressed={!!project.pinned} onDragStart={(event) => event.preventDefault()} onClick={onToggle}>
      <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"
        fill={project.pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
        <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z" />
      </svg>
    </button>
  );
}

export function ProjectsSettings({
  projects, activeFolder, sessionsByWorkspace, loadError, actionError, onRefreshProjects, onCloseProject,
  onDeleteProject, onSaveEligibility, onOpenWorker, onWorkerRemoved, onSeatAccountChange,
}: Props) {
  const [selectedFolder, setSelectedFolder] = useState(activeFolder);
  const [addMode, setAddMode] = useState<"menu" | "create" | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [rosterFolder, setRosterFolder] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const { data: taskDisk, reload: reloadTaskDisk, applyDisk: applyTaskDisk } = useTaskDisk();
  const [sweepingDisk, setSweepingDisk] = useState(false);
  const [diskSweepStatus, setDiskSweepStatus] = useState<{ projectKey: string; tone: "ok" | "error"; text: string } | null>(null);
  const dragSource = useRef<string | null>(null);
  const roster = useSyncExternalStore(subscribeSeatRoster, getCachedSeatRoster, getCachedSeatRoster);

  const diskEntryFor = (project: Project): TaskDiskProjectEntry | undefined => {
    if (!taskDisk || !project.key) return undefined;
    const key = project.key.toLowerCase();
    return taskDisk.projects.find((entry) => entry.projectKey.toLowerCase() === key);
  };

  const handleSweepDisk = async (projectKey: string) => {
    if (sweepingDisk) return;
    setSweepingDisk(true);
    setDiskSweepStatus(null);
    try {
      const result = await sweepTasks({ project: projectKey });
      if (result.disk) {
        applyTaskDisk(result.disk);
        notifyTaskDiskChanged(result.disk);
      } else {
        notifyTaskDiskChanged();
        await reloadTaskDisk(true);
      }
      setDiskSweepStatus({
        projectKey,
        tone: result.errors.length > 0 ? "error" : "ok",
        text: describeSweep(result, result.disk ?? taskDisk, { projectKey }),
      });
    } catch (failure) {
      setDiskSweepStatus({
        projectKey,
        tone: "error",
        text: failure instanceof Error ? failure.message : "Task sweep failed.",
      });
    } finally {
      setSweepingDisk(false);
    }
  };
  const actions = useProjectActions(projects, !!loadError, onRefreshProjects, setSelectedFolder, onDeleteProject);
  const ordered = orderProjects(actions.visibleProjects).filter((project) =>
    normPath(project.folder) !== normPath(HOME_BASE_FOLDER),
  );
  const selected = ordered.find((project) => normPath(project.folder) === normPath(selectedFolder))
    ?? ordered.find((project) => normPath(project.folder) === normPath(activeFolder))
    ?? ordered[0];
  const isActive = !!selected && normPath(selected.folder) === normPath(activeFolder);
  const rosterProject = ordered.find((project) => rosterFolder === normPath(project.folder));
  useEffect(() => {
    if (!rosterProject && rosterFolder) setRosterFolder(null);
  }, [rosterProject, rosterFolder]);

  function pick(folder: string) {
    actions.setPendingDelete(null);
    setSelectedFolder(folder);
  }

  if (loadError) {
    return (
      <p className="settings-project-load-error" role="alert">
        The project list could not be read. <span>{loadError}</span>
      </p>
    );
  }

  return (
    <div className="settings-projects">
      <div className="settings-project-index">
        <div className="settings-project-index-head">
          <label className="settings-project-mobile" htmlFor="settings-project-picker">Project</label>
          <button type="button" className="settings-project-button" aria-expanded={addMode !== null}
            onClick={() => setAddMode(addMode === null ? "menu" : null)}>Add project</button>
        </div>
        {addMode === "menu" && (
          <div className="settings-project-actions">
            <button type="button" className="settings-project-button" onClick={() => setAddMode("create")}>Create new</button>
            <button type="button" className="settings-project-button" onClick={() => {
              setAddMode(null);
              void actions.openExisting();
            }}>Open existing</button>
          </div>
        )}
        {addMode === "create" && (
          <form className="settings-project-create" onSubmit={async (event) => {
            event.preventDefault();
            if (creating || !newName.trim()) return;
            setCreating(true);
            try {
              if (await actions.createProject(newName)) {
                setNewName("");
                setAddMode(null);
              }
            } finally {
              setCreating(false);
            }
          }}>
            <input aria-label="Project name" placeholder="Project name" value={newName}
              onChange={(event) => setNewName(event.target.value)} />
            <button type="submit" className="settings-project-button" disabled={creating || !newName.trim()}>Create</button>
            <button type="button" className="settings-project-button" onClick={() => setAddMode(null)}>Cancel</button>
          </form>
        )}
        <div className="settings-project-list" role="group" aria-label="Project list">
          {ordered.map((project) => {
            const count = workersFromProject(project).length;
            return (
              <div key={project.folder} className="settings-project-row"
                data-selected={project === selected} data-drop={dragOver === project.folder}
                draggable
                onDragStart={(event) => {
                  dragSource.current = project.folder;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", project.folder);
                }}
                onDragOver={(event) => {
                  if (!dragSource.current || dragSource.current === project.folder) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDragOver(project.folder);
                }}
                onDragEnd={() => { dragSource.current = null; setDragOver(null); }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragSource.current) actions.moveProject(dragSource.current, project.folder);
                  dragSource.current = null;
                  setDragOver(null);
                }}>
                <span className="settings-project-pin-slot">
                  {!isProtectedProject(project) && <ProjectPin project={project} onToggle={() => actions.togglePin(project.folder)} />}
                </span>
                <button type="button" className="settings-project-pick" aria-current={project === selected ? "true" : undefined}
                  onClick={() => pick(project.folder)}>
                  <strong>{project.name}</strong>
                  <small>
                    {count ? `${count} ${count === 1 ? "worker" : "workers"}` : "No workers yet"}
                    {(() => {
                      const disk = diskEntryFor(project);
                      return disk ? ` · ~${formatDiskBytes(disk.bytes)}` : "";
                    })()}
                  </small>
                </button>
              </div>
            );
          })}
        </div>
        {selected && (
          <select id="settings-project-picker" className="settings-project-mobile settings-project-select" value={selected.folder}
            onChange={(event) => pick(event.currentTarget.value)}>
            {ordered.map((project) => <option key={project.folder} value={project.folder}>{project.name}</option>)}
          </select>
        )}
      </div>
      <div className="settings-project-page">
        {(actions.error || actionError) && <p role="alert" className="settings-project-error">{actions.error || actionError}</p>}
        {selected ? (
          <>
            <header>
              <div className="settings-project-page-top">
                <h3>{selected.name}</h3>
                {!isProtectedProject(selected) && (
                  <div className="settings-project-mobile"><ProjectPin project={selected} onToggle={() => actions.togglePin(selected.folder)} /></div>
                )}
              </div>
              <p className="settings-project-path">{selected.folder}</p>
              {(() => {
                const disk = diskEntryFor(selected);
                if (!disk) return null;
                const status = diskSweepStatus?.projectKey === disk.projectKey ? diskSweepStatus : null;
                return (
                  <div data-testid="settings-project-disk">
                    <div className="settings-project-worker-head">
                      <span className="settings-note">
                        Task copies: {disk.copyCount} (~{formatDiskBytes(disk.bytes)} apparent)
                      </span>
                      <button
                        type="button"
                        className="settings-project-button"
                        disabled={sweepingDisk}
                        onClick={() => void handleSweepDisk(disk.projectKey)}
                      >
                        {sweepingDisk ? "Sweeping…" : "Sweep project"}
                      </button>
                    </div>
                    {status ? (
                      <p
                        className={status.tone === "error" ? "settings-project-error" : "settings-note"}
                        role={status.tone === "error" ? "alert" : "status"}
                        data-testid="settings-project-disk-status"
                      >
                        {status.text}
                      </p>
                    ) : null}
                  </div>
                );
              })()}
            </header>
            {supportsWorkerSeats(selected) && (
              <section className="settings-project-workers" aria-label="Workers">
                <div className="settings-project-worker-head">
                  <h4>Workers</h4>
                  <button type="button" className="settings-project-button" onClick={() => setRosterFolder(normPath(selected.folder))}>Add or remove workers</button>
                </div>
                <WorkerEligibility
                  project={selected}
                  rows={sessionsByWorkspace.get(normPath(selected.folder)) ?? []}
                  profiles={roster.profiles}
                  accounts={roster.accounts ?? []}
                  onSeatEligibilityChange={(seats) => onSaveEligibility(selected.folder, seats)}
                  {...(isActive ? { onOpenWorker } : {})}
                />
              </section>
            )}
            <footer className="settings-project-footer">
              <div className="settings-project-actions">
                <button type="button" className="settings-project-button" onClick={() => onCloseProject(selected.folder)}>Close project</button>
                {!isProtectedProject(selected) && (
                  <button type="button" className="settings-project-button settings-project-danger"
                    onClick={() => actions.setPendingDelete(selected.folder)}>Delete project…</button>
                )}
              </div>
              <p className="settings-note">{isProtectedProject(selected) ? "Closing keeps the files." : "Closing keeps the files. Deleting erases them."}</p>
              {actions.deleteConfirmation(selected.folder)}
            </footer>
          </>
        ) : <p className="settings-note">No projects yet.</p>}
      </div>
      {rosterProject && createPortal(
        <WorkerRosterDialog
          project={rosterProject}
          onClose={() => setRosterFolder(null)}
          accounts={roster.accounts ?? []}
          services={{
            call: (command, args) => getTransport().call(command, args),
            reloadBridge: reloadProjectsBridge,
            refreshProjects: onRefreshProjects,
            ...(rosterFolder === normPath(activeFolder) ? { openWorker: onOpenWorker } : {}),
            workerRemoved: onWorkerRemoved,
            accountChanged: onSeatAccountChange,
          }}
        />, document.body,
      )}
    </div>
  );
}
