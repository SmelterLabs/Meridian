/**
 * Meridian self-updater: checks for and applies updates to Meridian itself on
 * either the `stable` channel (tagged GitHub Releases, default) or the `main`
 * channel (latest commits on `origin/main`).
 *
 * Separate from CLI/model updates (`cli-updates.ts`). After moving the checkout
 * forward, changed layers (UI, Bridge, Runtime) are handed to `PostMergeDeploy`
 * so builds and restarts follow the same safe queue as landed PRs.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyChangedPaths,
  runCommand,
  type CommandRunner,
  type DeployLayer,
  type LandedEvent,
} from "./post-merge-deploy.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";

export type AppUpdateChannel = "stable" | "main";

export interface AppUpdateReleaseInfo {
  readonly tag: string;
  readonly version: string;
  readonly url: string | null;
  readonly notes: string | null;
}

export interface AppUpdateStatus {
  readonly channel: AppUpdateChannel;
  readonly currentVersion: string;
  readonly currentSha: string;
  readonly currentTag: string | null;
  readonly targetVersion: string | null;
  readonly targetRef: string | null;
  readonly targetSha: string | null;
  readonly commitsBehind: number;
  readonly releaseUrl: string | null;
  readonly releaseNotes: string | null;
  readonly updateAvailable: boolean;
  readonly checking: boolean;
  readonly updating: boolean;
  readonly checkedAt: string | null;
  readonly lastError: string | null;
  readonly dirtyWorkingTree: boolean;
  readonly willRestart: { readonly ui: boolean; readonly bridge: boolean; readonly runtime: boolean };
}

export interface AppUpdateApplyResult {
  readonly ok: true;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly layers: readonly DeployLayer[];
  readonly status: AppUpdateStatus;
}

export class AppUpdateError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "AppUpdateError";
  }
}

export type ReleaseFetcher = (ownerRepo: string) => Promise<AppUpdateReleaseInfo | null>;

export interface AppUpdaterDeps {
  readonly settingsPath?: string | null;
  readonly servedRepo?: string | null;
  readonly git?: GitRunner;
  readonly run?: CommandRunner;
  readonly fetchLatestRelease?: ReleaseFetcher;
  readonly onLanded?: (event: LandedEvent) => void;
  readonly log?: (message: string) => void;
  readonly now?: () => Date;
}

const DEFAULT_SERVED_REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function normalizeSemver(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

/** Compares two `MAJOR.MINOR.PATCH` strings. Returns >0 if a > b, <0 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = normalizeSemver(a).split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = normalizeSemver(b).split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Extracts `owner/repo` from an HTTPS or SSH GitHub remote URL. */
export function parseGitHubOwnerRepo(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const https = trimmed.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (https) return `${https[1]}/${https[2]}`;
  const ssh = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  return null;
}

