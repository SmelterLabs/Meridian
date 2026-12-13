import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

import type {
  AppUpdateApplyResponse,
  AppUpdateChannel,
  AppUpdateStatusResponse,
  AppUpdateSwitchBack,
} from "../../../../shared/contracts/app-update";

export type { AppUpdateApplyResponse, AppUpdateChannel, AppUpdateSwitchBack };
/** The status as the cockpit holds it: the updater's status plus the work in flight. */
export type AppUpdateStatus = AppUpdateStatusResponse;

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Fills in what an older Bridge does not send. The UI and the Bridge are released separately, so
 * a page can meet a Bridge from before the two-channel position existed; it then shows "unknown"
 * rather than failing, and never invents an update.
 */
export function normalizeAppUpdateStatus(raw: AppUpdateStatus): AppUpdateStatus {
  const loose = raw as unknown as Record<string, unknown>;
  const back = loose.switchBack as { tag?: unknown; commitsRemoved?: unknown } | null | undefined;
  const backTag = back ? text(back.tag) : null;
  const activeWork = count(loose.activeWork);
  return {
    ...raw,
    lastStableTag: text(loose.lastStableTag),
    commitsAheadOfStable: count(loose.commitsAheadOfStable),
    latestStableTag: text(loose.latestStableTag),
    behindLatestStable: loose.behindLatestStable === true,
    mainSha: text(loose.mainSha),
    commitsBehindMain: count(loose.commitsBehindMain),
    commitsAheadOfMain: count(loose.commitsAheadOfMain),
    commitsAwaitingRebuild: count(loose.commitsAwaitingRebuild),
    commitsLostByUpdate: count(loose.commitsLostByUpdate),
    switchBack: backTag && count(back?.commitsRemoved) > 0 ? { tag: backTag, commitsRemoved: count(back?.commitsRemoved) } : null,
    activeWork,
    activeChatTurns: loose.activeChatTurns === undefined ? activeWork : count(loose.activeChatTurns),
    activeReviews: count(loose.activeReviews),
  };
}

export interface AppUpdateRequestOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
}

async function callAppUpdate<T>(
  path: string,
  method: "GET" | "POST" | "PUT",
  options: AppUpdateRequestOptions,
  body?: unknown,
): Promise<T> {
  const base = resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await requestBridge(
      `${base}${path}`,
      {
        method,
        headers,
        signal: options.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      options,
    );
  } catch (error) {
    if (error instanceof HttpTransportError) {
      if (error.status === 404) {
        throw new Error("This Bridge does not support Meridian app updates yet. Restart Bridge and try again.");
      }
      throw new Error(
        typeof error.body.error === "string"
          ? error.body.error
          : `Meridian update request failed (HTTP ${error.status}).`,
      );
    }
    throw new Error("Could not reach the Meridian Bridge to check for updates.");
  }
  return (await response.json()) as T;
}

async function callStatus(path: string, method: "GET" | "POST" | "PUT", options: AppUpdateRequestOptions, body?: unknown): Promise<AppUpdateStatus> {
  return normalizeAppUpdateStatus(await callAppUpdate<AppUpdateStatus>(path, method, options, body));
}

async function callMove(path: string, options: AppUpdateRequestOptions, body: unknown): Promise<AppUpdateApplyResponse> {
  const res = await callAppUpdate<AppUpdateApplyResponse>(path, "POST", options, body);
  return { ...res, status: normalizeAppUpdateStatus(res.status) };
}

export function getAppUpdateStatus(options: AppUpdateRequestOptions = {}): Promise<AppUpdateStatus> {
  return callStatus("/app-update/status", "GET", options);
}

export function checkAppUpdate(options: AppUpdateRequestOptions = {}): Promise<AppUpdateStatus> {
  return callStatus("/app-update/check", "POST", options, {});
}

export function setAppUpdateChannel(
  channel: AppUpdateChannel,
  options: AppUpdateRequestOptions = {},
): Promise<AppUpdateStatus> {
  return callStatus("/app-update/channel", "PUT", options, { channel });
}

export function applyAppUpdate(options: AppUpdateRequestOptions = {}): Promise<AppUpdateApplyResponse> {
  return callMove("/app-update/apply", options, {});
}

/** The explicit way back to the latest release; `tag` is the release the user confirmed. */
export function switchBackAppUpdate(tag: string, options: AppUpdateRequestOptions = {}): Promise<AppUpdateApplyResponse> {
  return callMove("/app-update/switch-back", options, { tag });
}
