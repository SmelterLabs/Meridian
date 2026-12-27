import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { AccountBindingRegistry } from "../account-auth.js";
import {
  DEFAULT_ACCOUNTS,
  type AccountEntry,
  type AccountId,
  type AccountPolicyDocument,
} from "../account-types.js";
import { replaceFileAtomic } from "../atomic-file.js";
import { isLocalModelId } from "../local-models/provider.js";
import type { Profile } from "../profiles.js";

export const USAGE_CACHE_MS = 5 * 60_000;
export const CLAUDE_STAGGER_MS = 2_000;
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CLAUDE_UA = "claude-cli/2.0.0 (external, cli)";
/** The file in the Bridge's data folder that keeps the last reading across a restart. */
export const USAGE_READING_FILE = "usage-reading.json";
const USAGE_READING_SCHEMA = "meridian-usage-reading/v1";

export interface UsageThresholds {
  readonly weeklyNearCapPct: number;
  readonly fiveHourNearCapPct: number;
}

export const DEFAULT_USAGE_THRESHOLDS: UsageThresholds = {
  weeklyNearCapPct: 90,
  fiveHourNearCapPct: 95,
};

export type MeterStatus = "ok" | "stale" | "error" | "needs_login" | "unknown";
export type MeterSource = "fetched" | "none";

export type UsageWindowKey = "weekly" | "fiveHour";

export interface UsageWindow {
  readonly pct: number;
  readonly resetAt: string | null;
  readonly windowSecs?: number;
}

export interface AccountMeter {
  readonly accountId: string;
  readonly provider: string;
  readonly label: string;
  readonly status: MeterStatus;
  readonly weekly: UsageWindow | null;
  readonly fiveHour: UsageWindow | null;
  readonly credits: { readonly pct: number; readonly resetAt: string | null } | null;
  readonly note: string | null;
  readonly source: MeterSource;
  /** Always null: the Bridge no longer records provider refusals. Kept so the strip's parser stays unchanged. */
  readonly capped: null;
  /**
   * The windows this account never reported. Absent is absent: a key listed
   * here is UNKNOWN, never 0% and never evidence of headroom.
   */
  readonly unknownWindows: readonly UsageWindowKey[];
  /**
   * When the provider last answered with these figures. A `stale` meter keeps
   * the time of its last good answer, so the age of a carried-over figure is
   * never lost. Absent when the provider has never answered.
   */
  readonly readAt?: string;
}

export interface ProfileQuota {
  readonly profileId: string;
  readonly accountId: string | null;
  readonly nearCap: boolean;
  readonly reason: string | null;
  /** Windows the roster could not see for this profile's account. */
  readonly unknownWindows: readonly UsageWindowKey[];
}

export interface UsageRoster {
  readonly at: string;
  readonly refreshedAt: string | null;
  readonly accounts: AccountMeter[];
  readonly profiles: ProfileQuota[];
}

