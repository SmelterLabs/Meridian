import { useRef, useState } from "react";
import {
  formatDiskBytes,
  notifyTaskDiskChanged,
  sweepTasks,
  type TaskDiskProjectEntry,
} from "../transport/diagnostics";
import { describeSweep, useTaskDisk } from "../diagnostics/TaskDiskPanel";
import { isProtectedProject, normPath, orderProjects, type Project } from "../mc/projectModel";
import { useProjectActions } from "../mc/projectActions";
import { notifyProjectsChanged } from "../mc/workspaceStorage";
import { getTransport } from "../transport";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ProjectDefaults } from "./ProjectDefaults";
import { ProjectsFolderField } from "./ProjectsFolderField";
import { getSettingsState, type SettingsLeaveGuard } from "./settingsStore";

/** Matches the Bridge's limit on a saved preview command. */
const MAX_PREVIEW_COMMAND_LENGTH = 500;

type Props = {
  projects: Project[];
  activeFolder: string;
  loadError?: string | null;
  actionError?: string | null;
  onRefreshProjects: () => unknown;
  onCloseProject: (folder: string) => Promise<boolean>;
  onDeleteProject: (folder: string) => void;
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
  projects, activeFolder, loadError, actionError, onRefreshProjects, onCloseProject, onDeleteProject,
}: Props) {
  // A link can name the project it is about; it is read once, as the section opens.
  const [asked] = useState(() => getSettingsState().project);
  const [selectedFolder, setSelectedFolder] = useState(() => projects.find((project) => asked && project.key === asked)?.folder ?? activeFolder);
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const leaveGuard = useRef<SettingsLeaveGuard | null>(null);
  function afterEdits(proceed: () => void) {
    if (!leaveGuard.current || leaveGuard.current(proceed)) proceed();
  }
  const [addMode, setAddMode] = useState<"menu" | "create" | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const { data: taskDisk, reload: reloadTaskDisk, applyDisk: applyTaskDisk } = useTaskDisk();
  const [sweepingDisk, setSweepingDisk] = useState(false);
  const [diskSweepStatus, setDiskSweepStatus] = useState<{ projectKey: string; tone: "ok" | "error"; text: string } | null>(null);
  const dragSource = useRef<string | null>(null);
  const [previewDraft, setPreviewDraft] = useState<{ folder: string; value: string } | null>(null);
  const [previewSaving, setPreviewSaving] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<{ folder: string; tone: "ok" | "error"; text: string } | null>(null);

  const savePreviewCommand = async (project: Project, value: string) => {
    if (previewSaving) return;
    const command = value.trim();
    setPreviewSaving(true);
    setPreviewStatus(null);
    try {
      await getTransport().call("projects_set_preview_command", { folder: project.folder, previewCommand: command });
      setPreviewDraft(null);
      setPreviewStatus({
        folder: project.folder,
        tone: "ok",
        text: command ? "Saved. The next Preview on a task uses it." : "Cleared. Preview goes back to the project’s package.json.",
      });
      onRefreshProjects();
      notifyProjectsChanged();
    } catch (failure) {
      setPreviewStatus({
        folder: project.folder,
        tone: "error",
        text: failure instanceof Error && failure.message ? failure.message : "Couldn’t save the preview command.",
      });
    } finally {
      setPreviewSaving(false);
    }
  };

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
  const ordered = orderProjects(actions.visibleProjects);
  const selected = ordered.find((project) => normPath(project.folder) === normPath(selectedFolder))
    ?? ordered.find((project) => normPath(project.folder) === normPath(activeFolder))
    ?? ordered[0];

  function pick(folder: string) {
    if (folder === selected?.folder) return;
    afterEdits(() => {
      actions.setPendingDelete(null);
      setSelectedFolder(folder);
    });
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
              afterEdits(() => void actions.openExisting());
            }}>Open existing</button>
          </div>
        )}
        {addMode === "create" && (
          <form className="settings-project-create" onSubmit={(event) => {
            event.preventDefault();
            if (creating || !newName.trim()) return;
            afterEdits(async () => {
              setCreating(true);
              try {
                if (await actions.createProject(newName)) {
                  setNewName("");
                  setAddMode(null);
                }
              } finally {
                setCreating(false);
              }
            });
          }}>
            <input aria-label="Project name" placeholder="Project name" value={newName}
              onChange={(event) => setNewName(event.target.value)} />
            <button type="submit" className="settings-project-button" disabled={creating || !newName.trim()}>Create</button>
            <button type="button" className="settings-project-button" onClick={() => setAddMode(null)}>Cancel</button>
          </form>
        )}
        <div className="settings-project-list" role="group" aria-label="Project list">
          {ordered.map((project) => {
            const disk = diskEntryFor(project);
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
                  {disk ? <small>~{formatDiskBytes(disk.bytes)}</small> : null}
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
        <ProjectsFolderField />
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
                    <div className="settings-project-disk-head">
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
            {selected.key ? (
              <ProjectDefaults key={selected.key} projectKey={selected.key} leaveGuard={leaveGuard}
                initialSection={selected.key === asked ? "Automation" : undefined}
                hasStoredOverrides={selected.project_settings !== undefined || selected.preview_command !== undefined}
                onSaved={() => { onRefreshProjects(); notifyProjectsChanged(); }} />
            ) : (() => {
              const saved = selected.preview_command ?? "";
              const value = previewDraft?.folder === selected.folder ? previewDraft.value : saved;
              const status = previewStatus?.folder === selected.folder ? previewStatus : null;
              return (
                <form className="settings-project-preview" data-testid="settings-project-preview"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void savePreviewCommand(selected, value);
                  }}>
                  <label htmlFor="settings-project-preview-command">Preview command</label>
                  <div className="settings-project-preview-row">
                    <input id="settings-project-preview-command" type="text" spellCheck={false} autoComplete="off"
                      maxLength={MAX_PREVIEW_COMMAND_LENGTH} placeholder="Detected from package.json (dev, start or preview)"
                      value={value}
                      onChange={(event) => {
                        setPreviewStatus(null);
                        setPreviewDraft({ folder: selected.folder, value: event.currentTarget.value });
                      }} />
                    <button type="submit" className="settings-project-button"
                      disabled={previewSaving || value.trim() === saved.trim()}>
                      {previewSaving ? "Saving…" : "Save"}
                    </button>
                  </div>
                  <p className="settings-note">
                    What a task’s Preview button runs in that task’s copy to start the web app. Write {"{port}"} where
                    the free port Meridian picks should go (it is also set as PORT), for example{" "}
                    <code>pnpm dev --port {"{port}"}</code>. Leave it empty to use the project’s package.json.
                  </p>
                  {status ? (
                    <p className={status.tone === "error" ? "settings-project-error" : "settings-note"}
                      role={status.tone === "error" ? "alert" : "status"} data-testid="settings-project-preview-status">
                      {status.text}
                    </p>
                  ) : null}
                </form>
              );
            })()}
            {!isProtectedProject(selected) && (
              <footer className="settings-project-footer">
                <div className="settings-project-actions">
                  <button type="button" className="settings-project-button"
                    disabled={removing} onClick={() => afterEdits(() => {
                      actions.setPendingDelete(null);
                      setPendingRemoval(selected.folder);
                    })}>Remove from Meridian</button>
                  <button type="button" className="settings-project-button settings-project-danger" disabled={removing}
                    onClick={() => actions.setPendingDelete(selected.folder)}>Delete repo from disk…</button>
                </div>
                <p className="settings-note">Removing a project closes its terminals and keeps its files on disk.</p>
                {pendingRemoval === selected.folder && <ConfirmDialog
                  open
                  title={`Remove “${selected.name}” from Meridian?`}
                  detail="Meridian will close this project’s terminals and remove it from the project list. All files stay on disk."
                  path={selected.folder}
                  confirmLabel="Remove project"
                  tone="danger"
                  onCancel={() => setPendingRemoval(null)}
                  onConfirm={async () => {
                    setPendingRemoval(null);
                    setRemoving(true);
                    try {
                      await actions.removeProject(selected, onCloseProject);
                    } finally {
                      setRemoving(false);
                    }
                  }}
                />}
                {actions.deleteConfirmation(selected.folder)}
              </footer>
            )}
          </>
        ) : <p className="settings-note">No projects yet.</p>}
      </div>
    </div>
  );
}
