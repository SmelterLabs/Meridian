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
import type {
  AppUpdateChannel,
  AppUpdateStatus,
  AppUpdateSwitchBack,
} from "../../../shared/contracts/app-update.js";
import { formatRunningVersion } from "../../../shared/app-version.js";
import {
  classifyChangedPaths,
  runCommand,
  type CommandRunner,
  type DeployLayer,
  type LandedEvent,
} from "./post-merge-deploy.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";

export type { AppUpdateChannel, AppUpdateStatus, AppUpdateSwitchBack };

export interface AppUpdateReleaseInfo {
  readonly tag: string;
  readonly version: string;
  readonly url: string | null;
  readonly notes: string | null;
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
const MAIN_REF = "refs/remotes/origin/main";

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

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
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
      lastStableTag: null,
      commitsAheadOfStable: 0,
      latestStableTag: null,
      behindLatestStable: false,
      mainSha: null,
      commitsBehindMain: 0,
      commitsAheadOfMain: 0,
      targetVersion: null,
      targetRef: null,
      targetSha: null,
      releaseUrl: null,
      releaseNotes: null,
      updateAvailable: false,
      commitsLostByUpdate: 0,
      switchBack: null,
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
    // A move in flight was decided for the channel it started on; the channel cannot change under it.
    if (this.updating) {
      throw new AppUpdateError("An update is in progress. Change the channel when it has finished.", 409, "update_in_progress");
    }
    if (channel !== this.channel) {
      this.channel = channel;
      saveChannel(this.settingsPath, channel);
      // What the old channel offered says nothing about the new one: until the check for the new
      // channel lands, the status keeps the position and offers no update.
      this.cached = {
        ...this.cached,
        channel,
        targetVersion: null,
        targetRef: null,
        targetSha: null,
        releaseUrl: null,
        releaseNotes: null,
        updateAvailable: false,
        commitsLostByUpdate: 0,
        willRestart: { ui: false, bridge: false, runtime: false },
      };
    }
    return this.check();
  }

  /**
   * One check at a time; callers that arrive during one share its answer. The answer is always
   * for the channel selected when it is given: a check that the channel changed under is thrown
   * away and run again, so a caller never gets one channel's name on another channel's offer.
   */
  async check(): Promise<AppUpdateStatus> {
    // A move in flight owns the checkout and runs its own checks; a second fetch beside it adds nothing.
    if (this.updating) return this.getStatus();
    if (this.checkInFlight) return this.checkInFlight;
    const pending = (async () => {
      let status = await this.performCheck();
      while (status.channel !== this.channel) status = await this.performCheck();
      // The answer is the finished check, so it does not describe itself as still checking.
      return { ...status, checking: false };
    })().finally(() => {
      if (this.checkInFlight === pending) this.checkInFlight = null;
    });
    this.checkInFlight = pending;
    return pending;
  }

  /** Trimmed stdout of a git command, or null when it failed or printed nothing. */
  private async gitText(args: readonly string[]): Promise<string | null> {
    const res = await this.git([...args], this.repoDir);
    const text = res.code === 0 ? res.stdout.trim() : "";
    return text || null;
  }

  /** Commits in `range` (`a..b`: in b, not in a); 0 when git cannot answer. */
  private async countCommits(range: string): Promise<number> {
    const text = await this.gitText(["rev-list", "--count", range]);
    return text ? Number.parseInt(text, 10) || 0 : 0;
  }

  /** True or false when git answers; null when it cannot (an unknown ref, for one). */
  private async isAncestor(ancestor: string, descendant: string): Promise<boolean | null> {
    const res = await this.git(["merge-base", "--is-ancestor", ancestor, descendant], this.repoDir);
    return res.code === 0 ? true : res.code === 1 ? false : null;
  }

  private async restartLayers(targetRef: string): Promise<AppUpdateStatus["willRestart"]> {
    const diffRes = await this.git(["diff", "--name-only", `HEAD..${targetRef}`], this.repoDir);
    if (diffRes.code !== 0) return { ui: false, bridge: false, runtime: false };
    const layers = classifyChangedPaths(diffRes.stdout.split(/\r?\n/).filter(Boolean));
    return { ui: layers.has("ui"), bridge: layers.has("bridge"), runtime: layers.has("runtime") };
  }

  /** The newest published release: GitHub's latest release, else the highest `v*` tag fetched. */
  private async latestRelease(ownerRepo: string | null): Promise<AppUpdateReleaseInfo | null> {
    const published = ownerRepo ? await this.fetchLatestRelease(ownerRepo) : null;
    if (published) return published;
    const tags = await this.gitText(["tag", "-l", "v*", "--sort=-v:refname"]);
    const firstTag = tags?.split(/\r?\n/).map((line) => line.trim()).find((line) => /^v\d+\.\d+\.\d+/.test(line));
    if (!firstTag) return null;
    return {
      tag: firstTag,
      version: normalizeSemver(firstTag),
      url: ownerRepo ? `https://github.com/${ownerRepo}/releases/tag/${firstTag}` : null,
      notes: null,
    };
  }

  /**
   * One check answers for both channels: it fetches the release tags and `origin/main` together
   * and works out where the running commit stands against each, whichever channel is selected.
   *
   * Rule: an update never moves the running app backwards. `updateAvailable` is true only when
   * the selected channel holds something strictly newer than HEAD. On Stable that means the
   * latest release is not already part of HEAD and its version is greater than the last release
   * HEAD is built on; on Main it means `origin/main` has commits HEAD lacks and HEAD has none
   * that `origin/main` lacks. A build ahead of the latest release has no update, only the
   * separately confirmed `switchBack`.
   */
  private async performCheck(): Promise<AppUpdateStatus> {
    const channel = this.channel;
    const currentVersion = readPackageVersion(this.repoDir);
    let lastError: string | null = null;

    const currentSha = (await this.gitText(["rev-parse", "--short=8", "HEAD"])) ?? "";
    const statusRes = await this.git(["status", "--porcelain"], this.repoDir);
    const dirtyWorkingTree = statusRes.code === 0 && statusRes.stdout.trim().length > 0;
    const remoteUrl = await this.gitText(["remote", "get-url", "origin"]);
    const ownerRepo = remoteUrl ? parseGitHubOwnerRepo(remoteUrl) : null;

    const fetchRes = await this.git(
      ["fetch", "origin", "--tags", "--quiet", `+refs/heads/main:${MAIN_REF}`],
      this.repoDir,
    );
    if (fetchRes.code !== 0) {
      lastError = `Could not reach origin: ${(fetchRes.stderr || fetchRes.stdout).trim() || "git fetch failed"}`;
    }

    // Position against Stable.
    const currentTag = await this.gitText(["describe", "--tags", "--exact-match", "--match", "v*"]);
    const lastStableTag = await this.gitText(["describe", "--tags", "--abbrev=0", "--match", "v*"]);
    const commitsAheadOfStable = lastStableTag ? await this.countCommits(`refs/tags/${lastStableTag}..HEAD`) : 0;

    const release = await this.latestRelease(ownerRepo);
    const latestStableTag = release?.tag ?? null;
    const latestRef = release ? `refs/tags/${release.tag}` : null;
    const latestSha = latestRef ? await this.gitText(["rev-parse", "--short=8", `${latestRef}^{commit}`]) : null;
    // Only a release whose tag is in this checkout can be compared, or applied.
    const latestInHead = latestRef && latestSha ? await this.isAncestor(latestRef, "HEAD") : null;
    let behindLatestStable = false;
    let switchBack: AppUpdateSwitchBack | null = null;
    if (release && latestRef && latestInHead === false) {
      behindLatestStable = lastStableTag
        ? compareSemver(release.version, lastStableTag) > 0
        // No release under HEAD at all: the release is newer only if HEAD leads straight to it.
        : (await this.isAncestor("HEAD", latestRef)) === true;
    } else if (release && latestRef && latestInHead === true) {
      const commitsRemoved = await this.countCommits(`${latestRef}..HEAD`);
      if (commitsRemoved > 0) switchBack = { tag: release.tag, commitsRemoved };
    }

    // Position against Main.
    const mainSha = await this.gitText(["rev-parse", "--short=8", `${MAIN_REF}^{commit}`]);
    const commitsBehindMain = mainSha ? await this.countCommits(`HEAD..${MAIN_REF}`) : 0;
    const commitsAheadOfMain = mainSha ? await this.countCommits(`${MAIN_REF}..HEAD`) : 0;

    let targetVersion: string | null = null;
    let targetRef: string | null = null;
    let targetSha: string | null = null;
    let releaseUrl: string | null = null;
    let releaseNotes: string | null = null;
    let updateAvailable = false;
    let commitsLostByUpdate = 0;
    let willRestart: AppUpdateStatus["willRestart"] = { ui: false, bridge: false, runtime: false };

    if (channel === "stable") {
      if (release && latestRef) {
        targetVersion = release.version;
        targetRef = release.tag;
        targetSha = latestSha;
        releaseUrl = release.url;
        releaseNotes = release.notes;
        updateAvailable = behindLatestStable;
        if (updateAvailable) {
          commitsLostByUpdate = await this.countCommits(`${latestRef}..HEAD`);
          willRestart = await this.restartLayers(latestRef);
        }
      }
    } else if (mainSha) {
      targetRef = "origin/main";
      targetSha = mainSha;
      updateAvailable = commitsBehindMain > 0 && commitsAheadOfMain === 0;
      if (ownerRepo && currentSha && currentSha !== mainSha) {
        releaseUrl = `https://github.com/${ownerRepo}/compare/${currentSha}...${mainSha}`;
      }
      if (updateAvailable) {
        releaseNotes = await this.gitText(["log", "--oneline", "-n", "12", `HEAD..${MAIN_REF}`]);
        willRestart = await this.restartLayers(MAIN_REF);
      }
    }

    const next: AppUpdateStatus = {
      channel,
      currentVersion,
      currentSha,
      currentTag,
      lastStableTag,
      commitsAheadOfStable,
      latestStableTag,
      behindLatestStable,
      mainSha,
      commitsBehindMain,
      commitsAheadOfMain,
      targetVersion,
      targetRef,
      targetSha,
      releaseUrl,
      releaseNotes,
      updateAvailable,
      commitsLostByUpdate,
      switchBack,
      checking: false,
      updating: this.updating,
      checkedAt: this.now().toISOString(),
      lastError,
      dirtyWorkingTree,
      willRestart,
    };
    // Kept only if it is for the channel still selected; `check()` runs it again otherwise.
    if (channel === this.channel) this.cached = next;
    return { ...next, checking: this.checkInFlight !== null };
  }

  /** Applies the selected channel's update. Refuses anything that is not a move forward. */
  apply(): Promise<AppUpdateApplyResult> {
    return this.move(null);
  }

  /**
   * The one deliberate way back: returns a build that is ahead of the latest release to that
   * release. `tag` must be the release the user was shown and confirmed; it is never inferred.
   */
  switchBack(tag: string): Promise<AppUpdateApplyResult> {
    return this.move(tag);
  }

  private async move(switchBackTag: string | null): Promise<AppUpdateApplyResult> {
    if (this.updating) {
      throw new AppUpdateError("An update is already in progress.", 409, "update_in_progress");
    }
    this.updating = true;
    try {
      // A check already under way finishes before anything moves, so two git commands never
      // work the checkout at once.
      if (this.checkInFlight) await this.checkInFlight.catch(() => undefined);
      // Refresh against the remote first: the decision is made on what is there now. Everything
      // below reads the channel this check was made for, never the setting.
      const checked = await this.performCheck();
      const channel = checked.channel;
      if (checked.dirtyWorkingTree) {
        throw new AppUpdateError(
          "Local repository has uncommitted changes. Commit or stash them before updating.",
          409,
          "dirty_working_tree",
        );
      }

      if (switchBackTag !== null) {
        if (!checked.switchBack || checked.switchBack.tag !== switchBackTag) {
          throw new AppUpdateError(
            `Switching back to ${switchBackTag} is not available: it is not the latest release behind the running build.`,
            409,
            "switch_back_unavailable",
          );
        }
      } else if (!checked.updateAvailable || !checked.targetRef) {
        if (channel === "stable" && checked.switchBack) {
          throw new AppUpdateError(
            `Meridian is ${plural(checked.switchBack.commitsRemoved, "commit")} ahead of ${checked.switchBack.tag}. ` +
              "An update never moves the running app backwards; use Switch back in Settings to return to that release.",
            409,
            "would_move_backwards",
          );
        }
        if (channel === "main" && checked.commitsBehindMain > 0 && checked.commitsAheadOfMain > 0) {
          throw new AppUpdateError(
            `The running build has ${plural(checked.commitsAheadOfMain, "commit")} that main does not, so main cannot be applied without removing them.`,
            409,
            "would_move_backwards",
          );
        }
        throw new AppUpdateError("Meridian is already up to date on this channel.", 409, "up_to_date");
      }

      const moveToTag = switchBackTag ?? (channel === "stable" ? checked.targetRef : null);
      const destination = moveToTag ? `refs/tags/${moveToTag}` : MAIN_REF;
      if (switchBackTag === null) {
        // Asked again of git itself, immediately before anything moves: a destination already
        // inside HEAD is a move backwards, and one git cannot place is not applied at all.
        if ((await this.isAncestor(destination, "HEAD")) !== false) {
          throw new AppUpdateError(
            "This update would move the running app backwards, so it was not applied.",
            409,
            "would_move_backwards",
          );
        }
      }

      const beforeRes = await this.git(["rev-parse", "HEAD"], this.repoDir);
      if (beforeRes.code !== 0) {
        throw new AppUpdateError("Could not determine current commit.", 500, "git_error");
      }
      const beforeSha = beforeRes.stdout.trim();

      if (moveToTag) {
        const co = await this.git(["checkout", "--detach", destination], this.repoDir);
        if (co.code !== 0) {
          throw new AppUpdateError(
            `Failed to switch to ${moveToTag}: ${(co.stderr || co.stdout).trim()}`,
            500,
            "git_checkout_failed",
          );
        }
      } else {
        // Ensure we are on local `main` and fast-forward to `origin/main`.
        const branchRes = await this.git(["branch", "--show-current"], this.repoDir);
        if (branchRes.stdout.trim() !== "main") {
          // Leaving HEAD for a local main that cannot then fast-forward would strand the app on
          // an older commit, so that is settled before the checkout.
          const localMain = await this.gitText(["rev-parse", "--verify", "--quiet", "refs/heads/main"]);
          if (localMain && (await this.isAncestor("refs/heads/main", MAIN_REF)) !== true) {
            throw new AppUpdateError(
              "The local main branch has commits that origin/main does not, so it cannot be fast-forwarded.",
              409,
              "would_move_backwards",
            );
          }
          const coMain = await this.git(["checkout", "main"], this.repoDir);
          if (coMain.code !== 0) {
            throw new AppUpdateError(
              `Failed to switch to main: ${(coMain.stderr || coMain.stdout).trim()}`,
              500,
              "git_checkout_failed",
            );
          }
        }
        const ff = await this.git(["merge", "--ff-only", MAIN_REF], this.repoDir);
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

      // The move is over by the time this answer is read.
      const status = { ...(await this.performCheck()), updating: false };
      this.log(
        `app-update: ${switchBackTag ? "switched back" : "updated"} to ${formatRunningVersion({
          lastStableTag: status.lastStableTag,
          commitsAheadOfStable: status.commitsAheadOfStable,
          sha: status.currentSha,
          fallbackVersion: status.currentVersion,
        })}`,
      );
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
