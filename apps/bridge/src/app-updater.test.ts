import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppUpdateError, AppUpdater, compareSemver, parseGitHubOwnerRepo } from "./app-updater.js";
import type { GitRunner } from "./sessions/worktree.js";

const tempDirs: string[] = [];

function makeTempRepo(version = "0.2.0"): { repoDir: string; settingsPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "meridian-app-updater-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "meridian", version }), "utf8");
  return { repoDir: dir, settingsPath: join(dir, "app-update-settings.json") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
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
    expect(parseGitHubOwnerRepo("https://github.com/SmelterLabs/Meridian.git")).toBe("SmelterLabs/Meridian");
    expect(parseGitHubOwnerRepo("https://github.com/SmelterLabs/Meridian")).toBe("SmelterLabs/Meridian");
    expect(parseGitHubOwnerRepo("git@github.com:SmelterLabs/Meridian.git")).toBe("SmelterLabs/Meridian");
    expect(parseGitHubOwnerRepo("file:///tmp/local")).toBeNull();
  });
});

describe("AppUpdater", () => {
  it("defaults to stable channel and persists channel switches", async () => {
    const { repoDir, settingsPath } = makeTempRepo("0.2.0");
    const git: GitRunner = async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--short=8" && args[2] === "HEAD") return { code: 0, stdout: "aaaaaaaa\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--short=8" && args[2] === "origin/main") return { code: 0, stdout: "bbbbbbbb\n", stderr: "" };
      if (args[0] === "rev-list") return { code: 0, stdout: "3\n", stderr: "" };
      if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "remote") return { code: 0, stdout: "https://github.com/SmelterLabs/Meridian.git\n", stderr: "" };
      if (args[0] === "log") return { code: 0, stdout: "bbbbbbbb Add updater\n", stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: "apps/ui/src/Titlebar.tsx\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };

    const first = new AppUpdater({ settingsPath, servedRepo: repoDir, git, fetchLatestRelease: async () => null });
    expect(first.getStatus().channel).toBe("stable");

    const switched = await first.setChannel("main");
    expect(switched.channel).toBe("main");
    expect(switched.updateAvailable).toBe(true);
    expect(switched.commitsBehind).toBe(3);
    expect(switched.willRestart).toEqual({ ui: true, bridge: false, runtime: false });

    const reloaded = new AppUpdater({ settingsPath, servedRepo: repoDir, git, fetchLatestRelease: async () => null });
    expect(reloaded.getStatus().channel).toBe("main");
  });

  it("detects and applies a newer stable GitHub release tag", async () => {
    const { repoDir, settingsPath } = makeTempRepo("0.2.0");
    let head = "11111111";
    let currentTag = "v0.2.0";
    const gitCalls: string[][] = [];
    const onLanded = vi.fn();
    const run = vi.fn(async () => ({ code: 0, output: "" }));

    const git: GitRunner = async (args) => {
      gitCalls.push([...args]);
      if (args[0] === "rev-parse" && args[1] === "--short=8" && args[2] === "HEAD") return { code: 0, stdout: `${head}\n`, stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { code: 0, stdout: `${head}\n`, stderr: "" };
      if (args[0] === "rev-parse" && args[2] === "refs/tags/v0.2.1^{commit}") return { code: 0, stdout: "22222222\n", stderr: "" };
      if (args[0] === "describe") return { code: 0, stdout: `${currentTag}\n`, stderr: "" };
      if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "remote") return { code: 0, stdout: "https://github.com/SmelterLabs/Meridian.git\n", stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: "apps/bridge/src/index.ts\npnpm-lock.yaml\n", stderr: "" };
      if (args[0] === "checkout" && args[2] === "refs/tags/v0.2.1") {
        head = "22222222";
        currentTag = "v0.2.1";
        writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "meridian", version: "0.2.1" }), "utf8");
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const updater = new AppUpdater({
      settingsPath,
      servedRepo: repoDir,
      git,
      run,
      onLanded,
      fetchLatestRelease: async () => ({
        tag: "v0.2.1",
        version: "0.2.1",
        url: "https://github.com/SmelterLabs/Meridian/releases/tag/v0.2.1",
        notes: "Bug fixes",
      }),
    });

    const status = await updater.check();
    expect(status.updateAvailable).toBe(true);
    expect(status.targetVersion).toBe("0.2.1");
    expect(status.willRestart).toEqual({ ui: false, bridge: true, runtime: false });

    const applied = await updater.apply();
    expect(applied.ok).toBe(true);
    expect(applied.beforeSha).toBe("11111111");
    expect(applied.afterSha).toBe("22222222");
    expect(applied.layers).toEqual(["bridge"]);
    expect(applied.status.updateAvailable).toBe(false);
    expect(applied.status.currentVersion).toBe("0.2.1");
    expect(run).toHaveBeenCalledWith("pnpm", ["install", "--frozen-lockfile"], repoDir);
    expect(onLanded).toHaveBeenCalledWith({ folder: repoDir, beforeSha: "11111111", afterSha: "22222222" });
    expect(gitCalls.some((c) => c[0] === "checkout" && c[2] === "refs/tags/v0.2.1")).toBe(true);
  });

  it("refuses apply when the working tree has uncommitted changes", async () => {
    const { repoDir, settingsPath } = makeTempRepo("0.2.0");
    const git: GitRunner = async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--short=8" && args[2] === "HEAD") return { code: 0, stdout: "11111111\n", stderr: "" };
      if (args[0] === "status") return { code: 0, stdout: " M README.md\n", stderr: "" };
      if (args[0] === "remote") return { code: 0, stdout: "https://github.com/SmelterLabs/Meridian.git\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };

    const updater = new AppUpdater({
      settingsPath,
      servedRepo: repoDir,
      git,
      fetchLatestRelease: async () => ({ tag: "v0.2.1", version: "0.2.1", url: null, notes: null }),
    });

    await expect(updater.apply()).rejects.toMatchObject({
      code: "dirty_working_tree",
      statusCode: 409,
    } satisfies Partial<AppUpdateError>);
  });
});
