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
  TaskReviewTranscriptResponse,
} from "../../../../shared/contracts/review";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { browserEndpoints, requestBridge } from "./http";
import { HttpTransportError } from "./types";

export const DEFAULT_UI_VERIFY_MODE: TaskReviewBrowserMode = "visible";

export function resolveUiVerifyMode(mode?: TaskReviewBrowserMode): TaskReviewBrowserMode {
  return mode === "headless" ? "headless" : DEFAULT_UI_VERIFY_MODE;
}

export interface ReviewClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly signal?: AbortSignal;
}

/** Asks for review state in its short form (`TaskReviewSnapshot`). */
const LAZY_TRANSCRIPT = "&transcript=lazy";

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

/**
 * A task's review state. By default in the short form, without the reviewers' own transcripts, which are most
 * of the bytes and are read one at a time when opened (`getTaskReviewTranscript`). `whole` asks for every
 * message of every run. A Bridge from before the short form ignores the parameter and answers whole.
 */
export async function getTaskReview(
  project: string,
  session: string,
  options: ReviewClientOptions & { readonly whole?: boolean } = {},
): Promise<TaskReviewSnapshot> {
  const query = `?project=${encodeURIComponent(project)}&session=${encodeURIComponent(session)}${options.whole ? "" : LAZY_TRANSCRIPT}`;
  const res = await requestBridge(
    reviewUrl(`/project-chat/review${query}`),
    { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
    bridgeOpts(options),
  );
  return (await res.json()) as TaskReviewSnapshot;
}

export function taskReviewStreamUrl(project: string, session: string): string {
  const query = `?project=${encodeURIComponent(project)}&session=${encodeURIComponent(session)}${LAZY_TRANSCRIPT}`;
  return reviewUrl(`/project-chat/review/stream${query}`);
}

/** How long to wait before asking for a transcript again after its connection was lost: two more tries. */
const TRANSCRIPT_RETRY_MS: readonly number[] = [400, 1200];

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Every message of one review run, from the transcript route. A read whose connection is lost is asked
 * again, twice at most: it is the small read, and on a poor link the next try is the cheapest way through.
 * Only then, or at once when the Bridge answers that it cannot (one that does not have the route), the whole
 * review state is read instead, as it was before the short form, and the run's messages are taken from it.
 */
export async function getTaskReviewTranscript(
  project: string,
  session: string,
  reviewId: string,
  options: ReviewClientOptions & { readonly retryDelaysMs?: readonly number[] } = {},
): Promise<ProjectChatMessage[]> {
  const query = `?project=${encodeURIComponent(project)}&session=${encodeURIComponent(session)}&review=${encodeURIComponent(reviewId)}`;
  const delays = options.retryDelaysMs ?? TRANSCRIPT_RETRY_MS;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await requestBridge(
        reviewUrl(`/project-chat/review/transcript${query}`),
        { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
        bridgeOpts(options),
      );
      const body = (await res.json()) as TaskReviewTranscriptResponse;
      if (body?.reviewId === reviewId && Array.isArray(body.messages)) return body.messages;
      break;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // The Bridge answered: asking the same thing again gets the same answer.
      if (error instanceof HttpTransportError) break;
      if (attempt < delays.length) await pause(delays[attempt]!, options.signal);
    }
  }
  const whole = await getTaskReview(project, session, { ...options, whole: true });
  const run = [whole.latest, ...(Array.isArray(whole.history) ? whole.history : [])].find((item) => item?.id === reviewId);
  if (!run || run.messagesOmitted) throw new Error("Couldn’t load the review transcript.");
  return run.messages;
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
