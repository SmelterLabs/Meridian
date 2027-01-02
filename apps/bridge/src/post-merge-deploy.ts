/**
 * After a task's pull request lands and the project folder of Meridian's own repository moves forward,
 * builds what changed and counts what is waiting to be put live. Nothing is restarted here: the UI build
 * is picked up by a page reload, the Bridge build by the person's Restart Bridge, and a Runtime change by
 * an explicit Restart Runtime (which closes every tile). Builds run one at a time, never two `pnpm` or
 * `cargo` builds at once.
 */
import { spawn, type SpawnOptionsWithStdioTuple, type StdioNull, type StdioPipe } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { BUILD_IDENTITY } from "./config.js";
import type { GitRunner } from "./sessions/worktree.js";
import { runGit } from "./sessions/worktree.js";

export type DeployLayer = "ui" | "bridge" | "runtime";

/** What kind of failure `lastError` describes, so the banner's button matches what it can actually do. */
export type DeployErrorKind = "build" | "runtime" | "bridge-restart" | "notice";

export interface BridgeBuildStamp {
  readonly buildSha: string;
  readonly buildDate: string;
  readonly dirty: boolean | string;
  readonly uiSourceSha?: string;
  readonly bridgeSourceSha?: string;
}

export interface DeployStatus {
  readonly building: { ui: boolean; bridge: boolean; runtime: boolean };
  /** How many landed tasks each action would put live. */
  readonly pending: { ui: number; bridge: number; runtime: number };
  /** True when the compiled Bridge on disk differs from the running Bridge process. */
  readonly bridgeStale: boolean;
  /** True once a Bridge restart is queued for idle or handed off (to the launcher or restart-service.ps1) and has not failed. */
  readonly bridgeRestartPending: boolean;
  /** The commit the latest successful UI build was made from, or null. */
  readonly uiSha: string | null;
  readonly lastError: string | null;
  /** What `lastError` is about: a failed UI/Bridge build, a Runtime build/swap, a Bridge restart, or an informational notice. */
  readonly lastErrorKind: DeployErrorKind | null;
}

/**
 * The work in flight a Bridge restart waits for, by kind. Only work that would not start again by itself
 * after the restart is counted: a task's turn or plan step that carries a resume mark is cut off and
 * resumed by the next Bridge, so it holds nothing up.
 */
export interface RestartBlockers {
  /** Project Chat turns: a conversation with a person, never resumed for them. */
  readonly projectChats: number;
  /** Review runs: a cut-off review is failed, not run again. */
  readonly reviews: number;
  /** Turns that open, merge or repair a pull request: a second run could publish twice. */
  readonly shipping: number;
  /** Task turns and plan steps with no resume mark: being stopped, the last step of a paused plan, or
   *  work a restart already resumed once. */
  readonly tasks: number;
}

export const NO_RESTART_BLOCKERS: RestartBlockers = { projectChats: 0, reviews: 0, shipping: 0, tasks: 0 };

export function restartBlockerTotal(blockers: RestartBlockers): number {
  return blockers.projectChats + blockers.reviews + blockers.shipping + blockers.tasks;
}

export interface LandedEvent {
  /** The project folder that was fast-forwarded. */
  readonly folder: string;
  readonly beforeSha: string;
  readonly afterSha: string;
}

/** Runs one command to completion. `output` is the tail of stdout and stderr, for an error line. */
export type CommandRunner = (
  command: string, args: readonly string[], cwd: string, env?: Record<string, string>,
) => Promise<{ code: number; output: string }>;

export interface PostMergeDeployDeps {
  readonly git?: GitRunner;
  readonly run?: CommandRunner;
  /** Starts a command that must outlive this request (and possibly the Bridge); never awaited. */
  readonly launchDetached?: (
    command: string,
    args: readonly string[],
    cwd: string,
    onFailure?: (message: string) => void,
  ) => void;
  /** The repository this Bridge is served from. Only a landing in this folder is built. */
  readonly servedRepo?: string | null;
  /** Where the UI and Runtime counts survive a Bridge restart. Null keeps them in memory only. */
  readonly storePath?: string | null;
  /** How much work in flight the restart waits for (`restartBlockerTotal`); when supplied, a finished
   *  Bridge build auto-restarts once it is 0. */
  readonly restartBlocking?: () => number;
  /** Runs just before the restart is handed off: saves the resume marks of the tasks it cuts off. False
   *  holds the restart, because that work would not resume. */
  readonly prepareRestart?: () => boolean;
  /** Restarts the Bridge through the launcher that started it: closes it and exits with the code the
   *  launcher starts it again on. False when no such launcher is running, and the restart script is used. */
  readonly launcherRestart?: () => boolean;
  /** The running Bridge's build stamp. Defaults to `BUILD_IDENTITY`. */
  readonly runningBuild?: BridgeBuildStamp | null;
  /** Reads the compiled Bridge's build stamp from disk for `servedRepo`. */
  readonly readDiskBuild?: (servedRepo: string) => BridgeBuildStamp | null;
  readonly log?: (message: string) => void;
  readonly now?: () => Date;
}

