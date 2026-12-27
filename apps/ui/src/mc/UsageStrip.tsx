import { useEffect, useState } from "react";
import {
  getUsageRoster,
  refreshUsageRoster,
  UsageClientError,
  type UsageRoster,
} from "../transport/usage";
import {
  accountChipModel,
  formatAge,
  rosterAgeMs,
  sortAccounts,
  staleAgeMs,
  tileAccountForProfile,
  type AccountChipModel,
} from "./usageRoster";

export const USAGE_REFRESH_MS = 5 * 60_000;
// Allow for variation in request transit time so a poll doesn't just miss cache expiry.
export const USAGE_POLL_MS = USAGE_REFRESH_MS + 5_000;

/**
 * The Bridge answers with its last reading at once, however old, and asks the
 * providers behind the answer. A reading at least one refresh period old is
 * therefore read again after each of these waits, until a newer one arrives or
 * the waits run out; the next timed read starts over. Every two seconds at
 * first, because a refresh of a few accounts takes a few seconds, then further
 * apart for slow providers. A re-read is answered from memory.
 */
export const USAGE_REREAD_DELAYS_MS: readonly number[] = [
  2_000, 2_000, 2_000, 2_000, 2_000, 5_000, 10_000, 20_000, 40_000,
];

/**
 * Past this age a reading is shown as old: the strip says how old, and the
 * task tiles are not handed it. A minute over the refresh period, so the
 * routine read that arrives a few seconds late is not flagged.
 */
export const USAGE_OLD_MS = USAGE_REFRESH_MS + 60_000;

/** True when the Bridge has started a refresh behind this answer. */
function refreshIsBehind(roster: UsageRoster): boolean {
  const age = rosterAgeMs(roster);
  return age !== null && age >= USAGE_REFRESH_MS;
}

/** A failed attempt advances refreshedAt, but the meters retain their last successful readAt. */
export function oldReadingLabel(roster: UsageRoster): string | null {
  const answeredAt = Date.parse(roster.at);
  let oldest: number | null = null;
  for (const account of roster.accounts) {
    const age = staleAgeMs(account, answeredAt);
    if (age !== null && (oldest === null || age > oldest)) oldest = age;
  }
  if (oldest !== null) return `Some figures last read ${formatAge(oldest)} ago`;
  const age = rosterAgeMs(roster);
  return age !== null && age > USAGE_OLD_MS ? `Last updated ${formatAge(age)} ago` : null;
}

/**
 * Its own key, in the strip namespace.
 * It does not touch `meridian.rail.fleetConfigOpen` — quota is NOT re-homed
 * into the rail's collapsible Fleet configuration section.
 */
export const USAGE_STRIP_OPEN_KEY = "meridian.usageStrip.open";

export interface UsageStripClient {
  getUsageRoster: () => Promise<UsageRoster>;
  refreshUsageRoster: () => Promise<UsageRoster>;
}

const defaultClient: UsageStripClient = {
  getUsageRoster: () => getUsageRoster(),
  refreshUsageRoster: () => refreshUsageRoster(),
};

export interface UsageStripProps {
  client?: UsageStripClient;
  now?: () => number;
  active?: boolean;
}

type StripView =
  | { kind: "idle" }
  | { kind: "unavailable" }
  | { kind: "empty" }
  | { kind: "roster"; roster: UsageRoster };

function isQuietUnavailable(err: unknown): boolean {
  if (err instanceof UsageClientError && (err.status === 404 || err.status === 400)) {
    return true;
  }
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status?: number }).status;
    return status === 404 || status === 400;
  }
  return false;
}

function readStoredOpen(): boolean {
  try {
    const raw =
      typeof localStorage === "undefined" ? null : localStorage.getItem(USAGE_STRIP_OPEN_KEY);
    return raw === "true";
  } catch {
    return false;
  }
}

function writeStoredOpen(open: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(USAGE_STRIP_OPEN_KEY, open ? "true" : "false");
  } catch {
    // persistence is best-effort
  }
}

let cachedRoster: UsageRoster | null = null;
const rosterListeners = new Set<() => void>();
const folderProfiles = new Map<string, string | null>();

