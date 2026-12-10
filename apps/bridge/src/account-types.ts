export type AccountProvider = "codex" | "claude";

export type AccountId =
  | "codex_personal"
  | "codex_work_1"
  | "claude_personal"
  | "claude_personal_2"
  | "claude_work"
  | "claude_work_2";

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
  enabled: boolean;
  policies: ProviderPolicy[];
}

export interface PublicAccount {
  id: AccountId;
  provider: AccountProvider;
  label: string;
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
  getAccounts(): Promise<PublicAccount[]>;
  updateAccountHealth(
    accountId: AccountId,
    update: Partial<AccountHealthRecord>,
  ): Promise<PublicAccount>;
}

export const CODEX_ACCOUNT_IDS: readonly AccountId[] = [
  "codex_personal",
  "codex_work_1",
] as const;

export const CLAUDE_ACCOUNT_IDS: readonly AccountId[] = [
  "claude_personal",
  "claude_personal_2",
  "claude_work",
  "claude_work_2",
] as const;

export const KNOWN_ACCOUNTS: readonly {
  readonly id: AccountId;
  readonly provider: AccountProvider;
  readonly label: string;
}[] = [
  { id: "codex_personal", provider: "codex", label: "Personal" },
  { id: "codex_work_1", provider: "codex", label: "Codex Work 1" },
  { id: "claude_personal", provider: "claude", label: "Personal" },
  { id: "claude_personal_2", provider: "claude", label: "Personal 2" },
  { id: "claude_work", provider: "claude", label: "Work" },
  { id: "claude_work_2", provider: "claude", label: "Work 2" },
] as const;

export const DEFAULT_ACCOUNT_POLICY: AccountPolicyDocument = {
  schemaVersion: 1,
  revision: 1,
  enabled: false,
  policies: [
    {
      provider: "codex",
      primary: "codex_personal",
      fallbackOrder: ["codex_work_1"],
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

function isClaudeAccountId(id: string): boolean {
  return CLAUDE_ACCOUNT_IDS.some((known) => known === id);
}

export function isAccountId(id: string): id is AccountId {
  return (
    id === "codex_personal" ||
    id === "codex_work_1" ||
    isClaudeAccountId(id)
  );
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
  if (id === "codex_personal" || id === "codex_work_1") {
    return "codex";
  }
  if (isClaudeAccountId(id)) {
    return "claude";
  }
  throw new Error(`Unknown account ID: ${id}`);
}

export function directorySelectorForProvider(
  provider: AccountProvider,
): AccountDirectorySelector {
  return provider === "codex"
    ? CODEX_DIRECTORY_SELECTOR
    : CLAUDE_DIRECTORY_SELECTOR;
}
