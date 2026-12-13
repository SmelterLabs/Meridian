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
}

export interface AccountHealthRecord {
  readonly state: AccountState;
  readonly checkedAt: string | null;
  readonly resetAt: string | null;
  readonly identityVerified: boolean;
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
