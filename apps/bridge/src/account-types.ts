export type AccountProvider = "codex" | "claude";

export type AccountId = `${AccountProvider}_${string}`;

export interface AccountEntry {
  id: AccountId;
  provider: AccountProvider;
  label: string;
}

export type AccountChange =
  | { action: "add"; provider: AccountProvider; label: string }
  | { action: "rename"; id: AccountId; label: string }
  | { action: "remove"; id: AccountId };

export type AccountState =
  | "ready"
  | "exhausted"
  /** The provider refused the account itself: its subscription ended or a payment did not go through. */
  | "payment_required"
  | "login_required"
  | "temporary_failure"
  | "unknown"
  | "disabled";

export interface ProviderPolicy {
  provider: AccountProvider;
  primary: AccountId;
  fallbackOrder: AccountId[];
  automaticFallback: boolean;
}

export interface AccountPolicyDocument {
  schemaVersion: 1;
  revision: number;
  /** Compatibility for older clients. Always true on output. */
  enabled?: boolean;
  policies: ProviderPolicy[];
}

export interface PublicAccount extends AccountEntry {
  state: AccountState;
  checkedAt: string | null;
  resetAt: string | null;
  identityVerified: boolean;
  heldUntil?: string | null;
}

export interface AccountHealthRecord {
  readonly state: AccountState;
  readonly checkedAt: string | null;
  /** When the provider said the account can be used again; null when it did not say. */
  readonly resetAt: string | null;
  readonly identityVerified: boolean;
  /**
   * Set when a real request failed on the account (usage limit, refused payment, expired login): until
   * this time nothing uses the account automatically and no sign-in check changes its state. A sign-in
   * check only proves the login, so alone it must not put a refused account back in use. The hold ends
   * when a real request succeeds, when the person presses Verify or makes the account primary again, or
   * when this time passes (the provider's reset time, else a retry interval).
   */
  readonly heldUntil?: string | null;
}

/** States a real request leaves behind. Each is held until `heldUntil`, then tried again. */
export function isHeldState(state: AccountState): boolean {
  return state === "exhausted" || state === "payment_required" || state === "login_required";
}

/** Whether a failed request's hold on an account is still running. */
export function accountHeld(account: { heldUntil?: string | null }, now: number): boolean {
  const until = account.heldUntil ? Date.parse(account.heldUntil) : Number.NaN;
  return Number.isFinite(until) && now < until;
}

/**
 * Whether work may be started on an account without a person choosing it: its login is verified, and it is
 * ready, or its usage limit or payment refusal was held until a time that has now passed. The second case
 * needs no write and no check: the next real request is the check, and it marks the account again if the
 * provider still refuses.
 */
export function accountAvailable(
  account: { state: AccountState; identityVerified: boolean; heldUntil?: string | null } | undefined, now: number,
): boolean {
  if (!account?.identityVerified) return false;
  if (account.state === "ready") return true;
  if (account.state !== "exhausted" && account.state !== "payment_required") return false;
  const until = account.heldUntil ? Date.parse(account.heldUntil) : Number.NaN;
  return Number.isFinite(until) && now >= until;
}

/**
 * Non-secret directory selector: the env var that points a child process at
 * an account's credential home. The value is resolved from allowlisted homes,
 * never from browser input.
 */
export const CODEX_DIRECTORY_SELECTOR = "CODEX_HOME" as const;
export const CLAUDE_DIRECTORY_SELECTOR = "CLAUDE_CONFIG_DIR" as const;
export type AccountDirectorySelector =
  | typeof CODEX_DIRECTORY_SELECTOR
  | typeof CLAUDE_DIRECTORY_SELECTOR;

export interface AccountManager {
  getPolicy(): Promise<AccountPolicyDocument>;
  savePolicy(
    proposed: AccountPolicyDocument,
    expectedRevision: number,
  ): Promise<AccountPolicyDocument>;
  changeAccount?(change: AccountChange, expectedRevision: number): Promise<{
    policy: AccountPolicyDocument;
    id: AccountId;
  }>;
  getAccounts(): Promise<PublicAccount[]>;
  updateAccountHealth(
    accountId: AccountId,
    update: Partial<AccountHealthRecord>,
  ): Promise<PublicAccount>;
}

// Import the implicit roster of a version-one policy and recognize its ids in saved sessions.
export const LEGACY_ACCOUNTS: readonly AccountEntry[] = [
  { id: "codex_personal", provider: "codex", label: "Personal" },
  { id: "codex_work_1", provider: "codex", label: "Codex Work 1" },
  { id: "claude_personal", provider: "claude", label: "Personal" },
  { id: "claude_personal_2", provider: "claude", label: "Personal 2" },
  { id: "claude_work", provider: "claude", label: "Work" },
  { id: "claude_work_2", provider: "claude", label: "Work 2" },
] as const;

export const DEFAULT_ACCOUNTS = LEGACY_ACCOUNTS.filter((row) => row.id.endsWith("_personal"));

export const DEFAULT_ACCOUNT_POLICY: AccountPolicyDocument = {
  schemaVersion: 1,
  revision: 1,
  enabled: true,
  policies: [
    {
      provider: "codex",
      primary: "codex_personal",
      fallbackOrder: [],
      automaticFallback: false,
    },
    {
      provider: "claude",
      primary: "claude_personal",
      fallbackOrder: [],
      automaticFallback: false,
    },
  ],
};

/** Syntax only. Authorization requires membership in the stored roster. */
export function isAccountId(id: unknown): id is AccountId {
  return typeof id === "string" && (
    /^(codex|claude)_[a-f0-9]{32}$/.test(id) ||
    LEGACY_ACCOUNTS.some((account) => account.id === id)
  );
}

export function isAccountLabel(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && value.length >= 1 && value.length <= 64 &&
    !/[\x00-\x1f\x7f\\/:=]|\b(?:sk-|bearer\s|basic\s|CODEX_HOME\b|CLAUDE_CONFIG_DIR\b)/i.test(value);
}

export function isAccountProvider(
  provider: string,
): provider is AccountProvider {
  return provider === "codex" || provider === "claude";
}

export function isAccountState(state: string): state is AccountState {
  return (
    state === "ready" ||
    state === "exhausted" ||
    state === "payment_required" ||
    state === "login_required" ||
    state === "temporary_failure" ||
    state === "unknown" ||
    state === "disabled"
  );
}

export function getProviderForAccountId(id: AccountId): AccountProvider {
  if (!isAccountId(id)) throw new Error("Unknown account ID");
  return id.startsWith("codex_") ? "codex" : "claude";
}

export function directorySelectorForProvider(
  provider: AccountProvider,
): AccountDirectorySelector {
  return provider === "codex"
    ? CODEX_DIRECTORY_SELECTOR
    : CLAUDE_DIRECTORY_SELECTOR;
}
