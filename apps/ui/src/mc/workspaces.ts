import { normPath } from "./projectModel";

/**
 * Which project screens are mounted and which one is showing. With no project open,
 * `activeFolder` is `NO_WORKSPACE` and `openFolders` is empty: there is no built-in workspace
 * to fall back to, and the terminals screen shows its empty state.
 */
export interface WorkspaceState {
  activeFolder: string;
  openFolders: string[];
}

export const NO_WORKSPACE = "";
export const EMPTY_WORKSPACES: WorkspaceState = { activeFolder: NO_WORKSPACE, openFolders: [] };

export function hasWorkspace(s: WorkspaceState): boolean {
  return s.activeFolder !== NO_WORKSPACE;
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
  const openFolders = s.openFolders.filter((f) => normPath(f) !== normTarget);
  let activeFolder = s.activeFolder;
  // The selected workspace has to be one that is actually mounted: closing the one on screen
  // shows the project opened most recently before it, and closing the last one shows none.
  if (!openFolders.some((f) => normPath(f) === normPath(activeFolder))) {
    activeFolder = openFolders.at(-1) ?? NO_WORKSPACE;
  }
  return {
    ...s,
    activeFolder,
    openFolders,
  };
}

export function isActive(s: WorkspaceState, folder: string): boolean {
  return hasWorkspace(s) && normPath(s.activeFolder) === normPath(folder);
}
