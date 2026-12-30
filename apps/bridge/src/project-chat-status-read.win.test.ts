import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removePlanStepWorktree, runGit } from "./sessions/worktree.js";
import {
  commit,
  createStatusReadReviewRunner,
  createStatusReadScene,
  git,
  until,
  type TaskSeed,
} from "./tests/status-read-fixture.js";

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const scene = (seeds: TaskSeed[]) => createStatusReadScene(seeds, tempDirs);

describe("a review's read of the copy (Windows)", () => {
  it("reuses only the three display reads and checks again for actions", async () => {
    const s = scene([{ session: "a", pr: true }]);
    const review = createStatusReadReviewRunner(s, async (args, cwd, timeout) => {
      s.mode.calls.push(args);
      return runGit(args, cwd, timeout);
    });
    const poll = s.chat.pollGit;
    const display = async () => {
      const rows = await s.chat.listSessions("shop", poll);
      const status = await s.chat.projectStatus(s.project, "a", { github: "background", poll });
      const snapshot = await review.snapshot("shop", "a", { poll });
      return { rows, task: status.task, head: snapshot.headSha };
    };
    try {
      await until(async () => {
        s.mode.calls = [];
        const clean = await display();
        expect(clean.task!.uncommitted).toEqual([]);
        return !s.mode.calls.some(args => args.includes("--branch") || args[0] === "rev-parse");
      }, "all three display reads reuse the copy");
      const pending = s.chat.listSessions("shop", poll);
      const fresh = s.chat.listSessions("shop");
      expect(fresh).not.toBe(pending);
      await Promise.all([pending, fresh]);
      expect(s.mode.calls.some(args => args.includes("--porcelain=v2"))).toBe(true);
      const folder = s.tasks[0]!.folder;
      writeFileSync(join(folder, "new.txt"), "keep");
      const action = await s.chat.projectStatus(s.project, "a");
      expect(action.task!.uncommitted).toEqual(["?? new.txt"]);
      expect(s.mode.calls.some(args => args[0] === "status" && args.includes("--branch"))).toBe(true);
      await expect(s.chat.closeSession(s.project, "a")).rejects.toThrow(/uncommitted changes/);
      expect(existsSync(join(folder, "new.txt"))).toBe(true);
      commit(folder, "new.txt", "saved", "third");
      const head = git(["rev-parse", "HEAD"], folder);
      await until(async () => {
        const changed = await display();
        return changed.head === head && changed.task!.headSha === head && changed.rows.find(row => row.id === "a")!.commits === 3;
      }, "all three displays show the new commit");
      s.mode.calls = [];
      await review.snapshot("shop", "a", { freshBase: true });
      expect(s.mode.calls).toContainEqual(["rev-parse", "HEAD"]);
    } finally {
      await review.dispose();
      await s.chat.dispose();
    }
  }, 60_000);

  it("invalidates both files and refs, including changes made from the project", async () => {
    const s = scene([{ session: "a" }]);
    const { folder, branch } = s.tasks[0]!;
    const file = join(folder, "a.txt"), extra = join(folder, "extra");
    const pointer = join(folder, ".git");
    const args = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-ahead-behind"];
    let hit = false;
    const read = s.chat.pollGit.runner(s.repo, runGit, () => { hit = true; });
    const check = async (name: string, change: () => void) => {
      await until(async () => {
        hit = false;
        await read(args, folder);
        return hit;
      }, "warm before " + name);
      change();
      await until(async () => {
        hit = false;
        const answer = await read(args, folder);
        if (hit) return false;
        expect(answer, name).toEqual(await runGit(args, folder));
        return true;
      }, name);
    };
    try {
      await check("edit", () => writeFileSync(file, "new text"));
      await check("index only", () => git(["add", "a.txt"], folder));
      await check("commit", () => git(["commit", "-qm", "edit"], folder));
      await check("new", () => writeFileSync(extra, "extra"));
      await check("exclude", () => writeFileSync(join(s.repo, ".git", "info", "exclude"), "extra\n"));
      await check("delete", () => rmSync(file));
      await check("reset", () => git(["reset", "--hard", "HEAD^"], folder));
      await check("move tip", () => git(["update-ref", "refs/heads/" + branch, "main"], s.repo));
      await check("pack refs", () => git(["pack-refs", "--all"], s.repo));
      await check("configuration", () => git(["config", "status.showUntrackedFiles", "no"], s.repo));
      await check("rewrite link", () => writeFileSync(pointer, readFileSync(pointer), { flag: "r+" }));
      await check("fetch", () => s.originMoves("remote.txt", "new base"));
    } finally { await s.chat.dispose(); }
  }, 60_000);

  it("can close, land and remove a plan step with live watches", async () => {
    const s = scene([{ session: "close" }, { session: "land" }, { session: "step" }]);
    try {
      for (const task of s.tasks) {
        const head = git(["rev-parse", "HEAD"], task.folder);
        git(["branch", "saved-" + task.session, head], s.repo);
        let hit = false;
        const read = s.chat.pollGit.runner(s.repo, runGit, () => { hit = true; });
        await until(async () => {
          await read(["rev-parse", "HEAD"], task.folder);
          return hit;
        }, "watch before " + task.session);
        if (task.session === "step") await removePlanStepWorktree(s.repo, task.folder, task.branch);
        else await s.chat.closeSession(s.project, task.session, task.session === "land" ? { landing: true, mergedHeadSha: head } : {});
        expect(existsSync(task.folder)).toBe(false);
      }
    } finally { await s.chat.dispose(); }
  }, 60_000);
});
