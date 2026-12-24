import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { standsInside, takeOutLinks } from "./links.js";
import {
  matchesProcessInFolder,
  pruneIdleBuildCaches,
  readProjectCleanupPaths,
  readProjectPruneConfig,
  removePlanStepWorktree,
  removeSessionWorktree,
  safeRemovePath,
} from "./worktree.js";

describe("matchesProcessInFolder", () => {
  it("matches exact folder paths and child paths at boundaries without matching sibling prefixes", () => {
    const folder = process.platform === "win32" ? "C:\\Dev\\tasks\\proj\\fix-1234" : "/tmp/tasks/proj/fix-1234";
    expect(matchesProcessInFolder(folder, `cargo.exe build --manifest-path "${folder}/src-tauri/Cargo.toml"`)).toBe(true);
    expect(matchesProcessInFolder(folder, `${folder}\\target\\debug\\app.exe`)).toBe(true);
    expect(matchesProcessInFolder(folder, `${folder}-other\\target\\debug\\app.exe`)).toBe(false);
    expect(matchesProcessInFolder(folder, "node.exe C:\\Dev\\other\\index.js")).toBe(false);
  });
});

describe("pruneIdleBuildCaches", () => {
  let root: string;
  let taskDir: string;

  const git = (args: string[], cwd = root) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "meridian-prune-root-"));
    taskDir = join(root, "wt-task");
    git(["init", "-q", "-b", "main"]);
    writeFileSync(
      join(root, ".gitignore"),
      "target/\nsrc-tauri/target/\ndist/\n.vite/\n__pycache__/\nnode_modules/\nout/\ncoverage/\n",
    );
    mkdirSync(join(root, "src-tauri"), { recursive: true });
    writeFileSync(join(root, "src-tauri", "Cargo.toml"), "[package]\nname = \"demo\"\n");
    mkdirSync(join(root, "build"), { recursive: true });
    writeFileSync(join(root, "build", "tracked.txt"), "keep me\n");
    git(["add", ".gitignore", "src-tauri/Cargo.toml", "build/tracked.txt"]);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
    git(["worktree", "add", "-q", "-b", "task/demo", taskDir, "HEAD"]);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe("with links in the copy", () => {
    let outside: string;
    const link = (target: string, path: string) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
    const kept = () => readFileSync(join(outside, "dist", "mine.txt"), "utf8");

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), "meridian-prune-outside-"));
      mkdirSync(join(outside, "dist"));
      writeFileSync(join(outside, "dist", "mine.txt"), "mine");
    });
    afterEach(() => rmSync(outside, { recursive: true, force: true }));

    /** A junction by the volume's number, which Node reports as an ordinary folder. */
    const volumeLink = (target: string, path: string) => {
      const volume = execFileSync("mountvol", [`${target.slice(0, 2)}\\`, "/L"]).toString().trim();
      execFileSync("cmd", ["/d", "/c", "mklink", "/J", path, volume + target.slice(3)]);
    };

    it("never deletes a cache that is only there through a link", async () => {
      writeFileSync(join(taskDir, ".gitignore"), "dist/\npkg/dist/\n");
      link(outside, join(taskDir, "pkg"));
      expect(await standsInside(taskDir, "pkg/dist")).toBe(false);
      await pruneIdleBuildCaches(taskDir, { branch: "task/demo", isInUse: async () => false });
      expect(kept()).toBe("mine");
    });

    it("leaves a copy alone whose own folder has become a link to another worktree", async () => {
      const other = join(root, "other");
      git(["worktree", "add", "-q", "-b", "task/other", other, "HEAD"]);
      mkdirSync(join(other, "dist"));
      writeFileSync(join(other, "dist", "a.js"), "a");
      const disguised = join(root, "disguised");
      link(other, disguised);
      expect(await pruneIdleBuildCaches(disguised, { branch: "task/demo", isInUse: async () => false })).toMatchObject({ skipped: "not_worktree" });
      expect(existsSync(join(other, "dist", "a.js"))).toBe(true);
    });

    it("deletes a cache and keeps what a link inside it leads to", async () => {
      mkdirSync(join(taskDir, "target"));
      link(outside, join(taskDir, "target", "x"));
      expect((await pruneIdleBuildCaches(taskDir, { branch: "task/demo", isInUse: async () => false })).pruned).toEqual(["target"]);
      expect(kept()).toBe("mine");
    });

    it.runIf(process.platform === "win32")("knows a link to a volume by its number for a link", async () => {
      mkdirSync(join(taskDir, "target"));
      const path = join(taskDir, "target", "x");
      volumeLink(outside, path);
      expect(existsSync(join(path, "dist", "mine.txt"))).toBe(true);
      expect(await standsInside(taskDir, "target/x")).toBe(false);
      expect(await safeRemovePath(join(taskDir, "target"))).toBe(true);
      expect(kept()).toBe("mine");
    });

    it("takes every link out before git deletes a closed task's copy", async () => {
      mkdirSync(join(taskDir, "node_modules", "pkg"), { recursive: true });
      link(outside, join(taskDir, "node_modules", "pkg", "x"));
      const seen: boolean[] = [];
      const { runGit } = await import("./git-runner.js");
      const removed = await removeSessionWorktree(root, taskDir, [], (args, cwd, timeout) => {
        if (args[1] === "remove") seen.push(existsSync(join(taskDir, "node_modules", "pkg", "x")));
        return runGit(args, cwd, timeout);
      });
      expect(removed).toEqual({ removed: true });
      expect(seen).toEqual([false]);
      expect(kept()).toBe("mine");
    });

    it("puts the links back when git keeps the copy, unless git was only stopped waiting for", async () => {
      mkdirSync(join(taskDir, "node_modules"));
      const path = join(taskDir, "node_modules", "x");
      link(outside, path);
      const { runGit } = await import("./git-runner.js");
      const refusing = (stderr: string) => (args: string[], cwd: string, timeout?: number) =>
        args[1] === "remove" ? Promise.resolve({ code: 1, stdout: "", stderr }) : runGit(args, cwd, timeout);
      expect(await removeSessionWorktree(root, taskDir, [], refusing("fatal: contains modified files"))).toMatchObject({ removed: false });
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(await removeSessionWorktree(root, taskDir, [], refusing("git did not answer in time."))).toMatchObject({ removed: false });
      expect(existsSync(path)).toBe(false);
    });

    it("keeps what a plan step's copy links to", async () => {
      link(outside, join(taskDir, "x"));
      await removePlanStepWorktree(root, taskDir, "task/demo");
      expect(existsSync(taskDir)).toBe(false);
      expect(kept()).toBe("mine");
    });

    it("leaves tracked links to git when it is told to", async () => {
      link(outside, join(taskDir, "a"));
      link(outside, join(taskDir, "b"));
      const { taken, stuck } = await takeOutLinks(taskDir, (path) => path === join(taskDir, "a"));
      expect(stuck).toEqual([]);
      expect(taken.map(({ path }) => path)).toEqual([join(taskDir, "b")]);
      expect(existsSync(join(taskDir, "a"))).toBe(true);
    });
  });

  it("prunes unambiguous build outputs while keeping node_modules, generic ignored dirs (out/coverage), and tracked files", async () => {
    mkdirSync(join(taskDir, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"), "x".repeat(2048));
    mkdirSync(join(taskDir, "dist"), { recursive: true });
    writeFileSync(join(taskDir, "dist", "bundle.js"), "y".repeat(1024));
    mkdirSync(join(taskDir, "out"), { recursive: true });
    writeFileSync(join(taskDir, "out", "keep.txt"), "keep");
    mkdirSync(join(taskDir, "coverage"), { recursive: true });
    writeFileSync(join(taskDir, "coverage", "lcov.info"), "keep");
    mkdirSync(join(taskDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(taskDir, "node_modules", "pkg", "index.js"), "z".repeat(512));
    writeFileSync(join(taskDir, "untracked-work.txt"), "important draft");

    const result = await pruneIdleBuildCaches(taskDir, { isInUse: async () => false });
    expect(result.skipped).toBeUndefined();
    expect(result.pruned.sort()).toEqual(["dist", "src-tauri/target"]);
    expect(result.failed).toEqual([]);

    expect(existsSync(join(taskDir, "src-tauri", "target"))).toBe(false);
    expect(existsSync(join(taskDir, "dist"))).toBe(false);
    // Tracked files, untracked work, generic ignored dirs, and node_modules remain intact.
    expect(existsSync(join(taskDir, "src-tauri", "Cargo.toml"))).toBe(true);
    expect(existsSync(join(taskDir, "build", "tracked.txt"))).toBe(true);
    expect(existsSync(join(taskDir, "out", "keep.txt"))).toBe(true);
    expect(existsSync(join(taskDir, "coverage", "lcov.info"))).toBe(true);
    expect(existsSync(join(taskDir, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(existsSync(join(taskDir, "untracked-work.txt"))).toBe(true);
  });

  it("skips pruning completely when a process is running from the worktree", async () => {
    mkdirSync(join(taskDir, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"), "x".repeat(1024));

    const result = await pruneIdleBuildCaches(taskDir, { isInUse: async () => true });
    expect(result.skipped).toBe("in_use");
    expect(result.pruned).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(existsSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"))).toBe(true);
  });

  it("skips pruning as in_use when a candidate build directory was modified within recentWriteGraceMs", async () => {
    mkdirSync(join(taskDir, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"), "x".repeat(1024));

    const result = await pruneIdleBuildCaches(taskDir, {
      isInUse: async () => false,
      recentWriteGraceMs: 60_000,
    });
    expect(result.skipped).toBe("in_use");
    expect(result.pruned).toEqual([]);
    expect(existsSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"))).toBe(true);
  });

  it("refuses folders outside taskHome or not on a task/ branch", async () => {
    mkdirSync(join(taskDir, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"), "x".repeat(512));

    // Folder is only 1 level inside root, not 2 levels inside a separate taskHome.
    const outsideHome = await pruneIdleBuildCaches(taskDir, {
      taskHome: join(root, "other-task-home"),
      branch: "task/demo",
      isInUse: async () => false,
    });
    expect(outsideHome.skipped).toBe("not_worktree");
    expect(existsSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"))).toBe(true);

    // Non-task branch is also refused.
    const wrongBranch = await pruneIdleBuildCaches(taskDir, {
      branch: "main",
      isInUse: async () => false,
    });
    expect(wrongBranch.skipped).toBe("not_worktree");
    expect(existsSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"))).toBe(true);
  });

  it("aborts immediately before deleting if shouldAbort becomes true after async checks", async () => {
    mkdirSync(join(taskDir, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"), "x".repeat(1024));

    let aborted = false;
    const result = await pruneIdleBuildCaches(taskDir, {
      isInUse: async () => {
        // Simulate a new turn or review starting while isInUse was running.
        aborted = true;
        return false;
      },
      shouldAbort: () => aborted,
    });
    expect(result.skipped).toBe("aborted");
    expect(result.pruned).toEqual([]);
    expect(existsSync(join(taskDir, "src-tauri", "target", "debug", "app.bin"))).toBe(true);
  });

  it("prunes node_modules and extraDirs only when explicitly enabled", async () => {
    mkdirSync(join(taskDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(taskDir, "node_modules", "pkg", "index.js"), "z".repeat(512));
    mkdirSync(join(taskDir, "out"), { recursive: true });
    writeFileSync(join(taskDir, "out", "gen.js"), "g");

    const result = await pruneIdleBuildCaches(taskDir, {
      includeNodeModules: true,
      extraDirs: ["out"],
      isInUse: async () => false,
    });
    expect(result.pruned.sort()).toEqual(["node_modules", "out"]);
    expect(existsSync(join(taskDir, "node_modules"))).toBe(false);
    expect(existsSync(join(taskDir, "out"))).toBe(false);
  });

  it("reads optional prune_node_modules and prune_extra_dirs from meridian.yaml", () => {
    expect(readProjectPruneConfig(root)).toEqual({ includeNodeModules: false, extraDirs: [] });
    writeFileSync(join(root, "meridian.yaml"), "prune_node_modules: true\nprune_extra_dirs: [out, coverage]\n");
    expect(readProjectPruneConfig(root)).toEqual({ includeNodeModules: true, extraDirs: ["out", "coverage"] });
  });

  it("reads merge-only cleanup_extra_paths separately from prune_extra_dirs and never idle-prunes them", async () => {
    expect(readProjectCleanupPaths(root)).toEqual([]);
    writeFileSync(
      join(root, "meridian.yaml"),
      [
        "cleanup_extra_paths:",
        "  - out/",
        "  - .venv",
        "  - debug.log # trailing comment",
        "  - ../escape",
        "  - /abs/path",
        "  - *.log",
      ].join("\n") + "\n",
    );
    expect(readProjectCleanupPaths(root)).toEqual(["out", ".venv", "debug.log"]);
    expect(readProjectPruneConfig(root)).toEqual({ includeNodeModules: false, extraDirs: [] });

    // Idle pruning must NOT delete .venv or out when they are only in cleanup_extra_paths.
    writeFileSync(join(root, ".gitignore"), "node_modules/\ntarget/\ndist/\n.venv/\nout/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: root, stdio: "pipe" });
    execFileSync("git", ["commit", "-q", "-m", "ignore venv and out"], { cwd: root, stdio: "pipe" });
    execFileSync("git", ["merge", "-q", "main"], { cwd: taskDir, stdio: "pipe" });
    mkdirSync(join(taskDir, ".venv", "bin"), { recursive: true });
    writeFileSync(join(taskDir, ".venv", "bin", "python"), "py");
    mkdirSync(join(taskDir, "out"), { recursive: true });
    writeFileSync(join(taskDir, "out", "app.js"), "js");

    const pruneConfig = readProjectPruneConfig(root);
    const result = await pruneIdleBuildCaches(taskDir, {
      includeNodeModules: pruneConfig.includeNodeModules,
      extraDirs: pruneConfig.extraDirs,
      isInUse: async () => false,
    });
    expect(result.pruned).toEqual([]);
    expect(existsSync(join(taskDir, ".venv", "bin", "python"))).toBe(true);
    expect(existsSync(join(taskDir, "out", "app.js"))).toBe(true);
  });
});
