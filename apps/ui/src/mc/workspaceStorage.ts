/** The folder of the project the cockpit has selected, as the cockpit stores it. Shared by the cockpit
 * (which writes it) and panels such as Insights (which open on that project). */
export const ACTIVE_WORKSPACE_KEY = "meridian.activeWorkspace";
/** Fired on `window` after the cockpit stores a new selection, for panels that stay open beside it. */
export const ACTIVE_WORKSPACE_EVENT = "meridian:active-workspace";
/** Fired on `window` whenever projects are created, opened, removed, or reordered so every view reloads `/projects`. */
export const PROJECTS_CHANGED_EVENT = "meridian:projects-changed";

export interface ProjectsChangedDetail {
  selectFolder?: string;
}

export function notifyProjectsChanged(detail?: ProjectsChangedDetail): void {
  if (typeof window === "undefined") return;
  const payload = detail ?? {};
  const event = typeof CustomEvent === "function"
    ? new CustomEvent<ProjectsChangedDetail>(PROJECTS_CHANGED_EVENT, { detail: payload })
    : Object.assign(new Event(PROJECTS_CHANGED_EVENT), { detail: payload });
  window.dispatchEvent(event);
}

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Storage can be blocked or full, and a throw here must never take a surface down. */
export function storageOrNull(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredActiveWorkspace(storage?: StorageLike): string | null {
  try {
    return storageOrNull(storage)?.getItem(ACTIVE_WORKSPACE_KEY) ?? null;
  } catch {
    return null;
  }
}
