import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { scrubChildEnv } from "./bounded-spawn.js";
import { childPathEnv } from "./child-env.js";
import {
  assertAccountHomeLeaseValid,
  createAccountHomeLease,
  createCodexAccountLease,
  validateAccountHomeWithRoot,
  validateAllowlistedRoot,
  type AccountHomeLease,
  type CodexAccountLease,
} from "./codex-home.js";
import {
  type AccountId,
  type AccountProvider,
  type ProviderPolicy,
  type PublicAccount,
  type AccountDirectorySelector,
  accountAvailable,
  CLAUDE_DIRECTORY_SELECTOR,
  CODEX_DIRECTORY_SELECTOR,
  getProviderForAccountId,
  isAccountId,
} from "./account-types.js";

export class AccountBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountBindingError";
  }
}

export interface ClaudeAccountLease extends AccountHomeLease {
  readonly accountId: AccountId;
  readonly claudeHome: string;
}

export interface AccountBindingRegistry {
  resolve(accountId: AccountId): string | undefined;
  allowlistedRoots(): readonly string[];
  rediscover?(): readonly AccountId[];
}

/** The accounts work may move between by itself, in order: the primary, then the fallback order when
 *  automatic fallback is on. An account outside this list ("Manual only") is never used automatically. */
export function automaticAccountOrder(policy: ProviderPolicy): AccountId[] {
  return policy.automaticFallback ? [policy.primary, ...policy.fallbackOrder] : [policy.primary];
}

/**
 * The account a new session starts on: the first in the automatic order that is available, so work goes
 * back to the primary as soon as it can serve again. The preferred order is never rewritten. A session
 * that is already running keeps its account until its turn ends or the account fails it (see
 * `rollOverAccount` in project-chat.ts, which moves the same turn on).
 */
export function launchAccountId(
  policy: ProviderPolicy,
  accounts: readonly PublicAccount[],
  registry?: AccountBindingRegistry,
  now: number = Date.now(),
): AccountId {
  if (!policy.automaticFallback || !policy.fallbackOrder.length || !registry) return policy.primary;
  for (const id of automaticAccountOrder(policy)) {
    const account = accounts.find((row) => row.id === id && row.provider === policy.provider);
    if (!accountAvailable(account, now)) continue;
    if (registry.resolve(id)) return id;
  }
  // With no verified alternative, keep the original selection and let the CLI report its status.
  return policy.primary;
}

export interface BoundAccountRuntime {
  readonly accountId: AccountId;
  readonly provider: AccountProvider;
  readonly home: string;
  readonly selector: AccountDirectorySelector;
  readonly codexLease?: CodexAccountLease;
  readonly claudeLease?: ClaudeAccountLease;
}

function wrapBindingError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof AccountBindingError) throw error;
    throw new AccountBindingError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function assertAllowlistedHome(
  home: string,
  allowlistedRoots: readonly string[],
): string {
  return wrapBindingError(
    () => validateAccountHomeWithRoot(home, allowlistedRoots).validatedHome,
  );
}

export function createClaudeAccountLease(options: {
  readonly accountId: AccountId;
  readonly claudeHome: string;
  readonly allowlistedRoots: readonly string[];
}): ClaudeAccountLease {
  const lease = wrapBindingError(() =>
    createAccountHomeLease({
      accountId: options.accountId,
      home: options.claudeHome,
      allowlistedRoots: options.allowlistedRoots,
    }),
  );
  return Object.freeze({
    ...lease,
    accountId: options.accountId,
    claudeHome: lease.home,
  });
}

export function assertClaudeAccountLeaseValid(lease: ClaudeAccountLease): void {
  wrapBindingError(() => assertAccountHomeLeaseValid(lease));
}