function folderKey(folder: string): string {
  return folder.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function getCachedUsageRoster(): UsageRoster | null {
  return cachedRoster;
}

export function subscribeUsageRoster(listener: () => void): () => void {
  rosterListeners.add(listener);
  return () => {
    rosterListeners.delete(listener);
  };
}

export function publishUsageRoster(roster: UsageRoster | null): void {
  cachedRoster = roster;
  for (const listener of [...rosterListeners]) listener();
}

export function publishFolderProfile(folder: string, profileId: string | null): void {
  const key = folderKey(folder);
  if (folderProfiles.has(key) && folderProfiles.get(key) === profileId) return;
  folderProfiles.set(key, profileId);
  for (const listener of [...rosterListeners]) listener();
}

export function profileIdForFolder(folder: string): string | null {
  return folderProfiles.get(folderKey(folder)) ?? null;
}

export function resetUsageRosterStoreForTesting(): void {
  cachedRoster = null;
  folderProfiles.clear();
}

/**
 * The compact indicator, one line. Both the tile variant and the strip variant
 * render `chip.summary` — the same string off the same model — so a tile and
 * the expanded strip cannot report different things about one account.
 */
function AccountChipView({
  chip,
  testId,
  variant,
  key,
}: {
  chip: AccountChipModel;
  testId: "mc-usage-chip" | "mc-tile-account-chip";
  variant: "tile" | "strip";
  key?: string;
}) {
  return (
    <span
      key={key}
      className={`mc-usage-chip mc-usage-chip--${chip.tone} mc-usage-chip--${variant}`}
      data-testid={testId}
      data-account-id={chip.accountId}
      data-provider={chip.provider}
      data-tone={chip.tone}
      data-state={chip.state}
      data-window="weekly"
      title={chip.ariaLabel}
      aria-label={chip.ariaLabel}
    >
      <span className="mc-usage-chip-summary">{chip.summary}</span>
    </span>
  );
}

export function TileAccountChip({
  profileId,
  roster,
  now = Date.now(),
}: {
  profileId?: string | null;
  roster?: UsageRoster | null;
  now?: number;
}) {
  const source = roster ?? cachedRoster;
  if (!source) return null;
  const chip = tileAccountForProfile(source, profileId, now);
  if (!chip) return null;
  return AccountChipView({ chip, testId: "mc-tile-account-chip", variant: "tile" });
}

/**
 * One account's full quota, as the expanded strip shows it. Exported so a test
 * can render the REAL row and read its markup, rather than asserting against
 * this file's own source text.
 */
export function AccountDetailRow({ chip, key }: { chip: AccountChipModel; key?: string }) {
  return (
    <div
      key={key}
      className="mc-usage-detail-row"
      data-testid="mc-usage-detail-row"
      data-account-id={chip.accountId}
      data-provider={chip.provider}
      data-state={chip.state}
    >
      <span className="mc-usage-detail-name">{chip.accountName}</span>
      <span className="mc-usage-detail-state" data-testid="mc-usage-detail-state">
        {chip.stateLabel}
      </span>
      {chip.windows.map((window) => (
        <span
          key={window.key}
          className={`mc-usage-detail-window mc-usage-detail-window--${window.present ? "present" : "absent"}`}
          data-testid="mc-usage-detail-window"
          data-window={window.key}
          data-present={window.present ? "true" : "false"}
        >
          {window.detail}
        </span>
      ))}
      {chip.reason ? (
        <span className="mc-usage-detail-reason" data-testid="mc-usage-detail-reason">
          {chip.reason}
        </span>
      ) : null}
      {chip.cappedDetail ? (
        <span className="mc-usage-detail-capped" data-testid="mc-usage-detail-capped">
          {chip.cappedDetail}
        </span>
      ) : null}
      {chip.ageNote ? (
        <span className="mc-usage-detail-age" data-testid="mc-usage-detail-age">
          {chip.ageNote}
        </span>
      ) : null}
      {chip.blindNote ? (
        <span className="mc-usage-detail-blind" data-testid="mc-usage-detail-blind">
          {chip.blindNote}
        </span>
      ) : null}
    </div>
  );
}

export function UsageStrip({
  client,
  now = Date.now,
  active = true,
}: UsageStripProps) {
  const api = client ?? defaultClient;
  const [view, setView] = useState<StripView>({ kind: "idle" });
  const [open, setOpen] = useState<boolean>(readStoredOpen);

  async function load(force: boolean): Promise<UsageRoster | null> {
    try {
      const roster = force ? await api.refreshUsageRoster() : await api.getUsageRoster();
      // A current roster must still replace a tile's previous "ok" with "stale" after a failure.
      if ((rosterAgeMs(roster) ?? 0) <= USAGE_OLD_MS) publishUsageRoster(roster);
      if (!roster.accounts.length) {
        setView({ kind: "empty" });
        return roster;
      }
      setView({ kind: "roster", roster });
      return roster;
    } catch (err) {
      publishUsageRoster(null);
      if (isQuietUnavailable(err)) {
        setView({ kind: "unavailable" });
        return null;
      }
      setView({ kind: "unavailable" });
      return null;
    }
  }

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let round = 0;
    let reread: ReturnType<typeof setTimeout> | null = null;
    const read = async (mine: number, attempt: number): Promise<void> => {
      const roster = await load(false);
      if (stopped || mine !== round || !roster || !refreshIsBehind(roster)) return;
      const wait = USAGE_REREAD_DELAYS_MS[attempt];
      if (wait === undefined) return;
      reread = setTimeout(() => void read(mine, attempt + 1), wait);
    };
    const start = (): void => {
      if (reread) clearTimeout(reread);
      reread = null;
      round += 1;
      void read(round, 0);
    };
    start();
    const timer = setInterval(start, USAGE_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      if (reread) clearTimeout(reread);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, api]);

  const nowMs = now();
  const oldLabel = view.kind === "roster" ? oldReadingLabel(view.roster) : null;
  const chips =
    view.kind === "roster"
      ? sortAccounts(view.roster.accounts).map((account) =>
          accountChipModel(account, view.roster.profiles, nowMs, Date.parse(view.roster.at)),
        )
      : [];

  return (
    <div
      className="mc-usage-strip"
      data-testid="mc-usage-strip"
      data-expanded={open ? "true" : "false"}
    >
      <div className="mc-usage-strip-row">
        {chips.length ? (
          <button
            type="button"
            className="mc-usage-toggle"
            data-testid="mc-usage-toggle"
            aria-expanded={open}
            aria-controls="mc-usage-detail"
            aria-label={open ? "Hide account quota detail" : "Show account quota detail"}
            onClick={() => {
              const next = !open;
              setOpen(next);
              writeStoredOpen(next);
            }}
          >
            {open ? "▾ Quota" : "▸ Quota"}
          </button>
        ) : null}
        {oldLabel ? (
          <span
            className="mc-usage-age"
            data-testid="mc-usage-age"
            title="Open Quota for details about each account."
          >
            {oldLabel}
          </span>
        ) : null}
        {view.kind === "unavailable" ? (
          <span className="mc-usage-unavailable" data-testid="mc-usage-unavailable">
            usage unavailable
          </span>
        ) : view.kind === "empty" ? (
          <span className="mc-usage-empty" data-testid="mc-usage-empty">
            usage: no metered accounts
          </span>
        ) : chips.length ? (
          <div className="mc-usage-chips">
            {chips.map((chip) =>
              AccountChipView({
                key: chip.accountId,
                chip,
                testId: "mc-usage-chip",
                variant: "strip",
              }),
            )}
          </div>
        ) : null}
        <button
          type="button"
          className="mc-usage-refresh"
          data-testid="mc-usage-refresh"
          aria-label="Refresh usage"
          onClick={() => void load(true)}
        >
          Refresh
        </button>
      </div>
      {open && chips.length ? (
        <div className="mc-usage-detail" id="mc-usage-detail" data-testid="mc-usage-detail">
          {chips.map((chip) => AccountDetailRow({ key: chip.accountId, chip }))}
        </div>
      ) : null}
    </div>
  );
}
