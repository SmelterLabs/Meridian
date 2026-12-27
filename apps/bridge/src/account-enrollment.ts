import { execFile as execFileCallback } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  bindAccountRuntime,
  probeChildEnvironment,
  type AccountBindingRegistry,
} from "./account-auth.js";
import {
  accountHeld,
  getProviderForAccountId,
  isAccountId,
  type AccountEntry,
  type AccountId,
  type AccountManager,
  type AccountProvider,
  type PublicAccount,
} from "./account-types.js";
import { spawnBoundedProcess, windowsCmdShimInvocation, type ProcessRunner } from "./bounded-spawn.js";

const execFile = promisify(execFileCallback);
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 64 * 1024;

const LEGACY_HOME_NAMES: Partial<Record<AccountId, string>> = {
  claude_personal: ".claude",
  claude_personal_2: ".claude-personal2",
  claude_work: ".claude-work",
  claude_work_2: ".claude-work2",
  codex_personal: ".codex",
  codex_work_1: ".codex-work1",
};

export type AccountHomeBinding = Readonly<{ accountId: AccountId; home: string }>;

export function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function isRealFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function accountHome(profile: string, id: AccountId): string {
  if (!isAccountId(id)) throw new Error("Invalid account id");
  return join(profile, LEGACY_HOME_NAMES[id] ?? `.meridian-${id}`);
}

export function defaultAccountHomeBindings(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = isRealDirectory,
  ids: readonly AccountId[] = Object.keys(LEGACY_HOME_NAMES).filter(isAccountId),
): { bindings: AccountHomeBinding[]; allowlistedRoots: string[] } {
  const userProfile = env.USERPROFILE?.trim() || env.HOME?.trim();
  if (!userProfile) return { bindings: [], allowlistedRoots: [] };
  const bindings = ids.flatMap((accountId) => {
    const home = accountHome(userProfile, accountId);
    return exists(home) ? [{ accountId, home }] : [];
  });
  return { bindings, allowlistedRoots: [userProfile] };
}

export interface ResolvedAccountProbeCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly shell: boolean;
}

function commandFromCandidate(command: string, args: readonly string[]): ResolvedAccountProbeCommand {
  return {
    command,
    args,
    shell: /\.(cmd|bat)$/i.test(command),
  };
}

export function resolveAccountProbeCommand(
  provider: AccountProvider,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): ResolvedAccountProbeCommand {
  const configured = provider === "claude" ? env.MERIDIAN_CLAUDE_CLI : env.MERIDIAN_CODEX_CLI;
  const commandName = provider === "claude" ? "claude" : "codex";
  const args = provider === "claude" ? ["auth", "status"] : ["login", "status"];
  if (configured?.trim()) return commandFromCandidate(configured.trim(), args);

  const npmShim = env.APPDATA ? join(env.APPDATA, "npm", `${commandName}.cmd`) : "";
  if (npmShim && exists(npmShim)) return commandFromCandidate(npmShim, args);

  const localBinary = env.USERPROFILE ? join(env.USERPROFILE, ".local", "bin", `${commandName}.exe`) : "";
  if (localBinary && exists(localBinary)) return commandFromCandidate(localBinary, args);
  return commandFromCandidate(commandName, args);
}

export interface ProbeRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type AccountProbeRun = (input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly shell: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}) => Promise<ProbeRunResult>;

function cliInvocation(command: string, args: readonly string[], shell: boolean) {
  return shell
    ? windowsCmdShimInvocation(command, args, process.env.SystemRoot ?? "")
    : { executable: command, args, windowsVerbatimArguments: false };
}

