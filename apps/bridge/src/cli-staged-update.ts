/**
 * Updating an npm tool without touching its installation until the new version is known to work.
 *
 * 1. Stage: npm installs the exact version into a folder of its own inside the tool's npm prefix (so on
 *    the same drive), the copy is started and must report that version, and its program files must carry
 *    a valid signature from the same publisher as the installed ones.
 * 2. Swap: the staged files replace the installed ones file by file (cli-swap.ts), and the tool is started
 *    from its real place. If it does not report the new version, every file is put back.
 *
 * Nothing here stops a process, and the live installation is not written to during staging.
 */
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ProcessRunner } from "./bounded-spawn.js";
import { scrubChildEnv } from "./bounded-spawn.js";
import type { CliId, StagedUpdateSpec, UpdateCommandSpec } from "./cli-update-providers.js";
import {
  SwapFailedError,
  applySwap,
  cleanLeftovers,
  commitSwap,
  planSwap,
  realSwapFs,
  repairInterruptedSwap,
  revertSwap,
  type SwapEntry,
  type SwapFs,
} from "./cli-swap.js";

/** The folder, inside an npm prefix, that holds a tool's staged copy and the journal of its swap. */
export const UPDATE_FOLDER = ".meridian-cli-update";
export const updateFolder = (prefix: string, id: CliId): string => join(prefix, UPDATE_FOLDER, id);
const stagingRoot = (prefix: string, id: CliId): string => join(updateFolder(prefix, id), "staging");
export const journalPath = (prefix: string, id: CliId): string => join(updateFolder(prefix, id), "swap.json");

const INSTALL_TIMEOUT_MS = 300_000;
const START_TIMEOUT_MS = 20_000;
const SIGNATURE_TIMEOUT_MS = 120_000;
export const NOTHING_CHANGED = "Nothing was changed.";

export interface FileSignature {
  /** `valid`: signed, and Windows trusts the signature. `unsigned`: no signature. `invalid`: anything else. */
  readonly status: "valid" | "unsigned" | "invalid";
  /** The signing certificate's subject, when there is a signature. */
  readonly signer: string | null;
}

export type SignatureReader = (
  files: readonly string[],
  deps: { readonly runner: ProcessRunner; readonly env: Record<string, string | undefined>; readonly signal?: AbortSignal | undefined },
) => Promise<ReadonlyMap<string, FileSignature> | null>;

/** Reads the Authenticode signature of each file with Windows' own check. Null: the check could not be made. */
export const readSignatures: SignatureReader = async (files, deps) => {
  if (files.length === 0) return new Map();
  const systemRoot = deps.env.SystemRoot ?? "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // A Bridge started from PowerShell 7 hands down that version's module folders, where Windows PowerShell
  // finds a signature command it cannot load. Without the variable it uses its own.
  // Windows matches the name whatever its case, and a copied environment can spell it any way.
  const env = scrubChildEnv(deps.env, { stripHarnessNesting: true });
  for (const name of Object.keys(env)) if (name.toUpperCase() === "PSMODULEPATH") delete env[name];
  try {
    const result = await deps.runner(
      powershell,
      [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
        // The file names arrive on standard input, so none of them is ever part of the command.
        "$ErrorActionPreference = 'Stop'; $paths = ConvertFrom-Json ([Console]::In.ReadToEnd()); " +
        "ConvertTo-Json -Compress -InputObject @($paths | ForEach-Object { $s = Get-AuthenticodeSignature -LiteralPath $_; " +
        "[pscustomobject]@{ path = $_; status = [string]$s.Status; signer = [string]$s.SignerCertificate.Subject } })",
      ],
      {
        stdin: JSON.stringify(files),
        timeoutMs: SIGNATURE_TIMEOUT_MS,
        maxOutputBytes: 1024 * 1024,
        env,
        ...(deps.signal ? { signal: deps.signal } : {}),
      },
    );
    if (result.exitCode !== 0 || result.timedOut || result.aborted) return null;
    const list: unknown = JSON.parse(result.stdout.trim());
    if (!Array.isArray(list) || list.length !== files.length) return null;
    const out = new Map<string, FileSignature>();
    for (const item of list as { path?: unknown; status?: unknown; signer?: unknown }[]) {
      if (typeof item?.path !== "string" || typeof item.status !== "string") return null;
      const signer = typeof item.signer === "string" && item.signer ? item.signer : null;
      out.set(item.path, {
        status: item.status === "Valid" ? "valid" : item.status === "NotSigned" ? "unsigned" : "invalid",
        signer,
      });
    }
    return files.every((file) => out.has(file)) ? out : null;
  } catch {
    return null;
  }
};

export interface StagedUpdateDeps {
  readonly runner: ProcessRunner;
  readonly env: Record<string, string | undefined>;
  readonly signal?: AbortSignal | undefined;
  readonly readSignatures?: SignatureReader;
  readonly fs?: SwapFs;
  readonly now?: () => number;
}

