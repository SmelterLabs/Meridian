import type { AccountOption } from "./accountChoice";
import type { RailProfile } from "./railLabel";

/** One provider row of the GET /accounts policy, reduced to what launches need. */
export type AccountPolicyRow = {
  readonly provider: string;
  readonly primary: string;
  readonly fallbackOrder: readonly string[];
  readonly automaticFallback: boolean;
};

/** The Accounts settings' policy, cached where the accounts list lives. */
export type AccountPolicyLite = {
  readonly enabled: boolean;
  readonly policies: readonly AccountPolicyRow[];
};

/**
 * What a terminal launch and a tile title read: the saved profiles, the
 * Bridge-managed accounts and the per-provider account policy. The rail's
 * poll publishes it; everything else reads the cached copy.
 */
export type LaunchRosterSnapshot = {
  profiles: RailProfile[];
  /** GET /accounts rows the Account pickers and tile titles read. */
  accounts?: AccountOption[];
  /** GET /accounts policy: the per-provider primary launches resolve under. */
  accountPolicy?: AccountPolicyLite | null;
};

let cachedRoster: LaunchRosterSnapshot = {
  profiles: [],
  accounts: [],
  accountPolicy: null,
};
const rosterListeners = new Set<() => void>();

export function sameShallowRecords<T extends object>(
  left: readonly T[],
  right: readonly T[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((record, index) => {
    const other = right[index];
    const keys = new Set([...Object.keys(record), ...Object.keys(other)]);
    return [...keys].every((key) =>
      Object.is(
        (record as Record<string, unknown>)[key],
        (other as Record<string, unknown>)[key],
      ),
    );
  });
}

function sameRosterSnapshot(left: LaunchRosterSnapshot, right: LaunchRosterSnapshot): boolean {
  const leftPolicy = left.accountPolicy;
  const rightPolicy = right.accountPolicy;
  return (
    sameShallowRecords(left.profiles, right.profiles) &&
    sameShallowRecords(left.accounts ?? [], right.accounts ?? []) &&
    (leftPolicy?.enabled === rightPolicy?.enabled) &&
    sameShallowRecords(leftPolicy?.policies ?? [], rightPolicy?.policies ?? [])
  );
}

export function publishLaunchRoster(next: LaunchRosterSnapshot): void {
  // Empty arrays are authoritative data and clear the cache. An omitted
  // accounts field means the read failed or never ran, so the last known
  // list stands; the rail likewise never stores a profiles read it failed
  // to fetch, so a profiles array here is always a real answer.
  const accounts = next.accounts === undefined ? cachedRoster.accounts ?? [] : next.accounts;
  const accountPolicy = next.accountPolicy ?? cachedRoster.accountPolicy ?? null;
  const nextRoster: LaunchRosterSnapshot = { profiles: next.profiles, accounts, accountPolicy };
  if (sameRosterSnapshot(cachedRoster, nextRoster)) return;
  cachedRoster = nextRoster;
  for (const listener of [...rosterListeners]) listener();
}

export function getCachedLaunchRoster(): LaunchRosterSnapshot {
  return cachedRoster;
}

export function subscribeLaunchRoster(listener: () => void): () => void {
  rosterListeners.add(listener);
  return () => {
    rosterListeners.delete(listener);
  };
}

export function resetLaunchRosterForTesting(): void {
  cachedRoster = { profiles: [], accountPolicy: null };
  rosterListeners.clear();
}

/**
 * The provider's policy primary from the cached roster policy: null until the
 * policy has loaded, or when account routing is switched off.
 */
export function policyPrimaryFor(harness: string | null | undefined): string | null {
  const accountPolicy = getCachedLaunchRoster().accountPolicy;
  if (!accountPolicy?.enabled) return null;
  const provider = typeof harness === "string" ? harness.trim().toLowerCase() : "";
  if (!provider) return null;
  return accountPolicy.policies.find((row) => row.provider === provider)?.primary ?? null;
}
