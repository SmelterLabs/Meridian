export type ChatHarness = "claude" | "codex" | "grok" | "antigravity" | "opencode" | "muse";

/** One canonical row per harness. */
export type ChatHarnessEntry = {
  /** The one display name for this harness. `harnessDisplayName` reads it, and
   *  every rail/tab/badge label in the app goes through that function. */
  readonly label: string;
};

/**
 * THE harness registry. One declaration; every site that used to ask "which
 * harnesses exist" derives from it.
 *
 * The enforcement is the `satisfies Record<ChatHarness, ChatHarnessEntry>`:
 * adding a member to `ChatHarness` without adding its row here is a COMPILE
 * error, and every derived list below is produced from these keys rather than
 * retyped.
 */
export const CHAT_HARNESSES = {
  claude: { label: "Claude" },
  codex: { label: "Codex" },
  grok: { label: "Grok" },
  antigravity: { label: "Antigravity" },
  opencode: { label: "Opencode" },
  muse: { label: "Muse" },
} as const satisfies Record<ChatHarness, ChatHarnessEntry>;

/** Canonical order for anything that RENDERS the harnesses (the spawn popover
 *  rows). Object key order is the declaration order above. */
export const CHAT_HARNESS_IDS = Object.keys(CHAT_HARNESSES) as readonly ChatHarness[];

/** Runtime narrowing for values that arrive as `string`/`unknown` — bus
 *  payloads, restored workspace JSON, dockview panel params. */
export function isChatHarness(value: unknown): value is ChatHarness {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(CHAT_HARNESSES, value)
  );
}

/** `isChatHarness` in the shape the call sites actually wanted: the narrowed
 *  harness, or null. */
export function asChatHarness(value: unknown): ChatHarness | null {
  return isChatHarness(value) ? value : null;
}

export type AccountProvider = "codex" | "claude";

export type AccountId = `${AccountProvider}_${string}`;

export type SingleProvider = "opencode" | "grok" | "antigravity" | "muse";

export interface SingleLoginStatus {
  provider: SingleProvider;
  installed: boolean;
  authentication: "configured" | "missing" | "unknown";
}

export type AccountState =
  | "ready"
  | "exhausted"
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
  heldUntil?: string | null;
}