export interface StagedUpdate {
  readonly id: CliId;
  readonly spec: StagedUpdateSpec;
  readonly version: string;
  readonly fromVersion: string | null;
  readonly time: number;
  readonly entries: readonly SwapEntry[];
}

export type Staged<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: string };

const packageFolder = (root: string, spec: StagedUpdateSpec): string => join(root, "node_modules", ...spec.packageDir);

async function run(command: UpdateCommandSpec, deps: StagedUpdateDeps, timeoutMs = command.timeoutMs) {
  return deps.runner(command.executable, command.args, {
    cwd: command.cwd,
    env: command.env,
    timeoutMs,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
}

/** Starts the tool from the npm prefix `root` and returns the version it prints, or null. */
export async function startedVersion(spec: StagedUpdateSpec, root: string, deps: StagedUpdateDeps): Promise<string | null> {
  const launch = join(packageFolder(root, spec), ...spec.launchSubpath);
  if (!existsSync(launch)) return null;
  const script = /\.[cm]?js$/i.test(launch);
  try {
    const result = await deps.runner(script ? spec.nodePath : launch, script ? [launch, "--version"] : ["--version"], {
      cwd: root,
      env: scrubChildEnv(deps.env, { stripHarnessNesting: true }),
      timeoutMs: START_TIMEOUT_MS,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (result.exitCode !== 0 || result.timedOut || result.aborted) return null;
    // "2.1.0 (Claude Code)", "codex-cli 0.180.0", "opencode v2.3.2".
    return /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/.exec(result.stdout)?.[0] ?? null;
  } catch {
    return null;
  }
}

/** Removes what an earlier update left: an interrupted swap is undone or finished, the staged copy goes,
 *  and leftovers in the tool's own folders are deleted where nothing uses them. Never throws. */
export function tidyUpdateFolder(
  prefix: string,
  id: CliId,
  packageDirs: readonly string[],
  fs: SwapFs = realSwapFs,
): { readonly repaired: "restored" | "completed" | "unrepaired" | null; readonly toVersion: string | null } {
  let repaired: "restored" | "completed" | "unrepaired" | null = null;
  let toVersion: string | null = null;
  try {
    const result = repairInterruptedSwap(journalPath(prefix, id), fs, prefix);
    if (result) {
      repaired = result.outcome;
      toVersion = result.journal.toVersion;
    }
  } catch {
    repaired = "unrepaired";
  }
  if (repaired !== "unrepaired") {
    try {
      rmSync(updateFolder(prefix, id), { recursive: true, force: true });
      // The shared folder goes with its last tool.
      if (readdirSync(join(prefix, UPDATE_FOLDER)).length === 0) rmSync(join(prefix, UPDATE_FOLDER), { recursive: true, force: true });
    } catch {
      // Removed by the next update.
    }
  }
  for (const dir of packageDirs) {
    try { cleanLeftovers(dir, fs); } catch { /* One still in use, or a folder that is not there. */ }
  }
  return { repaired, toVersion };
}

/** Throws away a staged copy that will not be swapped in. */
export function discardStaged(spec: StagedUpdateSpec, id: CliId): void {
  try { rmSync(stagingRoot(spec.prefix, id), { recursive: true, force: true }); } catch { /* Removed at the next update or start. */ }
}

function readPackage(dir: string): { name?: unknown; version?: unknown; scripts?: { postinstall?: unknown } } | null {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  } catch {
    return null;
  }
}

/**
 * Installs `version` into the staging folder and checks it. The live installation is only read.
 * Returns the swap that would replace it, or the reason nothing was staged.
 */
export async function stageUpdate(
  id: CliId,
  spec: StagedUpdateSpec,
  version: string,
  fromVersion: string | null,
  deps: StagedUpdateDeps,
): Promise<Staged<{ readonly staged: StagedUpdate }>> {
  const fs = deps.fs ?? realSwapFs;
  const stop = (reason: string): Staged<never> => {
    discardStaged(spec, id);
    return { ok: false, reason: `${reason} ${NOTHING_CHANGED}` };
  };
  const liveDir = packageFolder(spec.prefix, spec);
  // Nothing is created beside an installation that is not there.
  if (!existsSync(join(liveDir, "package.json"))) return { ok: false, reason: `The installation was not found. ${NOTHING_CHANGED}` };
  const tidy = tidyUpdateFolder(spec.prefix, id, [liveDir], fs);
  if (tidy.repaired === "unrepaired") {
    return { ok: false, reason: "An earlier update was interrupted and its files could not be put back. Reinstall the CLI with npm, then choose Recheck." };
  }
  const root = stagingRoot(spec.prefix, id);
  try {
    mkdirSync(root, { recursive: true });
  } catch {
    return stop("The staging folder could not be created beside the installation.");
  }

  // The registry is whichever npm is set up to use, and npm checks each package against its integrity
  // value: neither is overridden here. Scripts are off; the tool's own postinstall is run below.
  const install = await run(spec.npm([
    "install", "--global", "--prefix", root, `${spec.packageName}@${version}`,
    "--no-fund", "--no-audit", "--ignore-scripts",
  ]), deps, INSTALL_TIMEOUT_MS);
  if (install.aborted) return stop("The download was stopped because Meridian is closing.");
  if (install.timedOut) return stop(`Downloading version ${version} did not finish in ${INSTALL_TIMEOUT_MS / 60_000} minutes.`);
  if (install.exitCode !== 0) return stop(`Downloading version ${version} failed (npm ended with exit code ${install.exitCode}).`);

  const stagedDir = packageFolder(root, spec);
  const manifest = readPackage(stagedDir);
  if (!manifest || manifest.name !== spec.packageName || manifest.version !== version) {
    return stop(`npm did not install version ${version} of ${spec.packageName}.`);
  }
  if (typeof manifest.scripts?.postinstall === "string") {
    // The one install script the tool needs: it puts the platform's program file in place.
    const post = await run(spec.npm(
      ["run-script", "postinstall", "--prefix", stagedDir, "--no-global", "--ignore-scripts"], stagedDir,
    ), deps, INSTALL_TIMEOUT_MS);
    if (post.aborted) return stop("The install step was stopped because Meridian is closing.");
    if (post.timedOut || post.exitCode !== 0) return stop(`The install step of version ${version} failed.`);
  }

  const reported = await startedVersion(spec, root, deps);
  if (reported !== version) {
    return stop(reported
      ? `The downloaded copy reports version ${reported}, not ${version}.`
      : `The downloaded copy did not start and report version ${version}.`);
  }

  const time = (deps.now ?? Date.now)();
  let entries: SwapEntry[];
  try {
    const shims = readdirSync(root, { withFileTypes: true }).filter((item) => item.isFile())
      .map((item) => ({ target: join(spec.prefix, item.name), staged: join(root, item.name) }));
    entries = await planSwap({ liveDir, stagedDir, extraFiles: shims, lastFile: "package.json", time }, fs);
  } catch (error) {
    return stop(error instanceof Error ? error.message : "The downloaded copy could not be compared with the installation.");
  }

  // A program file that replaces a signed one must be signed by the same publisher.
  // A program the old version did not have has no installed one to compare with: its signature must
  // still not be a broken one.
  const programs = entries.filter((entry) => entry.staged !== null && /\.(?:exe|dll)$/i.test(entry.target));
  if (programs.length > 0) {
    const read = await (deps.readSignatures ?? readSignatures)(
      programs.flatMap((entry) => (entry.aside !== null ? [entry.target, entry.staged!] : [entry.staged!])), deps);
    if (!read) return stop("The publisher's signature on the downloaded program could not be checked.");
    for (const entry of programs) {
      const installed = entry.aside !== null ? read.get(entry.target) : null;
      const fresh = read.get(entry.staged!);
      const name = entry.target.replace(/\\/g, "/").split("/").pop();
      if (!fresh || installed === undefined) return stop("The publisher's signature on the downloaded program could not be checked.");
      if (fresh.status === "invalid") return stop(`The downloaded ${name} has a signature that is not valid.`);
      if (installed === null || installed.status !== "valid") continue;
      if (fresh.status !== "valid") return stop(`The installed ${name} is signed by its publisher and the downloaded one is not.`);
      if (fresh.signer !== installed.signer) return stop(`The downloaded ${name} is signed by a different publisher than the installed one.`);
    }
  }
  return { ok: true, staged: { id, spec, version, fromVersion, time, entries } };
}

/**
 * Swaps a staged version in and starts the tool from its real place. Any failure puts the old files
 * back and says so.
 */
export async function swapStaged(staged: StagedUpdate, deps: StagedUpdateDeps): Promise<Staged<{ readonly version: string }>> {
  const fs = deps.fs ?? realSwapFs;
  const { spec, id } = staged;
  const journal = journalPath(spec.prefix, id);
  const putBack = (restored: boolean) => restored
    ? "The previous version was put back."
    : "The previous version could not be put back completely: reinstall the CLI with npm, then choose Recheck.";
  let applied;
  try {
    applied = applySwap({
      journalPath: journal, cli: id, fromVersion: staged.fromVersion, toVersion: staged.version,
      time: staged.time, entries: staged.entries,
    }, fs);
  } catch (error) {
    discardStaged(spec, id);
    if (error instanceof SwapFailedError) return { ok: false, reason: `${error.message} ${putBack(error.restored)}` };
    return { ok: false, reason: `The update could not be started. ${NOTHING_CHANGED}` };
  }
  const reported = await startedVersion(spec, spec.prefix, deps);
  if (reported !== staged.version) {
    const restored = revertSwap(journal, applied, fs);
    discardStaged(spec, id);
    return { ok: false, reason: `The new version did not start from its place. ${putBack(restored)}` };
  }
  commitSwap(journal, applied, fs);
  tidyUpdateFolder(spec.prefix, id, [packageFolder(spec.prefix, spec)], fs);
  return { ok: true, version: reported };
}
