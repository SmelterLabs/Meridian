import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scrubChildEnv } from "./bounded-spawn.js";
import { childPathEnv } from "./child-env.js";
import { assertAccountHomeLeaseValid, createAccountHomeLease, createCodexAccountLease, validateAccountHomeWithRoot, validateAllowlistedRoot, } from "./codex-home.js";
import { accountAvailable, CLAUDE_DIRECTORY_SELECTOR, CODEX_DIRECTORY_SELECTOR, getProviderForAccountId, isAccountId, } from "./account-types.js";
export class AccountBindingError extends Error {
    constructor(message) {
        super(message);
        this.name = "AccountBindingError";
    }
}
/** The accounts work may move between by itself, in order: the primary, then the fallback order when
 *  automatic fallback is on. An account outside this list ("Manual only") is never used automatically. */
export function automaticAccountOrder(policy) {
    return policy.automaticFallback ? [policy.primary, ...policy.fallbackOrder] : [policy.primary];
}
/**
 * The account a new session starts on: the first in the automatic order that is available, so work goes
 * back to the primary as soon as it can serve again. The preferred order is never rewritten. A session
 * that is already running keeps its account until its turn ends or the account fails it (see
 * `rollOverAccount` in project-chat.ts, which moves the same turn on).
 */
export function launchAccountId(policy, accounts, registry, now = Date.now()) {
    if (!policy.automaticFallback || !policy.fallbackOrder.length || !registry)
        return policy.primary;
    for (const id of automaticAccountOrder(policy)) {
        const account = accounts.find((row) => row.id === id && row.provider === policy.provider);
        if (!accountAvailable(account, now))
            continue;
        if (registry.resolve(id))
            return id;
    }
    // With no verified alternative, keep the original selection and let the CLI report its status.
    return policy.primary;
}
function wrapBindingError(fn) {
    try {
        return fn();
    }
    catch (error) {
        if (error instanceof AccountBindingError)
            throw error;
        throw new AccountBindingError(error instanceof Error ? error.message : String(error));
    }
}
export function assertAllowlistedHome(home, allowlistedRoots) {
    return wrapBindingError(() => validateAccountHomeWithRoot(home, allowlistedRoots).validatedHome);
}
export function createClaudeAccountLease(options) {
    const lease = wrapBindingError(() => createAccountHomeLease({
        accountId: options.accountId,
        home: options.claudeHome,
        allowlistedRoots: options.allowlistedRoots,
    }));
    return Object.freeze({
        ...lease,
        accountId: options.accountId,
        claudeHome: lease.home,
    });
}
export function assertClaudeAccountLeaseValid(lease) {
    wrapBindingError(() => assertAccountHomeLeaseValid(lease));
}
export function createAccountBindingRegistry(bindings, options) {
    if (!options.allowlistedRoots || options.allowlistedRoots.length === 0) {
        throw new AccountBindingError("allowlisted roots are required");
    }
    const roots = options.allowlistedRoots.map((r) => wrapBindingError(() => validateAllowlistedRoot(r)));
    const homes = new Map();
    for (const binding of bindings) {
        if (!isAccountId(binding.accountId)) {
            throw new AccountBindingError("unknown account id in binding registry");
        }
        if (homes.has(binding.accountId)) {
            throw new AccountBindingError("duplicate account id in binding registry");
        }
        homes.set(binding.accountId, assertAllowlistedHome(binding.home, roots));
    }
    return {
        resolve(accountId) {
            return homes.get(accountId);
        },
        allowlistedRoots() {
            return roots;
        },
    };
}
/**
 * Keep validated bindings for the lifetime of the process while admitting
 * newly created account homes through the same allowlist checks on refresh.
 */
