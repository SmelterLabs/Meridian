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
import { killProcessTreeAndWait, spawnBoundedProcess, windowsCmdShimInvocation, type ProcessRunner } from "./bounded-spawn.js";

const execFile = promisify(execFileCallback);
const DEFAULT_TIMEOUT_MS = 20_000;
const LAUNCH_WAIT_MS = 2_000;
/**
 * How long a check that found an account signed out, or could not get an answer, stands before a read of
 * the accounts repeats it. Without it every read restarts the CLI of every such account.
 */
export const FAILED_CHECK_HOLD_MS = 60_000;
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
  let timer: NodeJS.Timeout | undefined;
  let cleanup: Promise<void> | undefined;
  try {
    const invocation = cliInvocation(command, args, shell);
    const shim = process.platform === "win32" && shell && timeoutMs > 0;
    const running = execFile(invocation.executable, [...invocation.args], {
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env,
      // Give tree termination a chance before execFile's last-resort kill of just cmd.exe.
      timeout: shim ? timeoutMs + 2_000 : timeoutMs,
      maxBuffer: MAX_STDOUT_BYTES,
    });
    if (shim) {
      const child = running.child;
      timer = setTimeout(() => {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          cleanup = killProcessTreeAndWait(child.pid, { timeoutMs: 2_000 });
        }
      }, timeoutMs);
    }
    const result = await running;
    if (cleanup) return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error: unknown) {
    const child = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof child.code === "number" ? child.code : 1,
      stdout: child.stdout ?? "",
      stderr: child.stderr ?? "",
    };
  } finally {
    clearTimeout(timer);
    await cleanup;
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
  account: AccountEntry & { heldUntil?: string | null; checkedAt?: string | null },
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
  if (!options.force) {
    // Something newer was recorded while this check was out (Verify, Sign in, or a request the provider
    // refused): that stands. Otherwise an answer from before a sign-in would mark the account signed out
    // again, and the hold on failed checks would keep it so.
    const current = (await deps.manager.getAccounts()).find((row) => row.id === account.id);
    if (current && account.checkedAt !== undefined && current.checkedAt !== account.checkedAt) return current;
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

// Keep the six original homes in one wave, but bound process pressure on larger installations.
// Launches and polls join the same automatic check. Manual Verify and Sign in must get a new answer.
const MAX_AUTOMATIC_CHECKS = 6;
class AutomaticChecks {
  private readonly pending = new Map<AccountId, Promise<void>>();
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  check(deps: IdentityServices, account: PublicAccount): Promise<void> {
    const existing = this.pending.get(account.id);
    if (existing) return existing;
    const started = this.run(deps, account).finally(() => this.pending.delete(account.id));
    this.pending.set(account.id, started);
    return started;
  }

  private async run(deps: IdentityServices, account: PublicAccount): Promise<void> {
    if (this.running < MAX_AUTOMATIC_CHECKS) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      await verifyAccount(deps, account);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

const automaticChecks = new WeakMap<AccountManager, AutomaticChecks>();
export function checkAccount(deps: IdentityServices, account: PublicAccount): Promise<void> {
  let checks = automaticChecks.get(deps.manager);
  if (!checks) {
    checks = new AutomaticChecks();
    automaticChecks.set(deps.manager, checks);
  }
  return checks.check(deps, account);
}

/**
 * A launch can wait briefly for a recovered primary. Keep the same deadline, even once elapsed,
 * until the check finishes, so sequential turns don't each wait on the same hung CLI. The full
 * check still owns its process slot and update guard, and a poll still waits for its real result.
 */
export function boundedLaunchRetry(run: (account: PublicAccount) => Promise<void>) {
  const waits = new Map<AccountId, Promise<void>>();
  return (account: PublicAccount): Promise<void> => {
    const existing = waits.get(account.id);
    if (existing) return existing;
    let timer: NodeJS.Timeout;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, LAUNCH_WAIT_MS); });
    const check = run(account).finally(() => {
      clearTimeout(timer);
      waits.delete(account.id);
    });
    const wait = Promise.race([check, deadline]);
    waits.set(account.id, wait);
    return wait;
  };
}

/**
 * Checks every account whose last check no longer stands, up to six at once. A passing
 * check stands for `staleAfterMs`; a failed one (signed out, or no answer) for `failedHoldMs`, during which
 * the account stays shown as it was found, never as ready. Verify and Sign in do not come through here and
 * always check at once.
 */
export async function refreshAccountIdentities(deps: IdentityServices & {
  readonly accountIds?: readonly AccountId[];
  readonly staleAfterMs: number;
  readonly failedHoldMs?: number;
}): Promise<void> {
  const accounts = await deps.manager.getAccounts();
  const newlyBound = new Set(deps.bindings.rediscover?.() ?? []);
  const failedHoldMs = deps.failedHoldMs ?? FAILED_CHECK_HOLD_MS;
  const due: PublicAccount[] = [];
  for (const account of accounts) {
    if (deps.accountIds && !deps.accountIds.includes(account.id)) continue;
    const previous = account.checkedAt ? Date.parse(account.checkedAt) : Number.NaN;
    const resetAt = account.resetAt ? Date.parse(account.resetAt) : Number.NaN;
    const age = deps.now.getTime() - previous;
    const readyStillFresh =
      account.state === "ready" &&
      Number.isFinite(previous) &&
      age <= deps.staleAfterMs;
    const exhaustedStillFresh =
      account.state === "exhausted" && (
        Number.isFinite(resetAt)
          ? deps.now.getTime() < resetAt
          : Number.isFinite(previous) && age <= deps.staleAfterMs
      );
    // Left as the failed request left it until its hold ends: checking the login again proves nothing new.
    if (!newlyBound.has(account.id) && accountHeld(account, deps.now.getTime())) continue;
    if (
      !newlyBound.has(account.id) &&
      account.identityVerified &&
      deps.bindings.resolve(account.id) &&
      (readyStillFresh || exhaustedStillFresh)
    ) continue;
    // A check that has just failed is not repeated by every read. A clock set back makes `age` negative,
    // and then the check runs.
    if (
      !newlyBound.has(account.id) &&
      (account.state === "login_required" || account.state === "temporary_failure") &&
      Number.isFinite(previous) && age >= 0 && age < failedHoldMs
    ) continue;
    due.push(account);
  }
  // Every check finishes and records its own result before a failure is reported, as when they ran in turn.
  const results = await Promise.allSettled(due.map((account) => checkAccount(deps, account)));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Callers that arrive while `run` is in flight wait for that one run instead of starting their own; the
 * next call after it ends starts a new one.
 */
export function shareInFlight(run: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  return () => {
    if (!inFlight) {
      const started: Promise<void> = (async () => run())().finally(() => {
        if (inFlight === started) inFlight = null;
      });
      inFlight = started;
    }
    return inFlight;
  };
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
