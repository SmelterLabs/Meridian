import type { StarterDocsSetting, StarterDocsUpdate } from "../../../../shared/contracts/starter-docs";
import { browserEndpoints, requestBridge } from "./http";

export type { StarterDocsSetting };

function url(): string {
  return `${browserEndpoints().httpBase}/projects/starter-docs`;
}

function parse(body: unknown): StarterDocsSetting {
  const row = body as Partial<StarterDocsSetting> | null;
  return {
    // Anything the Bridge did not say reads as "leave an existing folder alone".
    existingFolders: row?.existingFolders === true,
    files: Array.isArray(row?.files) ? row.files.filter((name): name is string => typeof name === "string" && !!name) : [],
    custom: row?.custom === true,
  };
}

/** Which files an add would write, and whether the choice starts ticked for an existing folder. */
export async function getStarterDocs(signal?: AbortSignal): Promise<StarterDocsSetting> {
  const res = await requestBridge(url(), { method: "GET", ...(signal ? { signal } : {}) });
  return parse(await res.json());
}

/** Remember the answer just given for an existing folder as the starting answer for the next one. */
export async function saveStarterDocs(existingFolders: boolean): Promise<StarterDocsSetting> {
  const update: StarterDocsUpdate = { existingFolders };
  const res = await requestBridge(url(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  return parse(await res.json());
}

/** "AGENTS.md and .gitignore": the files, as a phrase. */
export function starterFileList(files: readonly string[]): string {
  if (files.length === 0) return "the starter documents";
  if (files.length === 1) return files[0]!;
  return `${files.slice(0, -1).join(", ")} and ${files.at(-1)}`;
}
