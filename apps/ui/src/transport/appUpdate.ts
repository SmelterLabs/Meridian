import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

export type AppUpdateChannel = "stable" | "main";

export interface AppUpdateStatus {
  readonly channel: AppUpdateChannel;
  readonly currentVersion: string;
  readonly currentSha: string;
  readonly currentTag: string | null;
  readonly targetVersion: string | null;
  readonly targetRef: string | null;
  readonly targetSha: string | null;
  readonly commitsBehind: number;
  readonly releaseUrl: string | null;
  readonly releaseNotes: string | null;
  readonly updateAvailable: boolean;
  readonly checking: boolean;
  readonly updating: boolean;
  readonly checkedAt: string | null;
  readonly lastError: string | null;
  readonly dirtyWorkingTree: boolean;
  readonly activeWork: number;
  readonly willRestart: {
    readonly ui: boolean;
    readonly bridge: boolean;
    readonly runtime: boolean;
  };
}

export interface AppUpdateApplyResponse {
  readonly ok: true;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly layers: readonly ("ui" | "bridge" | "runtime")[];
  readonly status: AppUpdateStatus;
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

export function getAppUpdateStatus(options: AppUpdateRequestOptions = {}): Promise<AppUpdateStatus> {
  return callAppUpdate<AppUpdateStatus>("/app-update/status", "GET", options);
}

export function checkAppUpdate(options: AppUpdateRequestOptions = {}): Promise<AppUpdateStatus> {
  return callAppUpdate<AppUpdateStatus>("/app-update/check", "POST", options, {});
}

export function setAppUpdateChannel(
  channel: AppUpdateChannel,
  options: AppUpdateRequestOptions = {},
): Promise<AppUpdateStatus> {
  return callAppUpdate<AppUpdateStatus>("/app-update/channel", "PUT", options, { channel });
}

export function applyAppUpdate(options: AppUpdateRequestOptions = {}): Promise<AppUpdateApplyResponse> {
  return callAppUpdate<AppUpdateApplyResponse>("/app-update/apply", "POST", options, {});
}