const UI_PREFIXES = ["apps/ui/", "shared/"];
const BRIDGE_PREFIXES = ["apps/bridge/", "shared/"];
const RUNTIME_PREFIXES = ["apps/runtime/"];

/** Which layers a list of changed paths (git's forward-slash form) touches. */
export function classifyChangedPaths(paths: readonly string[]): Set<DeployLayer> {
  const layers = new Set<DeployLayer>();
  for (const raw of paths) {
    const path = raw.trim().replace(/\\/g, "/");
    if (!path) continue;
    if (UI_PREFIXES.some((p) => path.startsWith(p))) layers.add("ui");
    if (BRIDGE_PREFIXES.some((p) => path.startsWith(p))) layers.add("bridge");
    if (RUNTIME_PREFIXES.some((p) => path.startsWith(p))) layers.add("runtime");
  }
  return layers;
}

/** Meridian's own repository: both the UI and Bridge packages are there. */
export function isMeridianRepo(folder: string): boolean {
  return existsSync(join(folder, "apps", "ui", "package.json")) && existsSync(join(folder, "apps", "bridge", "package.json"));
}

/** The repository the running Bridge was built from (`apps/bridge/dist/*.js` or `apps/bridge/src/*.ts`). */
export function defaultServedRepo(): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const repo = resolve(here, "..", "..", "..");
    return isMeridianRepo(repo) ? repo : null;
  } catch {
    return null;
  }
}

function isStamped(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value !== "unstamped";
}

function parseBridgeBuildStamp(raw: unknown): BridgeBuildStamp | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.buildSha !== "string" || typeof obj.buildDate !== "string") return null;
  if (typeof obj.dirty !== "boolean" && typeof obj.dirty !== "string") return null;
  return {
    buildSha: obj.buildSha,
    buildDate: obj.buildDate,
    dirty: obj.dirty,
    ...(typeof obj.uiSourceSha === "string" ? { uiSourceSha: obj.uiSourceSha } : {}),
    ...(typeof obj.bridgeSourceSha === "string" ? { bridgeSourceSha: obj.bridgeSourceSha } : {}),
  };
}

/** Reads the compiled Bridge build stamp from `apps/bridge/dist/build-info.json`, falling back to `dist/config.js`. Never throws. */
export function readDiskBridgeBuild(servedRepo: string): BridgeBuildStamp | null {
  const distDir = join(servedRepo, "apps", "bridge", "dist");
  try {
    const raw = readFileSync(join(distDir, "build-info.json"), "utf8");
    const parsed = parseBridgeBuildStamp(JSON.parse(raw));
    if (parsed) return parsed;
  } catch { /* Missing or mid-write; fall back to dist/config.js. */ }
  try {
    const js = readFileSync(join(distDir, "config.js"), "utf8");
    const match = js.match(/BUILD_IDENTITY\s*=\s*typeof\s+(\{"buildSha":[^\r\n]*?\})\s*!==\s*"undefined"/);
    if (!match?.[1]) return null;
    return parseBridgeBuildStamp(JSON.parse(match[1]));
  } catch {
    return null;
  }
}

