import type { TaskPreviewStatus } from "../../../../shared/contracts/preview";
import { browserEndpoints, requestBridge } from "./http";

const STATES: ReadonlySet<string> = new Set(["stopped", "starting", "ready", "failed"]);

function previewUrl(path: string): string {
  return `${browserEndpoints().httpBase}/project-chat/preview/${path}`;
}

async function readStatus(response: Response): Promise<TaskPreviewStatus> {
  const body: unknown = await response.json();
  if (body === null || typeof body !== "object" || !STATES.has((body as { state?: unknown }).state as string)) {
    throw new Error("Invalid preview response");
  }
  return body as TaskPreviewStatus;
}

async function postPreview(path: "start" | "stop", project: string, session: string): Promise<TaskPreviewStatus> {
  return readStatus(await requestBridge(previewUrl(path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, session }),
  }));
}

/** What the task's live preview is doing right now. */
export async function fetchTaskPreview(project: string, session: string, signal?: AbortSignal): Promise<TaskPreviewStatus> {
  const params = new URLSearchParams({ project, session });
  return readStatus(await requestBridge(`${previewUrl("status")}?${params}`, signal ? { signal } : {}));
}

/** Starts the task's copy as a web app on a free local port. */
export function startTaskPreview(project: string, session: string): Promise<TaskPreviewStatus> {
  return postPreview("start", project, session);
}

/** Stops the task's preview and everything it started. */
export function stopTaskPreview(project: string, session: string): Promise<TaskPreviewStatus> {
  return postPreview("stop", project, session);
}
