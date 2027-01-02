import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatRunningVersion } from "../../../shared/app-version.js";
import { AppUpdateError, AppUpdater, compareSemver, parseGitHubOwnerRepo, type AppUpdateStatus } from "./app-updater.js";
import { PostMergeDeploy } from "./post-merge-deploy.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";

// Every position is checked against real repositories: an "origin" that plays the published
// project and a clone of it that plays the installed app.
const tempDirs: string[] = [];
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Adds one commit to `repo` that changes `file`, and returns its full sha. */
function commit(repo: string, file = "notes.txt"): string {
  const path = join(repo, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${Math.random()}\n`, "utf8");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `change ${file}`);
  return git(repo, "rev-parse", "HEAD");
}

function commits(repo: string, count: number): void {
  for (let i = 0; i < count; i += 1) commit(repo);
}

/** An origin with one commit on `main`, tagged `firstTag`. */
function makeOrigin(firstTag = "v0.2.0"): { root: string; origin: string } {
  const root = mkdtempSync(join(tmpdir(), "meridian-app-updater-"));
  tempDirs.push(root);
  const origin = join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "meridian", version: firstTag.slice(1) }), "utf8");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "first");
  git(origin, "tag", firstTag);
  return { root, origin };
}

/** Clones the origin as the installed app, as it stands now. */
function install(root: string, origin: string): string {
  const app = join(root, "app");
  git(root, "clone", "-q", origin, app);
  return app;
}

function updaterFor(root: string, app: string, extra: ConstructorParameters<typeof AppUpdater>[0] = {}): AppUpdater {
  return new AppUpdater({
    settingsPath: join(root, "app-update-settings.json"),
    servedRepo: app,
    fetchLatestRelease: async () => null,
    ...extra,
  });
}

/** Real git, except that the origin reads as a hosted project, so the release host is consulted. */
const hostedGit: GitRunner = async (args, cwd) =>
  args[0] === "remote" && args[1] === "get-url"
    ? { code: 0, stdout: "https://github.com/example/meridian.git\n", stderr: "" }
    : runGit(args, cwd);

function label(status: AppUpdateStatus): string {
  return formatRunningVersion({
    lastStableTag: status.lastStableTag,
    commitsAheadOfStable: status.commitsAheadOfStable,
    sha: status.currentSha,
    fallbackVersion: status.currentVersion,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("app-updater helpers", () => {
  it("compares semantic versions", () => {
    expect(compareSemver("0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("v0.2.1", "0.2.0")).toBeGreaterThan(0);
    expect(compareSemver("0.3.0", "0.2.9")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "0.99.99")).toBeGreaterThan(0);
    expect(compareSemver("0.1.9", "0.2.0")).toBeLessThan(0);
  });

  it("parses HTTPS and SSH GitHub remote URLs", () => {
    expect(parseGitHubOwnerRepo("https://github.com/example/meridian.git")).toBe("example/meridian");
    expect(parseGitHubOwnerRepo("https://github.com/example/meridian")).toBe("example/meridian");
    expect(parseGitHubOwnerRepo("git@github.com:example/meridian.git")).toBe("example/meridian");
    expect(parseGitHubOwnerRepo("file:///tmp/local")).toBeNull();
  });
});

describe("formatRunningVersion", () => {
  it("is the bare release on a release tag", () => {
    expect(formatRunningVersion({ lastStableTag: "v0.2.0", commitsAheadOfStable: 0, sha: "53ad2b14" })).toBe("Meridian v0.2.0");
  });

  it("adds the commit count and short sha when ahead of the last release", () => {
    expect(formatRunningVersion({ lastStableTag: "v0.2.0", commitsAheadOfStable: 9, sha: "53ad2b14" }))
      .toBe("Meridian v0.2.0+9 · 53ad2b14");
    expect(formatRunningVersion({ lastStableTag: "v0.2.0", commitsAheadOfStable: 1, sha: "" })).toBe("Meridian v0.2.0+1");
  });

  it("never claims a release it cannot place: with no tag it names the manifest version and the commit", () => {
    expect(formatRunningVersion({ lastStableTag: null, sha: "53ad2b14", fallbackVersion: "0.2.0" })).toBe("Meridian v0.2.0 · 53ad2b14");
    expect(formatRunningVersion({ fallbackVersion: "v0.2.0" })).toBe("Meridian v0.2.0");
    expect(formatRunningVersion({})).toBe("Meridian");
  });

  it("takes another product name and tolerates a tag without its v", () => {
    expect(formatRunningVersion({ lastStableTag: "1.4.0", commitsAheadOfStable: 2, sha: "abc12345" }, "Other"))
      .toBe("Other v1.4.0+2 · abc12345");
  });
});

describe("AppUpdater position", { timeout: 60_000 }, () => {
  it("exactly on the latest release: nothing to update on either channel", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const updater = updaterFor(root, app);

    const stable = await updater.check();
    expect(stable).toMatchObject({
      channel: "stable", checking: false, currentTag: "v0.2.0", lastStableTag: "v0.2.0", commitsAheadOfStable: 0,
      latestStableTag: "v0.2.0", behindLatestStable: false,
      commitsBehindMain: 0, commitsAheadOfMain: 0, updateAvailable: false, switchBack: null,
    });
    expect(stable.mainSha).toBe(stable.currentSha);
    expect(label(stable)).toBe("Meridian v0.2.0");
    expect((await updater.setChannel("main")).updateAvailable).toBe(false);
  });

  it("on main, 9 commits ahead of the latest release, channel Stable: no update, and apply refuses to go back", async () => {
    const { root, origin } = makeOrigin();
    commits(origin, 9);
    const app = install(root, origin);
    const head = git(app, "rev-parse", "HEAD");
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { onLanded });

    const status = await updater.check();
    expect(status).toMatchObject({
      channel: "stable", currentTag: null, lastStableTag: "v0.2.0", commitsAheadOfStable: 9,
      latestStableTag: "v0.2.0", behindLatestStable: false, commitsBehindMain: 0, commitsAheadOfMain: 0,
      updateAvailable: false, switchBack: { tag: "v0.2.0", commitsRemoved: 9 },
    });
    expect(label(status)).toBe(`Meridian v0.2.0+9 · ${head.slice(0, 8)}`);

    await expect(updater.apply()).rejects.toMatchObject({ code: "would_move_backwards", statusCode: 409 });
    expect(git(app, "rev-parse", "HEAD")).toBe(head);
    expect(git(app, "branch", "--show-current")).toBe("main");
    expect(onLanded).not.toHaveBeenCalled();
  });

  it("a release reported by the host is still no update while the running build is ahead of it", async () => {
    const { root, origin } = makeOrigin();
    commits(origin, 2);
    const app = install(root, origin);
    const fetchLatestRelease = vi.fn(async () => ({ tag: "v0.2.0", version: "0.2.0", url: "https://example.com/v0.2.0", notes: "First" }));
    const updater = updaterFor(root, app, { git: hostedGit, fetchLatestRelease });
    const status = await updater.check();
    expect(fetchLatestRelease).toHaveBeenCalledWith("example/meridian");
    expect(status.updateAvailable).toBe(false);
    expect(status).toMatchObject({ targetRef: "v0.2.0", releaseNotes: "First", switchBack: { tag: "v0.2.0", commitsRemoved: 2 } });
    await expect(updater.apply()).rejects.toMatchObject({ code: "would_move_backwards" });
  });

  it("ahead of the release and behind main: Stable has no update, Main fast-forwards", async () => {
    const { root, origin } = makeOrigin();
    commits(origin, 2);
    const app = install(root, origin);
    commit(origin, "apps/ui/src/a.ts");
    commit(origin);
    const mainTip = commit(origin);
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { onLanded });

    const stable = await updater.check();
    expect(stable).toMatchObject({
      lastStableTag: "v0.2.0", commitsAheadOfStable: 2, commitsBehindMain: 3, commitsAheadOfMain: 0,
      updateAvailable: false, mainSha: mainTip.slice(0, 8),
    });

    const main = await updater.setChannel("main");
    expect(main).toMatchObject({
      channel: "main", updateAvailable: true, targetRef: "origin/main", targetSha: mainTip.slice(0, 8),
      commitsBehindMain: 3, commitsLostByUpdate: 0, willRestart: { ui: true, bridge: false, runtime: false },
    });
    expect(main.releaseNotes?.split("\n")).toHaveLength(3);

    const before = git(app, "rev-parse", "HEAD");
    const applied = await updater.apply();
    expect(applied.afterSha).toBe(mainTip);
    expect(applied.layers).toEqual(["ui"]);
    expect(git(app, "rev-parse", "HEAD")).toBe(mainTip);
    expect(applied.status).toMatchObject({ updateAvailable: false, commitsBehindMain: 0, commitsAheadOfStable: 5 });
    expect(onLanded).toHaveBeenCalledWith({ folder: app, beforeSha: before, afterSha: mainTip });
  });

  it("behind a newer release: Stable offers it and applies it", async () => {
    const { root, origin } = makeOrigin();
    commit(origin);
    const app = install(root, origin);
    commit(origin, "apps/bridge/src/index.ts");
    const released = commit(origin, "pnpm-lock.yaml");
    git(origin, "tag", "v0.2.1");
    commit(origin);
    const run = vi.fn(async () => ({ code: 0, output: "" }));
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { run, onLanded });

    const status = await updater.check();
    expect(status).toMatchObject({
      lastStableTag: "v0.2.0", commitsAheadOfStable: 1, latestStableTag: "v0.2.1", behindLatestStable: true,
      updateAvailable: true, targetVersion: "0.2.1", targetRef: "v0.2.1", targetSha: released.slice(0, 8),
      commitsLostByUpdate: 0, switchBack: null, commitsBehindMain: 3,
      willRestart: { ui: false, bridge: true, runtime: false },
    });

    const applied = await updater.apply();
    expect(applied.afterSha).toBe(released);
    expect(applied.layers).toEqual(["bridge"]);
    expect(run).toHaveBeenCalledWith("pnpm", ["install", "--frozen-lockfile"], app);
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(applied.status).toMatchObject({
      currentTag: "v0.2.1", lastStableTag: "v0.2.1", commitsAheadOfStable: 0, updateAvailable: false, commitsBehindMain: 1,
    });
    expect(label(applied.status)).toBe("Meridian v0.2.1");
  });

  it("detached on an old release: behind the newer release and behind main", async () => {
    const { root, origin } = makeOrigin("v0.1.0");
    commits(origin, 2);
    git(origin, "tag", "v0.2.0");
    commit(origin);
    const app = install(root, origin);
    git(app, "checkout", "-q", "--detach", "refs/tags/v0.1.0");
    const updater = updaterFor(root, app);

    const status = await updater.check();
    expect(status).toMatchObject({
      currentTag: "v0.1.0", lastStableTag: "v0.1.0", commitsAheadOfStable: 0,
      latestStableTag: "v0.2.0", behindLatestStable: true, updateAvailable: true, targetRef: "v0.2.0",
      commitsBehindMain: 3, commitsAheadOfMain: 0, switchBack: null,
    });
    expect(label(status)).toBe("Meridian v0.1.0");

    // On Main the same build is offered main, and gets there from the detached commit.
    expect((await updater.setChannel("main")).updateAvailable).toBe(true);
    await updater.apply();
    expect(git(app, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "main"));
    expect(git(app, "branch", "--show-current")).toBe("main");
  });

  it("an older release than the one the build is on is never an update, whatever the host reports", async () => {
    const { root, origin } = makeOrigin("v0.1.0");
    commit(origin);
    git(origin, "tag", "v0.2.0");
    const app = install(root, origin);
    const updater = updaterFor(root, app, {
      git: hostedGit,
      fetchLatestRelease: async () => ({ tag: "v0.1.0", version: "0.1.0", url: null, notes: null }),
    });
    const status = await updater.check();
    expect(status).toMatchObject({ lastStableTag: "v0.2.0", latestStableTag: "v0.1.0", behindLatestStable: false, updateAvailable: false });
    await expect(updater.apply()).rejects.toBeInstanceOf(AppUpdateError);
    expect(git(app, "describe", "--tags", "--exact-match")).toBe("v0.2.0");
  });

  it("local commits that main does not have: ahead of main, and Main will not drop them", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    commit(app);
    const updater = updaterFor(root, app);
    await updater.setChannel("main");

    expect(await updater.check()).toMatchObject({ commitsAheadOfMain: 1, commitsBehindMain: 0, updateAvailable: false });
    await expect(updater.apply()).rejects.toMatchObject({ code: "up_to_date" });

    commit(origin);
    const diverged = await updater.check();
    expect(diverged).toMatchObject({ commitsAheadOfMain: 1, commitsBehindMain: 1, updateAvailable: false });
    const head = git(app, "rev-parse", "HEAD");
    await expect(updater.apply()).rejects.toMatchObject({ code: "would_move_backwards", statusCode: 409 });
    expect(git(app, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("AppUpdater against the running build", { timeout: 60_000 }, () => {
  /**
   * The app runs a build of `built`, two commits past v0.2.0. Main then gains a UI change, a
   * dependency change and a Bridge change; `mainTip` is the last of them.
   */
  function builtThenMainMoved() {
    const { root, origin } = makeOrigin();
    commits(origin, 2);
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    commit(origin, "apps/ui/src/a.ts");
    commit(origin, "pnpm-lock.yaml");
    const mainTip = commit(origin, "apps/bridge/src/b.ts");
    return { root, origin, app, built, mainTip };
  }

  it("a checkout pulled by hand past the running build is still an update, with nothing left to pull", async () => {
    const { root, app, built, mainTip } = builtThenMainMoved();
    git(app, "pull", "-q", "--ff-only");
    expect(git(app, "rev-parse", "HEAD")).toBe(mainTip);
    const run = vi.fn(async () => ({ code: 0, output: "" }));
    const onLanded = vi.fn();
    // The stamp is the short sha the build records.
    const updater = updaterFor(root, app, { runningBuildSha: built.slice(0, 12), run, onLanded });
    await updater.setChannel("main");

    const status = await updater.check();
    expect(status).toMatchObject({
      updateAvailable: true, targetRef: "origin/main", targetSha: mainTip.slice(0, 8),
      currentSha: built.slice(0, 8), commitsBehindMain: 3, commitsAheadOfMain: 0, commitsAwaitingRebuild: 3,
      commitsAheadOfStable: 2, willRestart: { ui: true, bridge: true, runtime: false },
    });
    expect(status.releaseNotes?.split("\n")).toHaveLength(3);
    expect(label(status)).toBe(`Meridian v0.2.0+2 · ${built.slice(0, 8)}`);

    const applied = await updater.apply();
    expect(applied).toMatchObject({ beforeSha: built, afterSha: mainTip, layers: ["bridge", "ui"] });
    expect(git(app, "rev-parse", "HEAD")).toBe(mainTip);
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onLanded).toHaveBeenCalledWith({ folder: app, beforeSha: built, afterSha: mainTip });
    // The dependencies the hand-made pull brought in were never installed.
    expect(run).toHaveBeenCalledWith("pnpm", ["install", "--frozen-lockfile"], app);
    // Until the build succeeds, Meridian still reports the running build rather than the unbuilt tip.
    expect(applied.status).toMatchObject({ updateAvailable: true, commitsBehindMain: 3, commitsAwaitingRebuild: 3, currentSha: built.slice(0, 8) });
    // Once the build succeeds, the new commit is recorded and the update is no longer offered.
    updater.recordApplied(mainTip);
    expect(await updater.check()).toMatchObject({ updateAvailable: false, commitsBehindMain: 0, commitsAwaitingRebuild: 0, currentSha: mainTip.slice(0, 8) });
    await expect(updater.apply()).rejects.toMatchObject({ code: "up_to_date" });
  });

  it("a checkout part of the way to main: the update pulls the rest and rebuilds from the running build", async () => {
    const { root, app, built, mainTip } = builtThenMainMoved();
    git(app, "fetch", "-q", "origin");
    git(app, "merge", "-q", "--ff-only", `${mainTip}~2`);
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { runningBuildSha: built, run: async () => ({ code: 0, output: "" }), onLanded });
    await updater.setChannel("main");

    expect(await updater.check()).toMatchObject({ updateAvailable: true, commitsBehindMain: 3, commitsAwaitingRebuild: 1 });
    const applied = await updater.apply();
    expect(applied).toMatchObject({ beforeSha: built, afterSha: mainTip, layers: ["bridge", "ui"] });
    expect(onLanded).toHaveBeenCalledWith({ folder: app, beforeSha: built, afterSha: mainTip });
  });

  it("Stable: a release checked out by hand is still owed its rebuild", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    const released = commit(origin, "apps/bridge/src/b.ts");
    git(origin, "tag", "v0.2.1");
    git(app, "fetch", "-q", "--tags", "origin");
    git(app, "checkout", "-q", "--detach", "refs/tags/v0.2.1");
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { runningBuildSha: built, onLanded });

    const status = await updater.check();
    expect(status).toMatchObject({
      channel: "stable", updateAvailable: true, targetRef: "v0.2.1", currentTag: "v0.2.0", behindLatestStable: true,
      commitsAwaitingRebuild: 1, willRestart: { ui: false, bridge: true, runtime: false },
    });
    const applied = await updater.apply();
    expect(applied).toMatchObject({ beforeSha: built, afterSha: released, layers: ["bridge"] });
    expect(onLanded).toHaveBeenCalledWith({ folder: app, beforeSha: built, afterSha: released });
    updater.recordApplied(released);
    expect(await updater.check()).toMatchObject({ updateAvailable: false, currentTag: "v0.2.1", commitsAwaitingRebuild: 0 });
  });

  it("an unknown build, or one this checkout does not hold, is compared as HEAD alone", async () => {
    const { root, app, mainTip } = builtThenMainMoved();
    git(app, "pull", "-q", "--ff-only");
    for (const runningBuildSha of [null, "unstamped", "", "0123456789ab"]) {
      const onLanded = vi.fn();
      const updater = updaterFor(root, app, { runningBuildSha, onLanded });
      await updater.setChannel("main");
      expect(await updater.check()).toMatchObject({
        updateAvailable: false, currentSha: mainTip.slice(0, 8), commitsBehindMain: 0, commitsAwaitingRebuild: 0,
      });
      await expect(updater.apply()).rejects.toMatchObject({ code: "up_to_date" });
      expect(onLanded).not.toHaveBeenCalled();
    }
  });

  it("a build newer than the checkout, or on another line of history, is compared as HEAD alone", async () => {
    const { root, origin, app, mainTip } = builtThenMainMoved();
    // Newer: the build was made from main's tip, the checkout is still behind it.
    git(app, "fetch", "-q", "origin");
    const newer = updaterFor(root, app, { runningBuildSha: mainTip });
    await newer.setChannel("main");
    expect(await newer.check()).toMatchObject({ updateAvailable: true, commitsBehindMain: 3, commitsAwaitingRebuild: 0 });

    // Another line: a commit that is in the checkout's store but not under HEAD.
    git(app, "checkout", "-q", "-b", "side");
    const side = commit(app);
    git(app, "checkout", "-q", "main");
    const diverged = updaterFor(root, app, { runningBuildSha: side });
    expect(await diverged.check()).toMatchObject({ commitsBehindMain: 3, commitsAwaitingRebuild: 0, currentSha: git(app, "rev-parse", "--short=8", "HEAD") });
    expect(git(origin, "rev-parse", "main")).toBe(mainTip);
  });

  it("an update that rebuilds no Bridge is not offered again, in this process or the next", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    const mainTip = commit(origin, "apps/ui/src/a.ts");
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { runningBuildSha: built, onLanded });
    await updater.setChannel("main");
    const applied = await updater.apply();
    expect(applied).toMatchObject({ beforeSha: built, afterSha: mainTip, layers: ["ui"] });
    // Once the UI build succeeds, the Bridge was not rebuilt so its stamp still names the old commit,
    // yet the recorded appliedSha keeps the update from being offered again.
    updater.recordApplied(mainTip);
    expect(await updater.check()).toMatchObject({ updateAvailable: false, commitsAwaitingRebuild: 0, currentSha: mainTip.slice(0, 8) });

    const restarted = updaterFor(root, app, { runningBuildSha: built, onLanded });
    expect(restarted.getStatus().channel).toBe("main");
    expect(await restarted.check()).toMatchObject({ updateAvailable: false, commitsAwaitingRebuild: 0, currentSha: mainTip.slice(0, 8) });
    await expect(restarted.apply()).rejects.toMatchObject({ code: "up_to_date" });
    expect(onLanded).toHaveBeenCalledTimes(1);

    // A later pull made by hand is measured from where that update left the app, not from the old stamp.
    const later = commit(origin, "apps/ui/src/a.ts");
    git(app, "pull", "-q", "--ff-only");
    expect(await restarted.check()).toMatchObject({ updateAvailable: true, commitsBehindMain: 1, commitsAwaitingRebuild: 1 });
    expect(await restarted.apply()).toMatchObject({ beforeSha: mainTip, afterSha: later });
  });

  it("after a failed build, still reports the running version and offers the same update again, also after a restart, until a build succeeds", async () => {
    const { root, origin } = makeOrigin();
    for (const pkg of ["ui", "bridge"]) {
      mkdirSync(join(origin, "apps", pkg), { recursive: true });
      writeFileSync(join(origin, "apps", pkg, "package.json"), "{}");
    }
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "packages");
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    const mainTip = commit(origin, "apps/ui/src/a.ts");

    let buildCode = 1;
    const deploy = new PostMergeDeploy({
      servedRepo: app,
      run: async () => ({ code: buildCode, output: buildCode ? "src/a.ts(1,1): error TS2322: broken\n" : "" }),
    });
    const updater = updaterFor(root, app, {
      runningBuildSha: built,
      onLanded: deploy.onLanded,
      isBuilding: () => deploy.busy,
    });
    deploy.onApplied((sha) => updater.recordApplied(sha));
    await updater.setChannel("main");
    await updater.apply();
    await deploy.idle();

    expect(deploy.status().lastError).toMatch(/UI build failed/);
    expect(deploy.status().lastErrorKind).toBe("build");
    expect(await updater.check()).toMatchObject({
      currentSha: built.slice(0, 8),
      commitsAwaitingRebuild: 1,
      commitsBehindMain: 1,
      updateAvailable: true,
      targetSha: mainTip.slice(0, 8),
    });

    // Also after a restart: still reports the really running build and offers the update again.
    const restarted = updaterFor(root, app, { runningBuildSha: built, onLanded: deploy.onLanded });
    expect(await restarted.check()).toMatchObject({
      currentSha: built.slice(0, 8),
      commitsAwaitingRebuild: 1,
      commitsBehindMain: 1,
      updateAvailable: true,
      targetSha: mainTip.slice(0, 8),
    });

    // Retrying while the build still fails keeps the error and keeps offering the update.
    deploy.retryBuild();
    await deploy.idle();
    expect(deploy.status().lastError).toMatch(/UI build failed/);
    expect(await updater.check()).toMatchObject({ currentSha: built.slice(0, 8), updateAvailable: true });

    // Once the retried build succeeds, the error clears, appliedSha is saved, and the update is no longer offered.
    buildCode = 0;
    deploy.retryBuild();
    await deploy.idle();
    expect(deploy.status().lastError).toBeNull();
    expect(deploy.status().pending.ui).toBe(1);
    expect(await updater.check()).toMatchObject({
      currentSha: mainTip.slice(0, 8),
      commitsAwaitingRebuild: 0,
      commitsBehindMain: 0,
      updateAvailable: false,
    });
    const afterSuccess = updaterFor(root, app, { runningBuildSha: built, onLanded: deploy.onLanded });
    expect(await afterSuccess.check()).toMatchObject({
      currentSha: mainTip.slice(0, 8),
      commitsAwaitingRebuild: 0,
      updateAvailable: false,
    });
  });

  it("after a failed Bridge or UI+Bridge build, does not record appliedSha and does not restart Bridge", async () => {
    const { root, origin } = makeOrigin();
    for (const pkg of ["ui", "bridge"]) {
      mkdirSync(join(origin, "apps", pkg), { recursive: true });
      writeFileSync(join(origin, "apps", pkg, "package.json"), "{}");
    }
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "packages");
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    commit(origin, "apps/ui/src/a.ts");
    const mainTip = commit(origin, "apps/bridge/src/b.ts");

    const builtLayers: string[] = [];
    let restarts = 0;
    const deploy = new PostMergeDeploy({
      servedRepo: app,
      restartBlocking: () => 0,
      launcherRestart: () => { restarts++; return true; },
      run: async (_cmd, args) => {
        builtLayers.push(String(args[1]));
        return { code: 1, output: "error TS2322: broken\n" };
      },
    });
    const updater = updaterFor(root, app, { runningBuildSha: built, onLanded: deploy.onLanded });
    deploy.onApplied((sha) => updater.recordApplied(sha));
    await updater.setChannel("main");
    await updater.apply();
    await deploy.idle();

    // Stopped after UI failed so Bridge was neither built nor restarted over a broken UI.
    expect(builtLayers).toEqual(["@meridian/ui"]);
    expect(restarts).toBe(0);
    expect(await updater.check()).toMatchObject({
      currentSha: built.slice(0, 8),
      commitsAwaitingRebuild: 2,
      updateAvailable: true,
      targetSha: mainTip.slice(0, 8),
    });
  });

  it("records an update that needs no build immediately, also after a restart", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    const mainTip = commit(origin, "README.md");
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { runningBuildSha: built, onLanded });
    await updater.setChannel("main");
    const applied = await updater.apply();
    expect(applied.layers).toEqual([]);
    expect(applied.status).toMatchObject({
      currentSha: mainTip.slice(0, 8),
      commitsAwaitingRebuild: 0,
      updateAvailable: false,
    });
    const restarted = updaterFor(root, app, { runningBuildSha: built, onLanded });
    expect(await restarted.check()).toMatchObject({
      currentSha: mainTip.slice(0, 8),
      commitsAwaitingRebuild: 0,
      updateAvailable: false,
    });
  });

  it("refuses a second update while a previous build is still running", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const built = git(app, "rev-parse", "HEAD");
    commit(origin, "apps/ui/src/a.ts");
    let busy = false;
    const updater = updaterFor(root, app, {
      runningBuildSha: built,
      onLanded: () => { busy = true; },
      isBuilding: () => busy,
    });
    await updater.setChannel("main");
    await updater.apply();
    await expect(updater.apply()).rejects.toMatchObject({ code: "build_in_progress", statusCode: 409 });
  });

  it("knows its own checkout however the folder is written", () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const updater = updaterFor(root, app);
    expect(updater.isServedRepo(app)).toBe(true);
    expect(updater.isServedRepo(`${app}/`)).toBe(true);
    expect(updater.isServedRepo(join(app, "apps", "..", "."))).toBe(true);
    expect(updater.isServedRepo(origin)).toBe(false);
    expect(updater.isServedRepo(join(app, "apps"))).toBe(false);
    if (process.platform === "win32") {
      expect(updater.isServedRepo(app.replace(/\\/g, "/").toUpperCase())).toBe(true);
      expect(updater.isServedRepo(app.toLowerCase())).toBe(true);
    }
  });
});

describe("AppUpdater switch back", { timeout: 60_000 }, () => {
  it("returns to the latest release only through the explicit action, and only to that release", async () => {
    const { root, origin } = makeOrigin("v0.1.0");
    commit(origin);
    git(origin, "tag", "v0.2.0");
    commit(origin, "apps/ui/src/a.ts");
    commit(origin);
    const app = install(root, origin);
    const onLanded = vi.fn();
    const updater = updaterFor(root, app, { onLanded });
    const head = git(app, "rev-parse", "HEAD");

    await expect(updater.switchBack("v0.1.0")).rejects.toMatchObject({ code: "switch_back_unavailable", statusCode: 409 });
    expect(git(app, "rev-parse", "HEAD")).toBe(head);

    const result = await updater.switchBack("v0.2.0");
    expect(result.afterSha).toBe(git(origin, "rev-parse", "refs/tags/v0.2.0^{commit}"));
    expect(result.layers).toEqual(["ui"]);
    expect(result.status).toMatchObject({ currentTag: "v0.2.0", commitsAheadOfStable: 0, switchBack: null, updateAvailable: false });
    expect(onLanded).toHaveBeenCalledTimes(1);

    // Already on the release: there is nothing to switch back to.
    await expect(updater.switchBack("v0.2.0")).rejects.toMatchObject({ code: "switch_back_unavailable" });
  });
});

/** Real git whose next `fetch` waits until released, so a second request can arrive in the middle of a check. */
function pausableGit(): { git: GitRunner; fetchStarted: Promise<void>; release: () => void } {
  let started!: () => void;
  let release!: () => void;
  const fetchStarted = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let armed = true;
  const git: GitRunner = async (args, cwd) => {
    if (armed && args[0] === "fetch") {
      armed = false;
      started();
      await gate;
    }
    return runGit(args, cwd);
  };
  return { git, fetchStarted, release };
}

describe("AppUpdater channel changes during other work", { timeout: 60_000 }, () => {
  /** One commit past v0.2.0, with v0.2.1 released and main two commits past that. */
  function behindBoth() {
    const { root, origin } = makeOrigin();
    commit(origin);
    const app = install(root, origin);
    commit(origin);
    git(origin, "tag", "v0.2.1");
    commits(origin, 2);
    return { root, origin, app };
  }

  it("a channel switch during a check answers for the new channel, not the check already running", async () => {
    const { root, app } = behindBoth();
    const paused = pausableGit();
    const updater = updaterFor(root, app, { git: paused.git });

    const stableCheck = updater.check();
    await paused.fetchStarted;
    const switched = updater.setChannel("main");
    // Between the switch and its check, the status never pairs the new channel with the old offer.
    expect(updater.getStatus()).toMatchObject({ channel: "main", targetRef: null, updateAvailable: false });
    paused.release();

    const expected = { channel: "main", targetRef: "origin/main", targetVersion: null, updateAvailable: true, commitsBehindMain: 3 };
    expect(await switched).toMatchObject(expected);
    expect(await stableCheck).toMatchObject(expected);
    expect(updater.getStatus()).toMatchObject({ ...expected, checking: false });
  });

  it("the reverse switch, Main to Stable, also answers for Stable", async () => {
    const { root, app } = behindBoth();
    await updaterFor(root, app).setChannel("main");
    const paused = pausableGit();
    const updater = updaterFor(root, app, { git: paused.git });

    const mainCheck = updater.check();
    await paused.fetchStarted;
    const switched = updater.setChannel("stable");
    paused.release();
    await mainCheck;
    expect(await switched).toMatchObject({ channel: "stable", targetRef: "v0.2.1", targetVersion: "0.2.1", updateAvailable: true });
  });

  it("refuses a channel switch while an update is being applied, and the update lands where it was confirmed", async () => {
    const { root, origin, app } = behindBoth();
    const paused = pausableGit();
    const updater = updaterFor(root, app, { git: paused.git });

    const applying = updater.apply();
    await paused.fetchStarted;
    await expect(updater.setChannel("main")).rejects.toMatchObject({ code: "update_in_progress", statusCode: 409 });
    // A check asked for meanwhile does not start a second fetch beside the move.
    expect((await updater.check()).updating).toBe(true);
    paused.release();

    const applied = await applying;
    expect(applied.afterSha).toBe(git(origin, "rev-parse", "refs/tags/v0.2.1^{commit}"));
    expect(applied.status).toMatchObject({ channel: "stable", currentTag: "v0.2.1", updating: false });
    expect(updater.getStatus().channel).toBe("stable");
  });

  it("an update asked for during a check waits for it and then applies", async () => {
    const { root, origin, app } = behindBoth();
    const paused = pausableGit();
    const updater = updaterFor(root, app, { git: paused.git });

    const checking = updater.check();
    await paused.fetchStarted;
    const applying = updater.apply();
    paused.release();
    await checking;
    expect((await applying).afterSha).toBe(git(origin, "rev-parse", "refs/tags/v0.2.1^{commit}"));
  });
});

describe("AppUpdater settings and guards", { timeout: 60_000 }, () => {
  it("defaults to the stable channel and persists a switch", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    const first = updaterFor(root, app);
    expect(first.getStatus().channel).toBe("stable");
    expect((await first.setChannel("main")).channel).toBe("main");
    expect(updaterFor(root, app).getStatus().channel).toBe("main");
  });

  it("refuses to apply over uncommitted changes", async () => {
    const { root, origin } = makeOrigin();
    const app = install(root, origin);
    commit(origin);
    git(origin, "tag", "v0.2.1");
    writeFileSync(join(app, "package.json"), "{}", "utf8");
    const updater = updaterFor(root, app);
    await expect(updater.apply()).rejects.toMatchObject({
      code: "dirty_working_tree",
      statusCode: 409,
    } satisfies Partial<AppUpdateError>);
  });

  it("refuses an update git places inside the running build, even if the check had offered it", async () => {
    const { root, origin } = makeOrigin();
    commit(origin);
    git(origin, "tag", "v0.2.1");
    const app = install(root, origin);
    git(app, "checkout", "-q", "--detach", "refs/tags/v0.2.0");
    // The check sees v0.2.1 as ahead; by the time anything would move, git says it is behind.
    let lie = false;
    const updater = updaterFor(root, app, {
      git: async (args, cwd) => {
        const res = await runGit(args, cwd);
        if (args[0] === "merge-base" && args[2] === "refs/tags/v0.2.1" && args[3] === "HEAD") {
          if (lie) return { ...res, code: 0 };
          lie = true;
        }
        return res;
      },
    });
    const head = git(app, "rev-parse", "HEAD");
    await expect(updater.apply()).rejects.toMatchObject({ code: "would_move_backwards" });
    expect(git(app, "rev-parse", "HEAD")).toBe(head);
  });
});
