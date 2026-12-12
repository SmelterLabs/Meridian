import type {
  ReviewSettings,
  TaskReviewBrowserMode,
  TaskReviewCancelRequest,
  TaskReviewLaneRequest,
  TaskReviewLaneResponse,
  TaskReviewPostPrRequest,
  TaskReviewPostPrResponse,
  TaskReviewReplyRequest,
  TaskReviewReplyResponse,
  TaskReviewSendBackRequest,
  TaskReviewSendBackResponse,
  TaskReviewSnapshot,
  TaskReviewStartRequest,
  TaskReviewStartResponse,
} from "../../../../shared/contracts/review";
import { browserEndpoints, requestBridge } from "./http";

export const DEFAULT_UI_VERIFY_MODE: TaskReviewBrowserMode = "visible";

export function resolveUiVerifyMode(mode?: TaskReviewBrowserMode): TaskReviewBrowserMode {
  return mode === "headless" ? "headless" : DEFAULT_UI_VERIFY_MODE;
}

export interface ReviewClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly signal?: AbortSignal;
}

function reviewUrl(path: string): string {
  return `${browserEndpoints().httpBase}${path}`;
}

function bridgeOpts(options: ReviewClientOptions) {
  return {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.token !== undefined ? { token: options.token } : {}),
  };
}

export async function getReviewSettings(options: ReviewClientOptions = {}): Promise<ReviewSettings> {
  const res = await requestBridge(
    reviewUrl("/review/settings"),
    { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
    bridgeOpts(options),
  );
  return (await res.json()) as ReviewSettings;
}

export async function putReviewSettings(
  settings: ReviewSettings,
  options: ReviewClientOptions = {},
): Promise<ReviewSettings> {
  const res = await requestBridge(
    reviewUrl("/review/settings"),
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(settings),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as ReviewSettings;
}

export async function getTaskReview(
  project: string,
  session: string,
  options: ReviewClientOptions = {},
): Promise<TaskReviewSnapshot> {
  const query = `?project=${encodeURIComponent(project)}&session=${encodeURIComponent(session)}`;
  const res = await requestBridge(
    reviewUrl(`/project-chat/review${query}`),
    { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewSnapshot;
}

export function taskReviewStreamUrl(project: string, session: string): string {
  const query = `?project=${encodeURIComponent(project)}&session=${encodeURIComponent(session)}`;
  return reviewUrl(`/project-chat/review/stream${query}`);
}

export async function startTaskReview(
  input: TaskReviewStartRequest,
  options: ReviewClientOptions = {},
): Promise<TaskReviewStartResponse> {
  const res = await requestBridge(
    reviewUrl("/project-chat/review/start"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewStartResponse;
}

export async function cancelTaskReview(
  input: TaskReviewCancelRequest,
  options: ReviewClientOptions = {},
): Promise<{ ok: true }> {
  const res = await requestBridge(
    reviewUrl("/project-chat/review/cancel"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as { ok: true };
}

export async function replyTaskReview(
  input: TaskReviewReplyRequest,
  options: ReviewClientOptions = {},
): Promise<TaskReviewReplyResponse> {
  const res = await requestBridge(
    reviewUrl("/project-chat/review/reply"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewReplyResponse;
}

export async function postTaskReviewToPr(
  input: TaskReviewPostPrRequest,
  options: ReviewClientOptions = {},
): Promise<TaskReviewPostPrResponse> {
  const res = await requestBridge(
    reviewUrl("/project-chat/review/post-pr"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewPostPrResponse;
}

export async function markTaskReviewSentBack(
  input: TaskReviewSendBackRequest,
  options: ReviewClientOptions = {},
): Promise<TaskReviewSendBackResponse> {
  const res = await requestBridge(
    reviewUrl("/project-chat/review/send-back"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewSendBackResponse;
}

export async function setTaskReviewLane(
  input: TaskReviewLaneRequest,
  options: ReviewClientOptions = {},
): Promise<TaskReviewLaneResponse> {
  const res = await requestBridge(
    reviewUrl("/project-chat/review/lane"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewLaneResponse;
}
