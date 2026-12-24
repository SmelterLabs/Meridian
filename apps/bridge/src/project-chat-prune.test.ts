import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import type { TaskReviewSummary } from "../../../shared/contracts/review.js";

describe("ProjectChat idle build-cache pruning & sweep", () => {
  let tmp: string;
  let dataDir: string;
  let taskHome: string;
  let repo: string;

  const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "meridian-chat-prune-"));
    dataDir = join(tmp, "data");
    taskHome = join(tmp, "tasks");
    repo = join(tmp, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, ".gitignore"), "src-tauri/target/\ndist/\nnode_modules/\n");
    mkdirSync(join(repo, "src-tauri"), { recursive: true });
    writeFileSync(join(repo, "src-tauri", "Cargo.toml"), "[package]\nname = \"demo\"\n");
    git(["add", ".gitignore", "src-tauri/Cargo.toml"]);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("skips pruning while a review is active or a process is in use, and prunes src-tauri/target when idle with commits", async () => {
    let inUse = false;
    let reviewRunning = true;
    let diskInvalidations = 0;

    const chat = new ProjectChat(dataDir, {
      taskHome,
      idlePruneRecentWriteMs: 0,
      manualSweepRecentWriteMs: 0,
      isFolderInUse: async () => inUse,
      onTaskDiskChanged: () => { diskInvalidations++; },
    });
    chat.setLatestReviewProvider((): TaskReviewSummary | null =>
      reviewRunning
        ? {
            id: "rev-1",
            status: "running",
            verdict: null,
            model: "claude:opus",
            commitSha: "abc1234",
            findingCount: 0,
            blockerCount: 0,
            warningCount: 0,
            finishedAt: null,
            stale: false,
            syncedWithBase: false,
          }
        : null,
    );

    const created = await chat.createSession({ key: "demo", folder: repo }, { title: "Build feature" });
    const folder = created.folder!;
    // Make a commit on the task branch so the task is waiting for review.
    writeFileSync(join(folder, "feature.txt"), "hello\n");
    git(["add", "feature.txt"], folder);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add feature"], folder);
    // Refresh commits count on the persisted row.
    await chat.listSessions("demo");

    // Populate src-tauri/target and node_modules inside the task copy.
    mkdirSync(join(folder, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(folder, "src-tauri", "target", "debug", "app.exe"), "x".repeat(4096));
    mkdirSync(join(folder, "node_modules", "lib"), { recursive: true });
    writeFileSync(join(folder, "node_modules", "lib", "index.js"), "y".repeat(256));

    // 1. Active review blocks pruning.
    expect(await chat.pruneTaskCachesIfIdle("demo", created.id)).toBeNull();
    expect(existsSync(join(folder, "src-tauri", "target"))).toBe(true);

    // 2. Process in use blocks pruning even when review is idle.
    reviewRunning = false;
    inUse = true;
    const inUseRes = await chat.pruneTaskCachesIfIdle("demo", created.id);
    expect(inUseRes?.skipped).toBe("in_use");
    expect(existsSync(join(folder, "src-tauri", "target"))).toBe(true);

    // 3. Scoped sweep for another project leaves demo untouched; sweep for demo reports skippedInUse.
    const otherSweep = await chat.sweepIdleTaskCaches("other-project");
    expect(otherSweep.skippedInUse).toBe(0);
    expect(otherSweep.prunedDirs).toBe(0);

    const sweepWhileInUse = await chat.sweepIdleTaskCaches("demo");
    expect(sweepWhileInUse.skippedInUse).toBe(1);
    expect(sweepWhileInUse.prunedDirs).toBe(0);

    // 4. Once idle and not in use, pruning deletes src-tauri/target and keeps node_modules.
    inUse = false;
    const pruned = await chat.pruneTaskCachesIfIdle("demo", created.id);
    expect(pruned?.pruned).toEqual(["src-tauri/target"]);
    expect(pruned?.failed).toEqual([]);
    expect(existsSync(join(folder, "src-tauri", "target"))).toBe(false);
    expect(existsSync(join(folder, "node_modules", "lib", "index.js"))).toBe(true);
    expect(diskInvalidations).toBe(1);

    await chat.dispose();
  });

  it("reschedules idle prune when a review is active at the first timer fire and prunes once the review ends", async () => {
    let reviewRunning = true;
    const chat = new ProjectChat(dataDir, {
      taskHome,
      idlePruneDelayMs: 25,
      idlePruneRetryMs: 25,
      idlePruneRecentWriteMs: 0,
      isFolderInUse: async () => false,
    });
    chat.setLatestReviewProvider((): TaskReviewSummary | null =>
      reviewRunning
        ? {
            id: "rev-2",
            status: "running",
            verdict: null,
            model: "claude:opus",
            commitSha: "abc1234",
            findingCount: 0,
            finishedAt: null,
            stale: false,
          }
        : null,
    );

    const created = await chat.createSession({ key: "demo", folder: repo }, { title: "Review reschedule" });
    const folder = created.folder!;
    writeFileSync(join(folder, "a.txt"), "hello\n");
    git(["add", "a.txt"], folder);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "commit"], folder);
    await chat.listSessions("demo");

    mkdirSync(join(folder, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(folder, "src-tauri", "target", "debug", "app.exe"), "x".repeat(512));

    chat.scheduleTaskIdlePrune("demo", created.id);
    // First timer fires while review is running -> must skip and reschedule.
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(existsSync(join(folder, "src-tauri", "target"))).toBe(true);

    // Review finishes -> rescheduled retry timer prunes src-tauri/target cleanly.
    reviewRunning = false;
    for (let i = 0; i < 300 && existsSync(join(folder, "src-tauri", "target")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(existsSync(join(folder, "src-tauri", "target"))).toBe(false);

    await chat.dispose();
  });
});
