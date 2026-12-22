import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openCodeExtraPrefixes } from "./opencode-install.js";
import {
  scrubChildEnv,
  spawnBoundedProcess,
  type ProcessRunner,
} from "./bounded-spawn.js";

const sanitizeEnv = (
  env: Record<string, string | undefined>,
): Record<string, string | undefined> =>
  scrubChildEnv(env, { stripHarnessNesting: true });

export type CliId = "claude" | "codex" | "opencode" | "grok" | "antigravity" | "muse";
export type CliUpdateState =
  | "ready"
  | "missing"
  | "unsupported"
  | "busy"
  | "queued"
  | "running"
  | "updated"
  | "current"
  | "failed";

export interface CliUpdateRow {
  readonly id: CliId;
  readonly name: string;
  readonly version: string | null;
  readonly previousVersion: string | null;
  readonly latestVersion?: string | null;
  readonly updateAvailable?: boolean;
  readonly installation: string | null;
  readonly state: CliUpdateState;
  readonly detail: string;
  readonly canUpdate: boolean;
  readonly activeSessions: number | null;
}

export const CLI_NPM_PACKAGES: Partial<Record<CliId, string>> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "@opencode/cli",
};

export const ALL_CLI_IDS: readonly CliId[] = [
  "claude",
  "codex",
  "opencode",
  "grok",
  "antigravity",
  "muse",
] as const;

export const CLI_DISPLAY_NAMES: Record<CliId, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  grok: "Grok",
  antigravity: "Antigravity",
  muse: "Muse",
};

export interface FileSystemDeps {
  fileExists(path: string): Promise<boolean>;
  readTextFile(path: string, maxBytes?: number): Promise<string>;
  pathExists?(path: string): Promise<boolean>;
}

export interface ExternalProcessInfo {
  readonly pid: number;
  readonly executablePath?: string | null;
  readonly commandLine?: string | null;
}

export type ExternalProcessScanner = (
  signal?: AbortSignal,
) => Promise<readonly ExternalProcessInfo[] | null>;

export interface CliDetectorDeps {
  readonly platform: NodeJS.Platform;
  readonly env: Record<string, string | undefined>;
  readonly fs: FileSystemDeps;
  readonly runner: ProcessRunner;
  readonly nodePath?: string;
  readonly externalProcessScanner?: ExternalProcessScanner;
  readonly signal?: AbortSignal;
}

export interface UpdateCommandSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly timeoutMs: number;
}

export interface DetectedCli {
  readonly id: CliId;
  readonly name: string;
  readonly version: string | null;
  readonly installation: string | null;
  readonly state: "ready" | "missing" | "unsupported" | "busy";
  readonly detail: string;
  readonly supported: boolean;
  readonly updateCommand: UpdateCommandSpec | null;
  readonly postinstallCommand?: UpdateCommandSpec;
  readonly cleanupCommand?: UpdateCommandSpec;
  /** Runs after cleanup: gives the new package the command shims the old one held. */
  readonly linkCommand?: UpdateCommandSpec;
  readonly updatedInstallation?: string;
  verifyPostUpdate(deps: CliDetectorDeps): Promise<string | null>;
}