export function createAccountBindingRegistry(
  bindings: ReadonlyArray<{ readonly accountId: AccountId; readonly home: string }>,
  options: { readonly allowlistedRoots: readonly string[] },
): AccountBindingRegistry {
  if (!options.allowlistedRoots || options.allowlistedRoots.length === 0) {
    throw new AccountBindingError("allowlisted roots are required");
  }
  const roots = options.allowlistedRoots.map((r) =>
    wrapBindingError(() => validateAllowlistedRoot(r)),
  );
  const homes = new Map<AccountId, string>();
  for (const binding of bindings) {
    if (!isAccountId(binding.accountId)) {
      throw new AccountBindingError("unknown account id in binding registry");
    }
    if (homes.has(binding.accountId)) {
      throw new AccountBindingError("duplicate account id in binding registry");
    }
    homes.set(
      binding.accountId,
      assertAllowlistedHome(binding.home, roots),
    );
  }
  return {
    resolve(accountId: AccountId): string | undefined {
      return homes.get(accountId);
    },
    allowlistedRoots(): readonly string[] {
      return roots;
    },
  };
}

/**
 * Keep validated bindings for the lifetime of the process while admitting
 * newly created account homes through the same allowlist checks on refresh.
 */
export function createDiscoveringAccountBindingRegistry(options: {
  readonly discover: () => ReadonlyArray<{ readonly accountId: AccountId; readonly home: string }>;
  readonly allowlistedRoots: readonly string[];
}): AccountBindingRegistry {
  if (!options.allowlistedRoots || options.allowlistedRoots.length === 0) {
    throw new AccountBindingError("allowlisted roots are required");
  }
  const roots = options.allowlistedRoots.map((root) =>
    wrapBindingError(() => validateAllowlistedRoot(root)),
  );
  const homes = new Map<AccountId, string>();
  const pendingProbe = new Set<AccountId>();

  const discover = (): void => {
    const seen = new Set<AccountId>();
    for (const binding of options.discover()) {
      if (!isAccountId(binding.accountId)) {
        throw new AccountBindingError("unknown account id in binding registry");
      }
      if (seen.has(binding.accountId)) {
        throw new AccountBindingError("duplicate account id in binding registry");
      }
      seen.add(binding.accountId);
      if (homes.has(binding.accountId)) continue;
      try {
        homes.set(binding.accountId, assertAllowlistedHome(binding.home, roots));
        pendingProbe.add(binding.accountId);
      } catch (error) {
        if (!(error instanceof AccountBindingError)) throw error;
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

  const rediscover = (): readonly AccountId[] => {
    discover();
    const newlyBound = [...pendingProbe];
    pendingProbe.clear();
    return newlyBound;
  };

  return {
    resolve(accountId: AccountId): string | undefined {
      discover();
      return homes.get(accountId);
    },
    allowlistedRoots(): readonly string[] {
      return roots;
    },
    rediscover,
  };
}

export function readClaudeSetupToken(home: string): string | null {
  try {
    const text = readFileSync(join(home, "oauth-token.txt"), "utf8").trim();
    return text.startsWith("sk-ant-oat") ? text : null;
  } catch {
    return null;
  }
}

function buildClaudeChildEnvironment(
  home: string,
  base: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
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

function buildCodexChildEnvironment(
  codexLease: CodexAccountLease,
  base: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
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
export function probeChildEnvironment(
  provider: AccountProvider,
  home: string,
  base: Readonly<NodeJS.ProcessEnv> = process.env,
  accountId: AccountId = provider === "claude" ? "claude_personal" : "codex_personal",
): NodeJS.ProcessEnv {
  if (getProviderForAccountId(accountId) !== provider) {
    throw new AccountBindingError("account id does not match probe provider");
  }
  if (provider === "claude") {
    return buildClaudeChildEnvironment(home, base);
  }
  const codexLease = wrapBindingError(() =>
    createCodexAccountLease({
      accountId,
      codexHome: home,
      allowlistedRoots: [dirname(home)],
    }),
  );
  return buildCodexChildEnvironment(codexLease, base);
}

/**
 * Bind an account to its validated credential home (`CLAUDE_CONFIG_DIR` or
 * `CODEX_HOME`) and capture its filesystem lease.
 */
export function bindAccountRuntime(
  accountId: AccountId,
  registry: AccountBindingRegistry,
): BoundAccountRuntime {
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
    const codexLease = wrapBindingError(() =>
      createCodexAccountLease({
        accountId,
        codexHome: validatedHome,
        allowlistedRoots: registry.allowlistedRoots(),
      }),
    );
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
