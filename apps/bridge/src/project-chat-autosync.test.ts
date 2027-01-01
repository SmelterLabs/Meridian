import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import { TaskAutomation } from "./project-chat/automation.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import type { GitRunner } from "./sessions/worktree.js";

const tempDirs: string[] = [];
const noProcesses = async () => ({ status: "ok" as const, processes: [] });

/** What makes the merge a person asked for once the pull request's checks allow it: no setting is on,
 *  and no review is read. */
function mergesWhenChecksPass(chat: ProjectChat): TaskAutomation {
  const noReviews = {
    activeRuns: 0,
    snapshot: async () => { throw new Error("a merge a person asked for reads no review"); },
    start: async () => { throw new Error("a merge a person asked for starts no review"); },
  };
  const automation = new TaskAutomation(chat, noReviews as never, { recheckMs: 20, settleMs: 0 });
  chat.addTaskSettledListener((projectKey, session) => automation.notify(projectKey, session));
  return automation;
}

/** The head GitHub would name for a task's pull request: the task branch as origin has it. */
function taskHeadOnOrigin(origin: string): string {
  return runGitSync(["for-each-ref", "--format=%(objectname)", "refs/heads/task/"], origin).split(/\r?\n/)[0] ?? "";
}

function makeTempDir(prefix = "meridian-autosync-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
}

