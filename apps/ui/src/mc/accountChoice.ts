import { normPath } from "./projectModel";
import type { RailProfile } from "./railLabel";
import { policyPrimaryFor } from "./seatPresentation";

/**
 * Account choice (the maintainer, 2026-09-23): the UI never offers a model. A seat runs
 * the harness's default profile (model + effort) and, for the harnesses the
 * Bridge has accounts for, the one Account the maintainer picks. The rail's Accounts
 * dialog sets the per-provider primary (the policy); the roster row's Account
 * dropdown makes an explicit per-seat choice in its own localStorage key.
 * The Bridge injects the account from `account_id` on pty_start.
 */

/** The public shape of a GET /accounts row the UI needs. */
export type AccountOption = { id: string; label: string; provider: string };

/** Harnesses whose CLI logs in to a Bridge-managed account. */
export const ACCOUNT_HARNESSES: readonly string[] = ["claude", "codex"];

export function harnessHasAccounts(harness: string | null | undefined): boolean {
  return !!harness && ACCOUNT_HARNESSES.includes(harness);
}

/** Only the accounts whose provider IS the harness ("Claude Work" never for codex). */
export function accountsForHarness(
  accounts: readonly AccountOption[] | undefined,
  harness: string | null | undefined,
): AccountOption[] {
  if (!harnessHasAccounts(harness) || !accounts) return [];
  return accounts.filter((account) => account.provider === harness);
}

/** The house default: `claude_personal` for claude, `codex_personal` for codex. */
export function defaultAccountId(harness: string): string {
  return `${harness}_personal`;
}

/**
 * The account a launch uses, in the maintainer's order (2026-09-24): the seat's
 * explicit Account pick from the roster dropdown (the seatChoice key, passed
 * as `storedId`), then the rail policy's `primary` for the provider — the
 * `policyPrimary` argument, else the cached roster's policy — when it is
 * loaded and the account exists, then the harness default, then the first
 * account the store offers. Null for a harness without accounts. Before the
 * store has loaded (empty list — Default fleet fires right after boot),
 * claude/codex still get the remembered id, else the harness default: a tile
 * on the default account is on an account, and its title says so.
 */
/** Which branch of next-launch account resolution won. */
export type AccountChoiceSource =
  | "seat-choice"
  | "account-policy"
  | "harness-default"
  | "first-account"
  | "remembered-unloaded"
  | "default-unloaded";

/**
 * resolveAccountId with provenance: the same precedence as documented
 * above, plus which branch won so worker details can cite its source.
 * resolveAccountId delegates here, so the two cannot diverge.
 */
export function resolveAccountIdWithSource(
  accounts: readonly AccountOption[] | undefined,
  harness: string | null | undefined,
  storedId: string | null | undefined,
  policyPrimary?: string | null,
): { id: string | null; source: AccountChoiceSource | null } {
  if (!harnessHasAccounts(harness)) return { id: null, source: null };
  const options = accountsForHarness(accounts, harness);
  if (options.length === 0) {
    const stored = storedId?.trim();
    if (stored && stored.startsWith(`${harness}_`)) return { id: stored, source: "remembered-unloaded" };
    return { id: defaultAccountId(harness as string), source: "default-unloaded" };
  }
  if (storedId && options.some((account) => account.id === storedId)) {
    return { id: storedId, source: "seat-choice" };
  }
  const primary = policyPrimary === undefined ? policyPrimaryFor(harness) : policyPrimary;
  if (primary && options.some((account) => account.id === primary)) {
    return { id: primary, source: "account-policy" };
  }
  const fallback = defaultAccountId(harness as string);
  if (options.some((account) => account.id === fallback)) {
    return { id: fallback, source: "harness-default" };
  }
  return { id: options[0].id, source: "first-account" };
}

export function resolveAccountId(
  accounts: readonly AccountOption[] | undefined,
  harness: string | null | undefined,
  storedId: string | null | undefined,
  policyPrimary?: string | null,
): string | null {
  return resolveAccountIdWithSource(accounts, harness, storedId, policyPrimary).id;
}

