import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

export interface UsageClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
}

export type AccountMeterStatus = "ok" | "stale" | "error" | "needs_login" | "unknown";
export type AccountMeterSource = "fetched" | "refusal" | "none";

export interface UsageWindow {
  readonly pct: number;
  readonly resetAt: string;
  readonly windowSecs?: number;
}

/**
 * Mirrors the Bridge's `AccountCapped`. The provenance fields are what let the
 * chip say whether the provider named a reset — the UI derives none of this
 * itself. They are optional only so a roster served by an
 * older Bridge still parses; an ABSENT field reads as "the provider gave
 * nothing", never as the provider's word.
 */
export interface AccountCapped {
  /** The roster's own hold horizon. Not a provider reset on its own. */
  readonly until: string;
  readonly reason: string;
  /** True only when `until` itself came out of the refusal text. */
  readonly untilFromProvider?: boolean;
  /** The provider's reset instant, when it wrote a parseable one. May be past. */
  readonly resetAt?: string | null;
  /** The provider's own retry wording, when it gave one. */
  readonly statedReset?: string | null;
}

export interface AccountMeter {
  readonly accountId: string;
  readonly provider: string;
  readonly label: string;
  readonly status: AccountMeterStatus;
  readonly weekly: UsageWindow | null;
  readonly fiveHour: UsageWindow | null;
  readonly credits: { readonly pct: number; readonly resetAt: string } | null;
  readonly note: string | null;
  readonly source: AccountMeterSource;
  readonly capped: AccountCapped | null;
  /** When the provider last answered with these figures. Absent from an older Bridge, or when it never answered. */
  readonly readAt?: string;
}

export interface ProfileQuota {
  readonly profileId: string;
  readonly accountId: string | null;
  readonly nearCap: boolean;
  readonly reason: string | null;
}

export interface UsageRoster {
  /** When the Bridge answered. */
  readonly at: string;
  /** When the figures were read from the providers, which can be well before `at`. */
  readonly refreshedAt: string;
  readonly accounts: readonly AccountMeter[];
  readonly profiles: readonly ProfileQuota[];
}

export class UsageClientError extends Error {
  readonly name = "UsageClientError";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function bridgeFetch<T>(
  path: string,
  init: RequestInit,
  options: UsageClientOptions,
): Promise<T> {
  const url = `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}${path}`;
  const res = await requestBridge(url, init, options).catch((error: unknown) => {
    if (error instanceof HttpTransportError) throw new UsageClientError(error.message, error.status);
    if (error instanceof Error && error.message === "No fetch implementation available") throw new UsageClientError(error.message);
    throw error;
  });

  return (await res.json()) as T;
}

export async function getUsageRoster(
  options: UsageClientOptions = {},
): Promise<UsageRoster> {
  return bridgeFetch("/usage", { method: "GET" }, options);
}

export async function refreshUsageRoster(
  options: UsageClientOptions = {},
): Promise<UsageRoster> {
  return bridgeFetch(
    "/usage/refresh",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    options,
  );
}