/** The windows this meter never reported. Absent is absent — never `0`. */
export function unknownWindowsFor(meter: {
  readonly weekly: UsageWindow | null;
  readonly fiveHour: UsageWindow | null;
}): readonly UsageWindowKey[] {
  const missing: UsageWindowKey[] = [];
  if (!meter.weekly) missing.push("weekly");
  if (!meter.fiveHour) missing.push("fiveHour");
  return missing;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function unixToIso(secs: number): string | null {
  if (!Number.isFinite(secs) || secs <= 0) return null;
  const date = new Date(secs * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function windowFrom(
  pct: number,
  resetAt: string | null,
  windowSecs?: number,
): UsageWindow {
  if (windowSecs !== undefined && windowSecs > 0) {
    return { pct, resetAt, windowSecs };
  }
  return { pct, resetAt };
}

export function parseClaudeUsage(payload: unknown): {
  weekly: UsageWindow | null;
  fiveHour: UsageWindow | null;
} {
  const rec = asRecord(payload);
  if (!rec) throw new Error("claude usage is not an object");
  // Anthropic reports an idle window as `null` (e.g. `five_hour: null` with no
  // use in the last five hours). That is "not reported", not a failed fetch.
  const block = (key: string): UsageWindow | null => {
    const inner = asRecord(rec[key]);
    if (!inner) return null;
    const pct = asFiniteNumber(inner.utilization);
    if (pct === undefined) return null;
    const resetAt = asNonEmptyString(inner.resets_at) ?? null;
    return windowFrom(pct, resetAt);
  };
  const weekly = block("seven_day");
  const fiveHour = block("five_hour");
  if (!weekly && !fiveHour) throw new Error("claude usage has no seven_day or five_hour window");
  return { weekly, fiveHour };
}

export function parseCodexUsage(payload: unknown): {
  weekly: UsageWindow | null;
  fiveHour: UsageWindow | null;
  plan: string | null;
} {
  const rec = asRecord(payload);
  if (!rec) throw new Error("codex usage is not an object");
  const rl = asRecord(rec.rate_limit);
  if (!rl) throw new Error("missing rate_limit");
  const plan = asNonEmptyString(rec.plan_type) ?? null;
  let weekly: UsageWindow | null = null;
  let fiveHour: UsageWindow | null = null;
  for (const key of ["primary_window", "secondary_window"] as const) {
    const block = asRecord(rl[key]);
    if (!block) continue;
    const resetEpoch = asFiniteNumber(block.reset_at);
    if (resetEpoch === undefined || resetEpoch <= 0) continue;
    const pct = asFiniteNumber(block.used_percent);
    if (pct === undefined) continue;
    const secs = asFiniteNumber(block.limit_window_seconds) ?? 0;
    const value = windowFrom(pct, unixToIso(resetEpoch), secs > 0 ? secs : undefined);
    if (secs > 0 && secs <= 86_400) {
      fiveHour = value;
    } else if (secs > 86_400) {
      weekly = value;
    }
  }
  return { weekly, fiveHour, plan };
}

function dig(value: unknown, path: readonly string[]): unknown {
  let cur: unknown = value;
  for (const key of path) {
    const rec = asRecord(cur);
    if (!rec) return undefined;
    cur = rec[key];
  }
  return cur;
}

function readSetupToken(
  home: string,
  readText: (path: string) => string,
): string | null {
  try {
    const text = readText(join(home, "oauth-token.txt")).trim();
    return text.startsWith("sk-ant-oat") ? text : null;
  } catch {
    return null;
  }
}

function readCredentialField(filePath: string, path: readonly string[], readText: (p: string) => string): string | null {
  let raw: string;
  try {
    raw = readText(filePath);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  const value = dig(parsed, path);
  return asNonEmptyString(value) ?? null;
}

export interface UsageRosterDeps {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetch?: typeof fetch;
  readonly readTextFile?: (path: string) => string;
  readonly bindings?: AccountBindingRegistry;
  readonly loadAccounts?: () => readonly AccountEntry[];
  readonly loadPolicy?: () => Promise<AccountPolicyDocument>;
  readonly loadProfiles?: () => Promise<readonly Profile[]>;
  readonly thresholds?: UsageThresholds;
  /** Where the last reading is kept. Without it nothing is kept across a restart. */
  readonly storePath?: string;
  readonly writeStore?: (path: string, content: string) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Every window key, for a meter that reported none of them. */
const USAGE_WINDOW_KEYS: readonly UsageWindowKey[] = ["weekly", "fiveHour"];

/**
 * Re-derive {@link AccountMeter.unknownWindows} from what the meter actually
 * carries, so the two can never drift apart.
 */
function withUnknownWindows(meter: AccountMeter): AccountMeter {
  const missing = unknownWindowsFor(meter);
  const same =
    missing.length === meter.unknownWindows.length &&
    missing.every((key, index) => meter.unknownWindows[index] === key);
  return same ? meter : { ...meter, unknownWindows: missing };
}

/**
 * A near-cap reading, with the window's own reset when the provider supplied
 * one. The reset is never invented.
 */
function nearCapReason(
  key: UsageWindowKey,
  window: UsageWindow,
  threshold: number,
): string {
  const head = `${key} ${window.pct}% >= ${threshold}%`;
  return window.resetAt ? `${head} (resets ${window.resetAt})` : head;
}

const METER_STATUSES: readonly MeterStatus[] = ["ok", "stale", "error", "needs_login", "unknown"];

function storedWindow(value: unknown): UsageWindow | null | undefined {
  if (value === null) return null;
  const rec = asRecord(value);
  const pct = asFiniteNumber(rec?.pct);
  if (!rec || pct === undefined) return undefined;
  if (rec.resetAt !== null && typeof rec.resetAt !== "string") return undefined;
  return windowFrom(pct, rec.resetAt, asFiniteNumber(rec.windowSecs));
}

function storedMeter(value: unknown): AccountMeter | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const weekly = storedWindow(rec.weekly);
  const fiveHour = storedWindow(rec.fiveHour);
  const status = METER_STATUSES.find((item) => item === rec.status);
  if (
    typeof rec.accountId !== "string" || typeof rec.provider !== "string" || typeof rec.label !== "string" ||
    !status || weekly === undefined || fiveHour === undefined ||
    (rec.note !== null && typeof rec.note !== "string") ||
    (rec.source !== "fetched" && rec.source !== "none") ||
    (rec.readAt !== undefined && (typeof rec.readAt !== "string" || !Number.isFinite(Date.parse(rec.readAt))))
  ) {
    return null;
  }
  return {
    accountId: rec.accountId,
    provider: rec.provider,
    label: rec.label,
    status,
    weekly,
    fiveHour,
    credits: null,
    note: rec.note,
    source: rec.source,
    capped: null,
    unknownWindows: unknownWindowsFor({ weekly, fiveHour }),
    ...(rec.readAt === undefined ? {} : { readAt: rec.readAt }),
  };
}

function storedProfile(value: unknown): ProfileQuota | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const windows = rec.unknownWindows;
  if (
    typeof rec.profileId !== "string" || (rec.accountId !== null && typeof rec.accountId !== "string") ||
    typeof rec.nearCap !== "boolean" || (rec.reason !== null && typeof rec.reason !== "string") ||
    !Array.isArray(windows) || !windows.every((key) => USAGE_WINDOW_KEYS.some((known) => known === key))
  ) {
    return null;
  }
  return {
    profileId: rec.profileId,
    accountId: rec.accountId,
    nearCap: rec.nearCap,
    reason: rec.reason,
    unknownWindows: windows as UsageWindowKey[],
  };
}

/**
 * Read a kept reading back. Anything that is not exactly a reading this Bridge
 * wrote (cut short, edited, another version, dated in the future) is no
 * reading at all, so the caller asks the providers as if nothing was kept.
 */
export function parseStoredReading(
  text: string,
  nowMs: number,
): { readonly roster: UsageRoster; readonly revision: number | undefined } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const rec = asRecord(parsed);
  const roster = asRecord(rec?.roster);
  if (!rec || !roster || rec.schema !== USAGE_READING_SCHEMA) return null;
  if (rec.revision !== undefined && asFiniteNumber(rec.revision) === undefined) return null;
  const refreshedAt = asNonEmptyString(roster.refreshedAt);
  const takenMs = refreshedAt ? Date.parse(refreshedAt) : Number.NaN;
  if (!refreshedAt || !Number.isFinite(takenMs) || takenMs > nowMs) return null;
  if (!Array.isArray(roster.accounts) || !Array.isArray(roster.profiles)) return null;
  const accounts = roster.accounts.map(storedMeter);
  const profiles = roster.profiles.map(storedProfile);
  if (accounts.some((row) => row === null) || profiles.some((row) => row === null)) return null;
  return {
    roster: {
      at: refreshedAt,
      refreshedAt,
      accounts: accounts as AccountMeter[],
      profiles: profiles as ProfileQuota[],
    },
    revision: asFiniteNumber(rec.revision),
  };
}

/**
 * `GET /usage`: one meter per known account, fetched from the provider usage
 * endpoints with the credentials in each account's home, plus a near-cap
 * reading per profile. Cached for {@link USAGE_CACHE_MS}; a failed fetch keeps
 * the last good reading as `stale`.
 *
 * A reading older than that is still answered at once, dated by its own
 * `refreshedAt`, while one shared refresh asks the providers behind it. The
 * last reading is also kept in a file, so the first request after a restart
 * has one. Only a Bridge with no reading for the current account policy waits
 * for the providers.
 */
export class UsageRosterService {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly readTextFile: (path: string) => string;
  private readonly bindings: AccountBindingRegistry | undefined;
  private readonly loadAccounts: () => readonly AccountEntry[];
  private readonly loadPolicy: (() => Promise<AccountPolicyDocument>) | undefined;
  private readonly loadProfiles: (() => Promise<readonly Profile[]>) | undefined;
  private readonly thresholds: UsageThresholds;
  private cache: UsageRoster | null = null;
  private cacheAt = 0;
  private cacheRevision: number | undefined;
  private previous = new Map<string, AccountMeter>();
  private refreshInFlight: Promise<UsageRoster> | null = null;
  private readonly storePath: string | undefined;
  private readonly writeStore: (path: string, content: string) => Promise<void>;
  private storeRead = false;
  private storeWrites: Promise<void> = Promise.resolve();

  constructor(deps: UsageRosterDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.fetchImpl = deps.fetch ?? fetch;
    this.readTextFile = deps.readTextFile ?? readFileSyncUtf8;
    this.bindings = deps.bindings;
    this.loadAccounts = deps.loadAccounts ?? (() => DEFAULT_ACCOUNTS);
    this.loadPolicy = deps.loadPolicy;
    this.loadProfiles = deps.loadProfiles;
    this.thresholds = deps.thresholds ?? DEFAULT_USAGE_THRESHOLDS;
    this.storePath = deps.storePath;
    this.writeStore =
      deps.writeStore ?? ((path, content) => replaceFileAtomic(path, content, { ensureDir: true }));
  }

  async get(): Promise<UsageRoster> {
    const now = this.now();
    this.readStoreOnce(now);
    // A reading taken under another account policy is no reading: wait for a fresh one.
    if (!this.cache || this.cacheRevision !== (await this.loadPolicy?.())?.revision) {
      return this.refresh();
    }
    if (now - this.cacheAt >= USAGE_CACHE_MS) {
      // Old, but dated: answer with it now and let one shared refresh replace it.
      void this.refresh().catch(() => undefined);
    }
    return { ...this.cache, at: new Date(now).toISOString() };
  }

  /** Settles when every write of the kept reading started so far has finished. */
  storeSettled(): Promise<void> {
    return this.storeWrites;
  }

  /** Once per process: take the reading the last process kept, if it is still a reading. */
  private readStoreOnce(nowMs: number): void {
    if (this.storeRead) return;
    this.storeRead = true;
    if (!this.storePath || this.cache) return;
    let stored: ReturnType<typeof parseStoredReading>;
    try {
      stored = parseStoredReading(this.readTextFile(this.storePath), nowMs);
    } catch {
      return;
    }
    if (!stored) return;
    // An account removed since then is dropped, and a renamed one takes its current label.
    const known = new Map(this.loadAccounts().map((account) => [account.id as string, account]));
    const accounts = stored.roster.accounts.flatMap((meter) => {
      const account = known.get(meter.accountId);
      return account ? [{ ...meter, label: account.label }] : [];
    });
    this.cache = { ...stored.roster, accounts };
    this.cacheAt = Date.parse(stored.roster.refreshedAt ?? "");
    this.cacheRevision = stored.revision;
    this.previous = new Map(accounts.map((meter) => [meter.accountId, meter]));
  }

  /** Keep the reading for the next start. It holds meters only, never a credential; a failed write costs nothing but that. */
  private keepReading(roster: UsageRoster, revision: number | undefined): void {
    const path = this.storePath;
    if (!path) return;
    const content = JSON.stringify({ schema: USAGE_READING_SCHEMA, revision, roster });
    this.storeWrites = this.storeWrites
      .then(() => this.writeStore(path, content))
      .catch(() => undefined);
  }

  async refresh(): Promise<UsageRoster> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const run = this.refreshNow();
    this.refreshInFlight = run;
    try {
      return await run;
    } finally {
      this.refreshInFlight = null;
    }
  }

  private profileQuota(
    profile: { id: string; accountId: string | null; harness?: string; model?: string },
    accounts: readonly AccountMeter[],
  ): ProfileQuota {
    const accountId = profile.accountId;
    if (profile.harness && profile.model && isLocalModelId(profile.harness, profile.model)) {
      // A model on a local server has no provider window at all: nothing is unknown and it is never near cap.
      return { profileId: profile.id, accountId: null, nearCap: false, reason: null, unknownWindows: [] };
    }
    const meter = accountId
      ? accounts.find((row) => row.accountId === accountId)
      : undefined;
    // No meter at all means no window was seen — that is unknown, not healthy.
    const unknownWindows = meter ? meter.unknownWindows : USAGE_WINDOW_KEYS;
    if (meter?.weekly && meter.weekly.pct >= this.thresholds.weeklyNearCapPct) {
      return {
        profileId: profile.id,
        accountId,
        nearCap: true,
        reason: nearCapReason("weekly", meter.weekly, this.thresholds.weeklyNearCapPct),
        unknownWindows,
      };
    }
    if (meter?.fiveHour && meter.fiveHour.pct >= this.thresholds.fiveHourNearCapPct) {
      return {
        profileId: profile.id,
        accountId,
        nearCap: true,
        reason: nearCapReason("fiveHour", meter.fiveHour, this.thresholds.fiveHourNearCapPct),
        unknownWindows,
      };
    }
    return {
      profileId: profile.id,
      accountId,
      nearCap: false,
      reason: null,
      unknownWindows,
    };
  }

  private async refreshNow(): Promise<UsageRoster> {
    const nowMs = this.now();
    this.readStoreOnce(nowMs);
    const policy = this.loadPolicy ? await this.loadPolicy() : null;
    const profiles = this.loadProfiles ? await this.loadProfiles() : [];
    const meters: AccountMeter[] = [];
    let claudeCalls = 0;
    for (const account of this.loadAccounts()) {
      if (account.provider === "claude") {
        if (this.willFetchClaude(account.id)) {
          if (claudeCalls > 0) await this.sleep(CLAUDE_STAGGER_MS);
          claudeCalls += 1;
        }
        meters.push(await this.fetchClaude(account));
        continue;
      }
      meters.push(await this.fetchCodex(account));
    }
    this.previous = new Map(meters.map((meter) => [meter.accountId, meter]));
    const profileRows: ProfileQuota[] = profiles.map((profile) =>
      this.profileQuota(
        {
          id: profile.id,
          accountId: this.accountIdForProfile(profile, policy),
          harness: profile.harness,
          model: profile.model,
        },
        meters,
      ),
    );
    const roster: UsageRoster = {
      at: new Date(nowMs).toISOString(),
      refreshedAt: new Date(nowMs).toISOString(),
      accounts: meters,
      profiles: profileRows,
    };
    this.cacheRevision = policy?.revision;
    this.cache = roster;
    this.cacheAt = nowMs;
    this.keepReading(roster, policy?.revision);
    return roster;
  }

  private accountIdForProfile(
    profile: Profile,
    policy: AccountPolicyDocument | null,
  ): string | null {
    // A local model runs under no account, whatever the profile was once bound to.
    if (isLocalModelId(profile.harness, profile.model)) return null;
    if (profile.accountRef && profile.accountRef.trim().length > 0) return profile.accountRef;
    const provider =
      profile.harness === "claude" || profile.harness === "codex" ? profile.harness : null;
    if (!provider || !policy) return null;
    const row = policy.policies.find((item) => item.provider === provider);
    return row?.primary ?? null;
  }

  private staleOrError(
    known: AccountEntry,
    note: string,
    statusIfNoData: MeterStatus,
  ): AccountMeter {
    const accountId = known.id;
    const previous = this.previous.get(accountId);
    const hasData = Boolean(previous?.weekly || previous?.fiveHour);
    if (hasData && previous) {
      return {
        ...previous,
        label: known.label,
        status: "stale",
        note,
        source: "fetched",
      };
    }
    return {
      accountId,
      provider: known.provider,
      label: known.label,
      status: statusIfNoData,
      weekly: null,
      fiveHour: null,
      credits: null,
      note,
      source: "none",
      capped: null,
      unknownWindows: USAGE_WINDOW_KEYS,
    };
  }

  private willFetchClaude(accountId: AccountId): boolean {
    const home = this.bindings?.resolve(accountId);
    if (!home) return false;
    return (
      readCredentialField(
        join(home, ".credentials.json"),
        ["claudeAiOauth", "accessToken"],
        this.readTextFile,
      ) !== null
    );
  }

  private async fetchClaude(known: AccountEntry): Promise<AccountMeter> {
    const accountId = known.id;
    const home = this.bindings?.resolve(accountId);
    if (!home) return this.staleOrError(known, "no account home", "unknown");
    const token = readCredentialField(
      join(home, ".credentials.json"),
      ["claudeAiOauth", "accessToken"],
      this.readTextFile,
    );
    if (!token) {
      const setupToken = readSetupToken(home, this.readTextFile);
      if (setupToken) {
        return this.staleOrError(known, "year token cannot read usage", "unknown");
      }
      return this.staleOrError(known, "credentials missing", "needs_login");
    }
    try {
      const response = await this.fetchImpl(CLAUDE_USAGE_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": CLAUDE_UA,
          Accept: "application/json",
          "anthropic-beta": "oauth-2025-04-20",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return this.staleOrError(known, `HTTP ${response.status}`, "error");
      }
      const payload: unknown = await response.json();
      const parsed = parseClaudeUsage(payload);
      return withUnknownWindows({
        accountId,
        provider: known.provider,
        label: known.label,
        status: "ok",
        weekly: parsed.weekly,
        fiveHour: parsed.fiveHour,
        credits: null,
        note: null,
        source: "fetched",
        capped: null,
        unknownWindows: [],
        readAt: new Date(this.now()).toISOString(),
      });
    } catch {
      return this.staleOrError(known, "fetch failed", "error");
    }
  }

  private async fetchCodex(known: AccountEntry): Promise<AccountMeter> {
    const accountId = known.id;
    const home = this.bindings?.resolve(accountId);
    if (!home) return this.staleOrError(known, "no account home", "unknown");
    const token = readCredentialField(
      join(home, "auth.json"),
      ["tokens", "access_token"],
      this.readTextFile,
    );
    const chatgptAccountId = readCredentialField(
      join(home, "auth.json"),
      ["tokens", "account_id"],
      this.readTextFile,
    );
    if (!token || !chatgptAccountId) {
      return this.staleOrError(known, "credentials missing", "needs_login");
    }
    try {
      const response = await this.fetchImpl(CODEX_USAGE_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "chatgpt-account-id": chatgptAccountId,
          "User-Agent": "codex-cli",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return this.staleOrError(known, `HTTP ${response.status}`, "error");
      }
      const payload: unknown = await response.json();
      const parsed = parseCodexUsage(payload);
      return withUnknownWindows({
        accountId,
        provider: known.provider,
        label: known.label,
        status: "ok",
        weekly: parsed.weekly,
        fiveHour: parsed.fiveHour,
        credits: null,
        note: null,
        source: "fetched",
        capped: null,
        unknownWindows: [],
        readAt: new Date(this.now()).toISOString(),
      });
    } catch {
      return this.staleOrError(known, "fetch failed", "error");
    }
  }
}

function readFileSyncUtf8(path: string): string {
  return readFileSync(path, "utf8");
}
