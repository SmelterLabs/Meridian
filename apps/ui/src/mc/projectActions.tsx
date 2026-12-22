import { useEffect, useState, useSyncExternalStore } from "react";
import type { DropPlacement } from "../components/reorder";
import { getTransport } from "../transport";
import { childFolder, getProjectsFolder } from "../transport/projectsFolder";
import { runBrowserBrowse, type FolderPick } from "./folderBrowse";
import { isListedProject, isProtectedProject, normPath, orderProjects, type Project } from "./projectModel";
import { notifyProjectsChanged } from "./workspaceStorage";

const transport = getTransport();
const NO_PROJECTS: Project[] = [];

export type { DropPlacement };

/**
 * Reorder one pinned project above (`"before"`) or below (`"after"`) another pinned project.
 * Unpinned projects remain strictly after all pinned projects in their existing relative order.
 * Returns `null` when either project is not pinned, they are the same project, or the drop
 * produces no change in order.
 */
export function reorderPinnedProjects<T extends { key: string; pinned?: boolean; order?: number }>(
  projects: readonly T[],
  sourceKey: string,
  targetKey: string,
  placement: DropPlacement,
): T[] | null {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return null;
  const pinned = projects.filter((project) => Boolean(project.pinned));
  const unpinned = projects.filter((project) => !project.pinned);
  const from = pinned.findIndex((project) => project.key === sourceKey);
  if (from < 0 || !pinned.some((project) => project.key === targetKey)) return null;

  const nextPinned = [...pinned];
  const [moved] = nextPinned.splice(from, 1);
  const targetIdx = nextPinned.findIndex((project) => project.key === targetKey);
  if (targetIdx < 0) return null;
  const insertAt = placement === "after" ? targetIdx + 1 : targetIdx;
  nextPinned.splice(insertAt, 0, moved!);

  if (nextPinned.every((project, index) => project.key === pinned[index]?.key)) return null;
  return [...nextPinned, ...unpinned].map((project, index) => ({ ...project, order: index }));
}

/**
 * Persist the canonical project order through the Bridge registry route and notify all
 * Meridian surfaces (task sidebar, Settings → Projects, and the Terminals rail) to sync.
 */
export async function persistProjectOrder(folders: readonly string[]): Promise<void> {
  await getTransport().call("projects_set_order", { order: [...folders] });
  notifyProjectsChanged();
}

type ProjectEdit =
  | { kind: "order"; folders: string[]; saved?: true }
  | { kind: "pin"; folder: string; pinned: boolean; saved?: true };

function createProjectEdits() {
  let edits: readonly ProjectEdit[] = [];
  let registry: Map<string, Project> | undefined;
  const listeners = new Set<() => void>();
  function publish(next: readonly ProjectEdit[]) {
    edits = next;
    for (const listener of listeners) listener();
  }

  function outstanding(changes: readonly ProjectEdit[], registered: ReadonlyMap<string, Project>) {
    return changes.filter((edit) => {
      if (edit.kind === "pin") {
        const project = registered.get(normPath(edit.folder));
        return project && (!edit.saved || !!project.pinned !== edit.pinned);
      }
      if (!edit.saved) return true;
      const ranks = edit.folders.flatMap((folder) => {
        const project = registered.get(normPath(folder));
        return project ? [project.order ?? Infinity] : [];
      });
      return ranks.some((rank, index) => index > 0 && rank <= ranks[index - 1]!);
    });
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => edits,
    queue: Promise.resolve(),
    add(edit: ProjectEdit) {
      publish([...edits.filter((other) =>
        edit.kind === "order" ? other.kind !== "order" :
          other.kind !== "pin" || normPath(other.folder) !== normPath(edit.folder),
      ), edit]);
    },
    settle(edit: ProjectEdit, saved: boolean) {
      if (!edits.includes(edit)) return;
      if (!saved) {
        publish(edits.filter((other) => other !== edit));
        return;
      }
      // A refresh may have confirmed this write before its response arrived.
      const settled = edits.map((other) => other === edit ? { ...edit, saved: true as const } : other);
      publish(registry ? outstanding(settled, registry) : settled);
    },
    reconcile(projects: Project[]) {
      registry = new Map(projects.map((project) => [normPath(project.folder), project]));
      const next = outstanding(edits, registry);
      if (next.length !== edits.length) publish(next);
    },
  };
}

// The stable refresh callback scopes both pending edits and writes to one cockpit.
const projectEdits = new WeakMap<() => unknown, ReturnType<typeof createProjectEdits>>();

