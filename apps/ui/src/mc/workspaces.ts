import { HOME_BASE_FOLDER } from "./homeBase";
import { normPath } from "./projectModel";

export interface WorkspaceState {
  activeFolder: string;
  openFolders: string[];
}

export const HOME_BASE = HOME_BASE_FOLDER;

/**
 * The seat's stable identity. A seat is its worktree folder, normalized; it is
 * never an index, a list position, or a tab order.
 */
export function seatIdForFolder(folder: string): string {
  return normPath(folder);
}

export function openWorkspace(s: WorkspaceState, folder: string): WorkspaceState {
  const normTarget = normPath(folder);
  const exists = s.openFolders.some((f) => normPath(f) === normTarget);
  const openFolders = exists ? s.openFolders : [...s.openFolders, folder];
  return {
    ...s,
    activeFolder: folder,
    openFolders,
  };
}

export function closeWorkspace(s: WorkspaceState, folder: string): WorkspaceState {
  const normTarget = normPath(folder);
  const normHB = normPath(HOME_BASE);
  if (normTarget === normHB) {
    return s;
  }
  let openFolders = s.openFolders.filter((f) => normPath(f) !== normTarget);
  let activeFolder = s.activeFolder;
  if (isActive(s, folder)) {
    activeFolder = HOME_BASE;
  }
  // The selected workspace has to be one that is actually mounted. Closing the
  // only open project used to point at Home Base while leaving it out of the list.
  if (!openFolders.some((f) => normPath(f) === normPath(activeFolder))) {
    activeFolder = HOME_BASE;
    openFolders = [...openFolders, HOME_BASE];
  }
  return {
    ...s,
    activeFolder,
    openFolders,
  };
}

export function isActive(s: WorkspaceState, folder: string): boolean {
  return normPath(s.activeFolder) === normPath(folder);
}