export const defaultFileSystem: FileSystemDeps = {
  async fileExists(path: string): Promise<boolean> {
    try {
      const s = await stat(path);
      return s.isFile();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  },
  async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  },
  async readTextFile(path: string, maxBytes = 64 * 1024): Promise<string> {
    const handle = await open(path, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  },
};

export async function checkPathExists(
  fs: FileSystemDeps,
  targetPath: string,
): Promise<boolean> {
  return typeof fs.pathExists === "function"
    ? fs.pathExists(targetPath)
    : fs.fileExists(targetPath);
}

export function createDefaultExternalProcessScanner(
  runner: ProcessRunner = spawnBoundedProcess,
  env: Record<string, string | undefined> = process.env,
  signal?: AbortSignal,
): ExternalProcessScanner {
  let inFlight: Promise<readonly ExternalProcessInfo[] | null> | null = null;
  return async (requestSignal) => {
    const activeSignal = requestSignal ?? signal;
    if (activeSignal?.aborted) return null;
    if (process.platform !== "win32") return [];
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const systemRoot = env.SystemRoot ?? "C:\\Windows";
      const psExe = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      try {
        const result = await runner(
          psExe,
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$ErrorActionPreference = 'Stop'; ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -or $_.ExecutablePath } | Select-Object ProcessId, ExecutablePath, CommandLine) -Compress",
          ],
          {
            timeoutMs: 8_000,
            maxOutputBytes: 2 * 1024 * 1024,
            env: sanitizeEnv(env),
            ...(activeSignal ? { signal: activeSignal } : {}),
          },
        );
        if (result.exitCode !== 0 || result.timedOut || result.aborted) return null;
        const raw = result.stdout.trim();
        if (!raw) return null;
        const list: unknown = JSON.parse(raw);
        if (!Array.isArray(list)) return null;
        const out: ExternalProcessInfo[] = [];
        for (const item of list) {
          if (
            !item ||
            typeof item !== "object" ||
            !Number.isSafeInteger(item.ProcessId) ||
            item.ProcessId <= 0 ||
            !(item.ExecutablePath === null || typeof item.ExecutablePath === "string") ||
            !(item.CommandLine === null || typeof item.CommandLine === "string") ||
            (!item.ExecutablePath && !item.CommandLine)
          ) {
            return null;
          }
          out.push({
            pid: item.ProcessId,
            executablePath: item.ExecutablePath,
            commandLine: item.CommandLine,
          });
        }
        return out;
      } catch {
        return null;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

export const defaultExternalProcessScanner: ExternalProcessScanner =
  createDefaultExternalProcessScanner();

export function resolveDetectorDeps(deps?: Partial<CliDetectorDeps>): CliDetectorDeps {
  const runner = deps?.runner ?? spawnBoundedProcess;
  const env = deps?.env ?? process.env;
  const platform = deps?.platform ?? process.platform;
  const scanner =
    deps?.externalProcessScanner !== undefined
      ? deps.externalProcessScanner
      : platform === "win32"
        ? createDefaultExternalProcessScanner(runner, env, deps?.signal)
        : undefined;

  return {
    platform,
    env,
    fs: deps?.fs ?? defaultFileSystem,
    runner,
    ...(deps?.nodePath !== undefined ? { nodePath: deps.nodePath } : {}),
    ...(scanner !== undefined ? { externalProcessScanner: scanner } : {}),
    ...(deps?.signal !== undefined ? { signal: deps.signal } : {}),
  };
}

const MUSE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+-R[0-9]+(\.[0-9]+)?$/;
const MUSE_UPDATE_BRANCH_RE =
  /if\s*\(\s*\$env:MUSE_INTERNAL_UPDATE\s+-eq\s+['"]1['"]\s*\)\s*\{[\s\S]*?Update-Launcher[\s\S]*?Update-Binary[\s\S]*?exit\s+0/i;
const SEMVER_RE = /([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[0-9A-Za-z.-]+)?)/;
const STRICT_SEMVER_RE = /^[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[0-9A-Za-z.-]+)?$/;
const UPDATE_TIMEOUT_MS = 300_000;
const VERSION_TIMEOUT_MS = 10_000;

export function stripPowerShellComments(code: string): string {
  return code.replace(/<#[\s\S]*?#>/g, "").replace(/#[^\r\n]*/g, "");
}

export function isValidMuseCmdShim(code: string): boolean {
  const lines = code
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, " ").toLowerCase())
    .filter((line) => line && !/^rem(?: |$)/.test(line) && !line.startsWith("::"));
  const command =
    '"%systemroot%/system32/windowspowershell/v1.0/powershell.exe" -noprofile -executionpolicy bypass -file "%~dp0.muse-launcher.ps1" %*';
  return (
    lines.length === 4 &&
    /^@?echo off$/.test(lines[0]!) &&
    lines[1] === "setlocal" &&
    lines[2]!.replace(/\\/g, "/") === command &&
    lines[3] === "exit /b %errorlevel%"
  );
}

export function isValidVersionString(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (/[\x00-\x1f\x7f-\x9f\x1b]/.test(trimmed)) return false;
  return STRICT_SEMVER_RE.test(trimmed);
}

function parseSemverParts(version: string): { core: number[]; prerelease: string[] } | null {
  const cleaned = version.trim().replace(/^v/i, "").split("+", 1)[0] ?? "";
  const dashIdx = cleaned.indexOf("-");
  const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : "";
  const parts = coreStr.split(".");
  if (parts.length < 2 || parts.length > 3) return null;
  const core = parts.map((p) => Number.parseInt(p, 10));
  if (core.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  while (core.length < 3) core.push(0);
  const prerelease = preStr ? preStr.split(".").filter(Boolean) : [];
  return { core, prerelease };
}

/** Compares two semver strings: < 0 if a < b, 0 if equal, > 0 if a > b. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    const diff = pa.core[i]! - pb.core[i]!;
    if (diff !== 0) return diff;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(installed: string, latest: string): boolean {
  return compareSemver(installed, latest) < 0;
}

export async function fetchNpmLatestVersion(
  packageName: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const res = await fetchFn(
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
      {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown } | null;
    if (!data || typeof data !== "object" || !isValidVersionString(data.version)) {
      return null;
    }
    return data.version.trim();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------
// Provider Table
// ---------------------------------------------------------------------------

interface NpmPackageCandidate {
  readonly packageName: string;
  readonly packageDir: readonly string[];
  readonly launchSubpath: readonly string[];
  readonly postinstall?: boolean;
  readonly major?: number;
}

interface ProviderBase {
  readonly id: CliId;
  readonly envRoot: "APPDATA" | "LOCALAPPDATA" | "USERPROFILE";
  readonly overrideEnvVar?: string;
}

interface NpmProviderSpec extends ProviderBase {
  readonly kind: "npm";
  readonly prefixSubpath: readonly string[];
  /** More npm prefixes to look in after the first, in order. The first that holds a package is the install. */
  readonly extraPrefixes?: (env: Record<string, string | undefined>) => readonly string[];
  readonly packages: readonly NpmPackageCandidate[];
  readonly missingDetail: string;
  readonly shimName: string;
  readonly preferPrefixNode: boolean;
  readonly extraCmdFragment?: string;
  readonly migration?: { readonly from: string; readonly to: string };
}

interface SelfUpdateProviderSpec extends ProviderBase {
  readonly kind: "self-update";
  readonly dirSubpath: readonly string[];
  readonly exeSubpath: readonly string[];
  readonly missingDetail: string;
  readonly versionExtraEnv?: Readonly<Record<string, string>>;
}

interface MuseProviderSpec extends ProviderBase {
  readonly kind: "muse";
  readonly dirSubpath: readonly string[];
}

type ProviderSpec = NpmProviderSpec | SelfUpdateProviderSpec | MuseProviderSpec;

const CLI_PROVIDERS: Readonly<Record<CliId, ProviderSpec>> = {
  claude: {
    id: "claude",
    kind: "npm",
    envRoot: "APPDATA",
    prefixSubpath: ["npm"],
    packages: [
      {
        packageName: "@anthropic-ai/claude-code",
        packageDir: ["@anthropic-ai", "claude-code"],
        launchSubpath: ["bin", "claude.exe"],
      },
    ],
    missingDetail: "Claude launch binary not found",
    shimName: "claude",
    preferPrefixNode: false,
  },
  codex: {
    id: "codex",
    kind: "npm",
    envRoot: "APPDATA",
    prefixSubpath: ["npm"],
    packages: [
      {
        packageName: "@openai/codex",
        packageDir: ["@openai", "codex"],
        launchSubpath: ["bin", "codex.js"],
      },
    ],
    missingDetail: "Codex launch file not found",
    shimName: "codex",
    preferPrefixNode: false,
  },
  opencode: {
    id: "opencode",
    kind: "npm",
    // npm's own global folder first, then the rest of the shared search order (opencode-install.ts).
    envRoot: "APPDATA",
    overrideEnvVar: "OPENCODE_BIN",
    prefixSubpath: ["npm"],
    extraPrefixes: openCodeExtraPrefixes,
    packages: [
      {
        packageName: "opencode-ai",
        packageDir: ["opencode-ai"],
        launchSubpath: ["bin", "opencode.exe"],
      },
      {
        packageName: "@opencode/cli",
        packageDir: ["@opencode", "cli"],
        launchSubpath: ["bin", "opencode.exe"],
        postinstall: true,
        major: 2,
      },
      {
        packageName: "opencode-windows-x64",
        packageDir: ["opencode-windows-x64"],
        launchSubpath: ["bin", "opencode.exe"],
      },
    ],
    missingDetail: "OpenCode was not found. Install it with npm (npm install -g opencode-ai) and choose Refresh versions.",
    shimName: "opencode",
    preferPrefixNode: true,
    extraCmdFragment: "node_modules/opencode",
    migration: { from: "opencode-ai", to: "@opencode/cli" },
  },
  grok: {
    id: "grok",
    kind: "self-update",
    envRoot: "USERPROFILE",
    dirSubpath: [".grok"],
    exeSubpath: ["bin", "grok.exe"],
    missingDetail: "Grok binary not found at ~/.grok/bin/grok.exe",
    versionExtraEnv: { GROK_DISABLE_AUTOUPDATER: "1" },
  },
  antigravity: {
    id: "antigravity",
    kind: "self-update",
    envRoot: "LOCALAPPDATA",
    dirSubpath: ["agy"],
    exeSubpath: ["bin", "agy.exe"],
    missingDetail: "Antigravity binary not found at %LOCALAPPDATA%\\agy\\bin\\agy.exe",
  },
  muse: {
    id: "muse",
    kind: "muse",
    envRoot: "LOCALAPPDATA",
    overrideEnvVar: "MUSE_BIN",
    dirSubpath: ["Programs", "muse"],
  },
};

// ---------------------------------------------------------------------------
// External Process Matching
// ---------------------------------------------------------------------------

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function pathUnder(target: string, parent: string): boolean {
  const normTarget = normalizePath(target);
  const normParent = normalizePath(parent).replace(/\/+$/, "");
  if (!normParent) return false;
  return normTarget === normParent || normTarget.startsWith(normParent + "/");
}

function cmdMatchesShim(cmd: string, shim: string): boolean {
  let idx = cmd.indexOf(shim);
  while (idx !== -1) {
    const rest = cmd.slice(idx + shim.length);
    if (
      rest.length === 0 ||
      /^(?:\.(?:cmd|ps1|exe))?(?:[\s"')]|$)/.test(rest)
    ) {
      return true;
    }
    idx = cmd.indexOf(shim, idx + 1);
  }
  return false;
}

/** The npm prefixes a CLI may be installed under, in search order. */
function npmPrefixes(spec: NpmProviderSpec, env: Record<string, string | undefined>): string[] {
  const root = env[spec.envRoot];
  const prefixes = [...(root ? [join(root, ...spec.prefixSubpath)] : []), ...(spec.extraPrefixes?.(env) ?? [])];
  const seen = new Set<string>();
  return prefixes.filter((prefix) => {
    const key = normalizePath(prefix).replace(/\/+$/, "");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Matches running processes against a CLI's installation prefix or launcher path.
 * Avoids blocking unrelated Codex Desktop by matching node command line with @openai/codex
 * or executable under the npm prefix.
 * Never returns or leaks command lines or raw details.
 */
export function isExternalProcessRunningForCli(
  id: CliId,
  processes: readonly ExternalProcessInfo[],
  env: Record<string, string | undefined>,
): number | null {
  const spec = CLI_PROVIDERS[id];
  const rawRoot = env[spec.envRoot];
  if (!rawRoot) return null;

  const root = normalizePath(rawRoot);
  const currentPid = process.pid;

  for (const proc of processes) {
    if (proc.pid === currentPid) continue;
    const exe = proc.executablePath ? normalizePath(proc.executablePath) : "";
    const cmd = proc.commandLine ? normalizePath(proc.commandLine) : "";

    if (spec.kind === "npm") {
      // A process started from any folder the CLI may be installed in counts.
      for (const prefix of npmPrefixes(spec, env).map(normalizePath)) {
        const pkgRoots = spec.packages.map(
          (pkg) => `${prefix}/node_modules/${pkg.packageDir.join("/")}`,
        );
        const shim = `${prefix}/${spec.shimName}`;
        const matchesExe =
          pkgRoots.some((pkgRoot) => pathUnder(exe, pkgRoot)) ||
          (pathUnder(exe, prefix) &&
            (exe.endsWith(`/${spec.shimName}.exe`) || exe.endsWith(`/${spec.shimName}.cmd`)));
        const matchesCmd =
          pkgRoots.some((pkgRoot) => cmd.includes(pkgRoot)) ||
          cmdMatchesShim(cmd, shim) ||
          (spec.extraCmdFragment !== undefined &&
            cmd.includes(`${prefix}/${spec.extraCmdFragment}`));
        if (matchesExe || matchesCmd) return proc.pid;
      }
    } else if (spec.kind === "self-update") {
      const binDir = `${root}/${spec.dirSubpath.join("/")}/bin`;
      if (pathUnder(exe, binDir) || cmd.includes(binDir)) return proc.pid;
    } else {
      const museDir = `${root}/${spec.dirSubpath.join("/")}`.toLowerCase();
      const matchesExe =
        pathUnder(exe, museDir) &&
        (exe.includes("muse-bin-") || exe.endsWith("/muse.exe"));
      const matchesCmd =
        cmd.includes(`${museDir}/.muse-launcher.ps1`) ||
        cmd.includes(`${museDir}/muse.cmd`) ||
        pathUnder(cmd, museDir);
      if (matchesExe || matchesCmd) return proc.pid;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Strategy Helpers
// ---------------------------------------------------------------------------

const NO_VERIFY: DetectedCli["verifyPostUpdate"] = async () => null;

function nonReadyResult(
  id: CliId,
  state: "missing" | "unsupported" | "busy",
  detail: string,
  installation: string | null = null,
  version: string | null = null,
): DetectedCli {
  return {
    id,
    name: CLI_DISPLAY_NAMES[id],
    version,
    installation,
    state,
    detail,
    supported: false,
    updateCommand: null,
    verifyPostUpdate: NO_VERIFY,
  };
}

async function findNpmCli(
  prefix: string,
  nodePath: string,
  fs: FileSystemDeps,
): Promise<string | null> {
  const candidates = [
    join(prefix, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(nodePath), "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (await fs.fileExists(candidate)) return candidate;
  }
  return null;
}

async function detectNpmProvider(
  spec: NpmProviderSpec,
  envRootPath: string,
  deps: CliDetectorDeps,
): Promise<DetectedCli> {
  const { id } = spec;
  const name = CLI_DISPLAY_NAMES[id];
  const candidatesIn = (prefix: string) => spec.packages.map((pkg) => {
    const pkgDir = join(prefix, "node_modules", ...pkg.packageDir);
    return {
      ...pkg,
      pkgDir,
      launchFile: join(pkgDir, ...pkg.launchSubpath),
    };
  });

  // The first prefix that holds one of the packages is the install; the update runs in that prefix.
  const standardPrefix = join(envRootPath, ...spec.prefixSubpath);
  let prefix = standardPrefix;
  let resolvedCandidates = candidatesIn(standardPrefix);
  let matched: (typeof resolvedCandidates)[number] | null = null;
  search: for (const candidatePrefix of npmPrefixes(spec, deps.env)) {
    const candidates = candidatesIn(candidatePrefix);
    for (const candidate of candidates) {
      if (await deps.fs.fileExists(candidate.launchFile)) {
        prefix = candidatePrefix;
        resolvedCandidates = candidates;
        matched = candidate;
        break search;
      }
    }
  }
  if (!matched) {
    // Named where a standard install would be, so the message points at the usual place.
    return nonReadyResult(id, "missing", spec.missingDetail, candidatesIn(standardPrefix)[0]!.launchFile);
  }

  const pkgJsonPath = join(matched.pkgDir, "package.json");
  if (!(await deps.fs.fileExists(pkgJsonPath))) {
    return nonReadyResult(id, "unsupported", `${name} package metadata not found`, matched.launchFile);
  }

  let version: string;
  try {
    const raw = await deps.fs.readTextFile(pkgJsonPath, 16 * 1024);
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
    if (parsed.name !== matched.packageName || !isValidVersionString(parsed.version)) {
      return nonReadyResult(
        id,
        "unsupported",
        `Unrecognized ${name} package metadata`,
        matched.launchFile,
      );
    }
    version = parsed.version.trim();
  } catch {
    return nonReadyResult(
      id,
      "unsupported",
      `Failed to read ${name} package metadata`,
      matched.launchFile,
    );
  }

  const prefixNodeExe = join(prefix, "node.exe");
  const nodePath =
    spec.preferPrefixNode && (await deps.fs.fileExists(prefixNodeExe))
      ? prefixNodeExe
      : (deps.nodePath ?? process.execPath);

  const npmCli = await findNpmCli(prefix, nodePath, deps.fs);
  if (!npmCli) {
    return nonReadyResult(
      id,
      "unsupported",
      `npm-cli.js not found for ${name} installation`,
      matched.launchFile,
      version,
    );
  }

  const expectedPkgName = matched.packageName;
  const launchFile = matched.launchFile;
  const env = sanitizeEnv(deps.env);
  const npmCommand = (args: readonly string[]): UpdateCommandSpec => ({
    executable: nodePath,
    args: [npmCli, ...args],
    cwd: prefix,
    env,
    timeoutMs: UPDATE_TIMEOUT_MS,
  });

  const migrationTarget = spec.migration?.from === expectedPkgName
    ? resolvedCandidates.find((candidate) => candidate.packageName === spec.migration?.to)
    : undefined;
  const available = migrationTarget
    ? await lookupNpmVersion(npmCommand(["view", `${migrationTarget.packageName}@latest`, "version", "--json"]), deps, migrationTarget.major)
    : null;
  const target = migrationTarget && available ? migrationTarget : matched;
  const migrating = target !== matched;

  return {
    id,
    name,
    version,
    installation: launchFile,
    state: "ready",
    detail: migrating ? `${name} ${target.major} (${available})` : "Ready to update",
    supported: true,
    updateCommand: npmCommand([
      "install", "--global", "--prefix", prefix, `${target.packageName}@latest`,
      "--no-fund", "--no-audit",
      ...(target.postinstall ? ["--ignore-scripts"] : []),
      // During migration both packages declare the same global command. Keep
      // V1's shim intact through verification and run V2's package command.
      ...(migrating ? ["--no-bin-links", "--force"] : []),
    ]),
    ...(target.postinstall ? {
      postinstallCommand: npmCommand([
        "run-script", "postinstall", "--prefix", target.pkgDir, "--no-global", "--ignore-scripts",
      ]),
    } : {}),
    ...(migrating ? {
      cleanupCommand: npmCommand(["uninstall", "--global", "--prefix", prefix, expectedPkgName, "--ignore-scripts"]),
      // V2 was installed without command shims so V1's stayed usable until verification, and
      // removing V1 deletes them. Without this the prefix has no `opencode` command at all.
      linkCommand: npmCommand(["rebuild", "--global", "--prefix", prefix, target.packageName, "--ignore-scripts"]),
      updatedInstallation: target.launchFile,
    } : {}),
    verifyPostUpdate: async (verifyDeps) => {
      try {
        if (target.major !== undefined) {
          const result = await verifyDeps.runner(target.launchFile, ["--version"], {
            cwd: prefix,
            env: sanitizeEnv(verifyDeps.env),
            timeoutMs: VERSION_TIMEOUT_MS,
            ...(verifyDeps.signal ? { signal: verifyDeps.signal } : {}),
          });
          // The real binary prints "opencode v2.3.2", not a bare version.
          const version = /\d+\.\d+\.\d+[^\s]*/.exec(result.stdout)?.[0] ?? "";
          return !result.aborted && !result.timedOut && result.exitCode === 0 &&
            matchesNpmMajor(version, target.major) ? version : null;
        }
        if (!(await verifyDeps.fs.fileExists(launchFile))) return null;
        const raw = await verifyDeps.fs.readTextFile(pkgJsonPath, 16 * 1024);
        const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
        if (parsed.name === expectedPkgName && isValidVersionString(parsed.version)) {
          return parsed.version.trim();
        }
      } catch {
        // Failed to verify
      }
      return null;
    },
  };
}

function matchesNpmMajor(version: unknown, major?: number): version is string {
  return isValidVersionString(version) && (major === undefined ||
    (version.startsWith(`${major}.`) && /^\d+\.\d+\.\d+/.test(version)));
}

async function lookupNpmVersion(
  command: UpdateCommandSpec,
  deps: CliDetectorDeps,
  major?: number,
): Promise<string | null> {
  try {
    const result = await deps.runner(command.executable, command.args, {
      cwd: command.cwd,
      env: command.env,
      timeoutMs: VERSION_TIMEOUT_MS,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (result.exitCode === 0 && !result.timedOut && !result.aborted) {
      const version: unknown = JSON.parse(result.stdout);
      if (matchesNpmMajor(version, major)) return version;
    }
  } catch {
    // Registry lookup is best-effort. Keep the existing package available.
  }
  return null;
}

async function inspectSelfUpdateVersion(
  exe: string,
  cwd: string,
  deps: CliDetectorDeps,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<{ version: string | null; timedOut: boolean }> {
  const res = await deps.runner(exe, ["--version"], {
    cwd,
    env: extraEnv ? { ...sanitizeEnv(deps.env), ...extraEnv } : sanitizeEnv(deps.env),
    timeoutMs: VERSION_TIMEOUT_MS,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  if (res.exitCode === 0) {
    const match = res.stdout.match(SEMVER_RE);
    if (match?.[1] && isValidVersionString(match[1])) {
      return { version: match[1].trim(), timedOut: false };
    }
  }
  return { version: null, timedOut: res.timedOut };
}

async function detectSelfUpdateProvider(
  spec: SelfUpdateProviderSpec,
  envRootPath: string,
  deps: CliDetectorDeps,
): Promise<DetectedCli> {
  const { id } = spec;
  const name = CLI_DISPLAY_NAMES[id];
  const baseDir = join(envRootPath, ...spec.dirSubpath);
  const exe = join(baseDir, ...spec.exeSubpath);

  if (!(await deps.fs.fileExists(exe))) {
    return nonReadyResult(id, "missing", spec.missingDetail, exe);
  }

  const { version, timedOut } = await inspectSelfUpdateVersion(
    exe,
    baseDir,
    deps,
    spec.versionExtraEnv,
  );
  if (!version) {
    return nonReadyResult(
      id,
      "unsupported",
      timedOut ? "Version inspection timed out after 10s" : `Failed to determine ${name} version`,
      exe,
    );
  }

  return {
    id,
    name,
    version,
    installation: exe,
    state: "ready",
    detail: "Ready to update",
    supported: true,
    updateCommand: {
      executable: exe,
      args: ["update"],
      cwd: baseDir,
      env: sanitizeEnv(deps.env),
      timeoutMs: UPDATE_TIMEOUT_MS,
    },
    verifyPostUpdate: async (verifyDeps) => {
      try {
        if (!(await verifyDeps.fs.fileExists(exe))) return null;
        const result = await inspectSelfUpdateVersion(
          exe,
          baseDir,
          verifyDeps,
          spec.versionExtraEnv,
        );
        return result.version;
      } catch {
        return null;
      }
    },
  };
}

async function detectMuseProvider(
  spec: MuseProviderSpec,
  envRootPath: string,
  deps: CliDetectorDeps,
): Promise<DetectedCli> {
  const { id } = spec;
  const museDir = join(envRootPath, ...spec.dirSubpath);
  const museCmd = join(museDir, "muse.cmd");
  const versionFile = join(museDir, ".muse-version");
  const launcherFile = join(museDir, ".muse-launcher.ps1");

  if (!(await deps.fs.fileExists(museCmd))) {
    return nonReadyResult(id, "missing", "Muse shim muse.cmd not found", museCmd);
  }
  try {
    if (!isValidMuseCmdShim(await deps.fs.readTextFile(museCmd, 2048))) {
      return nonReadyResult(
        id,
        "unsupported",
        "Muse shim muse.cmd does not match publisher launcher shim",
        museCmd,
      );
    }
  } catch {
    return nonReadyResult(id, "unsupported", "Failed to read Muse shim muse.cmd", museCmd);
  }

  if (!(await deps.fs.fileExists(versionFile))) {
    return nonReadyResult(id, "missing", "Muse version file not found", museCmd);
  }
  let version: string;
  try {
    const trimmed = (await deps.fs.readTextFile(versionFile, 1024)).trim();
    if (!MUSE_VERSION_RE.test(trimmed)) {
      return nonReadyResult(id, "unsupported", "Invalid Muse version format", museCmd);
    }
    version = trimmed;
  } catch {
    return nonReadyResult(id, "unsupported", "Failed to read Muse version", museCmd);
  }

  if (await checkPathExists(deps.fs, join(museDir, ".muse-update-lock"))) {
    return nonReadyResult(
      id,
      "busy",
      "Muse update lock is present (.muse-update-lock)",
      museCmd,
      version,
    );
  }

  const channelFile = join(museDir, ".muse-channel");
  let channel = "muse-stable";
  if (await checkPathExists(deps.fs, channelFile)) {
    try {
      const rawChannel = (await deps.fs.readTextFile(channelFile, 1024)).trim();
      if (rawChannel === "muse-stable" || rawChannel === "muse-canary") {
        channel = rawChannel;
      } else {
        return nonReadyResult(id, "unsupported", "Unrecognized Muse channel", museCmd, version);
      }
    } catch {
      return nonReadyResult(id, "unsupported", "Failed to read Muse channel file", museCmd, version);
    }
  }

  if (!(await deps.fs.fileExists(join(museDir, `muse-bin-${version}.exe`)))) {
    return nonReadyResult(
      id,
      "unsupported",
      `Corresponding Muse binary muse-bin-${version}.exe not found`,
      museCmd,
    );
  }

  if (!(await deps.fs.fileExists(launcherFile))) {
    return nonReadyResult(id, "unsupported", "Muse launcher script not found", museCmd, version);
  }
  try {
    const launcherContent = await deps.fs.readTextFile(launcherFile, 64 * 1024);
    if (!MUSE_UPDATE_BRANCH_RE.test(stripPowerShellComments(launcherContent))) {
      return nonReadyResult(
        id,
        "unsupported",
        "Muse launcher update branch marker not found",
        museCmd,
        version,
      );
    }
  } catch {
    return nonReadyResult(id, "unsupported", "Failed to read Muse launcher script", museCmd, version);
  }

  const systemRoot = deps.env.SystemRoot ?? "C:\\Windows";
  const psCandidates = [
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    join(systemRoot, "System32", "powershell.exe"),
  ];
  let psExe: string | null = null;
  for (const candidate of psCandidates) {
    if (await deps.fs.fileExists(candidate)) {
      psExe = candidate;
      break;
    }
  }
  if (!psExe) {
    return nonReadyResult(
      id,
      "unsupported",
      "PowerShell executable not found for Muse update",
      museCmd,
      version,
    );
  }

  return {
    id,
    name: CLI_DISPLAY_NAMES[id],
    version,
    installation: museCmd,
    state: "ready",
    detail: "Ready to update",
    supported: true,
    updateCommand: {
      executable: psExe,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        launcherFile,
      ],
      cwd: museDir,
      env: {
        ...sanitizeEnv(deps.env),
        MUSE_INTERNAL_UPDATE: "1",
        MUSE_LOGIN: "0",
        MUSE_CHANNEL: channel,
      },
      timeoutMs: UPDATE_TIMEOUT_MS,
    },
    verifyPostUpdate: async (verifyDeps) => {
      try {
        if (!(await verifyDeps.fs.fileExists(museCmd))) return null;
        if (!isValidMuseCmdShim(await verifyDeps.fs.readTextFile(museCmd, 2048))) return null;
        if (!(await verifyDeps.fs.fileExists(launcherFile))) return null;
        const launcherContent = await verifyDeps.fs.readTextFile(launcherFile, 64 * 1024);
        if (!MUSE_UPDATE_BRANCH_RE.test(stripPowerShellComments(launcherContent))) return null;
        const trimmed = (await verifyDeps.fs.readTextFile(versionFile, 1024)).trim();
        if (
          MUSE_VERSION_RE.test(trimmed) &&
          (await verifyDeps.fs.fileExists(join(museDir, `muse-bin-${trimmed}.exe`)))
        ) {
          return trimmed;
        }
      } catch {
        // Failed to verify
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Public Detection
// ---------------------------------------------------------------------------

async function detectProvider(spec: ProviderSpec, deps: CliDetectorDeps): Promise<DetectedCli> {
  if (deps.platform !== "win32") {
    return nonReadyResult(spec.id, "unsupported", "Windows host only");
  }
  if (spec.overrideEnvVar) {
    const override = deps.env[spec.overrideEnvVar];
    if (override && override.trim().length > 0) {
      return nonReadyResult(
        spec.id,
        "unsupported",
        `${spec.overrideEnvVar} override is unsupported for central updates`,
        override.trim(),
      );
    }
  }
  const envRootPath = deps.env[spec.envRoot];
  if (!envRootPath) {
    return nonReadyResult(spec.id, "missing", `${spec.envRoot} environment variable not set`);
  }

  switch (spec.kind) {
    case "npm":
      return detectNpmProvider(spec, envRootPath, deps);
    case "self-update":
      return detectSelfUpdateProvider(spec, envRootPath, deps);
    case "muse":
      return detectMuseProvider(spec, envRootPath, deps);
  }
}

export async function detectCli(
  id: CliId,
  deps?: Partial<CliDetectorDeps>,
): Promise<DetectedCli> {
  const resolved = resolveDetectorDeps(deps);
  const detected = await detectProvider(CLI_PROVIDERS[id], resolved);

  if (detected.supported && resolved.externalProcessScanner) {
    try {
      const procs = await resolved.externalProcessScanner(resolved.signal);
      if (procs === null) {
        return {
          ...detected,
          state: "busy",
          detail: "External process inspection failed; update blocked",
          supported: false,
        };
      }
      const runningPid = isExternalProcessRunningForCli(id, procs, resolved.env);
      if (runningPid !== null) {
        return {
          ...detected,
          state: "busy",
          detail: `External process using this installation is running (PID ${runningPid})`,
          supported: false,
        };
      }
    } catch {
      return {
        ...detected,
        state: "busy",
        detail: "External process inspection failed; update blocked",
        supported: false,
      };
    }
  }

  return detected;
}

/**
 * Production detector exported read-only for acceptance and discovery.
 * Checks all six CLIs in fixed order without side effects or mutations.
 */
export async function detectInstalledClis(
  deps?: Partial<CliDetectorDeps>,
): Promise<readonly CliUpdateRow[]> {
  const resolved = resolveDetectorDeps(deps);
  const rows: CliUpdateRow[] = [];

  const depsWithoutScanner: CliDetectorDeps = {
    ...resolved,
    externalProcessScanner: async () => [],
  };

  for (const id of ALL_CLI_IDS) {
    if (resolved.signal?.aborted) break;
    let detected: DetectedCli;
    try {
      detected = await detectCli(id, depsWithoutScanner);
    } catch {
      rows.push({
        id,
        name: CLI_DISPLAY_NAMES[id],
        version: null,
        previousVersion: null,
        installation: null,
        state: "unsupported",
        detail: "Installation inspection failed",
        canUpdate: false,
        activeSessions: null,
      });
      continue;
    }
    rows.push({
      id: detected.id,
      name: detected.name,
      version: detected.version,
      previousVersion: null,
      installation: detected.installation,
      state: detected.state,
      detail: detected.detail,
      canUpdate: detected.supported,
      activeSessions: null,
    });
  }

  const scanner = resolved.externalProcessScanner;
  if (scanner) {
    const markScanFailed = (): readonly CliUpdateRow[] =>
      rows.map((r) =>
        r.canUpdate
          ? {
              ...r,
              state: "busy" as CliUpdateState,
              detail: "External process inspection failed; update blocked",
              canUpdate: false,
            }
          : r,
      );
    try {
      const procs = await scanner(resolved.signal);
      if (procs === null) return markScanFailed();
      return rows.map((r) => {
        if (!r.canUpdate) return r;
        const matchingPid = isExternalProcessRunningForCli(r.id, procs, resolved.env);
        if (matchingPid !== null) {
          return {
            ...r,
            state: "busy" as CliUpdateState,
            detail: `External process using this installation is running (PID ${matchingPid})`,
            canUpdate: false,
          };
        }
        return r;
      });
    } catch {
      return markScanFailed();
    }
  }

  return rows;
}
