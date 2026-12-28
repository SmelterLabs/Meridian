/**
 * After a task's pull request lands and the project folder of Meridian's own repository moves forward,
 * builds what changed and counts what is waiting to be put live. Nothing is restarted here: the UI build
 * is picked up by a page reload, the Bridge build by the person's Restart Bridge, and a Runtime change by
 * an explicit Restart Runtime (which closes every tile). Builds run one at a time, never two `pnpm` or
 * `cargo` builds at once.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { BUILD_IDENTITY } from "./config.js";
import { runGit } from "./sessions/worktree.js";
export const NO_RESTART_BLOCKERS = { projectChats: 0, reviews: 0, shipping: 0, tasks: 0 };
export function restartBlockerTotal(blockers) {
    return blockers.projectChats + blockers.reviews + blockers.shipping + blockers.tasks;
}
const UI_PREFIXES = ["apps/ui/", "shared/"];
const BRIDGE_PREFIXES = ["apps/bridge/", "shared/"];
const RUNTIME_PREFIXES = ["apps/runtime/"];
/** Which layers a list of changed paths (git's forward-slash form) touches. */
export function classifyChangedPaths(paths) {
    const layers = new Set();
    for (const raw of paths) {
        const path = raw.trim().replace(/\\/g, "/");
        if (!path)
            continue;
        if (UI_PREFIXES.some((p) => path.startsWith(p)))
            layers.add("ui");
        if (BRIDGE_PREFIXES.some((p) => path.startsWith(p)))
            layers.add("bridge");
        if (RUNTIME_PREFIXES.some((p) => path.startsWith(p)))
            layers.add("runtime");
    }
    return layers;
}
/** Meridian's own repository: both the UI and Bridge packages are there. */
export function isMeridianRepo(folder) {
    return existsSync(join(folder, "apps", "ui", "package.json")) && existsSync(join(folder, "apps", "bridge", "package.json"));
}
/** The repository the running Bridge was built from (`apps/bridge/dist/*.js` or `apps/bridge/src/*.ts`). */
export function defaultServedRepo() {
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        const repo = resolve(here, "..", "..", "..");
        return isMeridianRepo(repo) ? repo : null;
    }
    catch {
        return null;
    }
}
function isStamped(value) {
    return typeof value === "string" && value.length > 0 && value !== "unstamped";
}
function parseBridgeBuildStamp(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const obj = raw;
    if (typeof obj.buildSha !== "string" || typeof obj.buildDate !== "string")
        return null;
    if (typeof obj.dirty !== "boolean" && typeof obj.dirty !== "string")
        return null;
    return {
        buildSha: obj.buildSha,
        buildDate: obj.buildDate,
        dirty: obj.dirty,
        ...(typeof obj.uiSourceSha === "string" ? { uiSourceSha: obj.uiSourceSha } : {}),
        ...(typeof obj.bridgeSourceSha === "string" ? { bridgeSourceSha: obj.bridgeSourceSha } : {}),
    };
}
/** Reads the compiled Bridge build stamp from `apps/bridge/dist/build-info.json`, falling back to `dist/config.js`. Never throws. */
export function readDiskBridgeBuild(servedRepo) {
    const distDir = join(servedRepo, "apps", "bridge", "dist");
    try {
        const raw = readFileSync(join(distDir, "build-info.json"), "utf8");
        const parsed = parseBridgeBuildStamp(JSON.parse(raw));
        if (parsed)
            return parsed;
    }
    catch { /* Missing or mid-write; fall back to dist/config.js. */ }
    try {
        const js = readFileSync(join(distDir, "config.js"), "utf8");
        const match = js.match(/BUILD_IDENTITY\s*=\s*typeof\s+(\{"buildSha":[^\r\n]*?\})\s*!==\s*"undefined"/);
        if (!match?.[1])
            return null;
        return parseBridgeBuildStamp(JSON.parse(match[1]));
    }
    catch {
        return null;
    }
}
/** True when the compiled Bridge on disk differs from the running Bridge process (clean UI-only rebuilds stay false). */
export function isBridgeBuildStale(running, disk) {
    if (!running || !disk)
        return false;
    if (!isStamped(running.buildSha) || !isStamped(disk.buildSha))
        return false;
    const runningBridgeSha = isStamped(running.bridgeSourceSha) ? running.bridgeSourceSha : null;
    const diskBridgeSha = isStamped(disk.bridgeSourceSha) ? disk.bridgeSourceSha : null;
    if (diskBridgeSha && runningBridgeSha) {
        if (diskBridgeSha !== runningBridgeSha)
            return true;
        if (disk.dirty !== running.dirty)
            return true;
        if (disk.dirty === true && disk.buildDate !== running.buildDate)
            return true;
        return false;
    }
    if (disk.buildSha !== running.buildSha)
        return true;
    if (disk.dirty !== running.dirty)
        return true;
    if (disk.dirty === true && disk.buildDate !== running.buildDate)
        return true;
    return false;
}
/**
 * True when two paths name the same folder. Paths are made absolute and, where the folder exists,
 * resolved through links and short names; on Windows the separators and letter case are ignored.
 */