function createFakePrCliScript(dir: string): string {
  const scriptPath = join(dir, "fake-pr-cli.mjs");
  const script = `
import { createInterface } from "node:readline";
const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  writeLine({ type: "system", subtype: "init", session_id: "sess-pr", cwd: process.cwd() });
  writeLine({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Auto-sync feature\\n\\nAdds clean feature work." }] } });
  writeLine({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess-pr" });
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("ProjectChat auto-sync with origin/main on Ship & Merge", () => {
  it("auto-syncs a behind-main task branch cleanly and merges an open PR without surfacing a conflict error", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const repo = join(root, "repo");
    const origin = join(root, "origin.git");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    runGitSync(["init", "-q", "-b", "main"], repo);
    runGitSync(["config", "user.name", "t"], repo);
    runGitSync(["config", "user.email", "t@t"], repo);
    writeFileSync(join(repo, "shared.txt"), "base\n");
    runGitSync(["add", "-A"], repo);
    runGitSync(["commit", "-q", "-m", "initial"], repo);

    runGitSync(["init", "-q", "--bare", "-b", "main", origin], root);
    runGitSync(["remote", "add", "origin", origin], repo);
    runGitSync(["push", "-q", "origin", "main"], repo);

    const scriptPath = createFakePrCliScript(root);
    const spawnCli: ChatSpawnFn = ({ cwd, env }) =>
      spawn(process.execPath, [scriptPath], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

    let prState: "OPEN" | "MERGED" = "OPEN";
    let mergeCalls = 0;
    const gh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "create") {
        return { code: 0, stdout: "https://github.com/o/r/pull/10\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        // Simulate GitHub flagging a behind-main branch as CONFLICTING until synced & pushed.
        const mainSha = runGitSync(["rev-parse", "refs/heads/main"], origin);
        const taskRefs = runGitSync(["for-each-ref", "--format=%(refname)", "refs/heads/task/"], origin).split(/\r?\n/).filter(Boolean);
        const branchRef = taskRefs[0];
        let isSynced = false;
        if (branchRef) {
          try {
            execFileSync("git", ["merge-base", "--is-ancestor", mainSha, branchRef], { cwd: origin, stdio: "pipe" });
            isSynced = true;
          } catch {
            isSynced = false;
          }
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 10,
            url: "https://github.com/o/r/pull/10",
            state: prState,
            baseRefName: "main",
            mergeable: prState === "OPEN" ? (isSynced ? "MERGEABLE" : "CONFLICTING") : "UNKNOWN",
          }),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeCalls += 1;
        // Require that the pushed task branch on origin already contains origin/main!
        const mainSha = runGitSync(["rev-parse", "refs/heads/main"], origin);
        const taskRefs = runGitSync(["for-each-ref", "--format=%(refname)", "refs/heads/task/"], origin).split(/\r?\n/).filter(Boolean);
        const branchRef = taskRefs[0];
        try {
          execFileSync("git", ["merge-base", "--is-ancestor", mainSha, branchRef!], { cwd: origin, stdio: "pipe" });
        } catch {
          return { code: 1, stdout: "", stderr: "Pull request #10 is not mergeable: branch is behind base" };
        }
        prState = "MERGED";
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };

    const chat = new ProjectChat(dataDir, { spawnCli, gh, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0 });
    try {
      const task = await chat.createSession({ key: "proj", folder: repo }, { title: "Auto sync task" });
      writeFileSync(join(task.folder!, "feature.txt"), "feature\n");
      runGitSync(["add", "-A"], task.folder!);
      runGitSync(["commit", "-q", "-m", "feature"], task.folder!);

      // Open PR first (merge: false) and wait for the turn to settle.
      const target = { key: "proj", folder: task.folder!, session: task.id };
      await chat.openPr(target, { merge: false });
      for (let i = 0; i < 80; i++) {
        const list = await chat.listSessions("proj");
        const row = list.find((s) => s.id === task.id);
        if (row && !row.running && row.pr?.state === "open") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Now land an unrelated commit on origin/main so the task branch is behind main.
      writeFileSync(join(repo, "other.txt"), "main-only\n");
      runGitSync(["add", "other.txt"], repo);
      runGitSync(["commit", "-q", "-m", "main advances"], repo);
      runGitSync(["push", "-q", "origin", "main"], repo);

      // Click Merge PR -> auto-syncs cleanly with origin/main, pushes, merges, and lands in one shot!
      await chat.openPr(target, { merge: true });
      expect(mergeCalls).toBe(1);

      const sessions = await chat.listSessions("proj");
      const landed = sessions.find((s) => s.id === task.id);
      expect(landed?.landed).toBe(true);
      expect(landed?.pr?.state).toBe("merged");
      expect(landed?.pr?.conflicted).toBeFalsy();
      expect(existsSync(task.folder!)).toBe(false);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("aborts cleanly and surfaces conflict state when origin/main has a real conflict", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const repo = join(root, "repo");
    const origin = join(root, "origin.git");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    runGitSync(["init", "-q", "-b", "main"], repo);
    runGitSync(["config", "user.name", "t"], repo);
    runGitSync(["config", "user.email", "t@t"], repo);
    writeFileSync(join(repo, "shared.txt"), "base\n");
    runGitSync(["add", "-A"], repo);
    runGitSync(["commit", "-q", "-m", "initial"], repo);

    runGitSync(["init", "-q", "--bare", "-b", "main", origin], root);
    runGitSync(["remote", "add", "origin", origin], repo);
    runGitSync(["push", "-q", "origin", "main"], repo);

    const scriptPath = createFakePrCliScript(root);
    const spawnCli: ChatSpawnFn = ({ cwd, env }) =>
      spawn(process.execPath, [scriptPath], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

    let mergeCalls = 0;
    const gh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "create") {
        return { code: 0, stdout: "https://github.com/o/r/pull/11\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 11,
            url: "https://github.com/o/r/pull/11",
            state: "OPEN",
            baseRefName: "main",
            mergeable: "CONFLICTING",
          }),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeCalls += 1;
        return { code: 1, stdout: "", stderr: "merge conflict" };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };

    const chat = new ProjectChat(dataDir, { spawnCli, gh, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0 });
    try {
      const task = await chat.createSession({ key: "proj", folder: repo }, { title: "Real conflict task" });
      writeFileSync(join(task.folder!, "shared.txt"), "task-change\n");
      runGitSync(["add", "-A"], task.folder!);
      runGitSync(["commit", "-q", "-m", "task edits shared"], task.folder!);

      const target = { key: "proj", folder: task.folder!, session: task.id };
      await chat.openPr(target, { merge: false });
      for (let i = 0; i < 80; i++) {
        const list = await chat.listSessions("proj");
        const row = list.find((s) => s.id === task.id);
        if (row && !row.running && row.pr?.state === "open") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Land a conflicting edit on origin/main.
      writeFileSync(join(repo, "shared.txt"), "main-change\n");
      runGitSync(["add", "shared.txt"], repo);
      runGitSync(["commit", "-q", "-m", "main edits shared"], repo);
      runGitSync(["push", "-q", "origin", "main"], repo);

      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("merge conflicts"),
      });
      // Real conflict was caught cleanly during syncBranchWithBase, before even calling gh pr merge.
      expect(mergeCalls).toBe(0);
      expect(runGitSync(["status", "--porcelain"], task.folder!)).toBe("");

      const sessions = await chat.listSessions("proj");
      const row = sessions.find((s) => s.id === task.id);
      expect(row?.pr?.conflicted).toBe(true);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("Ship & Merge syncs against the PR base (main) even when the project folder is checked out on a different branch", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const repo = join(root, "repo");
    const origin = join(root, "origin.git");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    runGitSync(["init", "-q", "-b", "main"], repo);
    runGitSync(["config", "user.name", "t"], repo);
    runGitSync(["config", "user.email", "t@t"], repo);
    writeFileSync(join(repo, "base.txt"), "base\n");
    runGitSync(["add", "-A"], repo);
    runGitSync(["commit", "-q", "-m", "initial"], repo);

    runGitSync(["init", "-q", "--bare", "-b", "main", origin], root);
    runGitSync(["remote", "add", "origin", origin], repo);
    runGitSync(["push", "-q", "origin", "main"], repo);

    const scriptPath = createFakePrCliScript(root);
    const spawnCli: ChatSpawnFn = ({ cwd, env }) =>
      spawn(process.execPath, [scriptPath], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

    let prState: "OPEN" | "MERGED" = "OPEN";
    const gh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "create") {
        return { code: 0, stdout: "https://github.com/o/r/pull/12\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 12,
            url: "https://github.com/o/r/pull/12",
            state: prState,
            baseRefName: "main",
            mergeable: prState === "OPEN" ? "MERGEABLE" : "UNKNOWN",
            // GitHub names the head, and its one check has passed.
            headRefOid: taskHeadOnOrigin(origin),
            statusCheckRollup: [{ __typename: "CheckRun", name: "unit tests", status: "COMPLETED", conclusion: "SUCCESS" }],
          }),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        // Verify origin's task branch contains origin/main and does NOT contain unrelated-branch!
        const mainSha = runGitSync(["rev-parse", "refs/heads/main"], origin);
        const otherSha = runGitSync(["rev-parse", "refs/heads/unrelated-branch"], origin);
        const taskRefs = runGitSync(["for-each-ref", "--format=%(refname)", "refs/heads/task/"], origin).split(/\r?\n/).filter(Boolean);
        const branchRef = taskRefs[0]!;
        execFileSync("git", ["merge-base", "--is-ancestor", mainSha, branchRef], { cwd: origin, stdio: "pipe" });
        let mergedUnrelated = false;
        try {
          execFileSync("git", ["merge-base", "--is-ancestor", otherSha, branchRef], { cwd: origin, stdio: "pipe" });
          mergedUnrelated = true;
        } catch {
          mergedUnrelated = false;
        }
        if (mergedUnrelated) {
          return { code: 1, stdout: "", stderr: "Unrelated branch was wrongly merged into task branch!" };
        }
        prState = "MERGED";
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };

    const chat = new ProjectChat(dataDir, { spawnCli, gh, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0 });
    const merger = mergesWhenChecksPass(chat);
    try {
      const task = await chat.createSession({ key: "proj", folder: repo }, { title: "Non-base root checkout" });
      writeFileSync(join(task.folder!, "feature.txt"), "feature\n");
      runGitSync(["add", "-A"], task.folder!);
      runGitSync(["commit", "-q", "-m", "feature"], task.folder!);

      // Advance origin/main with a clean commit.
      writeFileSync(join(repo, "from-main.txt"), "main\n");
      runGitSync(["add", "from-main.txt"], repo);
      runGitSync(["commit", "-q", "-m", "main commit"], repo);
      runGitSync(["push", "-q", "origin", "main"], repo);

      // Now switch the project folder itself onto a non-base branch that also exists on origin!
      runGitSync(["checkout", "-q", "-b", "unrelated-branch"], repo);
      writeFileSync(join(repo, "unrelated.txt"), "do-not-merge\n");
      runGitSync(["add", "unrelated.txt"], repo);
      runGitSync(["commit", "-q", "-m", "unrelated work"], repo);
      runGitSync(["push", "-q", "origin", "unrelated-branch"], repo);

      // One-click Ship & Merge (no open PR yet) must sync against PR base (main), NOT unrelated-branch.
      const target = { key: "proj", folder: task.folder!, session: task.id };
      await chat.openPr(target, { merge: true });
      for (let i = 0; i < 300; i++) {
        const list = await chat.listSessions("proj");
        const row = list.find((s) => s.id === task.id);
        if (row && !row.running && row.landed) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const sessions = await chat.listSessions("proj");
      const landed = sessions.find((s) => s.id === task.id);
      expect(landed?.landed).toBe(true);
      expect(landed?.pr).toMatchObject({ number: 12, state: "merged", base: "main" });
    } finally {
      await merger.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("retries gh pr merge once after a clean sync push and never misclassifies post-sync refusal as conflicted", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const repo = join(root, "repo");
    const origin = join(root, "origin.git");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    runGitSync(["init", "-q", "-b", "main"], repo);
    runGitSync(["config", "user.name", "t"], repo);
    runGitSync(["config", "user.email", "t@t"], repo);
    writeFileSync(join(repo, "base.txt"), "base\n");
    runGitSync(["add", "-A"], repo);
    runGitSync(["commit", "-q", "-m", "initial"], repo);

    runGitSync(["init", "-q", "--bare", "-b", "main", origin], root);
    runGitSync(["remote", "add", "origin", origin], repo);
    runGitSync(["push", "-q", "origin", "main"], repo);

    const scriptPath = createFakePrCliScript(root);
    const spawnCli: ChatSpawnFn = ({ cwd, env }) =>
      spawn(process.execPath, [scriptPath], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

    let mergeAttempts = 0;
    let failBoth = false;
    let prState: "OPEN" | "MERGED" = "OPEN";
    const gh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "create") {
        return { code: 0, stdout: "https://github.com/o/r/pull/13\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 13,
            url: "https://github.com/o/r/pull/13",
            state: prState,
            baseRefName: "main",
            mergeable: prState === "OPEN" ? "MERGEABLE" : "UNKNOWN",
          }),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeAttempts += 1;
        if (failBoth || mergeAttempts === 1) {
          return { code: 1, stdout: "", stderr: "Pull request #13 is not mergeable" };
        }
        prState = "MERGED";
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };

    const chat = new ProjectChat(dataDir, { spawnCli, gh, mergeRetryDelayMs: 0, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0 });
    try {
      // Case A: transient "not mergeable" on first attempt after clean sync -> retries once and merges!
      const task1 = await chat.createSession({ key: "proj", folder: repo }, { title: "Retry succeeds" });
      writeFileSync(join(task1.folder!, "a.txt"), "a\n");
      runGitSync(["add", "-A"], task1.folder!);
      runGitSync(["commit", "-q", "-m", "a"], task1.folder!);
      const target1 = { key: "proj", folder: task1.folder!, session: task1.id };
      await chat.openPr(target1, { merge: false });
      for (let i = 0; i < 80; i++) {
        const row = (await chat.listSessions("proj")).find((s) => s.id === task1.id);
        if (row && !row.running && row.pr?.state === "open") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      writeFileSync(join(repo, "m1.txt"), "m1\n");
      runGitSync(["add", "m1.txt"], repo);
      runGitSync(["commit", "-q", "-m", "m1"], repo);
      runGitSync(["push", "-q", "origin", "main"], repo);

      await chat.openPr(target1, { merge: true });
      expect(mergeAttempts).toBe(2);
      expect((await chat.listSessions("proj")).find((s) => s.id === task1.id)?.landed).toBe(true);

      // Case B: persistent "not mergeable" after clean sync -> fails without falsely marking conflicted: true!
      prState = "OPEN";
      mergeAttempts = 0;
      failBoth = true;
      const task2 = await chat.createSession({ key: "proj", folder: repo }, { title: "Retry still refused" });
      writeFileSync(join(task2.folder!, "b.txt"), "b\n");
      runGitSync(["add", "-A"], task2.folder!);
      runGitSync(["commit", "-q", "-m", "b"], task2.folder!);
      const target2 = { key: "proj", folder: task2.folder!, session: task2.id };
      await chat.openPr(target2, { merge: false });
      for (let i = 0; i < 80; i++) {
        const row = (await chat.listSessions("proj")).find((s) => s.id === task2.id);
        if (row && !row.running && row.pr?.state === "open") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      writeFileSync(join(repo, "m2.txt"), "m2\n");
      runGitSync(["add", "m2.txt"], repo);
      runGitSync(["commit", "-q", "-m", "m2"], repo);
      runGitSync(["push", "-q", "origin", "main"], repo);

      await expect(chat.openPr(target2, { merge: true })).rejects.toMatchObject({
        status: 409,
        // Said in Meridian's words with the next step, never as a conflict.
        detail: { mergeRefusal: "not_mergeable" },
        message: "Pull request #13 was not merged: GitHub says it cannot be merged right now and did not say why. Open the pull request to see what it is waiting for, then press Merge PR again.",
      });
      expect(mergeAttempts).toBe(2);
      const row2 = (await chat.listSessions("proj")).find((s) => s.id === task2.id);
      expect(row2?.pr?.conflicted).toBe(false);
    } finally {
      await chat.dispose();
    }
  }, 60_000);
});

describe("the branch and the commit a merge is for", () => {
  it.each([
    ["the project names its base branch", { baseBranch: "main" }, "opened here"],
    ["nobody named a base branch", {}, "opened here"],
    ["the branch already had a pull request made elsewhere", {}, "opened elsewhere"],
  ])("refuses once when the pull request goes into another branch and %s, and merges only the named commit", async (_name, settings, opened) => {
    const root = makeTempDir();
    const [dataDir, repo, origin] = [join(root, "data"), join(root, "repo"), join(root, "origin.git")];
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    runGitSync(["init", "-q", "-b", "main"], repo);
    runGitSync(["config", "user.name", "t"], repo);
    runGitSync(["config", "user.email", "t@t"], repo);
    writeFileSync(join(repo, "shared.txt"), "base\n");
    runGitSync(["add", "-A"], repo);
    runGitSync(["commit", "-q", "-m", "initial"], repo);
    runGitSync(["init", "-q", "--bare", "-b", "main", origin], root);
    runGitSync(["remote", "add", "origin", origin], repo);
    runGitSync(["push", "-q", "origin", "main"], repo);
    runGitSync(["remote", "set-head", "origin", "main"], repo);
    // Somebody else's branch, with a commit that must not get into the task.
    runGitSync(["checkout", "-q", "-b", "staging"], repo);
    writeFileSync(join(repo, "theirs.txt"), "not reviewed\n");
    runGitSync(["add", "-A"], repo);
    runGitSync(["commit", "-q", "-m", "theirs"], repo);
    runGitSync(["push", "-q", "origin", "staging"], repo);
    runGitSync(["checkout", "-q", "main"], repo);

    const scriptPath = createFakePrCliScript(root);
    const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [scriptPath], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const pr = { state: "OPEN", base: "main" };
    const merges: string[][] = [];
    const gh: GitRunner = async (args) => {
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[1] === "create") return opened === "opened here" ? ok("https://github.com/o/r/pull/11\n") : { code: 1, stdout: "", stderr: "already exists" };
      if (args[1] === "view" && args.includes("--jq")) return ok("OPEN 11 https://github.com/o/r/pull/11");
      if (args[1] === "view") {
        return ok(JSON.stringify({ number: 11, url: "https://github.com/o/r/pull/11", state: pr.state, baseRefName: pr.base, mergeable: "MERGEABLE",
          headRefOid: taskHeadOnOrigin(origin), statusCheckRollup: [{ __typename: "CheckRun", name: "unit tests", status: "COMPLETED", conclusion: "SUCCESS" }] }));
      }
      if (args[1] === "merge") { merges.push(args); pr.state = "MERGED"; return ok(""); }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };
    const chat = new ProjectChat(dataDir, {
      spawnCli, gh, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0, projectSettings: async () => settings,
    } as never);
    const merger = mergesWhenChecksPass(chat);
    try {
      const task = await chat.createSession({ key: "proj", folder: repo }, { title: "Retargeted" });
      writeFileSync(join(task.folder!, "feature.txt"), "feature\n");
      runGitSync(["add", "-A"], task.folder!);
      runGitSync(["commit", "-q", "-m", "feature"], task.folder!);
      const head = runGitSync(["rev-parse", "HEAD"], task.folder!);
      const target = { key: "proj", folder: task.folder!, session: task.id };
      const row = async () => (await chat.listSessions("proj")).find((s) => s.id === task.id);
      if (opened === "opened elsewhere") pr.base = "staging";
      await chat.openPr(target, { merge: opened === "opened elsewhere" });
      for (let i = 0; i < 200 && !(await row())?.pr; i++) await new Promise((r) => setTimeout(r, 50));
      for (let i = 0; i < 200 && (await row())?.running; i++) await new Promise((r) => setTimeout(r, 50));

      if (opened === "opened here") {
        pr.base = "staging";
        await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({
          status: 409, message: expect.stringContaining("now goes into staging, not main, so it was not merged"),
        });
      } else {
        // The merge that was asked for is tried once the pull request's checks allow it, refused for where
        // the pull request goes, and no longer waited for: the next press is the person's.
        const said = () => chat.getTaskForReview("proj", task.id)!.reviewMessages.map((message) => message.text).join("\n");
        for (let i = 0; i < 200 && !said().includes("not main"); i++) await new Promise((r) => setTimeout(r, 50));
        expect(said()).toContain("goes into staging, not main, so it was not merged");
        expect((await row())?.mergeWhenChecksPass).toBeUndefined();
        await merger.idle();
      }
      expect(merges).toEqual([]);
      // Nothing of the other branch was brought into the task, here or on origin.
      expect(runGitSync(["rev-parse", "HEAD"], task.folder!)).toBe(head);
      expect(runGitSync(["rev-parse", `refs/heads/${task.branch}`], origin)).toBe(head);
      // Seen and pressed again: it is the person's decision.
      await chat.openPr(target, { merge: true, expectedHead: head });
      expect(merges).toEqual([["pr", "merge", "https://github.com/o/r/pull/11", "--squash", "--match-head-commit", head]]);
    } finally {
      await merger.stop();
      await chat.dispose();
    }
  }, 60_000);
});