const defaultRun: AccountProbeRun = async ({ command, args, shell, env, timeoutMs }) => {
  try {
    const invocation = cliInvocation(command, args, shell);
    const result = await execFile(invocation.executable, [...invocation.args], {
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env,
      timeout: timeoutMs,
      maxBuffer: MAX_STDOUT_BYTES,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error: unknown) {
    const child = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof child.code === "number" ? child.code : 1,
      stdout: child.stdout ?? "",
      stderr: child.stderr ?? "",
    };
  }
};

export interface ProbeAccountIdentityInput {
  readonly accountId: AccountId;
  readonly provider: AccountProvider;
  readonly home: string;
  readonly run?: AccountProbeRun;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
}

export interface AccountIdentityProbe {
  readonly identityVerified: boolean;
  readonly state: "ready" | "login_required" | "temporary_failure";
  readonly email?: string;
}

export async function probeAccountIdentity(input: ProbeAccountIdentityInput): Promise<AccountIdentityProbe> {
  try {
    if (getProviderForAccountId(input.accountId) !== input.provider) {
      return { identityVerified: false, state: "temporary_failure" };
    }
    const env = input.env ?? process.env;
    const resolved = resolveAccountProbeCommand(input.provider, env, input.exists ?? isRealFile);
    const result = await (input.run ?? defaultRun)({
      ...resolved,
      env: probeChildEnvironment(input.provider, input.home, env, input.accountId),
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (input.provider === "codex") {
      const output = `${result.stdout}\n${result.stderr}`;
      if (/\bNot logged in\b/i.test(output) || /does not exist/i.test(output)) return { identityVerified: false, state: "login_required" };
      if (result.code === 0 && /\bLogged in\b/i.test(output)) return { identityVerified: true, state: "ready" };
      return { identityVerified: false, state: "temporary_failure" };
    }
    const loggedIn = /"loggedIn"\s*:\s*(true|false)/i.exec(result.stdout)?.[1]?.toLowerCase();
    if (loggedIn === "false") return { identityVerified: false, state: "login_required" };
    if (result.code !== 0 || loggedIn !== "true") return { identityVerified: false, state: "temporary_failure" };
    const email = /"email"\s*:\s*"([^"\r\n]+)"/i.exec(result.stdout)?.[1];
    return email ? { identityVerified: true, state: "ready", email } : { identityVerified: true, state: "ready" };
  } catch {
    return { identityVerified: false, state: "temporary_failure" };
  }
}

interface IdentityServices {
  readonly manager: AccountManager;
  readonly bindings: AccountBindingRegistry;
  readonly env: NodeJS.ProcessEnv;
  readonly probe?: typeof probeAccountIdentity;
  readonly now: Date;
}

/**
 * Checks an account's sign-in and records it. The check proves the login and nothing else: it cannot see
 * a usage limit, an ended subscription or a refused payment. So while a failed request's hold is running
 * (`heldUntil`), a passing check leaves the account as that request left it; only a check that finds the
 * account signed out is recorded. `force` is the person pressing Verify or Sign in: their choice is tried
 * once, so the hold is dropped and the next real request finds out.
 */
export async function verifyAccount(
  deps: IdentityServices,
  account: AccountEntry & { heldUntil?: string | null },
  options: { force?: boolean } = {},
): Promise<PublicAccount> {
  const home = deps.bindings.resolve(account.id);
  let result: AccountIdentityProbe = { state: "login_required", identityVerified: false };
  if (home) {
    try {
      result = await (deps.probe ?? probeAccountIdentity)({
        accountId: account.id, provider: account.provider, home, env: deps.env,
      });
    } catch {
      result = { identityVerified: false, state: "temporary_failure" };
    }
  }
  if (!options.force && accountHeld(account, deps.now.getTime())) {
    if (result.state !== "login_required") {
      const current = (await deps.manager.getAccounts()).find((row) => row.id === account.id);
      if (current) return current;
    }
    return deps.manager.updateAccountHealth(account.id, { state: "login_required", identityVerified: false });
  }
  return deps.manager.updateAccountHealth(account.id, {
    state: result.state,
    identityVerified: result.identityVerified,
    checkedAt: deps.now.toISOString(),
    resetAt: null,
    heldUntil: null,
  });
}

export async function refreshAccountIdentities(deps: IdentityServices & {
  readonly accountIds?: readonly AccountId[];
  readonly staleAfterMs: number;
}): Promise<void> {
  const accounts = await deps.manager.getAccounts();
  const newlyBound = new Set(deps.bindings.rediscover?.() ?? []);
  for (const account of accounts) {
    if (deps.accountIds && !deps.accountIds.includes(account.id)) continue;
    const previous = account.checkedAt ? Date.parse(account.checkedAt) : Number.NaN;
    const resetAt = account.resetAt ? Date.parse(account.resetAt) : Number.NaN;
    const readyStillFresh =
      account.state === "ready" &&
      Number.isFinite(previous) &&
      deps.now.getTime() - previous <= deps.staleAfterMs;
    const exhaustedStillFresh =
      account.state === "exhausted" && (
        Number.isFinite(resetAt)
          ? deps.now.getTime() < resetAt
          : Number.isFinite(previous) && deps.now.getTime() - previous <= deps.staleAfterMs
      );
    // Left as the failed request left it until its hold ends: checking the login again proves nothing new.
    if (!newlyBound.has(account.id) && accountHeld(account, deps.now.getTime())) continue;
    if (
      !newlyBound.has(account.id) &&
      account.identityVerified &&
      deps.bindings.resolve(account.id) &&
      (readyStillFresh || exhaustedStillFresh)
    ) continue;
    await verifyAccount(deps, account);
  }
}

/** Only the provider's own browser flow handles credentials. Never relay its output. */
export async function signInAccount(
  account: AccountEntry,
  bindings: AccountBindingRegistry,
  env: NodeJS.ProcessEnv = process.env,
  run: ProcessRunner = spawnBoundedProcess,
): Promise<boolean> {
  const profile = env.USERPROFILE?.trim() || env.HOME?.trim();
  if (!profile || getProviderForAccountId(account.id) !== account.provider) return false;
  const home = accountHome(profile, account.id);
  if (!isRealDirectory(home)) mkdirSync(home, { mode: 0o700 });
  const bound = bindAccountRuntime(account.id, bindings);
  if (bound.home !== home) return false;
  const child = probeChildEnvironment(account.provider, home, env, account.id);
  delete child.CLAUDE_CODE_OAUTH_TOKEN;
  const { command, shell } = resolveAccountProbeCommand(account.provider, env, isRealFile);
  const args = account.provider === "claude" ? ["auth", "login"] : ["login"];
  const invocation = cliInvocation(command, args, shell);
  const result = await run(invocation.executable, invocation.args, {
    env: child, timeoutMs: 180_000, windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  return result.exitCode === 0;
}