function errorMessage(err: unknown, fallback: string): string {
  if (typeof err === "string") return err.trim() || fallback;
  const message = (err as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && message.trim() ? message : fallback;
}

function applyOrder(projects: Project[], order: string[]): Project[] {
  const orderByFolder = new Map(order.map((folder, index) => [normPath(folder), index]));
  return projects.map((project) => {
    const nextOrder = orderByFolder.get(normPath(project.folder));
    return nextOrder === undefined ? project : { ...project, order: nextOrder };
  });
}

function applyPin(projects: Project[], folder: string, pinned: boolean): Project[] {
  const target = normPath(folder);
  return projects.map((project) =>
    normPath(project.folder) === target ? { ...project, pinned } : project,
  );
}

export function useProjectActions(
  projects: Project[],
  loadFailed: boolean,
  onRefreshProjects: () => unknown,
  onProjectAdded: (folder: string) => void,
  onDeleteProject: (folder: string) => void,
) {
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const store = projectEdits.get(onRefreshProjects) ?? createProjectEdits();
  projectEdits.set(onRefreshProjects, store);
  const edits = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  // Filter before applying edits so the rail, Settings and reorder writes use the same rows.
  const listed = loadFailed ? NO_PROJECTS : projects.filter(isListedProject);
  const projectList = (pending: readonly ProjectEdit[]) =>
    pending.reduce((current, edit) => edit.kind === "order"
      ? applyOrder(current, edit.folders)
      : applyPin(current, edit.folder, edit.pinned), listed);
  const visibleProjects = projectList(edits);

  useEffect(() => {
    if (!loadFailed) store.reconcile(projects);
  }, [loadFailed, projects, store]);

  function commit(edit: ProjectEdit, failureLabel: string) {
    store.add(edit);
    store.queue = store.queue.then(async () => {
      try {
        if (edit.kind === "order") await transport.call("projects_set_order", { order: edit.folders });
        else await transport.call("projects_set_pinned", { folder: edit.folder, pinned: edit.pinned });
        store.settle(edit, true);
        // A saved change ends any earlier failure message; nothing else on these surfaces dismisses it.
        setError(null);
        notifyProjectsChanged();
        try {
          onRefreshProjects();
        } catch (refreshError) {
          console.error("Project change was saved, but refreshing projects failed", refreshError);
          setError(
            `Project change saved, but refresh failed: ${errorMessage(refreshError, "unknown error")}`,
          );
        }
      } catch (persistError) {
        store.settle(edit, false);
        console.error(failureLabel, persistError);
        setError(`${failureLabel}: ${errorMessage(persistError, "unknown error")}`);
      }
    });
  }

  function moveProject(source: string, target: string) {
    if (normPath(source) === normPath(target)) return;
    const order = orderProjects(projectList(store.snapshot())).map(({ folder }) => folder);
    const from = order.findIndex((folder) => normPath(folder) === normPath(source));
    const to = order.findIndex((folder) => normPath(folder) === normPath(target));
    if (from < 0 || to < 0) return;
    order.splice(to, 0, ...order.splice(from, 1));
    commit({ kind: "order", folders: order }, "Failed to save project order");
  }

  function togglePin(folder: string) {
    const project = projectList(store.snapshot()).find((row) => normPath(row.folder) === normPath(folder));
    if (!project || isProtectedProject(project)) return;
    const pinned = !project.pinned;
    commit({ kind: "pin", folder: project.folder, pinned }, `Failed to ${pinned ? "pin" : "unpin"} ${project.name}`);
  }

  async function scaffold(folder: string, name: string, createFolder: boolean) {
    try {
      await transport.call("project_scaffold", { name, folder, createFolder });
      onRefreshProjects();
      onProjectAdded(folder);
      notifyProjectsChanged({ selectFolder: folder });
      return true;
    } catch (err) {
      setError(errorMessage(err, createFolder ? "Could not create the project." : "Could not open that folder as a project."));
      return false;
    }
  }

  async function createProject(draft: string) {
    const name = draft.trim();
    if (!name) return false;
    setError(null);
    let parent: string;
    try {
      parent = (await getProjectsFolder()).folder;
    } catch (err) {
      setError(errorMessage(err, "Could not find out where new projects go."));
      return false;
    }
    return scaffold(childFolder(parent, name), name, true);
  }

  async function openExisting() {
    setError(null);
    await runBrowserBrowse({
      pick: () => transport.call<FolderPick>("pick_folder"),
      onFolder: async (folder) => {
        const name = folder.split(/[\\/]/).filter(Boolean).at(-1) || "Unnamed Project";
        await scaffold(folder, name, false);
      },
      onError: setError,
    });
  }

  async function removeProject(project: Project, closeProject: (folder: string) => Promise<boolean>) {
    if (isProtectedProject(project)) return;
    setPendingDelete(null);
    setError(null);
    try {
      if (!await closeProject(project.folder)) return;
      await transport.call("projects_delete", { folder: project.folder, deleteFiles: false });
      notifyProjectsChanged();
    } catch (err) {
      setError(errorMessage(err, `Could not remove ${project.name} from Meridian.`));
    }
  }

  const deleteProject = visibleProjects.find((row) => row.folder === pendingDelete && !isProtectedProject(row));
  function deleteConfirmation(folder: string) {
    if (deleteProject?.folder !== folder) return null;
    return <ProjectDeleteConfirmation
      name={deleteProject.name}
      folder={folder}
      onCancel={() => setPendingDelete(null)}
      onConfirm={() => {
        setPendingDelete(null);
        onDeleteProject(folder);
      }}
    />;
  }

  return { visibleProjects, error, setError, moveProject, togglePin, createProject, openExisting, removeProject, setPendingDelete, deleteConfirmation };
}

function ProjectDeleteConfirmation({ name, folder, onCancel, onConfirm }: {
  name: string; folder: string; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <div
      className="mc-project-delete-confirm"
      role="alertdialog"
      aria-label={`Delete ${name}`}
      data-testid="delete-project-confirm"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="mc-project-delete-warning">
        Permanently delete <strong>{name}</strong>?
      </div>
      <div className="mc-project-delete-detail">
        Meridian will close this project's terminals and permanently delete the entire repository folder
        and all its linked Git worktrees from disk. This cannot be undone.
      </div>
      <div className="mc-project-delete-path">{folder}</div>
      <div className="mc-project-delete-actions">
        <button
          className="mc-project-delete-cancel"
          onClick={(e) => {
            e.stopPropagation();
            onCancel();
          }}
        >
          Cancel
        </button>
        <button
          className="mc-project-delete-go"
          onClick={(e) => {
            e.stopPropagation();
            onConfirm();
          }}
        >
          Delete permanently
        </button>
      </div>
    </div>
  );
}
