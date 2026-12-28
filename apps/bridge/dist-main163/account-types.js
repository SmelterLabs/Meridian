/** States a real request leaves behind. Each is held until `heldUntil`, then tried again. */
export function isHeldState(state) {
    return state === "exhausted" || state === "payment_required" || state === "login_required";
}
/** Whether a failed request's hold on an account is still running. */
export function accountHeld(account, now) {
    const until = account.heldUntil ? Date.parse(account.heldUntil) : Number.NaN;
    return Number.isFinite(until) && now < until;
}
/**
 * Whether work may be started on an account without a person choosing it: its login is verified, and it is
 * ready, or its usage limit or payment refusal was held until a time that has now passed. The second case
 * needs no write and no check: the next real request is the check, and it marks the account again if the
 * provider still refuses.
 */
export function accountAvailable(account, now) {
    if (!account?.identityVerified)
        return false;
    if (account.state === "ready")
        return true;
    if (account.state !== "exhausted" && account.state !== "payment_required")
        return false;
    const until = account.heldUntil ? Date.parse(account.heldUntil) : Number.NaN;
    return Number.isFinite(until) && now >= until;
}
/**
 * Non-secret directory selector: the env var that points a child process at
 * an account's credential home. The value is resolved from allowlisted homes,
 * never from browser input.
 */
export const CODEX_DIRECTORY_SELECTOR = "CODEX_HOME";
export const CLAUDE_DIRECTORY_SELECTOR = "CLAUDE_CONFIG_DIR";
// Import the implicit roster of a version-one policy and recognize its ids in saved sessions.
export const LEGACY_ACCOUNTS = [
    { id: "codex_personal", provider: "codex", label: "Personal" },
    { id: "codex_work_1", provider: "codex", label: "Codex Work 1" },
    { id: "claude_personal", provider: "claude", label: "Personal" },
    { id: "claude_personal_2", provider: "claude", label: "Personal 2" },
    { id: "claude_work", provider: "claude", label: "Work" },
    { id: "claude_work_2", provider: "claude", label: "Work 2" },
];
export const DEFAULT_ACCOUNTS = LEGACY_ACCOUNTS.filter((row) => row.id.endsWith("_personal"));
export const DEFAULT_ACCOUNT_POLICY = {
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
export function isAccountId(id) {
    return typeof id === "string" && (/^(codex|claude)_[a-f0-9]{32}$/.test(id) ||
        LEGACY_ACCOUNTS.some((account) => account.id === id));
}
export function isAccountLabel(value) {
    return typeof value === "string" && value === value.trim() && value.length >= 1 && value.length <= 64 &&
        !/[\x00-\x1f\x7f\\/:=]|\b(?:sk-|bearer\s|basic\s|CODEX_HOME\b|CLAUDE_CONFIG_DIR\b)/i.test(value);
}
export function isAccountProvider(provider) {
    return provider === "codex" || provider === "claude";
}
export function isAccountState(state) {
    return (state === "ready" ||
        state === "exhausted" ||
        state === "payment_required" ||
        state === "login_required" ||
        state === "temporary_failure" ||
        state === "unknown" ||
        state === "disabled");
}
export function getProviderForAccountId(id) {
    if (!isAccountId(id))
        throw new Error("Unknown account ID");
    return id.startsWith("codex_") ? "codex" : "claude";
}
export function directorySelectorForProvider(provider) {
    return provider === "codex"
        ? CODEX_DIRECTORY_SELECTOR
        : CLAUDE_DIRECTORY_SELECTOR;
}
//# sourceMappingURL=account-types.js.map