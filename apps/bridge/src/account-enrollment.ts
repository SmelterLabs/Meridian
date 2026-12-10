import { execFile as execFileCallback } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  probeChildEnvironment,
  type AccountBindingRegistry,
} from "./account-auth.js";
import {
  getProviderForAccountId,
  type AccountId,
  type AccountManager,
  type AccountProvider,
  type AccountState,
} from "./account-types.js";

const execFile = promisify(execFileCallback);
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 64 * 1024;

const ACCOUNT_HOME_NAMES: Readonly<Record<AccountId, string>> = {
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

export function defaultAccountHomeBindings(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = isRealDirectory,
): { bindings: AccountHomeBinding[]; allowlistedRoots: string[] } {
  const userProfile = env.USERPROFILE?.trim() || env.HOME?.trim();
  if (!userProfile) return { bindings: [], allowlistedRoots: [] };
  const bindings = (Object.entries(ACCOUNT_HOME_NAMES) as [AccountId, string][]).flatMap(([accountId, name]) => {
    const home = join(userProfile, name);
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

const defaultRun: AccountProbeRun = async ({ command, args, shell, env, timeoutMs }) => {
  try {
    const result = await execFile(command, [...args], {
      windowsHide: true,
      shell,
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
      if (/\bLogged in\b/i.test(output)) return { identityVerified: true, state: "ready" };
      return { identityVerified: false, state: "temporary_failure" };
    }
    const loggedIn = /"loggedIn"\s*:\s*(true|false)/i.exec(result.stdout)?.[1]?.toLowerCase();
    if (loggedIn === "false") return { identityVerified: false, state: "login_required" };
    if (loggedIn !== "true") return { identityVerified: false, state: "temporary_failure" };
    const email = /"email"\s*:\s*"([^"\r\n]+)"/i.exec(result.stdout)?.[1];
    return email ? { identityVerified: true, state: "ready", email } : { identityVerified: true, state: "ready" };
  } catch {
    return { identityVerified: false, state: "temporary_failure" };
  }
}

export async function refreshAccountIdentities(deps: {
  readonly manager: AccountManager;
  readonly bindings: AccountBindingRegistry;
  readonly accountIds: readonly AccountId[];
  readonly env: NodeJS.ProcessEnv;
  readonly probe?: typeof probeAccountIdentity;
  readonly now: Date;
  readonly staleAfterMs: number;
}): Promise<void> {
  const newlyBound = new Set(deps.bindings.rediscover?.() ?? []);
  const accounts = await deps.manager.getAccounts();
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const checkedAt = deps.now.toISOString();
  for (const accountId of deps.accountIds) {
    const account = byId.get(accountId);
    const home = deps.bindings.resolve(accountId);
    if (!home) {
      await deps.manager.updateAccountHealth(accountId, { state: "login_required", identityVerified: false, checkedAt });
      continue;
    }
    const previous = account?.checkedAt ? Date.parse(account.checkedAt) : Number.NaN;
    if (
      !newlyBound.has(accountId) &&
      account?.state === "ready" &&
      account.identityVerified === true &&
      Number.isFinite(previous) &&
      deps.now.getTime() - previous <= deps.staleAfterMs
    ) continue;
    let result: AccountIdentityProbe;
    try {
      result = await (deps.probe ?? probeAccountIdentity)({
        accountId,
        provider: getProviderForAccountId(accountId),
        home,
        env: deps.env,
      });
    } catch {
      result = { identityVerified: false, state: "temporary_failure" };
    }
    await deps.manager.updateAccountHealth(accountId, {
      state: result.state as AccountState,
      identityVerified: result.identityVerified,
      checkedAt,
    });
  }
}