function readPackageVersion(repoDir: string): string {
  try {
    const raw = readFileSync(join(repoDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function defaultReleaseFetcher(ownerRepo: string): Promise<AppUpdateReleaseInfo | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://api.github.com/repos/${ownerRepo}/releases/latest`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Meridian-App-Updater",
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      tag_name?: unknown;
      html_url?: unknown;
      body?: unknown;
    };
    const tag = typeof body.tag_name === "string" ? body.tag_name.trim() : "";
    if (!tag) return null;
    const notesRaw = typeof body.body === "string" ? body.body.trim() : "";
    const notes = notesRaw ? notesRaw.slice(0, 1200) : null;
    return {
      tag,
      version: normalizeSemver(tag),
      url: typeof body.html_url === "string" ? body.html_url : null,
      notes,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function loadChannel(settingsPath: string | null): AppUpdateChannel {
  if (!settingsPath || !existsSync(settingsPath)) return "stable";
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { channel?: unknown };
    return parsed.channel === "main" ? "main" : "stable";
  } catch {
    return "stable";
  }
}

function saveChannel(settingsPath: string | null, channel: AppUpdateChannel): void {
  if (!settingsPath) return;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    const tmp = `${settingsPath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ channel }, null, 2) + "\n", "utf8");
    renameSync(tmp, settingsPath);
  } catch {
    // Non-fatal: keep in-memory channel.
  }
}

export class AppUpdater {
  private readonly settingsPath: string | null;
  private readonly repoDir: string;
  private readonly git: GitRunner;
  private readonly run: CommandRunner;
  private readonly fetchLatestRelease: ReleaseFetcher;
  private readonly onLanded: ((event: LandedEvent) => void) | undefined;
  private readonly log: (message: string) => void;
  private readonly now: () => Date;

  private channel: AppUpdateChannel;
  private cached: AppUpdateStatus;
  private checkInFlight: Promise<AppUpdateStatus> | null = null;
  private updating = false;

  constructor(deps: AppUpdaterDeps = {}) {
    this.settingsPath = deps.settingsPath === undefined ? null : deps.settingsPath;
    this.repoDir = deps.servedRepo === undefined || deps.servedRepo === null ? DEFAULT_SERVED_REPO : resolve(deps.servedRepo);
    this.git = deps.git ?? runGit;
    this.run = deps.run ?? runCommand;
    this.fetchLatestRelease = deps.fetchLatestRelease ?? defaultReleaseFetcher;
    this.onLanded = deps.onLanded;
    this.log = deps.log ?? (() => undefined);
    this.now = deps.now ?? (() => new Date());

    this.channel = loadChannel(this.settingsPath);
    this.cached = {
      channel: this.channel,
      currentVersion: readPackageVersion(this.repoDir),
      currentSha: "",
      currentTag: null,
      targetVersion: null,
      targetRef: null,
      targetSha: null,
      commitsBehind: 0,
      releaseUrl: null,
      releaseNotes: null,
      updateAvailable: false,
      checking: false,
      updating: false,
      checkedAt: null,
      lastError: null,
      dirtyWorkingTree: false,
      willRestart: { ui: false, bridge: false, runtime: false },
    };
  }

  getStatus(): AppUpdateStatus {
    return {
      ...this.cached,
      channel: this.channel,
      checking: this.checkInFlight !== null,
      updating: this.updating,
    };
  }

  async setChannel(channel: AppUpdateChannel): Promise<AppUpdateStatus> {
    if (channel !== "stable" && channel !== "main") {
      throw new AppUpdateError("Channel must be 'stable' or 'main'.", 400, "invalid_channel");
    }
    this.channel = channel;
    saveChannel(this.settingsPath, channel);
    this.cached = { ...this.cached, channel };
    return this.check();
  }

  async check(): Promise<AppUpdateStatus> {
    if (this.checkInFlight) return this.checkInFlight;
    const pending = this.performCheck().finally(() => {
      if (this.checkInFlight === pending) this.checkInFlight = null;
    });
    this.checkInFlight = pending;
    return pending;
  }

  private async performCheck(): Promise<AppUpdateStatus> {
    const channel = this.channel;
    const currentVersion = readPackageVersion(this.repoDir);
    let currentSha = "";
    let currentTag: string | null = null;
    let dirtyWorkingTree = false;
    let ownerRepo: string | null = null;
    let lastError: string | null = null;

    const headRes = await this.git(["rev-parse", "--short=8", "HEAD"], this.repoDir);
    if (headRes.code === 0) currentSha = headRes.stdout.trim();

    const tagRes = await this.git(["describe", "--tags", "--exact-match", "--match", "v*"], this.repoDir);
    if (tagRes.code === 0 && tagRes.stdout.trim()) currentTag = tagRes.stdout.trim();

    const statusRes = await this.git(["status", "--porcelain"], this.repoDir);
    if (statusRes.code === 0) dirtyWorkingTree = statusRes.stdout.trim().length > 0;

    const remoteRes = await this.git(["remote", "get-url", "origin"], this.repoDir);
    if (remoteRes.code === 0) ownerRepo = parseGitHubOwnerRepo(remoteRes.stdout);

    // Fetch latest refs from origin.
    const fetchArgs = channel === "stable" ? ["fetch", "origin", "--tags", "--quiet"] : ["fetch", "origin", "main", "--quiet"];
    const fetchRes = await this.git(fetchArgs, this.repoDir);
    if (fetchRes.code !== 0) {
      lastError = `Could not reach origin: ${(fetchRes.stderr || fetchRes.stdout).trim() || "git fetch failed"}`;
    }

    let targetVersion: string | null = null;
    let targetRef: string | null = null;
    let targetSha: string | null = null;
    let commitsBehind = 0;
    let releaseUrl: string | null = null;
    let releaseNotes: string | null = null;
    let updateAvailable = false;
    let willRestart = { ui: false, bridge: false, runtime: false };

    if (channel === "stable") {
      let release: AppUpdateReleaseInfo | null = null;
      if (ownerRepo) {
        release = await this.fetchLatestRelease(ownerRepo);
      }
      if (!release) {
        // Fallback: latest local/fetched v* tag sorted by semver.
        const tagsRes = await this.git(["tag", "-l", "v*", "--sort=-v:refname"], this.repoDir);
        if (tagsRes.code === 0) {
          const firstTag = tagsRes.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => /^v\d+\.\d+\.\d+/.test(line));
          if (firstTag) {
            release = {
              tag: firstTag,
              version: normalizeSemver(firstTag),
              url: ownerRepo ? `https://github.com/${ownerRepo}/releases/tag/${firstTag}` : null,
              notes: null,
            };
          }
        }
      }

      if (release) {
        targetVersion = release.version;
        targetRef = release.tag;
        releaseUrl = release.url;
        releaseNotes = release.notes;
        const shaRes = await this.git(["rev-parse", "--short=8", `refs/tags/${release.tag}^{commit}`], this.repoDir);
        if (shaRes.code === 0) targetSha = shaRes.stdout.trim();

        const semverDiff = compareSemver(release.version, currentVersion);
        const differentCommit = Boolean(targetSha && currentSha && targetSha !== currentSha);
        // Update available if release version is newer, or user switched onto Stable from a different commit.
        updateAvailable = semverDiff > 0 || (differentCommit && currentTag !== release.tag);

        if (updateAvailable && targetSha && currentSha) {
          const diffRes = await this.git(["diff", "--name-only", `${currentSha}..${targetSha}`], this.repoDir);
          if (diffRes.code === 0) {
            const layers = classifyChangedPaths(diffRes.stdout.split(/\r?\n/).filter(Boolean));
            willRestart = { ui: layers.has("ui"), bridge: layers.has("bridge"), runtime: layers.has("runtime") };
          }
        }
      }
    } else {
      // Main channel: compare HEAD to origin/main.
      const mainShaRes = await this.git(["rev-parse", "--short=8", "origin/main"], this.repoDir);
      if (mainShaRes.code === 0) {
        targetSha = mainShaRes.stdout.trim();
        targetRef = "origin/main";
        targetVersion = `${currentVersion}-main`;
        const behindRes = await this.git(["rev-list", "--count", "HEAD..origin/main"], this.repoDir);
        if (behindRes.code === 0) {
          commitsBehind = Number.parseInt(behindRes.stdout.trim(), 10) || 0;
        }
        updateAvailable = commitsBehind > 0 || (Boolean(currentSha && targetSha) && currentSha !== targetSha);
        if (ownerRepo && currentSha && targetSha && currentSha !== targetSha) {
          releaseUrl = `https://github.com/${ownerRepo}/compare/${currentSha}...${targetSha}`;
        }
        if (updateAvailable && currentSha && targetSha) {
          const logRes = await this.git(["log", "--oneline", "-n", "12", `${currentSha}..origin/main`], this.repoDir);
          if (logRes.code === 0 && logRes.stdout.trim()) {
            releaseNotes = logRes.stdout.trim();
          }
          const diffRes = await this.git(["diff", "--name-only", `${currentSha}..origin/main`], this.repoDir);
          if (diffRes.code === 0) {
            const layers = classifyChangedPaths(diffRes.stdout.split(/\r?\n/).filter(Boolean));
            willRestart = { ui: layers.has("ui"), bridge: layers.has("bridge"), runtime: layers.has("runtime") };
          }
        }
      }
    }

    const next: AppUpdateStatus = {
      channel,
      currentVersion,
      currentSha,
      currentTag,
      targetVersion,
      targetRef,
      targetSha,
      commitsBehind,
      releaseUrl,
      releaseNotes,
      updateAvailable,
      checking: false,
      updating: this.updating,
      checkedAt: this.now().toISOString(),
      lastError,
      dirtyWorkingTree,
      willRestart,
    };
    this.cached = next;
    return this.getStatus();
  }

  async apply(): Promise<AppUpdateApplyResult> {
    if (this.updating) {
      throw new AppUpdateError("An update is already in progress.", 409, "update_in_progress");
    }
    this.updating = true;
    try {
      const checked = await this.performCheck();
      if (checked.dirtyWorkingTree) {
        throw new AppUpdateError(
          "Local repository has uncommitted changes. Commit or stash them before updating.",
          409,
          "dirty_working_tree",
        );
      }
      if (!checked.updateAvailable || !checked.targetRef) {
        throw new AppUpdateError("Meridian is already up to date on this channel.", 409, "up_to_date");
      }

      const beforeRes = await this.git(["rev-parse", "HEAD"], this.repoDir);
      if (beforeRes.code !== 0) {
        throw new AppUpdateError("Could not determine current commit.", 500, "git_error");
      }
      const beforeSha = beforeRes.stdout.trim();

      if (this.channel === "stable") {
        const co = await this.git(["checkout", "--detach", `refs/tags/${checked.targetRef}`], this.repoDir);
        if (co.code !== 0) {
          throw new AppUpdateError(
            `Failed to switch to ${checked.targetRef}: ${(co.stderr || co.stdout).trim()}`,
            500,
            "git_checkout_failed",
          );
        }
      } else {
        // Ensure we are on local `main` and fast-forward to `origin/main`.
        const branchRes = await this.git(["branch", "--show-current"], this.repoDir);
        if (branchRes.stdout.trim() !== "main") {
          const coMain = await this.git(["checkout", "main"], this.repoDir);
          if (coMain.code !== 0) {
            throw new AppUpdateError(
              `Failed to switch to main: ${(coMain.stderr || coMain.stdout).trim()}`,
              500,
              "git_checkout_failed",
            );
          }
        }
        const ff = await this.git(["merge", "--ff-only", "origin/main"], this.repoDir);
        if (ff.code !== 0) {
          throw new AppUpdateError(
            `Failed to fast-forward main: ${(ff.stderr || ff.stdout).trim()}`,
            500,
            "git_merge_failed",
          );
        }
      }

      const afterRes = await this.git(["rev-parse", "HEAD"], this.repoDir);
      const afterSha = afterRes.code === 0 ? afterRes.stdout.trim() : beforeSha;

      const diffRes = await this.git(["diff", "--name-only", `${beforeSha}..${afterSha}`], this.repoDir);
      const changedFiles = diffRes.code === 0 ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];
      const layers = [...classifyChangedPaths(changedFiles)];

      // Reinstall dependencies if lockfile or any package.json changed.
      if (changedFiles.some((f) => f === "pnpm-lock.yaml" || f.endsWith("package.json"))) {
        this.log("app-update: dependencies changed, running pnpm install");
        const install = await this.run("pnpm", ["install", "--frozen-lockfile"], this.repoDir);
        if (install.code !== 0) {
          const fallback = await this.run("pnpm", ["install"], this.repoDir);
          if (fallback.code !== 0) {
            throw new AppUpdateError(`pnpm install failed: ${fallback.output}`, 500, "install_failed");
          }
        }
      }

      if (beforeSha !== afterSha && this.onLanded) {
        this.onLanded({ folder: this.repoDir, beforeSha, afterSha });
      }

      const status = await this.performCheck();
      return { ok: true, beforeSha, afterSha, layers, status };
    } catch (error) {
      if (error instanceof AppUpdateError) {
        this.cached = { ...this.cached, lastError: error.message };
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.cached = { ...this.cached, lastError: message };
      throw new AppUpdateError(message, 500, "update_failed");
    } finally {
      this.updating = false;
    }
  }
}
