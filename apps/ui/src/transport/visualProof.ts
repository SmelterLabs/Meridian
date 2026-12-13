import type { TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof";
import { browserEndpoints, requestBridge } from "./http";

function proofUrl(path = ""): string {
  return `${browserEndpoints().httpBase}/project-chat/visual-proof${path}`;
}

async function readStatus(response: Response): Promise<TaskVisualProofStatus> {
  const body: unknown = await response.json();
  if (body === null || typeof body !== "object" || typeof (body as { capture?: unknown }).capture !== "object") {
    throw new Error("Invalid visual proof response");
  }
  return body as TaskVisualProofStatus;
}

/** The task's kept screenshots. */
export async function fetchVisualProof(project: string, session: string, signal?: AbortSignal): Promise<TaskVisualProofStatus> {
  const params = new URLSearchParams({ project, session });
  return readStatus(await requestBridge(`${proofUrl()}?${params}`, signal ? { signal } : {}));
}

/**
 * One screenshot, as bytes. The Bridge wants the bearer token on every request, which an `<img src>`
 * cannot send, so the image is fetched here and shown from an object URL.
 */
export async function fetchVisualProofImage(project: string, session: string, name: string, signal?: AbortSignal): Promise<Blob> {
  const params = new URLSearchParams({ project, session, name });
  const response = await requestBridge(`${proofUrl("/image")}?${params}`, signal ? { signal } : {});
  return response.blob();
}