export function createDiscoveringAccountBindingRegistry(options) {
    if (!options.allowlistedRoots || options.allowlistedRoots.length === 0) {
        throw new AccountBindingError("allowlisted roots are required");
    }
    const roots = options.allowlistedRoots.map((root) => wrapBindingError(() => validateAllowlistedRoot(root)));
    const homes = new Map();
    const pendingProbe = new Set();
    const discover = () => {
        const seen = new Set();
        for (const binding of options.discover()) {
            if (!isAccountId(binding.accountId)) {
                throw new AccountBindingError("unknown account id in binding registry");
            }
            if (seen.has(binding.accountId)) {
                throw new AccountBindingError("duplicate account id in binding registry");
            }
            seen.add(binding.accountId);
            if (homes.has(binding.accountId))
                continue;
            try {
                homes.set(binding.accountId, assertAllowlistedHome(binding.home, roots));
                pendingProbe.add(binding.accountId);
            }
            catch (error) {
                if (!(error instanceof AccountBindingError))
                    throw error;
            }
        }
        // A removed account must stop resolving even when its credential folder remains.
        for (const id of homes.keys()) {
            if (!seen.has(id)) {
                homes.delete(id);
                pendingProbe.delete(id);
            }
        }
    };
    const rediscover = () => {
        discover();
        const newlyBound = [...pendingProbe];
        pendingProbe.clear();
        return newlyBound;
    };
    return {
        resolve(accountId) {
            discover();
            return homes.get(accountId);
        },
        allowlistedRoots() {
            return roots;
        },
        rediscover,
    };
}
export function readClaudeSetupToken(home) {
    try {
        const text = readFileSync(join(home, "oauth-token.txt"), "utf8").trim();
        return text.startsWith("sk-ant-oat") ? text : null;
    }
    catch {
        return null;
    }
}
function buildClaudeChildEnvironment(home, base) {
    const stripped = scrubChildEnv(childPathEnv({ ...base }));
    delete stripped.CODEX_HOME;
    delete stripped.CODEX_ACCOUNT_ID;
    const setupToken = readClaudeSetupToken(home);
    return {
        ...stripped,
        CLAUDE_CONFIG_DIR: home,
        ...(setupToken ? { CLAUDE_CODE_OAUTH_TOKEN: setupToken } : {}),
    };
}
function buildCodexChildEnvironment(codexLease, base) {
    wrapBindingError(() => assertAccountHomeLeaseValid(codexLease));
    const env = scrubChildEnv(childPathEnv({ ...base }));
    delete env.CLAUDE_CONFIG_DIR;
    env.CODEX_HOME = codexLease.codexHome;
    env.CODEX_ACCOUNT_ID = codexLease.accountId;
    return env;
}
/**
 * Build the secret-scrubbed environment for an account identity probe. This is
 * intentionally the same provider binding used for real child execution.
 */
export function probeChildEnvironment(provider, home, base = process.env, accountId = provider === "claude" ? "claude_personal" : "codex_personal") {
    if (getProviderForAccountId(accountId) !== provider) {
        throw new AccountBindingError("account id does not match probe provider");
    }
    if (provider === "claude") {
        return buildClaudeChildEnvironment(home, base);
    }
    const codexLease = wrapBindingError(() => createCodexAccountLease({
        accountId,
        codexHome: home,
        allowlistedRoots: [dirname(home)],
    }));
    return buildCodexChildEnvironment(codexLease, base);
}
/**
 * Bind an account to its validated credential home (`CLAUDE_CONFIG_DIR` or
 * `CODEX_HOME`) and capture its filesystem lease.
 */
export function bindAccountRuntime(accountId, registry) {
    if (!isAccountId(accountId)) {
        throw new AccountBindingError("unknown account id");
    }
    const provider = getProviderForAccountId(accountId);
    const home = registry.resolve(accountId);
    if (!home) {
        throw new AccountBindingError("unknown account binding");
    }
    const validatedHome = assertAllowlistedHome(home, registry.allowlistedRoots());
    if (provider === "codex") {
        const codexLease = wrapBindingError(() => createCodexAccountLease({
            accountId,
            codexHome: validatedHome,
            allowlistedRoots: registry.allowlistedRoots(),
        }));
        return {
            accountId,
            provider: "codex",
            home: validatedHome,
            selector: CODEX_DIRECTORY_SELECTOR,
            codexLease,
        };
    }
    const claudeLease = createClaudeAccountLease({
        accountId,
        claudeHome: validatedHome,
        allowlistedRoots: registry.allowlistedRoots(),
    });
    return {
        accountId,
        provider: "claude",
        home: validatedHome,
        selector: CLAUDE_DIRECTORY_SELECTOR,
        claudeLease,
    };
}
//# sourceMappingURL=account-auth.js.map