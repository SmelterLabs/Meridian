import type { ProjectsFolderSetting, ProjectsFolderUpdate } from "../../../../shared/contracts/projects-folder";
import { browserEndpoints, requestBridge } from "./http";

export type { ProjectsFolderSetting };

function url(): string {
  return `${browserEndpoints().httpBase}/projects/folder`;
}

function parse(body: unknown): ProjectsFolderSetting {
  const row = body as Partial<ProjectsFolderSetting> | null;
  if (!row || typeof row.folder !== "string" || !row.folder) throw new Error("The Bridge did not say where new projects go.");
  return {
    folder: row.folder,
    defaultFolder: typeof row.defaultFolder === "string" ? row.defaultFolder : null,
    saved: row.saved === true,
  };
}

/** Where the Bridge creates new projects. The Bridge decides; the page only shows it and builds paths from it. */
export async function getProjectsFolder(signal?: AbortSignal): Promise<ProjectsFolderSetting> {
  const res = await requestBridge(url(), { method: "GET", ...(signal ? { signal } : {}) });
  return parse(await res.json());
}

/** Save a folder, or null to go back to the default. Rejects with the Bridge's own sentence. */
export async function saveProjectsFolder(folder: string | null): Promise<ProjectsFolderSetting> {
  const update: ProjectsFolderUpdate = { folder };
  const res = await requestBridge(url(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  return parse(await res.json());
}

/** `name` as a folder directly inside `parent`, with the separator the parent already uses. */
export function childFolder(parent: string, name: string): string {
  const separator = parent.includes("\\") || !parent.includes("/") ? "\\" : "/";
  return `${parent.replace(/[\\/]+$/, "")}${separator}${name}`;
}