export function accountLabel(
  accounts: readonly AccountOption[] | undefined,
  accountId: string | null | undefined,
): string {
  if (!accountId) return "";
  return accounts?.find((account) => account.id === accountId)?.label?.trim() || accountId;
}

/**
 * "Claude Work" → "Work", "Codex Personal 2" → "Personal 2": tile titles already
 * say the harness, so the account's own word is what is added. A label that
 * is only the provider word stays as it is.
 */
export function accountShortLabel(label: string, harness?: string | null): string {
  const trimmed = label.trim();
  if (!trimmed) return "";
  const providerWord = (harness ?? trimmed.split(/\s+/)[0]).toLowerCase();
  // An account ID standing in for a label (store not loaded yet): humanize
  // its suffix, "codex_personal_2" -> "Personal 2".
  if (trimmed.toLowerCase().startsWith(`${providerWord}_`)) {
    const suffix = trimmed.slice(providerWord.length + 1);
    return suffix
      .split("_")
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ") || trimmed;
  }
  const rest = trimmed.replace(new RegExp(`^${providerWord}\\s+`, "i"), "");
  return rest || trimmed;
}

/** Seat title with its account: "claude · w2 · Work". */
export function tileTitleWithAccount(harness: string, folderLeaf: string, accountShort: string): string {
  const parts = [harness, folderLeaf];
  if (accountShort) parts.push(accountShort);
  return parts.join(" · ");
}

export function folderLeaf(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
}

/**
 * The harness's default profile: the profile on that harness whose id IS the
 * harness name ("codex"), else the first one.
 */
export function defaultWorkerProfile(
  profiles: readonly RailProfile[],
  harness: string | null | undefined,
): RailProfile | null {
  if (!harness) return null;
  const group = profiles.filter((profile) => profile.harness === harness);
  if (group.length === 0) return null;
  return group.find((profile) => profile.id === harness) ?? group[0];
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storageOrNull(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function seatAccountStorageKey(folder: string): string {
  return `meridian.account.seat.${normPath(folder)}`;
}

/**
 * The explicit per-seat choice key (2026-09-24): written only when the maintainer
 * deliberately picks an account (the roster dropdown, Add worker, the spawn
 * popover). Launches that merely resolved a default no longer write a seat
 * key, so the legacy key above — filled by those launches — is not
 * authoritative for resolution anymore.
 */
export function seatChoiceStorageKey(folder: string): string {
  return `meridian.account.seatChoice.${normPath(folder)}`;
}

function readKey(key: string, storage?: StorageLike): string | null {
  try {
    const value = storageOrNull(storage)?.getItem(key);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string | null, storage?: StorageLike): void {
  try {
    const store = storageOrNull(storage);
    if (!store) return;
    if (value) store.setItem(key, value);
    else store.removeItem(key);
  } catch {
    // storage blocked: the choice simply does not persist
  }
}

/**
 * The seat's explicit Account pick (the seatChoice key). Open, Reopen,
 * Restart and the tile titles resolve from this; the legacy launch-written
 * key no longer counts.
 */
export function readSeatAccountChoice(folder: string, storage?: StorageLike): string | null {
  return readKey(seatChoiceStorageKey(folder), storage);
}

export function readSeatAccountId(folder: string, storage?: StorageLike): string | null {
  return readSeatAccountChoice(folder, storage);
}

export function writeSeatAccountId(folder: string, accountId: string | null, storage?: StorageLike): void {
  writeKey(seatChoiceStorageKey(folder), accountId, storage);
}

/**
 * The remembered account for a tile on reattach/revive: the explicit pick,
 * else the legacy per-folder key a pre-2026-09-24 launch left behind. Only a
 * harness with accounts gets one — a cmd tile at the project root must not
 * inherit the root's Claude choice.
 */
export function readRememberedAccountId(
  folder: string,
  harness: string | null | undefined,
  storage?: StorageLike,
): string | null {
  if (!harnessHasAccounts(harness)) return null;
  return (
    readKey(seatChoiceStorageKey(folder), storage) ??
    readKey(seatAccountStorageKey(folder), storage)
  );
}