/** True when the compiled Bridge on disk differs from the running Bridge process (clean UI-only rebuilds stay false). */
export function isBridgeBuildStale(running: BridgeBuildStamp | null, disk: BridgeBuildStamp | null): boolean {
  if (!running || !disk) return false;
  if (!isStamped(running.buildSha) || !isStamped(disk.buildSha)) return false;
  const runningBridgeSha = isStamped(running.bridgeSourceSha) ? running.bridgeSourceSha : null;
  const diskBridgeSha = isStamped(disk.bridgeSourceSha) ? disk.bridgeSourceSha : null;
  if (diskBridgeSha && runningBridgeSha) {
    if (diskBridgeSha !== runningBridgeSha) return true;
    if (disk.dirty !== running.dirty) return true;
    if (disk.dirty === true && disk.buildDate !== running.buildDate) return true;
    return false;
  }
  if (disk.buildSha !== running.buildSha) return true;
  if (disk.dirty !== running.dirty) return true;
  if (disk.dirty === true && disk.buildDate !== running.buildDate) return true;
  return false;
}

/**
 * True when two paths name the same folder. Paths are made absolute and, where the folder exists,
 * resolved through links and short names; on Windows the separators and letter case are ignored.
 */
export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => {
    let full = resolve(p);
    try { full = realpathSync.native(full); } catch { /* Not on disk: compare the path as written. */ }
    full = full.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  return norm(a) === norm(b);
}

function tail(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? "").slice(0, 300);
}

