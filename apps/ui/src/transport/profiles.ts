import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";
import { PERIODIC_READ_TIMEOUT_MS, requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { setLiveHarnessModels } from "../mc/modelDisplayName";

/** Options for the lightweight profile-list fetch the rail, roster dialog and
 *  spawn popover use (the full editor lives in AccountSettings). */
export interface ProfilesFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
}

export class ProfilesFetchError extends Error {
  readonly name = "ProfilesFetchError";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface ProfileListItem {
  readonly id: string;
  readonly label: string;
  readonly harness: string;
  readonly model: string;
  readonly role?: string;
}

/** GET /profiles — the profile roster the Bridge serves. */
export async function getProfiles(
  options: ProfilesFetchOptions = {},
): Promise<{ revision?: number; profiles: ProfileListItem[] }> {
  const url = `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}/profiles`;
  const res = await requestBridge(url, { method: "GET" }, { ...options, timeoutMs: PERIODIC_READ_TIMEOUT_MS }).catch((error: unknown) => {
    if (error instanceof HttpTransportError) throw new ProfilesFetchError(error.message, error.status);
    if (error instanceof Error && error.message === "No fetch implementation available") throw new ProfilesFetchError(error.message);
    throw error;
  });

  const body = (await res.json()) as {
    revision?: number;
    profiles: ProfileListItem[];
    liveModels?: unknown;
  };
  // A Bridge from before `liveModels` sends none; that clears nothing useful
  // and the Muse row reads plain `Muse`.
  setLiveHarnessModels(body.liveModels);
  return body;
}