export function sameFolder(a, b) {
    const norm = (p) => {
        let full = resolve(p);
        try {
            full = realpathSync.native(full);
        }
        catch { /* Not on disk: compare the path as written. */ }
        full = full.replace(/[\\/]+$/, "");
        return process.platform === "win32" ? full.toLowerCase() : full;
    };
    return norm(a) === norm(b);
}
function tail(text) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return (lines.at(-1) ?? "").slice(0, 300);
}
/** Production runner: no shell, except Windows' `cmd /c` for `pnpm`, which is a `.cmd` shim. */
export const runCommand = (command, args, cwd, env) => new Promise((done) => {
    let output = "";
    const keep = (chunk) => { output = (output + chunk.toString("utf8")).slice(-8192); };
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
export function detachedSpawnOptions(cwd, platform = process.platform) {
    return {
        cwd,
        detached: platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
    };
}
export const launchDetachedCommand = (command, args, cwd, onFailure) => {
    let output = "";
    let reported = false;
    const report = (message) => {
        if (reported)
            return;
        reported = true;
        onFailure?.(message);
    };
    const keep = (chunk) => {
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
function windowsPowerShell() {
    return join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
export class DeployBusyError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}
export class PostMergeDeploy {
    git;
    run;
    launch;
    servedRepo;
    storePath;
    restartBlocking;
    prepareRestart;
    launcherRestart;
    runningBuild;
    readDiskBuild;
    log;
    building = { ui: false, bridge: false, runtime: false };
    /** The Bridge count starts at zero on every boot: a Bridge that is running has loaded its latest build. */
    pending = { ui: 0, bridge: 0, runtime: 0 };
    uiSha = null;
    /** `layer` null: the merge could not be classified, so no later build clears it; the next landing does. */
    lastError = null;
    queue = Promise.resolve();
    queued = 0;
    autoRestartLaunched = false;
    bridgeRestartPending = false;
    manualRestartQueued = false;
    /** True once this Bridge is closing to be started again by its launcher: nothing can be asked of it now. */
    exitingForRestart = false;
    constructor(deps = {}) {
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
        this.log = deps.log ?? (() => { });
        this.load();
    }
    status() {
        return {
            building: { ...this.building },
            pending: { ...this.pending },
            bridgeStale: this.isBridgeStale(),
            bridgeRestartPending: this.bridgeRestartPending,
            uiSha: this.uiSha,
            lastError: this.lastError?.message ?? null,
        };
    }
    /** True while any build is running or waiting to run. */
    get busy() { return this.queued > 0; }
    /** Resolves when every queued job has finished (tests and shutdown). */
    idle() { return this.queue; }
    /** Called by the project chat once a landing fast-forwarded a project folder. Never throws. */
    onLanded = (event) => {
        if (!event.beforeSha || !event.afterSha || event.beforeSha === event.afterSha)
            return;
        if (!isMeridianRepo(event.folder))
            return;
        if (this.servedRepo && !sameFolder(this.servedRepo, event.folder))
            return;
        this.enqueue(() => this.buildLanding(event));
    };
    /** The page reports the build it loaded; a match with the latest built UI clears the UI count. */
    uiLoaded(sha) {
        const reported = sha.trim().replace(/-dirty$/, "");
        if (!this.uiSha || reported.length < 7 || !this.uiSha.startsWith(reported))
            return false;
        this.pending.ui = 0;
        this.save();
        return true;
    }
    clear(layer) {
        this.pending[layer] = 0;
        this.save();
    }
    /** Called when a turn, plan step or review ends, so a waiting Bridge restart can look again at what holds it up. Never throws. */
    onChatIdle = () => {
        this.maybeAutoRestartBridge();
    };
    /** Reports a Bridge restart that failed before this Bridge started: shown as the deploy error. */
    restartFailed(message) {
        this.fail("bridge", message);
    }
    /** Queues a Bridge restart while work that would not resume is in flight (Project Chat, reviews, pull
     *  request turns), or hands it off at once. Running tasks and plan steps do not hold it: their resume
     *  marks are saved first, and the next Bridge starts them again. The hand-off is to the launcher that
     *  started this Bridge when one is running, otherwise to the restart script. */
    restartBridge() {
        // A second request while the Bridge is already closing for its restart is that same restart.
        if (this.exitingForRestart)
            return;
        if (this.building.bridge)
            throw new DeployBusyError("A Bridge build is running. Restart when it finishes.", "bridge_building");
        if (this.busy)
            throw new DeployBusyError("A build is running. Restart the Bridge when it finishes.", "build_running");
        const repo = this.requireRepo();
        const script = join(repo, "scripts", "restart-service.ps1");
        if (!existsSync(script))
            throw new DeployBusyError("The restart script is not in this repository.", "restart_unavailable");
        if (this.lastError?.layer === "bridge")
            this.lastError = null;
        if (this.blockingWork() > 0) {
            this.bridgeRestartPending = true;
            this.manualRestartQueued = true;
            this.log("deploy: Bridge restart queued until Project Chat, reviews and pull request turns finish");
            return;
        }
        if (!this.resumeMarksSaved()) {
            throw new DeployBusyError("The running tasks could not be marked to resume after the restart, so the Bridge was not restarted. Try again.", "resume_marks_unsaved");
        }
        this.manualRestartQueued = false;
        this.autoRestartLaunched = true;
        this.bridgeRestartPending = true;
        if (this.restartsThroughLauncher()) {
            this.exitingForRestart = true;
            this.log("deploy: Bridge is closing for its launcher to start the new build");
            return;
        }
        this.launch(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script, "bridge"], repo, (detail) => {
            this.autoRestartLaunched = false;
            this.bridgeRestartPending = false;
            this.manualRestartQueued = false;
            this.fail("bridge", `Bridge restart failed: ${detail}`);
        });
        this.log("deploy: Bridge restart handed to restart-service.ps1");
    }
    /** Builds the Runtime into its staging folder and swaps it in. Closes every tile. Only on request. */
    restartRuntime() {
        if (this.busy)
            throw new DeployBusyError("A build is running. Restart the Runtime when it finishes.", "build_running");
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
                if (built.code !== 0)
                    return this.fail("runtime", `Runtime build failed: ${tail(built.output) || `exit ${built.code}`}`);
                const swapped = await this.run(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", swap], repo);
                if (swapped.code !== 0)
                    return this.fail("runtime", `Runtime swap failed: ${tail(swapped.output) || `exit ${swapped.code}`}`);
                this.pending.runtime = 0;
                this.succeed("runtime");
            }
            finally {
                this.building.runtime = false;
            }
        });
    }
    requireRepo() {
        if (!this.servedRepo)
            throw new DeployBusyError("This Bridge is not running from Meridian's repository.", "repo_unknown");
        return this.servedRepo;
    }
    isBridgeStale() {
        if (!this.servedRepo || this.building.bridge)
            return false;
        try {
            return isBridgeBuildStale(this.runningBuild, this.readDiskBuild(this.servedRepo));
        }
        catch {
            return false;
        }
    }
    blockingWork() {
        if (!this.restartBlocking)
            return 0;
        try {
            return this.restartBlocking();
        }
        catch {
            return 0;
        }
    }
    resumeMarksSaved() {
        if (!this.prepareRestart)
            return true;
        try {
            return this.prepareRestart();
        }
        catch {
            return false;
        }
    }
    /** True when the launcher took the restart. Any failure of that path leaves it to the script. */
    restartsThroughLauncher() {
        if (!this.launcherRestart)
            return false;
        try {
            return this.launcherRestart();
        }
        catch (error) {
            this.log(`deploy: the launcher could not restart the Bridge (${error instanceof Error ? error.message : String(error)}); using restart-service.ps1`);
            return false;
        }
    }
    maybeAutoRestartBridge() {
        const wantRestart = this.manualRestartQueued || (Boolean(this.restartBlocking) && this.pending.bridge > 0);
        if (!wantRestart || this.busy || this.building.bridge || this.autoRestartLaunched)
            return;
        let blocking = 0;
        if (this.restartBlocking) {
            try {
                blocking = this.restartBlocking();
            }
            catch {
                return;
            }
        }
        if (blocking !== 0)
            return;
        const manual = this.manualRestartQueued;
        this.autoRestartLaunched = true;
        this.manualRestartQueued = false;
        try {
            this.restartBridge();
        }
        catch (error) {
            if (error instanceof DeployBusyError && error.code === "resume_marks_unsaved") {
                // Held, not dropped: the next turn that ends tries again.
                this.autoRestartLaunched = false;
                this.manualRestartQueued = manual;
            }
            else {
                this.bridgeRestartPending = false;
            }
            this.log(`deploy: auto-restart Bridge skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    enqueue(job) {
        this.queued++;
        this.queue = this.queue.then(job).catch((error) => {
            this.log(`deploy: job failed: ${error instanceof Error ? error.message : String(error)}`);
        }).finally(() => {
            this.queued--;
            this.maybeAutoRestartBridge();
        });
    }
    async buildLanding({ folder, beforeSha, afterSha }) {
        const diff = await this.git(["diff", "--name-only", `${beforeSha}..${afterSha}`], folder, 60_000);
        if (diff.code !== 0)
            return this.fail(null, `Could not list what the merge changed: ${tail(diff.stderr) || `exit ${diff.code}`}`);
        if (this.lastError && this.lastError.layer === null)
            this.lastError = null;
        const layers = classifyChangedPaths(diff.stdout.split(/\r?\n/));
        if (layers.has("ui"))
            await this.build("ui", folder, afterSha);
        if (layers.has("bridge"))
            await this.build("bridge", folder, afterSha);
        if (layers.has("runtime")) {
            this.pending.runtime++;
            this.save();
        }
    }
    async build(layer, folder, sha) {
        this.building[layer] = true;
        try {
            const result = await this.run("pnpm", ["--filter", `@meridian/${layer}`, "build"], folder);
            if (result.code !== 0) {
                return this.fail(layer, `${layer === "ui" ? "UI" : "Bridge"} build failed at ${sha.slice(0, 12)}: ${tail(result.output) || `exit ${result.code}`}`);
            }
            this.pending[layer]++;
            if (layer === "ui")
                this.uiSha = sha;
            if (layer === "bridge")
                this.autoRestartLaunched = false;
            this.succeed(layer);
        }
        finally {
            this.building[layer] = false;
        }
    }
    fail(layer, message) {
        this.lastError = { layer, message };
        this.log(`deploy: ${message}`);
        this.save();
    }
    succeed(layer) {
        if (this.lastError?.layer === layer)
            this.lastError = null;
        this.save();
    }
    load() {
        if (!this.storePath)
            return;
        try {
            const data = JSON.parse(readFileSync(this.storePath, "utf8"));
            const count = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
            const pending = (data.pending ?? {});
            this.pending.ui = count(pending.ui);
            this.pending.runtime = count(pending.runtime);
            this.uiSha = typeof data.uiSha === "string" ? data.uiSha : null;
        }
        catch { /* Missing or unreadable: start from zero. */ }
    }
    save() {
        if (!this.storePath)
            return;
        try {
            replaceFileAtomicSync(this.storePath, JSON.stringify({ pending: { ui: this.pending.ui, runtime: this.pending.runtime }, uiSha: this.uiSha }), { ensureDir: true });
        }
        catch (error) {
            this.log(`deploy: could not save counts: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
//# sourceMappingURL=post-merge-deploy.js.map