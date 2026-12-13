import type { ProjectSettings, ProjectSettingsPatch } from "../../../../shared/contracts/project-settings";
import { browserEndpoints, requestBridge } from "./http";

function settingsUrl(project: string) {
  return `${browserEndpoints().httpBase}/projects/settings?project=${encodeURIComponent(project)}`;
}

export async function getProjectSettings(project: string, signal: AbortSignal): Promise<ProjectSettings> {
  const response = await requestBridge(settingsUrl(project), { method: "GET", signal });
  return response.json();
}

export async function patchProjectSettings(project: string, patch: ProjectSettingsPatch): Promise<ProjectSettings> {
  const response = await requestBridge(settingsUrl(project), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return response.json();
}
