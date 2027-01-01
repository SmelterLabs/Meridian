import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiagnostics } from "../features/diagnostics.js";
import { transcriptFileName, TRANSCRIPTS_DIR_NAME } from "../project-chat/store.js";
import { ProjectChat } from "../project-chat.js";
import { TaskDiskMonitor } from "../task-disk.js";
import { TaskWorktreeSweeper } from "./sweep.js";
import { runGit, type GitRunner, type ProcessCheckResult, type ProcessInFolder } from "./worktree.js";

let workspace: string;
let projectRoot: string;
let remoteBare: string;
let dataDir: string;
let taskHome: string;

const git = (args: string[], cwd = projectRoot) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "meridian-sweep-test-"));
  projectRoot = join(workspace, "repo");
  remoteBare = join(workspace, "remote.git");
  dataDir = join(workspace, "data");
  taskHome = join(workspace, "tasks");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(taskHome, { recursive: true });

  git(["init", "-q", "--bare", remoteBare], workspace);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(projectRoot, ".gitignore"), "node_modules/\nsrc-tauri/target/\ndist/\n*.tsbuildinfo\n");
  writeFileSync(join(projectRoot, "README.md"), "# test\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
  git(["remote", "add", "origin", remoteBare]);
  git(["push", "-q", "-u", "origin", "main"]);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("task worktree cleanup, process-in-use guard, and reconciliation sweep", () => {
  it("records a pull request closed on GitHub without being merged, and keeps the task and its copy", async () => {
    const url = "https://github.com/example/demo/pull/61";
    const deps = {
      taskHome, findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
      gh: (async (args) => args[1] === "view"
        ? { code: 0, stdout: JSON.stringify({ number: 61, url, state: "CLOSED", baseRefName: "main", mergeable: "UNKNOWN" }), stderr: "" }
        : { code: 1, stdout: "", stderr: "unexpected gh" }) as GitRunner,
    };
    const project = { key: "demo", folder: projectRoot };
    const first = new ProjectChat(dataDir, deps);
    const task = await first.createSession(project, { title: "Closed on GitHub" });
    await first.dispose();
    const file = join(dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    rows[`demo\u0000${task.id}`]!.pr = { number: 61, url, state: "open", base: "main" };
    writeFileSync(file, JSON.stringify(rows));
    const chat = new ProjectChat(dataDir, deps);
    const sweeper = new TaskWorktreeSweeper({ projectChat: chat, ...deps, listProjects: async () => [project] });
    try {
      await sweeper.sweepNow();
      const row = (await chat.listSessions("demo")).find((item) => item.id === task.id);
      expect(row).toMatchObject({ landed: false, pr: { number: 61, state: "closed" } });
      expect(existsSync(task.folder!)).toBe(true);
    } finally {
      await sweeper.dispose();
      await chat.dispose();
    }
  });

  it("cleans generated files on landing and retries old merged copies without closing their chat", async () => {
    writeFileSync(join(projectRoot, ".git", "info", "exclude"), ".impeccable/\noutput/\n");
    const project = { key: "demo", folder: projectRoot };
    const deps = { taskHome, findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }) };
    const chat = new ProjectChat(dataDir, deps);
    const pr = { number: 7, url: "https://example.test/pull/7", state: "merged" as const };
    const cache = JSON.stringify({ version: 1, sessions: { scan: {
      updatedAt: 100, files: { "page.tsx": { editCount: 1, findings: [], cleanAcked: true,
        stopBaseline: { version: 1, engine: "0.1.33", counts: {} } } }, footerShown: true,
    } } });
    const addCaches = (folder: string) => {
      for (const dir of [".impeccable", "apps/ui/.impeccable", "output/test/.impeccable"]) {
        mkdirSync(join(folder, dir), { recursive: true });
        writeFileSync(join(folder, dir, "hook.cache.json"), cache);
      }
    };
    try {
      const immediate = await chat.createSession(project, { title: "Immediate" });
      addCaches(immediate.folder!);
      const landed = await chat.landExternallyMergedTask("demo", immediate.id, pr);
      expect(landed).toEqual({ landed: true, didCleanup: true });
      expect(existsSync(immediate.folder!)).toBe(false);

      const mixed = await chat.createSession(project, { title: "Mixed" });
      const folder = mixed.folder!;
      addCaches(folder);
      const config = join(folder, ".impeccable", "config.json");
      const snapshot = join(folder, "output", "review.png");
      writeFileSync(config, '{"detector":{"ignoreRules":["example"]}}');
      writeFileSync(snapshot, "deliverable");
      const held = await chat.landExternallyMergedTask("demo", mixed.id, { ...pr, number: 8 });
      expect(held.landed).toBe(false);
      expect(held.cleanupError).toMatch(/Files retained.*Move.*\.impeccable\/config.json.*output\/review.png/);
      expect(readFileSync(snapshot, "utf8")).toBe("deliverable");
      expect(readFileSync(join(folder, ".impeccable", "hook.cache.json"), "utf8")).toBe(cache);
      const key = "demo\u0000" + mixed.id;
      const transcript = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName(key));
      const original = JSON.parse(readFileSync(transcript, "utf8"));
      expect(original[0].text).toContain("Pull request #8 was merged.");
      await chat.dispose();
      // Simulate a previously checked-off row with the old warning and an interrupted automatic close.
      const file = join(dataDir, "project-chat.json");
      const rows = JSON.parse(readFileSync(file, "utf8"));
      Object.assign(rows[key], { cleanupError: "its copy holds ignored files that are not in git", done: true, closing: true });
      writeFileSync(file, JSON.stringify(rows));
      const reloaded = new ProjectChat(dataDir, deps);
      const sweeper = new TaskWorktreeSweeper({ projectChat: reloaded, ...deps, listProjects: async () => [project] });
      try {
        const first = await sweeper.sweepNow();
        expect(first.skipped.find((item) => item.session === mixed.id)?.reason).toContain("output/review.png");
        expect(JSON.parse(readFileSync(transcript, "utf8"))).toEqual(original);
        expect(readFileSync(config, "utf8")).toContain("ignoreRules");
        rmSync(config);
        rmSync(snapshot);
        const next = await sweeper.sweepNow();
        expect(next.cleaned).toContainEqual(expect.objectContaining({ kind: "merged-pr", prNumber: 8 }));
        expect(existsSync(folder)).toBe(false);
        expect(git(["branch", "--list", mixed.branch!]).trim()).toBe("");
        const row = (await reloaded.listSessions("demo")).find((item) => item.id === mixed.id);
        expect(row).toMatchObject({ landed: true, done: true, pr: { state: "merged" } });
        expect(row?.cleanupError).toBeUndefined();
        expect(JSON.parse(readFileSync(transcript, "utf8"))).toEqual([...original, expect.objectContaining({ text: expect.stringContaining("cleaned up") })]);
        // A leftover with no .git is also inspected file by file.
        addCaches(folder);
        writeFileSync(snapshot, "late");
        await sweeper.sweepNow();
        expect(readFileSync(snapshot, "utf8")).toBe("late");
        expect(existsSync(join(folder, ".impeccable", "hook.cache.json"))).toBe(false);
        expect((await reloaded.listSessions("demo")).find((item) => item.id === mixed.id)?.cleanupError).toContain("output/review.png");
        // A reused branch name does not belong to the remnants.
        git(["branch", mixed.branch!, "HEAD"]);
        rmSync(snapshot);
        await sweeper.sweepNow();
        expect(existsSync(folder)).toBe(false);
        expect(git(["branch", "--list", mixed.branch!]).trim()).toBe(mixed.branch!);
        expect((await reloaded.listSessions("demo")).find((item) => item.id === mixed.id)?.cleanupError).toBeUndefined();
      } finally {
        await sweeper.dispose();
        await reloaded.dispose();
      }
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it.each(["immediate", "retry"])("deletes the remote branch once even when %s landing leaves files behind", async (mode) => {
    let deletes = 0;
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (args[0] === "push" && args.includes("--delete")) deletes++;
      const result = await runGit(args, cwd, timeout);
      if (args[0] === "worktree" && args[1] === "remove" && result.code === 0) {
        // Simulate a late file after git released the worktree, before the remnant check.
        mkdirSync(args[2]!, { recursive: true });
        writeFileSync(join(args[2]!, "late.txt"), "keep me");
      }
      return result;
    };
    const project = { key: "demo", folder: projectRoot };
    const chat = new ProjectChat(dataDir, {
      taskHome, git: runner, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    try {
      const task = await chat.createSession(project, { title: "Late file" });
      git(["push", "-q", "origin", task.branch!]);
      const remoteBranch = () => git(["branch", "--list", task.branch!], remoteBare).trim();
      expect(remoteBranch()).toBe(task.branch);
      const dirty = join(task.folder!, "unsaved.txt");
      if (mode === "retry") writeFileSync(dirty, "work");
      let result = await chat.landExternallyMergedTask("demo", task.id, {
        number: 31, url: "https://example.test/pull/31", state: "merged",
      });
      if (mode === "retry") {
        expect(result.landed).toBe(false);
        expect(deletes).toBe(0);
        expect(remoteBranch()).toBe(task.branch);
        rmSync(dirty);
        result = await chat.retryMergedTaskCleanup("demo", task.id);
      }
      expect(result.landed).toBe(true);
      expect(result.cleanupError).toContain("late.txt");
      expect(readFileSync(join(task.folder!, "late.txt"), "utf8")).toBe("keep me");
      expect(git(["branch", "--list", task.branch!]).trim()).toBe("");
      // Origin is asked after the cleanup has answered.
      for (let attempt = 0; attempt < 500 && remoteBranch() !== ""; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(remoteBranch()).toBe("");
      expect(deletes).toBe(1);
      await chat.retryMergedTaskCleanup("demo", task.id);
      expect(deletes).toBe(1);
      const row = (await chat.listSessions("demo")).find((item) => item.id === task.id);
      expect(row?.cleanupError).toContain("late.txt");
      expect(row?.messageCount).toBeGreaterThan(0);
    } finally {
      await chat.dispose();
    }
  });

  it("answers a close before origin has deleted the branch, and a stopping Bridge waits for the delete", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let deletes = 0;
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (args[0] === "push" && args.includes("--delete")) { deletes++; await held; }
      return runGit(args, cwd, timeout);
    };
    const project = { key: "demo", folder: projectRoot };
    const chat = new ProjectChat(dataDir, {
      taskHome, git: runner, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    let stopped = false;
    try {
      const remoteBranch = (branch: string) => git(["branch", "--list", branch], remoteBare).trim();
      const closed = await chat.createSession(project, { title: "Slow origin" });
      const merged = await chat.createSession(project, { title: "Slow origin, merged" });
      git(["push", "-q", "origin", closed.branch!, merged.branch!]);
      // Origin does not answer. Both ways of finishing a task answer all the same, with the copy and the
      // local branch gone.
      await chat.closeSession(project, closed.id);
      expect((await chat.landExternallyMergedTask("demo", merged.id, {
        number: 32, url: "https://example.test/pull/32", state: "merged",
      })).landed).toBe(true);
      for (const task of [closed, merged]) {
        expect(existsSync(task.folder!)).toBe(false);
        expect(git(["branch", "--list", task.branch!]).trim()).toBe("");
        expect(remoteBranch(task.branch!)).toBe(task.branch);
      }
      // A Bridge that is told to stop waits for origin, so the branches are not left behind.
      const stopping = chat.dispose().then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stopped).toBe(false);
      release();
      await stopping;
      expect(deletes).toBe(2);
      expect(remoteBranch(closed.branch!)).toBe("");
      expect(remoteBranch(merged.branch!)).toBe("");
    } finally {
      release();
      if (!stopped) await chat.dispose();
    }
  });

  it("logs a remote branch delete that fails, after the close has answered", async () => {
    const logged: string[] = [];
    const outcomes = new Map<string, "refused" | "timed-out" | "threw">();
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (args[0] === "push" && args.includes("--delete")) {
        const branch = args.at(-1) ?? "";
        const outcome = outcomes.get(branch);
        if (outcome === "refused") {
          return {
            code: 1,
            stdout: "",
            stderr: `remote: error: GH006: Protected branch update failed.\n ! [remote rejected] ${branch} (protected branch hook declined)\nerror: failed to push some refs to 'origin'\n`,
          };
        }
        if (outcome === "timed-out") {
          return { code: 1, stdout: "", stderr: "git did not answer in time." };
        }
        if (outcome === "threw") {
          throw new Error("origin went away");
        }
      }
      return runGit(args, cwd, timeout);
    };
    const project = { key: "demo", folder: projectRoot };
    const chat = new ProjectChat(dataDir, {
      taskHome, git: runner, log: (message) => logged.push(message),
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    const unpushed = await chat.createSession(project, { title: "Never pushed" });
    const refused = await chat.createSession(project, { title: "Origin refuses" });
    const timedOut = await chat.createSession(project, { title: "Origin times out" });
    const threw = await chat.createSession(project, { title: "Runner throws" });
    outcomes.set(refused.branch!, "refused");
    outcomes.set(timedOut.branch!, "timed-out");
    outcomes.set(threw.branch!, "threw");
    try {
      // Closing an unpushed branch (`remote ref does not exist`, code 1) is normal and logs no error,
      // while non-zero `git push --delete` failures and thrown runner errors are all logged.
      for (const task of [unpushed, refused, timedOut, threw]) {
        await chat.closeSession(project, task.id);
        expect(existsSync(task.folder!)).toBe(false);
      }
    } finally {
      await chat.dispose();
    }
    expect(logged.filter((line) => line.includes(unpushed.branch!))).toEqual([]);
    expect(logged).toContain(
      `[project-chat] closed ${refused.branch}, but its branch on origin could not be deleted: error: GH006: Protected branch update failed. / [remote rejected] ${refused.branch} (protected branch hook declined)`,
    );
    expect(logged).toContain(
      `[project-chat] closed ${timedOut.branch}, but its branch on origin could not be deleted: git did not answer in time.`,
    );
    expect(logged).toContain(
      `[project-chat] closed ${threw.branch}, but its branch on origin could not be deleted: origin went away`,
    );
  });

  it("keeps a real git cleanup failure visible until a successful retry", async () => {
    let fail = "worktree";
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (fail === "worktree" && args[0] === "worktree" && args[1] === "remove") {
        return { code: 1, stdout: "", stderr: "git refused this worktree" };
      }
      if (fail === "branch" && args[0] === "branch" && args[1] === "-D") {
        return { code: 1, stdout: "", stderr: "git refused branch removal" };
      }
      return runGit(args, cwd, timeout);
    };
    const chat = new ProjectChat(dataDir, {
      taskHome, git: runner, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    try {
      const task = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Git refusal" });
      const result = await chat.landExternallyMergedTask("demo", task.id, {
        number: 22, url: "https://example.test/pull/22", state: "merged",
      });
      expect(result).toMatchObject({ landed: false, cleanupError: "git refused this worktree" });
      expect(existsSync(task.folder!)).toBe(true);
      fail = "branch";
      const partial = await chat.retryMergedTaskCleanup("demo", task.id);
      expect(partial.landed).toBe(false);
      expect(partial.cleanupError).toContain("Git could not confirm");
      expect(existsSync(task.folder!)).toBe(false);
      expect((await chat.listSessions("demo")).find((row) => row.id === task.id)?.cleanupError).toBe(partial.cleanupError);
      fail = "";
      expect(await chat.retryMergedTaskCleanup("demo", task.id)).toEqual({ landed: true, didCleanup: true });
      expect(existsSync(task.folder!)).toBe(false);
    } finally {
      await chat.dispose();
    }
  });

  it("refuses closing or landing a copy when a process is running or unknown, and surfaces cleanupError only for landing/sweep", async () => {
    const runningProcs = new Map<string, ProcessCheckResult>();
    const chat = new ProjectChat(dataDir, {
      taskHome,
      closeRetryDelayMs: 1,
      findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
    });
    try {
      const created = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Running app" });
      expect(created.folder).toBeTruthy();
      const folder = created.folder!;

      const busyProc: ProcessInFolder = {
        pid: 4242,
        name: "demo.exe",
        executablePath: join(folder, "src-tauri", "target", "debug", "demo.exe"),
      };
      runningProcs.set(folder, { status: "ok", processes: [busyProc] });

      // Manual close is refused with exact process details + processCheckBlocked: true, leaves the copy
      // untouched, and does NOT persist cleanupError on the row (the caller already gets the 409).
      await expect(chat.closeSession({ key: "demo", folder: projectRoot }, created.id)).rejects.toMatchObject({
        status: 409,
        detail: { processCheckBlocked: true },
      });
      expect(existsSync(folder)).toBe(true);
      expect((await chat.listSessions("demo")).find((s) => s.id === created.id)?.cleanupError).toBeUndefined();

      // Unknown process probe also fails closed with processCheckBlocked: true.
      runningProcs.set(folder, { status: "unknown", reason: "process query timed out" });
      await expect(chat.closeSession({ key: "demo", folder: projectRoot }, created.id)).rejects.toMatchObject({
        status: 409,
        detail: { processCheckBlocked: true },
      });
      expect(existsSync(folder)).toBe(true);

      // Landing (e.g. after PR merge) stays strictly fail-closed even if ignoreProcesses is passed.
      await expect(
        chat.closeSession({ key: "demo", folder: projectRoot }, created.id, { landing: true, ignoreProcesses: true }),
      ).rejects.toThrow(/process query timed out/);
      expect(existsSync(folder)).toBe(true);

      // A separate task can be manually closed with confirmed ignoreProcesses: true even when probe is unknown.
      const overrideTask = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Override close" });
      runningProcs.set(overrideTask.folder!, { status: "unknown", reason: "process query timed out" });
      await chat.closeSession({ key: "demo", folder: projectRoot }, overrideTask.id, { ignoreProcesses: true });
      expect(existsSync(overrideTask.folder!)).toBe(false);

      // Landing (e.g. after PR merge) refuses to delete the copy and records cleanupError visibly on the task row.
      runningProcs.set(folder, { status: "ok", processes: [busyProc] });
      const landed = await chat.landExternallyMergedTask("demo", created.id, {
        number: 17,
        url: "https://github.com/example/demo/pull/17",
        state: "merged",
        base: "main",
      });
      expect(landed.landed).toBe(false);
      expect(landed.cleanupError).toMatch(/demo\.exe \(PID 4242\)/);
      expect(existsSync(folder)).toBe(true);

      const sessions = await chat.listSessions("demo");
      const row = sessions.find((s) => s.id === created.id);
      expect(row?.cleanupError).toMatch(/demo\.exe \(PID 4242\)/);

      const status = await chat.projectStatus({ key: "demo", folder: projectRoot }, created.id);
      expect(status.task?.cleanupError).toMatch(/demo\.exe \(PID 4242\)/);

      // Once the process stops, landing succeeds and clears cleanupError.
      runningProcs.delete(folder);
      const retry = await chat.landExternallyMergedTask("demo", created.id, {
        number: 17,
        url: "https://github.com/example/demo/pull/17",
        state: "merged",
        base: "main",
      });
      expect(retry.landed).toBe(true);
      expect(retry.cleanupError).toBeUndefined();
      expect(existsSync(folder)).toBe(false);

      const afterSessions = await chat.listSessions("demo");
      expect(afterSessions.find((s) => s.id === created.id)?.cleanupError).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  });

  it("removes orphan folders (no .git), clean orphan worktrees, landed leftovers, and externally-merged PRs while protecting dirty/unpushed/in-use/non-disposable/non-task copies", async () => {
    const runningProcs = new Map<string, ProcessCheckResult>();
    const mergedUrls = new Set<string>();
    const fakeGh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const ref = args[2] ?? "";
        if (mergedUrls.has(ref)) {
          return {
            code: 0,
            stdout: JSON.stringify({ number: 55, url: ref, state: "MERGED", baseRefName: "main", mergeable: "UNKNOWN" }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ number: 56, url: ref, state: "OPEN", baseRefName: "main", mergeable: "MERGEABLE" }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected gh call" };
    };

    const chat = new ProjectChat(dataDir, {
      taskHome,
      gh: fakeGh,
      closeRetryDelayMs: 1,
      findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
    });

    try {
      const projectTaskDir = join(taskHome, "demo");
      mkdirSync(projectTaskDir, { recursive: true });

      // 1. Empty orphan folder (no .git) -> should be removed.
      const orphanEmpty = join(projectTaskDir, "orphan-empty-11111111");
      mkdirSync(orphanEmpty, { recursive: true });

      // 2. Orphan folder (no .git) with a non-disposable file -> must be kept!
      const orphanWithFile = join(projectTaskDir, "orphan-file-12121212");
      mkdirSync(join(orphanWithFile, "dist"), { recursive: true });
      writeFileSync(join(orphanWithFile, "dist", "out.js"), "cache");
      writeFileSync(join(orphanWithFile, "keep-me.txt"), "important");

      // 3. Orphan folder (no .git) with a running process -> must be skipped.
      const orphanBusy = join(projectTaskDir, "orphan-busy-22222222");
      mkdirSync(orphanBusy, { recursive: true });
      runningProcs.set(orphanBusy, {
        status: "ok",
        processes: [{ pid: 9001, name: "vite.exe", commandLine: `vite ${orphanBusy}` }],
      });

      // 4. Clean orphan worktree (no task row, pushed task/ branch, holds heavy src-tauri/target) -> should be removed.
      const orphanClean = join(projectTaskDir, "orphan-clean-33333333");
      git(["worktree", "add", "-q", "-b", "task/orphan-clean-33333333", orphanClean, "HEAD"]);
      mkdirSync(join(orphanClean, "src-tauri", "target", "debug"), { recursive: true });
      writeFileSync(join(orphanClean, "src-tauri", "target", "debug", "app.exe"), "bin");

      // 5. Rowless worktree on a non-task/ branch -> must survive sweep.
      const orphanNonTaskBranch = join(projectTaskDir, "orphan-feature-34343434");
      git(["worktree", "add", "-q", "-b", "feature/not-a-task", orphanNonTaskBranch, "HEAD"]);

      // 5b. Rowless standalone git repo (has `.git`, NOT a registered worktree of `projectRoot`) -> must survive untouched (including caches!).
      const standaloneRepo = join(projectTaskDir, "standalone-repo-35353535");
      mkdirSync(standaloneRepo, { recursive: true });
      git(["init", "-q", "-b", "task/standalone-repo-35353535"], standaloneRepo);
      mkdirSync(join(standaloneRepo, "node_modules"), { recursive: true });
      writeFileSync(join(standaloneRepo, "node_modules", "keep.js"), "ok");

      // 6. Dirty orphan worktree -> must survive sweep.
      const orphanDirty = join(projectTaskDir, "orphan-dirty-44444444");
      git(["worktree", "add", "-q", "-b", "task/orphan-dirty-44444444", orphanDirty, "HEAD"]);
      writeFileSync(join(orphanDirty, "wip.txt"), "unsaved work\n");

      // 7. Orphan worktree with unpushed commit -> must survive sweep.
      const orphanUnpushed = join(projectTaskDir, "orphan-unpushed-55555555");
      git(["worktree", "add", "-q", "-b", "task/orphan-unpushed-55555555", orphanUnpushed, "HEAD"]);
      writeFileSync(join(orphanUnpushed, "local.txt"), "unpushed\n");
      git(["add", "local.txt"], orphanUnpushed);
      git(["commit", "-q", "-m", "unpushed commit"], orphanUnpushed);

      // 8. Task with an open PR that was merged externally -> should be landed & deleted by sweep.
      const prTask = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "External merge" });
      mkdirSync(join(prTask.folder!, "src-tauri", "target"), { recursive: true });
      writeFileSync(join(prTask.folder!, "src-tauri", "target", "big.bin"), "x");
      const prUrl = "https://github.com/example/demo/pull/55";
      mergedUrls.add(prUrl);

      // 9. Already-landed task whose folder still exists as a leftover -> should be cleaned & cleanupError cleared.
      const landedTask = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Landed leftover" });
      mkdirSync(join(landedTask.folder!, "src-tauri", "target"), { recursive: true });
      writeFileSync(join(landedTask.folder!, "src-tauri", "target", "leftover.bin"), "y");

      const storeFile = join(dataDir, "project-chat.json");
      const rawStore = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
      const prKey = `demo\u0000${prTask.id}`;
      rawStore[prKey]!.pr = { number: 55, url: prUrl, state: "open", base: "main" };
      const landedKey = `demo\u0000${landedTask.id}`;
      rawStore[landedKey]!.landed = true;
      rawStore[landedKey]!.cleanupError = "old lock error";
      writeFileSync(storeFile, JSON.stringify(rawStore));

      // Re-instantiate ProjectChat so it loads the modified store cleanly.
      await chat.dispose();
      const reloadedChat = new ProjectChat(dataDir, {
        taskHome,
        gh: fakeGh,
        closeRetryDelayMs: 1,
        findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
      });

      const logs: string[] = [];
      const sweeper = new TaskWorktreeSweeper({
        projectChat: reloadedChat,
        listProjects: async () => [{ key: "demo", folder: projectRoot }],
        git: runGit,
        gh: fakeGh,
        findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
        log: (msg) => logs.push(msg),
        removeRetryDelayMs: 1,
      });

      try {
        const report = await sweeper.sweepNow();
        expect(report.projectsScanned).toBe(1);

        // Cleaned items:
        expect(existsSync(orphanEmpty)).toBe(false);
        expect(existsSync(orphanClean)).toBe(false);
        expect(existsSync(landedTask.folder!)).toBe(false);
        expect(existsSync(prTask.folder!)).toBe(false);
        expect(git(["branch", "--list", "task/orphan-clean-33333333"]).trim()).toBe("");
        expect(git(["branch", "--list", prTask.branch!]).trim()).toBe("");

        expect(report.cleaned.map((c) => c.kind).sort()).toEqual([
          "landed-leftover",
          "merged-pr",
          "orphan-folder",
          "orphan-worktree",
        ]);

        // Protected items survived with clear reasons:
        expect(existsSync(orphanWithFile)).toBe(true);
        expect(existsSync(join(orphanWithFile, "keep-me.txt"))).toBe(true);
        expect(existsSync(join(orphanWithFile, "dist"))).toBe(false); // disposable cache cleared, user file preserved
        expect(existsSync(orphanBusy)).toBe(true);
        expect(existsSync(orphanNonTaskBranch)).toBe(true);
        expect(existsSync(standaloneRepo)).toBe(true);
        expect(existsSync(join(standaloneRepo, "node_modules", "keep.js"))).toBe(true);
        expect(existsSync(orphanDirty)).toBe(true);
        expect(existsSync(orphanUnpushed)).toBe(true);
        expect(report.skipped).toHaveLength(6);
        expect(report.skipped.find((s) => s.folder === orphanWithFile)?.reason).toMatch(/Files retained.*keep-me\.txt/);
        expect(report.skipped.find((s) => s.folder === orphanBusy)?.reason).toMatch(/vite\.exe \(PID 9001\)/);
        expect(report.skipped.find((s) => s.folder === orphanNonTaskBranch)?.reason).toMatch(/not a task\/ or revert\/ branch/);
        expect(report.skipped.find((s) => s.folder === standaloneRepo)?.reason).toMatch(/not a registered worktree of this project/);
        expect(report.skipped.find((s) => s.folder === orphanDirty)?.reason).toMatch(/uncommitted changes/);
        expect(report.skipped.find((s) => s.folder === orphanUnpushed)?.reason).toMatch(/1 unpushed commit/);

        // Landed tasks in store are updated cleanly:
        const sessions = await reloadedChat.listSessions("demo");
        expect(sessions.find((s) => s.id === prTask.id)?.landed).toBe(true);
        expect(sessions.find((s) => s.id === landedTask.id)?.cleanupError).toBeUndefined();

        // Summary logged:
        expect(logs.some((line) => line.includes("[task-sweep] scanned 1 project(s): cleaned 4, skipped 6"))).toBe(true);
      } finally {
        await sweeper.dispose();
        await reloadedChat.dispose();
      }
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("refuses to sweep rowless worktrees when project-chat.json is corrupt or taskHome belongs to another Bridge", async () => {
    const projectTaskDir = join(taskHome, "demo");
    mkdirSync(projectTaskDir, { recursive: true });
    const orphanClean = join(projectTaskDir, "live-task-99999999");
    git(["worktree", "add", "-q", "-b", "task/live-task-99999999", orphanClean, "HEAD"]);

    // Case 1: Corrupt project-chat.json -> sweep must NOT delete rowless worktree OR rowless non-.git folder,
    // even after a later save() writes a new session to disk (sticky load fault).
    const orphanEmpty = join(projectTaskDir, "orphan-empty-88888888");
    mkdirSync(orphanEmpty, { recursive: true });
    writeFileSync(join(taskHome, ".meridian-owner"), `${dataDir}\n`);
    writeFileSync(join(dataDir, "project-chat.json"), "{not-valid-json");
    const corruptChat = new ProjectChat(dataDir, {
      taskHome,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    const corruptSweeper = new TaskWorktreeSweeper({
      projectChat: corruptChat,
      listProjects: async () => [{ key: "demo", folder: projectRoot }],
      git: runGit,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      removeRetryDelayMs: 1,
    });
    try {
      // Trigger a save on the corrupt-loaded store (e.g. creating a draft) to verify save() cannot clear the sticky fault.
      await corruptChat.createSession({ key: "demo", folder: projectRoot }, { title: "Draft after corrupt", draft: true });
      const report = await corruptSweeper.sweepNow();
      expect(existsSync(orphanClean)).toBe(true);
      expect(existsSync(orphanEmpty)).toBe(true);
      expect(report.cleaned).toHaveLength(0);
      expect(report.skipped.every((s) => /could not be parsed on load/.test(s.reason))).toBe(true);
    } finally {
      await corruptSweeper.dispose();
      await corruptChat.dispose();
    }

    // Case 1b: Store with a malformed/dropped row -> sticky fault prevents sweeping rowless worktrees.
    writeFileSync(
      join(dataDir, "project-chat.json"),
      JSON.stringify({ "demo\u0000bad": { provider: "claude", model: "codex:bad-mismatch", sessionId: "" } }),
    );
    const droppedChat = new ProjectChat(dataDir, {
      taskHome,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    const droppedSweeper = new TaskWorktreeSweeper({
      projectChat: droppedChat,
      listProjects: async () => [{ key: "demo", folder: projectRoot }],
      git: runGit,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      removeRetryDelayMs: 1,
    });
    try {
      const report = await droppedSweeper.sweepNow();
      expect(existsSync(orphanClean)).toBe(true);
      expect(report.cleaned).toHaveLength(0);
      expect(report.skipped.some((s) => /skipped 1 malformed row/.test(s.reason))).toBe(true);
    } finally {
      await droppedSweeper.dispose();
      await droppedChat.dispose();
    }

    // Case 1c: Valid store with rows, but no `.meridian-owner` marker -> sweep refuses and does NOT auto-claim.
    rmSync(join(taskHome, ".meridian-owner"), { force: true });
    writeFileSync(join(dataDir, "project-chat.json"), "{}");
    const unmarkedChat = new ProjectChat(dataDir, {
      taskHome,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    const unmarkedSweeper = new TaskWorktreeSweeper({
      projectChat: unmarkedChat,
      listProjects: async () => [{ key: "demo", folder: projectRoot }],
      git: runGit,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      removeRetryDelayMs: 1,
    });
    try {
      const report = await unmarkedSweeper.sweepNow();
      expect(existsSync(orphanClean)).toBe(true);
      expect(existsSync(join(taskHome, ".meridian-owner"))).toBe(false);
      expect(report.skipped.some((s) => /ownership marker is absent/.test(s.reason))).toBe(true);
    } finally {
      await unmarkedSweeper.dispose();
      await unmarkedChat.dispose();
    }

    // Case 1d: Missing project-chat.json at startup stays fail-closed for rowless worktrees even after saving a new row.
    rmSync(join(dataDir, "project-chat.json"), { force: true });
    writeFileSync(join(taskHome, ".meridian-owner"), `${dataDir}\n`);
    const missingChat = new ProjectChat(dataDir, {
      taskHome,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    const missingSweeper = new TaskWorktreeSweeper({
      projectChat: missingChat,
      listProjects: async () => [{ key: "demo", folder: projectRoot }],
      git: runGit,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      removeRetryDelayMs: 1,
    });
    try {
      await missingChat.createSession({ key: "demo", folder: projectRoot }, { title: "Fresh draft", draft: true });
      const report = await missingSweeper.sweepNow();
      expect(existsSync(orphanClean)).toBe(true);
      expect(report.cleaned).toHaveLength(0);
      expect(report.skipped.some((s) => /not loaded cleanly \(missing\)/.test(s.reason))).toBe(true);
    } finally {
      await missingSweeper.dispose();
      await missingChat.dispose();
    }

    // Case 2: Valid store, but taskHome is owned by a different Bridge dataDir -> must NOT delete rowless worktree.
    const otherDataDir = join(workspace, "other-bridge-data");
    mkdirSync(otherDataDir, { recursive: true });
    writeFileSync(join(dataDir, "project-chat.json"), "{}");
    writeFileSync(join(taskHome, ".meridian-owner"), `${otherDataDir}\n`);

    const secondChat = new ProjectChat(dataDir, {
      taskHome,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    const secondSweeper = new TaskWorktreeSweeper({
      projectChat: secondChat,
      listProjects: async () => [{ key: "demo", folder: projectRoot }],
      git: runGit,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      removeRetryDelayMs: 1,
    });
    try {
      const report = await secondSweeper.sweepNow();
      expect(existsSync(orphanClean)).toBe(true);
      expect(report.cleaned).toHaveLength(0);
      expect(report.skipped[0]?.reason).toMatch(/belongs to another Meridian instance/);
    } finally {
      await secondSweeper.dispose();
      await secondChat.dispose();
    }

    // Case 3: Process check returns `unknown` -> sweep fails closed and leaves folder untouched.
    writeFileSync(join(taskHome, ".meridian-owner"), `${dataDir}\n`);
    const unknownChat = new ProjectChat(dataDir, {
      taskHome,
      findProcessesInFolder: async () => ({ status: "unknown", reason: "process query timed out" }),
    });
    const unknownSweeper = new TaskWorktreeSweeper({
      projectChat: unknownChat,
      listProjects: async () => [{ key: "demo", folder: projectRoot }],
      git: runGit,
      findProcessesInFolder: async () => ({ status: "unknown", reason: "process query timed out" }),
      removeRetryDelayMs: 1,
    });
    try {
      const report = await unknownSweeper.sweepNow();
      expect(existsSync(orphanClean)).toBe(true);
      expect(report.cleaned).toHaveLength(0);
      expect(report.skipped[0]?.reason).toMatch(/process query timed out/);
    } finally {
      await unknownSweeper.dispose();
      await unknownChat.dispose();
    }
  });

  it("exposes POST /diagnostics/sweep-tasks via diagnostics and rejects non-POST methods", async () => {
    const headers: Record<string, string> = {};
    let statusCode = 0;
    let body = "";
    const fakeResObj = {
      headersSent: false,
      writableEnded: false,
      setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; },
      writeHead(code: number) { statusCode = code; return this; },
      end(chunk?: string) { if (chunk) body += chunk; fakeResObj.writableEnded = true; },
    };
    const fakeRes = fakeResObj as unknown as ServerResponse;

    const fakeReport = {
      startedAt: "2026-12-09T12:00:00Z",
      finishedAt: "2026-12-09T12:00:01Z",
      projectsScanned: 2,
      cleaned: [],
      skipped: [],
    };
    const feature = createDiagnostics(
      {
        options: {} as never,
        config: { appDataDir: dataDir, maxBodyBytes: 4096 } as never,
        token: "t",
        termhostOrigin: "http://127.0.0.1:8750",
        log: () => {},
        requireAuth: () => true,
        isClosing: () => false,
      },
      undefined,
      async () => fakeReport,
    );

    const handledGet = await feature.handle(
      {} as IncomingMessage,
      fakeRes,
      { method: "GET", path: "/diagnostics/sweep-tasks", url: new URL("http://127.0.0.1/diagnostics/sweep-tasks") },
    );
    expect(handledGet).toBe(true);
    expect(statusCode).toBe(405);
    expect(headers.allow).toBe("POST");

    statusCode = 0;
    body = "";
    fakeResObj.writableEnded = false;
    const handledPost = await feature.handle(
      Object.assign(Readable.from([]), { headers: {} }) as unknown as IncomingMessage,
      fakeRes,
      { method: "POST", path: "/diagnostics/sweep-tasks", url: new URL("http://127.0.0.1/diagnostics/sweep-tasks") },
    );
    expect(handledPost).toBe(true);
    expect(statusCode).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      ok: true,
      removedCount: 0,
      prunedCount: 0,
      freedBytes: 0,
      skipped: [],
      reconciliation: fakeReport,
    });
  });

  it("POST /diagnostics/sweep-tasks returns structured counts, freedBytes, skipped entries, and refreshes task-disk snapshot", async () => {
    const projectDir = join(taskHome, "demo");
    const removedDir = join(projectDir, "done-task-1");
    const activeDir = join(projectDir, "active-task-2");
    mkdirSync(removedDir, { recursive: true });
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(join(removedDir, "artifact.bin"), "x".repeat(4000));
    writeFileSync(join(activeDir, "keep.bin"), "y".repeat(1500));

    let freeBlocks = 140; // 86% used before sweep
    const monitor = new TaskDiskMonitor({
      taskHome,
      statfsFn: async () => ({ bsize: 1000, blocks: 1000, bavail: freeBlocks }),
    });
    // Prime the cached task-disk snapshot before sweep.
    const beforeDisk = await monitor.getSnapshot({ awaitScan: true });
    expect(beforeDisk.totalCopies).toBe(2);
    expect(beforeDisk.totalTaskBytes).toBe(5500);
    expect(beforeDisk.drive?.usedPercent).toBe(86);

    const makeRes = () => {
      let statusCode = 0;
      let body = "";
      const obj = {
        headersSent: false,
        writableEnded: false,
        setHeader() {},
        writeHead(code: number) { statusCode = code; return this; },
        end(chunk?: string) { if (chunk) body += chunk; obj.writableEnded = true; },
      };
      return {
        res: obj as unknown as ServerResponse,
        result: () => ({ statusCode, json: JSON.parse(body) as Record<string, unknown> }),
      };
    };

    const feature = createDiagnostics(
      {
        options: { taskDiskMonitor: monitor } as never,
        config: { appDataDir: dataDir, taskHome, maxBodyBytes: 4096 } as never,
        token: "t",
        termhostOrigin: "http://127.0.0.1:8750",
        log: () => {},
        requireAuth: () => true,
        isClosing: () => false,
      },
      async () => ({
        sweptTasks: 1,
        prunedDirs: 2,
        reclaimedBytes: 0,
        skippedInUse: 0,
        skippedActive: 1,
        errors: [],
      }),
      async () => {
        rmSync(removedDir, { recursive: true, force: true });
        freeBlocks = 144; // +4000 bytes freed on drive
        return {
          startedAt: "2026-12-09T12:00:00Z",
          finishedAt: "2026-12-09T12:00:01Z",
          projectsScanned: 1,
          cleaned: [{ project: "demo", folder: removedDir, kind: "landed-leftover", branch: "task/done-1" }],
          skipped: [{ project: "demo", folder: activeDir, reason: "uncommitted changes (app.ts)" }],
        };
      },
    );

    const sweepCall = makeRes();
    await feature.handle(
      Object.assign(Readable.from([]), { headers: {} }) as unknown as IncomingMessage,
      sweepCall.res,
      { method: "POST", path: "/diagnostics/sweep-tasks", url: new URL("http://127.0.0.1/diagnostics/sweep-tasks") },
    );
    const { statusCode, json } = sweepCall.result();
    expect(statusCode).toBe(200);
    expect(json).toMatchObject({
      ok: true,
      removedCount: 1,
      prunedCount: 2,
      freedBytes: 4000,
      reclaimedBytes: 4000,
      skipped: [{ project: "demo", folder: activeDir, reason: "uncommitted changes (app.ts)" }],
      disk: {
        totalCopies: 1,
        totalTaskBytes: 1500,
        refreshing: false,
      },
    });
    expect((json.disk as { drive: { usedPercent: number } }).drive.usedPercent).toBe(85.6);

    // Subsequent GET /diagnostics/task-disk?driveOnly=1 serves the refreshed cached snapshot immediately.
    const diskCall = makeRes();
    await feature.handle(
      {} as IncomingMessage,
      diskCall.res,
      { method: "GET", path: "/diagnostics/task-disk", url: new URL("http://127.0.0.1/diagnostics/task-disk?driveOnly=1") },
    );
    expect(diskCall.result().statusCode).toBe(200);
    expect(diskCall.result().json).toMatchObject({
      totalCopies: 1,
      totalTaskBytes: 1500,
      refreshing: false,
    });
  });

  it("POST /diagnostics/sweep-tasks does not fabricate freedBytes from a stale cached task total when drive delta is 0", async () => {
    const projectDir = join(taskHome, "demo");
    const closedEarlierDir = join(projectDir, "closed-earlier");
    const activeDir = join(projectDir, "active-task");
    mkdirSync(closedEarlierDir, { recursive: true });
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(join(closedEarlierDir, "old.bin"), "x".repeat(8000));
    writeFileSync(join(activeDir, "keep.bin"), "y".repeat(2000));

    let clock = 1_000_000;
    const monitor = new TaskDiskMonitor({
      taskHome,
      ttlMs: 60_000,
      now: () => clock,
      // Simulate unchanged freeBytes (e.g. concurrent writes on the drive) so driveDelta === 0.
      statfsFn: async () => ({ bsize: 1000, blocks: 1000, bavail: 150 }),
    });
    const initial = await monitor.getSnapshot({ awaitScan: true });
    expect(initial.totalTaskBytes).toBe(10_000);

    // Out-of-band removal happens, and cache expires past TTL before the sweep runs.
    rmSync(closedEarlierDir, { recursive: true, force: true });
    clock += 120_000;

    let statusCode = 0;
    let body = "";
    const fakeResObj = {
      headersSent: false,
      writableEnded: false,
      setHeader() {},
      writeHead(code: number) { statusCode = code; return this; },
      end(chunk?: string) { if (chunk) body += chunk; fakeResObj.writableEnded = true; },
    };

    const feature = createDiagnostics(
      {
        options: { taskDiskMonitor: monitor } as never,
        config: { appDataDir: dataDir, taskHome, maxBodyBytes: 4096 } as never,
        token: "t",
        termhostOrigin: "http://127.0.0.1:8750",
        log: () => {},
        requireAuth: () => true,
        isClosing: () => false,
      },
      async () => ({
        sweptTasks: 1,
        prunedDirs: 1,
        reclaimedBytes: 0,
        skippedInUse: 0,
        skippedActive: 0,
        errors: [],
      }),
      async () => ({
        startedAt: "2026-12-09T12:00:00Z",
        finishedAt: "2026-12-09T12:00:01Z",
        projectsScanned: 1,
        cleaned: [],
        skipped: [],
      }),
    );

    await feature.handle(
      Object.assign(Readable.from([]), { headers: {} }) as unknown as IncomingMessage,
      fakeResObj as unknown as ServerResponse,
      { method: "POST", path: "/diagnostics/sweep-tasks", url: new URL("http://127.0.0.1/diagnostics/sweep-tasks") },
    );
    expect(statusCode).toBe(200);
    const json = JSON.parse(body) as Record<string, unknown>;
    expect(json).toMatchObject({
      ok: true,
      prunedCount: 1,
      freedBytes: 0,
      reclaimedBytes: 0,
      disk: {
        totalCopies: 1,
        totalTaskBytes: 2000,
        refreshing: false,
      },
    });
  });

  it("retries cleanup for pr.state === 'merged' && !landed tasks once blocking processes exit and rotates capped open-PR checks", async () => {
    const runningProcs = new Map<string, ProcessCheckResult>();
    const checkedPrUrls: string[] = [];
    const fakeGh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const url = args[2] ?? "";
        checkedPrUrls.push(url);
        return {
          code: 0,
          stdout: JSON.stringify({ number: 1, url, state: "OPEN", baseRefName: "main", mergeable: "MERGEABLE" }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected gh" };
    };

    const chat = new ProjectChat(dataDir, {
      taskHome,
      gh: fakeGh,
      closeRetryDelayMs: 1,
      findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
    });
    try {
      // 1. Task whose PR merged while a process was running -> stays landed: false with cleanupError.
      const stuckMerged = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Stuck merged" });
      runningProcs.set(stuckMerged.folder!, {
        status: "ok",
        processes: [{ pid: 7777, name: "dev.exe", executablePath: join(stuckMerged.folder!, "dev.exe") }],
      });
      const initialLand = await chat.landExternallyMergedTask("demo", stuckMerged.id, {
        number: 88,
        url: "https://github.com/example/demo/pull/88",
        state: "merged",
        base: "main",
      });
      expect(initialLand.landed).toBe(false);
      expect(initialLand.cleanupError).toMatch(/dev\.exe \(PID 7777\)/);
      expect(existsSync(stuckMerged.folder!)).toBe(true);

      // 2. Two open-PR tasks with maxPrChecksPerSweep: 1 -> successive sweeps must rotate between them.
      const openA = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Open A" });
      const openB = await chat.createSession({ key: "demo", folder: projectRoot }, { title: "Open B" });
      const storeFile = join(dataDir, "project-chat.json");
      const rawStore = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
      rawStore[`demo\u0000${openA.id}`]!.pr = { number: 101, url: "https://github.com/example/demo/pull/101", state: "open", base: "main" };
      rawStore[`demo\u0000${openB.id}`]!.pr = { number: 102, url: "https://github.com/example/demo/pull/102", state: "open", base: "main" };
      // Automation stopped itself over A's pull request, for a cause that can be seen to be over.
      rawStore[`demo\u0000${openA.id}`]!.automationPaused = {
        reason: "Checks failed on pull request #101: tests.", at: new Date().toISOString(), by: "automation",
        cause: { kind: "checks_failed", pr: 101, head: "4be1c07d9a3f5e2b6c8d0a1f2e3b4c5d6e7f8a90", failed: ["tests"] },
      };
      writeFileSync(storeFile, JSON.stringify(rawStore));

      await chat.dispose();
      const reloaded = new ProjectChat(dataDir, {
        taskHome,
        gh: fakeGh,
        closeRetryDelayMs: 1,
        findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
      });
      const lookedAtAgain: string[] = [];
      reloaded.addTaskSettledListener((_project, session) => lookedAtAgain.push(session));
      const sweeper = new TaskWorktreeSweeper({
        projectChat: reloaded,
        listProjects: async () => [{ key: "demo", folder: projectRoot }],
        git: runGit,
        gh: fakeGh,
        findProcessesInFolder: async (folder) => runningProcs.get(folder) ?? { status: "ok", processes: [] },
        maxPrChecksPerSweep: 1,
        removeRetryDelayMs: 1,
      });

      try {
        // While process is still running, two consecutive sweep retries must NOT append duplicate transcript notices!
        const beforeRetry = (await reloaded.listSessions("demo")).find((s) => s.id === stuckMerged.id);
        const msgCountBefore = beforeRetry?.messageCount ?? 0;
        const fail1 = await sweeper.sweepNow();
        expect(existsSync(stuckMerged.folder!)).toBe(true);
        expect(fail1.skipped.some((s) => s.session === stuckMerged.id && /dev\.exe \(PID 7777\)/.test(s.reason))).toBe(true);
        expect((await reloaded.listSessions("demo")).find((s) => s.id === stuckMerged.id)?.messageCount).toBe(msgCountBefore);

        const fail2 = await sweeper.sweepNow();
        expect(existsSync(stuckMerged.folder!)).toBe(true);
        expect(fail2.skipped.some((s) => s.session === stuckMerged.id)).toBe(true);
        expect((await reloaded.listSessions("demo")).find((s) => s.id === stuckMerged.id)?.messageCount).toBe(msgCountBefore);

        // Two sweeps rotated across both open PRs (no starvation).
        expect(checkedPrUrls).toHaveLength(2);
        expect(new Set(checkedPrUrls)).toEqual(
          new Set(["https://github.com/example/demo/pull/101", "https://github.com/example/demo/pull/102"]),
        );
        // Both pull requests were read and found open: only the task automation stopped over its own is
        // looked at again for it, once.
        expect(lookedAtAgain).toEqual([openA.id]);

        // Process exits before sweep 3 -> cleanup-only retry succeeds, adds exactly 1 completion notice, and clears cleanupError.
        runningProcs.delete(stuckMerged.folder!);
        const recovered = await sweeper.sweepNow();
        expect(existsSync(stuckMerged.folder!)).toBe(false);
        expect(recovered.cleaned.some((c) => c.kind === "merged-pr" && c.prNumber === 88)).toBe(true);
        const afterRecovered = (await reloaded.listSessions("demo")).find((s) => s.id === stuckMerged.id);
        expect(afterRecovered?.landed).toBe(true);
        expect(afterRecovered?.cleanupError).toBeUndefined();
        expect(afterRecovered?.messageCount).toBe(msgCountBefore + 1);

        // If a landed row has a stale cleanupError whose folder was deleted by hand, sweep clears it.
        reloaded.setTaskCleanupError("demo", stuckMerged.id, "stale leftover error");
        expect((await reloaded.listSessions("demo")).find((s) => s.id === stuckMerged.id)?.cleanupError).toBe("stale leftover error");
        await sweeper.sweepNow();
        expect((await reloaded.listSessions("demo")).find((s) => s.id === stuckMerged.id)?.cleanupError).toBeUndefined();

        // A merged, not-landed task that gets a post-merge local commit must NOT be deleted by the sweep!
        const postMergeTask = await reloaded.createSession({ key: "demo", folder: projectRoot }, { title: "Post merge commit" });
        const rawStorePost = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
        rawStorePost[`demo\u0000${postMergeTask.id}`]!.pr = {
          number: 99,
          url: "https://github.com/example/demo/pull/99",
          state: "merged",
          base: "main",
        };
        writeFileSync(storeFile, JSON.stringify(rawStorePost));
        writeFileSync(join(postMergeTask.folder!, "after-merge.txt"), "local follow-up\n");
        git(["add", "after-merge.txt"], postMergeTask.folder!);
        git(["commit", "-q", "-m", "post-merge local work"], postMergeTask.folder!);

        const reloadedPost = new ProjectChat(dataDir, {
          taskHome,
          gh: fakeGh,
          closeRetryDelayMs: 1,
          findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
        });
        const sweeperPost = new TaskWorktreeSweeper({
          projectChat: reloadedPost,
          listProjects: async () => [{ key: "demo", folder: projectRoot }],
          git: runGit,
          gh: fakeGh,
          findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
          removeRetryDelayMs: 1,
        });
        try {
          // Attach a live idle conversation driver to verify the pre-check does NOT stop it when cleanup is refused.
          let driverClosed = false;
          const postKey = `demo\u0000${postMergeTask.id}`;
          (reloadedPost as unknown as {
            projects: Map<string, { conversation?: { driver: { close: () => void } }; turn: null; editing: boolean; opening: undefined; streams: Set<unknown> }>;
          }).projects.set(postKey, {
            conversation: { driver: { close: () => { driverClosed = true; } } },
            turn: null,
            editing: false,
            opening: undefined,
            streams: new Set(),
          });

          const postReport = await sweeperPost.sweepNow();
          expect(driverClosed).toBe(false);
          expect(existsSync(postMergeTask.folder!)).toBe(true);
          expect(postReport.skipped.some((s) => s.session === postMergeTask.id && /1 unpushed commit/.test(s.reason))).toBe(true);
          const postRow = (await reloadedPost.listSessions("demo")).find((s) => s.id === postMergeTask.id);
          expect(postRow?.landed).toBe(false);
          expect(postRow?.cleanupError).toMatch(/1 unpushed commit/);

          // When GitHub reports the exact headRefOid matching the local tip (e.g. after a squash-merge
          // whose remote-tracking ref was already pruned), the sweep cleans it up cleanly!
          const tipSha = git(["rev-parse", "HEAD"], postMergeTask.folder!).trim();
          const rawStoreHead = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
          rawStoreHead[`demo\u0000${postMergeTask.id}`]!.pr = {
            number: 99,
            url: "https://github.com/example/demo/pull/99",
            state: "merged",
            base: "main",
            headSha: tipSha,
          };
          writeFileSync(storeFile, JSON.stringify(rawStoreHead));
          const reloadedHead = new ProjectChat(dataDir, {
            taskHome,
            gh: fakeGh,
            closeRetryDelayMs: 1,
            findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
          });
          const sweeperHead = new TaskWorktreeSweeper({
            projectChat: reloadedHead,
            listProjects: async () => [{ key: "demo", folder: projectRoot }],
            git: runGit,
            gh: fakeGh,
            findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
            removeRetryDelayMs: 1,
          });
          try {
            const headReport = await sweeperHead.sweepNow();
            expect(existsSync(postMergeTask.folder!)).toBe(false);
            expect(headReport.cleaned.some((c) => c.kind === "merged-pr" && c.prNumber === 99)).toBe(true);
          } finally {
            await sweeperHead.dispose();
            await reloadedHead.dispose();
          }
        } finally {
          await sweeperPost.dispose();
          await reloadedPost.dispose();
        }
      } finally {
        await sweeper.dispose();
        await reloaded.dispose();
      }
    } finally {
      await chat.dispose();
    }
  });

  it("cleans per-project merge-only paths from meridian.yaml while keeping unlisted paths and linked targets", async () => {
    writeFileSync(join(projectRoot, ".gitignore"), "node_modules/\nout/\n.venv/\ndebug.log\nkeep-ignored/\n");
    writeFileSync(join(projectRoot, "meridian.yaml"), "cleanup_extra_paths:\n  - out\n  - .venv\n  - debug.log\n");
    git(["add", ".gitignore", "meridian.yaml"]);
    git(["commit", "-q", "-m", "add merge cleanup config"]);
    git(["push", "-q", "origin", "main"]);

    const project = { key: "demo", folder: projectRoot };
    const deps = { taskHome, findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }) };
    const chat = new ProjectChat(dataDir, deps);
    const sweeper = new TaskWorktreeSweeper({ projectChat: chat, ...deps, listProjects: async () => [project] });
    const outside = mkdtempSync(join(tmpdir(), "meridian-cleanup-link-"));
    try {
      writeFileSync(join(outside, "target.txt"), "do-not-delete");
      const t1 = await chat.createSession(project, { title: "Configured cleanup" });
      mkdirSync(join(t1.folder!, "out", "build"), { recursive: true });
      writeFileSync(join(t1.folder!, "out", "build", "app.js"), "built");
      mkdirSync(join(t1.folder!, ".venv", "bin"), { recursive: true });
      writeFileSync(join(t1.folder!, ".venv", "bin", "python"), "venv");
      writeFileSync(join(t1.folder!, "debug.log"), "log line");

      // Unlisted ignored folder still blocks landing.
      mkdirSync(join(t1.folder!, "keep-ignored"), { recursive: true });
      writeFileSync(join(t1.folder!, "keep-ignored", "notes.txt"), "keep");
      const blocked = await chat.landExternallyMergedTask("demo", t1.id, {
        number: 41, url: "https://example.test/pull/41", state: "merged",
      });
      expect(blocked.landed).toBe(false);
      expect(blocked.cleanupError).toContain("keep-ignored/notes.txt");
      expect(existsSync(join(t1.folder!, "out", "build", "app.js"))).toBe(true);

      // Also link a nested junction inside out/ pointing outside; cleanup must leave the target untouched.
      symlinkSync(outside, join(t1.folder!, "out", "ext-link"), process.platform === "win32" ? "junction" : "dir");

      // Removing the unlisted folder lets the sweep clean out/, .venv/, and debug.log.
      rmSync(join(t1.folder!, "keep-ignored"), { recursive: true, force: true });
      const report = await sweeper.sweepNow();
      expect(report.cleaned).toContainEqual(expect.objectContaining({ kind: "merged-pr", prNumber: 41 }));
      expect(existsSync(t1.folder!)).toBe(false);
      expect(readFileSync(join(outside, "target.txt"), "utf8")).toBe("do-not-delete");

      // Remnant folder (no .git) on a landed row also uses cleanup_extra_paths.
      mkdirSync(join(t1.folder!, "out"), { recursive: true });
      writeFileSync(join(t1.folder!, "out", "remnant.js"), "left");
      writeFileSync(join(t1.folder!, "debug.log"), "left");
      const remReport = await sweeper.sweepNow();
      expect(remReport.cleaned).toContainEqual(expect.objectContaining({ kind: "landed-leftover", folder: t1.folder }));
      expect(existsSync(t1.folder!)).toBe(false);
    } finally {
      await sweeper.dispose();
      await chat.dispose();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("backfills missing pr.headSha on merged rows via pullRequestState and refuses when offline or commits remain", async () => {
    const project = { key: "demo", folder: projectRoot };
    const storeFile = join(dataDir, "project-chat.json");
    const prHeadByUrl = new Map<string, { headSha: string; mergedAt: string } | null>();
    const fakeGh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const url = args[2] ?? "";
        const entry = prHeadByUrl.get(url);
        if (!entry) return { code: 1, stdout: "", stderr: "error connecting to api.github.com" };
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 178, url, state: "MERGED", baseRefName: "main",
            headRefOid: entry.headSha, mergedAt: entry.mergedAt,
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected gh" };
    };

    const chat = new ProjectChat(dataDir, {
      taskHome, gh: fakeGh, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    try {
      const task = await chat.createSession(project, { title: "Squash merged no sha" });
      writeFileSync(join(task.folder!, "feat.txt"), "shipped\n");
      git(["add", "feat.txt"], task.folder!);
      git(["commit", "-q", "-m", "feature commit"], task.folder!);
      const tipSha = git(["rev-parse", "HEAD"], task.folder!).trim();
      await chat.dispose();

      // Persist merged PR row without headSha/mergedAt (matching legacy merged rows).
      const raw = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
      const url = "https://github.com/example/demo/pull/178";
      raw[`demo\u0000${task.id}`]!.pr = { number: 178, url, state: "merged", base: "main" };
      writeFileSync(storeFile, JSON.stringify(raw));

      // 1. Offline GitHub: must keep refusing.
      prHeadByUrl.set(url, null);
      const offlineChat = new ProjectChat(dataDir, {
        taskHome, gh: fakeGh, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      });
      const offlineSweeper = new TaskWorktreeSweeper({
        projectChat: offlineChat, listProjects: async () => [project], git: runGit, gh: fakeGh,
        findProcessesInFolder: async () => ({ status: "ok", processes: [] }), removeRetryDelayMs: 1,
      });
      try {
        const offlineReport = await offlineSweeper.sweepNow();
        expect(offlineReport.skipped.some((s) => s.session === task.id && /1 unpushed commit/.test(s.reason))).toBe(true);
        expect(existsSync(task.folder!)).toBe(true);
      } finally {
        await offlineSweeper.dispose();
        await offlineChat.dispose();
      }

      // 2. GitHub reachable: fetches headSha, saves it, and cleans up.
      prHeadByUrl.set(url, { headSha: tipSha, mergedAt: "2026-12-20T12:00:00.000Z" });
      const onlineChat = new ProjectChat(dataDir, {
        taskHome, gh: fakeGh, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      });
      const onlineSweeper = new TaskWorktreeSweeper({
        projectChat: onlineChat, listProjects: async () => [project], git: runGit, gh: fakeGh,
        findProcessesInFolder: async () => ({ status: "ok", processes: [] }), removeRetryDelayMs: 1,
      });
      try {
        const onlineReport = await onlineSweeper.sweepNow();
        expect(onlineReport.cleaned).toContainEqual(expect.objectContaining({ kind: "merged-pr", prNumber: 178 }));
        expect(existsSync(task.folder!)).toBe(false);
        expect(git(["branch", "--list", task.branch!]).trim()).toBe("");
        const saved = (await onlineChat.listSessions("demo")).find((s) => s.id === task.id);
        expect(saved?.landed).toBe(true);
        expect(saved?.pr?.headSha).toBe(tipSha);
        expect(saved?.pr?.mergedAt).toBe("2026-12-20T12:00:00.000Z");
      } finally {
        await onlineSweeper.dispose();
        await onlineChat.dispose();
      }

      // 3. When a local commit exists past the fetched headSha, backfill saves headSha and STILL refuses.
      const extraChat = new ProjectChat(dataDir, {
        taskHome, gh: fakeGh, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      });
      try {
        const extraTask = await extraChat.createSession(project, { title: "Extra local commit" });
        writeFileSync(join(extraTask.folder!, "a.txt"), "1\n");
        git(["add", "a.txt"], extraTask.folder!);
        git(["commit", "-q", "-m", "merged commit"], extraTask.folder!);
        const mergedSha = git(["rev-parse", "HEAD"], extraTask.folder!).trim();
        writeFileSync(join(extraTask.folder!, "b.txt"), "2\n");
        git(["add", "b.txt"], extraTask.folder!);
        git(["commit", "-q", "-m", "unpushed follow-up"], extraTask.folder!);
        await extraChat.dispose();

        const url2 = "https://github.com/example/demo/pull/181";
        prHeadByUrl.set(url2, { headSha: mergedSha, mergedAt: "2026-12-20T13:00:00.000Z" });
        const raw2 = JSON.parse(readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
        raw2[`demo\u0000${extraTask.id}`]!.pr = { number: 181, url: url2, state: "merged", base: "main" };
        writeFileSync(storeFile, JSON.stringify(raw2));

        const extraReloaded = new ProjectChat(dataDir, {
          taskHome, gh: fakeGh, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
        });
        const extraSweeper = new TaskWorktreeSweeper({
          projectChat: extraReloaded, listProjects: async () => [project], git: runGit, gh: fakeGh,
          findProcessesInFolder: async () => ({ status: "ok", processes: [] }), removeRetryDelayMs: 1,
        });
        try {
          const extraReport = await extraSweeper.sweepNow();
          expect(extraReport.skipped.some((s) => s.session === extraTask.id && /unpushed commit/.test(s.reason))).toBe(true);
          expect(existsSync(extraTask.folder!)).toBe(true);
          const savedExtra = (await extraReloaded.listSessions("demo")).find((s) => s.id === extraTask.id);
          expect(savedExtra?.landed).toBe(false);
          expect(savedExtra?.pr?.headSha).toBe(mergedSha);
        } finally {
          await extraSweeper.dispose();
          await extraReloaded.dispose();
        }
      } finally {
        await extraChat.dispose();
      }
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("surfaces the underlying git error in landing cleanupError and sweep skipped reason", async () => {
    const project = { key: "demo", folder: projectRoot };
    const failingStatusGit: GitRunner = async (args, cwd, timeoutMs) => {
      if (args.includes("status") && args.includes("--ignored")) {
        return { code: 0, stdout: "", stderr: "warning: could not open directory 'out/broken': Permission denied\n" };
      }
      return runGit(args, cwd, timeoutMs);
    };
    const chat = new ProjectChat(dataDir, {
      taskHome, git: failingStatusGit, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    try {
      const task = await chat.createSession(project, { title: "Status warning" });
      const landed = await chat.landExternallyMergedTask("demo", task.id, {
        number: 55, url: "https://example.test/pull/55", state: "merged",
      });
      expect(landed.landed).toBe(false);
      expect(landed.cleanupError).toContain("Permission denied");
      expect(landed.cleanupError).toContain("out/broken");

      // Orphan worktree sweep path also preserves the underlying git error.
      await chat.dispose();
      const reloaded = new ProjectChat(dataDir, {
        taskHome, git: failingStatusGit, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      });
      const orphanDir = join(taskHome, "demo", "orphan-status-err");
      git(["worktree", "add", "-q", "-b", "task/orphan-status-err", orphanDir, "HEAD"]);
      const sweeper = new TaskWorktreeSweeper({
        projectChat: reloaded, listProjects: async () => [project], git: failingStatusGit,
        findProcessesInFolder: async () => ({ status: "ok", processes: [] }), removeRetryDelayMs: 1,
      });
      try {
        const report = await sweeper.sweepNow();
        const skippedOrphan = report.skipped.find((s) => s.folder === orphanDir);
        expect(skippedOrphan?.reason).toContain("Permission denied");
        expect(skippedOrphan?.reason).toContain("out/broken");
      } finally {
        await sweeper.dispose();
        await reloaded.dispose();
      }
    } finally {
      await chat.dispose();
    }
  });
});