/** pnpm's own lines about a script that failed: they say that it failed, never why. */
const PACKAGE_MANAGER_LINE = /^(?:\[?ELIFECYCLE\]?|\[?ERR_PNPM|Exit status \d+|\$ |> |.*\bERR_PNPM_)/;

/** One spelling for a path: forward slashes, lower case. Every character keeps its position. */
function foldPath(text: string): string {
  return text.replace(/\\/g, "/").split("").map((c) => {
    const lower = c.toLowerCase();
    return lower.length === 1 ? lower : c;
  }).join("");
}

/** `text` with `folder` and the slash after it cut out wherever it appears, in either slash and any letter case. */
function withoutFolder(text: string, folder: string): string {
  const prefix = `${foldPath(folder.replace(/[\\/]+$/, ""))}/`;
  const folded = foldPath(text);
  let kept = "";
  let from = 0;
  for (let at = folded.indexOf(prefix); at >= 0; at = folded.indexOf(prefix, from)) {
    kept += text.slice(from, at);
    from = at + prefix.length;
  }
  return kept + text.slice(from);
}

/**
 * The one line of a failed build's output to show in the update notice: the compiler's first error, else
 * what the build script itself said (`build: ...`), else what the bundler reported, else the last line
 * that is not the package manager's. Folder names of this computer are cut out: `folder`, the checkout,
 * leaves a path inside the repository, and any other full path is cut down to its file name.
 */
export function buildFailureLine(output: string, folder: string): string {
  const lines = stripVTControlCharacters(output).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bundler = lines.findIndex((l) => /^error during build:?/i.test(l));
  const line = lines.find((l) => /\berror TS\d+/.test(l))
    ?? lines.find((l) => l.startsWith("build: ") && !/^build: failed;/.test(l))
    ?? (bundler >= 0 ? lines[bundler]!.replace(/^error during build:?\s*/i, "") || lines[bundler + 1] : undefined)
    ?? lines.filter((l) => !PACKAGE_MANAGER_LINE.test(l) && !l.startsWith("build: ")).at(-1)
    ?? "";
  return withoutFolder(line, folder)
    .replace(/(?:[A-Za-z]:|\\)[\\/](?:[^\\/:*?"'<>|\r\n]+[\\/])*/g, "")
    .replace(/(^|[\s'"(=])\/(?:[^\s/:'"]+\/)+/g, "$1")
    .slice(0, 300);
}

/** Production runner: no shell, except Windows' `cmd /c` for `pnpm`, which is a `.cmd` shim. */
export const runCommand: CommandRunner = (command, args, cwd, env) => new Promise((done) => {
  let output = "";
  const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-8192); };
  const shim = process.platform === "win32" && command === "pnpm";
  const child = shim
    ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "pnpm", ...args], { cwd, env: { ...process.env, ...env }, windowsHide: true })
    : spawn(command, [...args], { cwd, env: { ...process.env, ...env }, windowsHide: true });
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.on("error", (error) => done({ code: -1, output: error.message }));
  child.on("close", (code) => done({ code: code ?? -1, output }));
});

/**
 * Spawn options for the restart handoff child.
 * On Windows, `detached: true` sets DETACHED_PROCESS, which strips the console from Windows
 * PowerShell 5.1 (`powershell.exe`) and causes it to exit immediately with code 0 without
 * running the script. `scripts/restart-service.ps1` detaches itself out of the Bridge's
 * process tree via WMI (`Win32_Process.Create` with `-DeferredBridgeRestart`).
 */
export function detachedSpawnOptions(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe> {
  return {
    cwd,
    detached: platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  };
}

export const launchDetachedCommand = (
  command: string,
  args: readonly string[],
  cwd: string,
  onFailure?: (message: string) => void,
): void => {
  let output = "";
  let reported = false;
  const report = (message: string) => {
    if (reported) return;
    reported = true;
    onFailure?.(message);
  };
  const keep = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-8192);
  };
  const child = spawn(command, [...args], detachedSpawnOptions(cwd));
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.on("error", (error) => {
    report(error.message || "Failed to start restart command.");
  });
  child.on("close", (code, signal) => {
    if (code !== 0) {
      report(tail(output) || (signal ? `killed by ${signal}` : `exit ${code ?? -1}`));
    }
  });
  child.unref();
};

function windowsPowerShell(): string {
  return join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export class DeployBusyError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

export class PostMergeDeploy {
  private readonly git: GitRunner;
  private readonly run: CommandRunner;
  private readonly launch: NonNullable<PostMergeDeployDeps["launchDetached"]>;
  private readonly servedRepo: string | null;
  private readonly storePath: string | null;
  private readonly restartBlocking: (() => number) | null;
  private readonly prepareRestart: (() => boolean) | null;
  private readonly launcherRestart: (() => boolean) | null;
  private readonly runningBuild: BridgeBuildStamp | null;
  private readonly readDiskBuild: (servedRepo: string) => BridgeBuildStamp | null;
  private readonly log: (message: string) => void;
  private readonly building = { ui: false, bridge: false, runtime: false };
  /** The Bridge count starts at zero on every boot: a Bridge that is running has loaded its latest build. */
  private readonly pending = { ui: 0, bridge: 0, runtime: 0 };
  private uiSha: string | null = null;
  /** `layer` null: the merge could not be classified, so no later build clears it; the next landing does. */
  private lastError: { layer: DeployLayer | null; kind: DeployErrorKind; message: string } | null = null;
  /** A landing whose diff failed before its layers could be built; retried by `retryBuild()`. */
  private failedDiff: LandedEvent | null = null;
  /** Layers from a landing whose build failed and have not yet succeeded; retried by `retryBuild()`. */
  private pendingRetry: { folder: string; sha: string; layers: Set<DeployLayer> } | null = null;
  private readonly appliedListeners = new Set<(sha: string) => void>();
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private autoRestartLaunched = false;
  private bridgeRestartPending = false;
  private manualRestartQueued = false;
  /** True once this Bridge is closing to be started again by its launcher: nothing can be asked of it now. */
  private exitingForRestart = false;

  constructor(deps: PostMergeDeployDeps = {}) {
    this.git = deps.git ?? runGit;
    this.run = deps.run ?? runCommand;
    this.launch = deps.launchDetached ?? launchDetachedCommand;
    this.servedRepo = deps.servedRepo === undefined ? defaultServedRepo() : deps.servedRepo;
    this.storePath = deps.storePath ?? null;
    this.restartBlocking = deps.restartBlocking ?? null;
    this.prepareRestart = deps.prepareRestart ?? null;
    this.launcherRestart = deps.launcherRestart ?? null;
    this.runningBuild = deps.runningBuild === undefined ? BUILD_IDENTITY : deps.runningBuild;
    this.readDiskBuild = deps.readDiskBuild ?? readDiskBridgeBuild;
    this.log = deps.log ?? (() => {});
    this.load();
  }

  status(): DeployStatus {
    return {
      building: { ...this.building },
      pending: { ...this.pending },
      bridgeStale: this.isBridgeStale(),
      bridgeRestartPending: this.bridgeRestartPending,
      uiSha: this.uiSha,
      lastError: this.lastError?.message ?? null,
      lastErrorKind: this.lastError?.kind ?? null,
    };
  }

  /** Subscribes to landings whose builds have all succeeded (either on the first try or after a retry). */
  onApplied(listener: (sha: string) => void): () => void {
    this.appliedListeners.add(listener);
    return () => { this.appliedListeners.delete(listener); };
  }

  /** True while any build is running or waiting to run. */
  get busy(): boolean { return this.queued > 0; }

  /** Resolves when every queued job has finished (tests and shutdown). */
  idle(): Promise<void> { return this.queue; }

  /** Called by the project chat once a landing fast-forwarded a project folder. Never throws. */
  onLanded = (event: LandedEvent): void => {
    if (!event.beforeSha || !event.afterSha || event.beforeSha === event.afterSha) return;
    if (!isMeridianRepo(event.folder)) return;
    if (this.servedRepo && !sameFolder(this.servedRepo, event.folder)) return;
    this.enqueue(() => this.buildLanding(event));
  };

  /** The page reports the build it loaded; a match with the latest built UI clears the UI count. */
  uiLoaded(sha: string): boolean {
    const reported = sha.trim().replace(/-dirty$/, "");
    if (!this.uiSha || reported.length < 7 || !this.uiSha.startsWith(reported)) return false;
    this.pending.ui = 0;
    this.save();
    return true;
  }

  clear(layer: DeployLayer): void {
    this.pending[layer] = 0;
    this.save();
  }

  /** Called when a turn, plan step or review ends, so a waiting Bridge restart can look again at what holds it up. Never throws. */
  onChatIdle = (): void => {
    this.maybeAutoRestartBridge();
  };

  /** Reports a Bridge restart that failed before this Bridge started: shown as the deploy error. */
  restartFailed(message: string): void {
    this.fail("bridge", "notice", message);
  }

  /** Retries the failed build (or failed landing diff). Keeps `lastError` until the build succeeds. */
  retryBuild(): void {
    if (this.busy) throw new DeployBusyError("A build is already running.", "build_running");
    if (!this.failedDiff && !this.pendingRetry) {
      throw new DeployBusyError("There is no failed build to retry.", "no_failed_build");
    }
    this.enqueue(async () => {
      if (this.failedDiff) {
        const event = this.failedDiff;
        await this.buildLanding(event);
      } else if (this.pendingRetry) {
        const { folder, sha, layers } = this.pendingRetry;
        await this.runLayers(folder, sha, new Set(layers));
      }
    });
  }

  /** Queues a Bridge restart while work that would not resume is in flight (Project Chat, reviews, pull
   *  request turns), or hands it off at once. Running tasks and plan steps do not hold it: their resume
   *  marks are saved first, and the next Bridge starts them again. The hand-off is to the launcher that
   *  started this Bridge when one is running, otherwise to the restart script. */
  restartBridge(): void {
    // A second request while the Bridge is already closing for its restart is that same restart.
    if (this.exitingForRestart) return;
    if (this.building.bridge) throw new DeployBusyError("A Bridge build is running. Restart when it finishes.", "bridge_building");
    if (this.busy) throw new DeployBusyError("A build is running. Restart the Bridge when it finishes.", "build_running");
    const repo = this.requireRepo();
    const script = join(repo, "scripts", "restart-service.ps1");
    if (!existsSync(script)) throw new DeployBusyError("The restart script is not in this repository.", "restart_unavailable");
    if (this.lastError?.layer === "bridge" && this.lastError.kind !== "build") this.lastError = null;
    if (this.blockingWork() > 0) {
      this.bridgeRestartPending = true;
      this.manualRestartQueued = true;
      this.log("deploy: Bridge restart queued until Project Chat, reviews and pull request turns finish");
      return;
    }
    if (!this.resumeMarksSaved()) {
      throw new DeployBusyError(
        "The running tasks could not be marked to resume after the restart, so the Bridge was not restarted. Try again.",
        "resume_marks_unsaved",
      );
    }
    this.manualRestartQueued = false;
    this.autoRestartLaunched = true;
    this.bridgeRestartPending = true;
    if (this.restartsThroughLauncher()) {
      this.exitingForRestart = true;
      this.log("deploy: Bridge is closing for its launcher to start the new build");
      return;
    }
    this.launch(
      windowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script, "bridge"],
      repo,
      (detail) => {
        this.autoRestartLaunched = false;
        this.bridgeRestartPending = false;
        this.manualRestartQueued = false;
        this.fail("bridge", "bridge-restart", `Bridge restart failed: ${detail}`);
      },
    );
    this.log("deploy: Bridge restart handed to restart-service.ps1");
  }

  /** Builds the Runtime into its staging folder and swaps it in. Closes every tile. Only on request. */
  restartRuntime(): void {
    if (this.busy) throw new DeployBusyError("A build is running. Restart the Runtime when it finishes.", "build_running");
    const repo = this.requireRepo();
    const swap = join(repo, "scripts", "pm", "swap_runtime.ps1");
    if (!existsSync(join(repo, "apps", "runtime", "Cargo.toml")) || !existsSync(swap)) {
      throw new DeployBusyError("This repository has no Runtime build or swap script.", "runtime_unavailable");
    }
    this.enqueue(async () => {
      this.building.runtime = true;
      try {
        const head = await this.git(["rev-parse", "--short=12", "HEAD"], repo);
        const dirty = await this.git(["status", "--porcelain", "--", "apps/runtime"], repo);
        const env = {
          MERIDIAN_BUILD_SHA: head.code === 0 ? head.stdout.trim() : "unstamped",
          MERIDIAN_BUILD_DATE: new Date().toISOString(),
          MERIDIAN_BUILD_DIRTY: dirty.code === 0 && dirty.stdout.trim() ? "true" : "false",
        };
        const built = await this.run("cargo", ["build", "--release", "--target-dir", "target-staging", "--locked"], join(repo, "apps", "runtime"), env);
        if (built.code !== 0) return this.fail("runtime", "runtime", `Runtime build failed: ${tail(built.output) || `exit ${built.code}`}`);
        const swapped = await this.run(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", swap], repo);
        if (swapped.code !== 0) return this.fail("runtime", "runtime", `Runtime swap failed: ${tail(swapped.output) || `exit ${swapped.code}`}`);
        this.pending.runtime = 0;
        this.succeed("runtime");
      } finally {
        this.building.runtime = false;
      }
    });
  }

  private requireRepo(): string {
    if (!this.servedRepo) throw new DeployBusyError("This Bridge is not running from Meridian's repository.", "repo_unknown");
    return this.servedRepo;
  }

  private isBridgeStale(): boolean {
    if (!this.servedRepo || this.building.bridge) return false;
    try {
      return isBridgeBuildStale(this.runningBuild, this.readDiskBuild(this.servedRepo));
    } catch {
      return false;
    }
  }

  private blockingWork(): number {
    if (!this.restartBlocking) return 0;
    try {
      return this.restartBlocking();
    } catch {
      return 0;
    }
  }

  private resumeMarksSaved(): boolean {
    if (!this.prepareRestart) return true;
    try {
      return this.prepareRestart();
    } catch {
      return false;
    }
  }

  /** True when the launcher took the restart. Any failure of that path leaves it to the script. */
  private restartsThroughLauncher(): boolean {
    if (!this.launcherRestart) return false;
    try {
      return this.launcherRestart();
    } catch (error) {
      this.log(`deploy: the launcher could not restart the Bridge (${error instanceof Error ? error.message : String(error)}); using restart-service.ps1`);
      return false;
    }
  }

  private maybeAutoRestartBridge(): void {
    const wantRestart = this.manualRestartQueued || (Boolean(this.restartBlocking) && this.pending.bridge > 0);
    if (!wantRestart || this.busy || this.building.bridge || this.autoRestartLaunched) return;
    let blocking = 0;
    if (this.restartBlocking) {
      try {
        blocking = this.restartBlocking();
      } catch {
        return;
      }
    }
    if (blocking !== 0) return;
    const manual = this.manualRestartQueued;
    this.autoRestartLaunched = true;
    this.manualRestartQueued = false;
    try {
      this.restartBridge();
    } catch (error) {
      if (error instanceof DeployBusyError && error.code === "resume_marks_unsaved") {
        // Held, not dropped: the next turn that ends tries again.
        this.autoRestartLaunched = false;
        this.manualRestartQueued = manual;
      } else {
        this.bridgeRestartPending = false;
      }
      this.log(`deploy: auto-restart Bridge skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private enqueue(job: () => Promise<void>): void {
    this.queued++;
    this.queue = this.queue.then(job).catch((error: unknown) => {
      this.log(`deploy: job failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      this.queued--;
      this.maybeAutoRestartBridge();
    });
  }

  private async buildLanding(event: LandedEvent): Promise<void> {
    const { folder, beforeSha, afterSha } = event;
    const diff = await this.git(["diff", "--name-only", `${beforeSha}..${afterSha}`], folder, 60_000);
    if (diff.code !== 0) {
      this.failedDiff = event;
      return this.fail(null, "build", `Could not list what the merge changed: ${tail(diff.stderr) || `exit ${diff.code}`}`);
    }
    this.failedDiff = null;
    if (this.lastError && this.lastError.layer === null) this.lastError = null;
    const layers = classifyChangedPaths(diff.stdout.split(/\r?\n/));
    await this.runLayers(folder, afterSha, layers);
  }

  private async runLayers(folder: string, sha: string, layers: Set<DeployLayer>): Promise<void> {
    if (layers.has("ui")) {
      const ok = await this.build("ui", folder, sha);
      if (!ok) {
        const remaining: DeployLayer[] = ["ui"];
        if (layers.has("bridge")) remaining.push("bridge");
        if (layers.has("runtime")) remaining.push("runtime");
        this.recordPendingRetry(folder, sha, remaining);
        return;
      }
      this.pendingRetry?.layers.delete("ui");
    }
    if (layers.has("bridge")) {
      const ok = await this.build("bridge", folder, sha);
      if (!ok) {
        const remaining: DeployLayer[] = ["bridge"];
        if (layers.has("runtime")) remaining.push("runtime");
        this.recordPendingRetry(folder, sha, remaining);
        return;
      }
      this.pendingRetry?.layers.delete("bridge");
    }
    if (layers.has("runtime")) {
      this.pending.runtime++;
      this.save();
      this.pendingRetry?.layers.delete("runtime");
    }
    if (this.pendingRetry && this.pendingRetry.layers.size === 0) {
      this.pendingRetry = null;
    }
    if (!this.failedDiff && !this.pendingRetry) {
      this.notifyApplied(sha);
    } else if (this.pendingRetry) {
      this.pendingRetry = { folder, sha, layers: this.pendingRetry.layers };
    }
  }

  private recordPendingRetry(folder: string, sha: string, remaining: readonly DeployLayer[]): void {
    const merged = new Set<DeployLayer>(this.pendingRetry?.layers ?? []);
    for (const layer of remaining) merged.add(layer);
    this.pendingRetry = { folder, sha, layers: merged };
  }

  private notifyApplied(sha: string): void {
    for (const listener of this.appliedListeners) {
      try { listener(sha); } catch (error) {
        this.log(`deploy: applied listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async build(layer: "ui" | "bridge", folder: string, sha: string): Promise<boolean> {
    this.building[layer] = true;
    try {
      const result = await this.run("pnpm", ["--filter", `@meridian/${layer}`, "build"], folder);
      if (result.code !== 0) {
        this.fail(layer, "build", `${layer === "ui" ? "UI" : "Bridge"} build failed at ${sha.slice(0, 12)}: ${buildFailureLine(result.output, folder) || `exit ${result.code}`}`);
        return false;
      }
      this.pending[layer]++;
      if (layer === "ui") this.uiSha = sha;
      if (layer === "bridge") this.autoRestartLaunched = false;
      this.succeed(layer);
      return true;
    } finally {
      this.building[layer] = false;
    }
  }

  private fail(layer: DeployLayer | null, kind: DeployErrorKind, message: string): void {
    this.lastError = { layer, kind, message };
    this.log(`deploy: ${message}`);
    this.save();
  }

  private succeed(layer: DeployLayer): void {
    if (this.lastError?.layer === layer) this.lastError = null;
    this.save();
  }

  private load(): void {
    if (!this.storePath) return;
    try {
      const data = JSON.parse(readFileSync(this.storePath, "utf8")) as Record<string, unknown>;
      const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
      const pending = (data.pending ?? {}) as Record<string, unknown>;
      this.pending.ui = count(pending.ui);
      this.pending.runtime = count(pending.runtime);
      this.uiSha = typeof data.uiSha === "string" ? data.uiSha : null;
    } catch { /* Missing or unreadable: start from zero. */ }
  }

  private save(): void {
    if (!this.storePath) return;
    try {
      replaceFileAtomicSync(
        this.storePath,
        JSON.stringify({ pending: { ui: this.pending.ui, runtime: this.pending.runtime }, uiSha: this.uiSha }),
        { ensureDir: true },
      );
    } catch (error) {
      this.log(`deploy: could not save counts: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
