import { policyPrimaryFor } from "./launchRoster";

/**
 * Account choice: for the CLIs the Bridge has accounts for, a terminal runs
 * under one account. Settings > Accounts sets the per-provider primary (the
 * policy); New terminal can pick another. The Bridge injects the account from
 * `account_id` on pty_start.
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
 * The account a launch uses: the explicit pick (`pickedId`), then the account
 * policy's primary for the provider (the `policyPrimary` argument, else the
 * cached roster's policy) when it is loaded and the account exists, then the
 * harness default, then the first account the store offers. Null for a harness
 * without accounts. Before the store has loaded (an empty list), claude and
 * codex still get the pick, else the harness default: a tile on the default
 * account is on an account, and its title says so.
 */
export function resolveAccountId(
  accounts: readonly AccountOption[] | undefined,
  harness: string | null | undefined,
  pickedId: string | null | undefined,
  policyPrimary?: string | null,
): string | null {
  if (!harnessHasAccounts(harness)) return null;
  const options = accountsForHarness(accounts, harness);
  if (options.length === 0) {
    const picked = pickedId?.trim();
    if (picked && picked.startsWith(`${harness}_`)) return picked;
    return defaultAccountId(harness as string);
  }
  if (pickedId && options.some((account) => account.id === pickedId)) return pickedId;
  const primary = policyPrimary === undefined ? policyPrimaryFor(harness) : policyPrimary;
  if (primary && options.some((account) => account.id === primary)) return primary;
  const fallback = defaultAccountId(harness as string);
  if (options.some((account) => account.id === fallback)) return fallback;
  return options[0].id;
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

/** Tile title with its account: "claude · meridian · Work". */
export function tileTitleWithAccount(harness: string, folderLeaf: string, accountShort: string): string {
  const parts = [harness, folderLeaf];
  if (accountShort) parts.push(accountShort);
  return parts.join(" · ");
}
