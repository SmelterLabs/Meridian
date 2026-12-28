import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectChat, readBranchStatus } from "./project-chat.js";
import { TaskReviewRunner } from "./project-chat/review.js";
import { ReviewSettingsStore } from "./review-settings.js";
import { removePlanStepWorktree, runGit, type GitRunner } from "./sessions/worktree.js";

/** The Details panel's status read answers from a few git processes and never waits for GitHub. These hold
 *  it to the answer the longer read gives for the same repository, in every state a copy can be in, and to
 *  showing every local change on the very next read. Every repository, branch and pull request is invented. */

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "pipe" }).toString().trim();
}
const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFileSync(join(cwd, file), text);
  git(["add", "-A"], cwd);
  git(["commit", "-q", "-m", message], cwd);
};
const until = async (holds: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (await holds()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`never happened: ${what}`);
};

interface TaskSeed { session: string; pr?: boolean; noBase?: boolean }

/** A project with an `origin`, and tasks written straight into the saved task list, each with its own copy
 *  holding two commits. Git is real and counted; GitHub is a stand-in the test steers. */
function scene(seeds: TaskSeed[]) {
  const root = mkdtempSync(join(tmpdir(), "meridian-status-read-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const other = join(root, "other");
  const taskHome = join(root, "tasks");
  for (const dir of [dataDir, repo, join(taskHome, "shop")]) mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  commit(repo, "readme.txt", "base\n", "initial");
  git(["init", "-q", "--bare", "-b", "main", origin], root);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "-q", "origin", "main"], repo);
  git(["fetch", "-q", "origin"], repo);
  const base = git(["rev-parse", "HEAD"], repo);

  const rows: Record<string, unknown> = {};
  const tasks = seeds.map((seed, index) => {
    const branch = `task/${seed.session}`;
    const folder = join(taskHome, "shop", seed.session);
    git(["worktree", "add", "-q", "-b", branch, folder, base], repo);
    commit(folder, `${seed.session}.txt`, "one\n", `${seed.session}: first`);
    commit(folder, `${seed.session}.txt`, "two\n", `${seed.session}: second`);
    const number = 40 + index;
    const url = `https://example.test/o/r/pull/${number}`;
    rows[`shop\u0000${seed.session}`] = {
      provider: "claude", model: "claude:model-a", sessionId: `cli-${seed.session}`, messageCount: 2, project: "shop", session: seed.session,
      kind: "task", title: `Task ${seed.session}`, createdAt: "2026-01-20T00:00:00.000Z", updatedAt: "2026-01-20T00:00:00.000Z",
      root: repo, folder, branch, baseBranch: "main", commits: 2, lastTurn: { outcome: "finished", at: "2026-01-20T00:00:00.000Z" },
      ...(seed.noBase ? {} : { base }),
      ...(seed.pr ? { pr: { number, url, state: "open", base: "main", headSha: git(["rev-parse", "HEAD"], folder) } } : {}),
    };
    return { ...seed, branch, folder, number, url };
  });
  writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify(rows));

  /** `longWay`: the one `status` the short read starts with is refused, so the read falls back to asking git
   *  one question at a time, exactly as it did before the short read existed. */
  const mode = {
    longWay: false, calls: [] as string[][], fail: null as ((args: string[]) => boolean) | null,
    afterIds: null as (() => void) | null,
  };
  const countedGit: GitRunner = async (args, cwd, timeoutMs) => {
    mode.calls.push(args);
    if (mode.longWay && args[0] === "status" && args.includes("--branch")) return { code: 1, stdout: "", stderr: "refused by the test" };
    if (mode.fail?.(args)) return { code: 1, stdout: "", stderr: "git did not answer in time." };
    const result = await runGit(args, cwd, timeoutMs);
    if (args[0] === "rev-parse" && args[1] === "HEAD^{commit}") mode.afterIds?.();
    return result;
  };

  const github = {
    state: "OPEN" as "OPEN" | "MERGED" | "CLOSED", mergeable: "MERGEABLE", down: false,
    views: 0, lists: 0, listed: [] as Array<Record<string, unknown>>,
    checks: [] as Array<{ __typename: string; name: string; status: string; conclusion: string }>,
    /** While set, no call is answered until it is released. */
    gate: null as Promise<void> | null,
  };
  const gh: GitRunner = async (args) => {
    const statusCheckRollup = args.at(-1)?.includes("statusCheckRollup") ? github.checks : undefined;
    if (args[1] === "view") github.views++;
    if (args[1] === "list") github.lists++;
    await github.gate;
    if (github.down) return { code: 1, stdout: "", stderr: "gh did not answer in time." };
    if (args[0] === "pr" && args[1] === "list") {
      const branch = args[args.indexOf("--head") + 1];
      return { code: 0, stderr: "", stdout: JSON.stringify(github.listed.filter((pr) => pr.headRefName === branch)) };
    }
    const task = tasks.find((item) => item.url === args[2]);
    if (args[0] !== "pr" || args[1] !== "view" || !task) return { code: 1, stdout: "", stderr: "no pull requests found" };
    return {
      code: 0, stderr: "",
      stdout: JSON.stringify({
        number: task.number, url: task.url, state: github.state, baseRefName: "main", mergeable: github.mergeable, statusCheckRollup,
        headRefOid: git(["rev-parse", `refs/heads/${task.branch}`], repo),
        mergedAt: github.state === "MERGED" ? "2026-01-21T00:00:00Z" : null, mergeCommit: null,
      }),
    };
  };
  const chat = new ProjectChat(dataDir, {
    taskHome, git: countedGit, gh, closeRetryDelayMs: 0, idlePruneDelayMs: 3_600_000,
    findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
  });
  const project = { key: "shop", folder: repo };
  /** `origin`'s main moves on by a commit made somewhere else; `fetch` says whether this computer hears of it. */
  const originMoves = (file: string, text: string, fetch = true) => {
    try { git(["rev-parse", "HEAD"], other); } catch { git(["clone", "-q", origin, other], root); }
    git(["pull", "-q", "origin", "main"], other);
    commit(other, file, text, `main: ${file}`);
    git(["push", "-q", "origin", "main"], other);
    if (fetch) git(["fetch", "-q", "origin"], repo);
  };
  return { root, repo, dataDir, chat, project, tasks, mode, github, originMoves };
}

describe("readBranchStatus", () => {
  it("names the branch and keeps the lines a plain status would print", () => {
    expect(readBranchStatus("## task/a...origin/task/a [ahead 2, behind 1]\n M a.txt\n?? b.txt\n")).toEqual({ on: "task/a", raw: " M a.txt\n?? b.txt\n" });
    expect(readBranchStatus("## main\n")).toEqual({ on: "main", raw: "" });
    expect(readBranchStatus("## main...origin/main [gone]\r\nUU a.txt\r\n")).toEqual({ on: "main", raw: "UU a.txt\r\n" });
    expect(readBranchStatus("## HEAD (no branch)\n")).toEqual({ on: null, raw: "" });
    expect(readBranchStatus("## main")).toEqual({ on: "main", raw: "" });
  });

  it("answers nothing for a first line it cannot read with certainty", () => {
    expect(readBranchStatus("")).toBeNull();
    expect(readBranchStatus(" M a.txt\n")).toBeNull();
    expect(readBranchStatus("## No commits yet on main\n")).toBeNull();
    expect(readBranchStatus("## Initial commit on main\n")).toBeNull();
    // A HEAD that names something outside the branches is printed in full, and is no task branch.
    expect(readBranchStatus("## refs/remotes/origin/main\n")).toBeNull();
  });
});

describe("the status read: same answer as the longer read", () => {
  it("matches it in every state a copy can be in, first time and from what it kept", async () => {
    const s = scene([{ session: "a", pr: true }, { session: "b" }, { session: "c", noBase: true }]);
    const [a, b] = s.tasks as [typeof s.tasks[number], typeof s.tasks[number]];
    try {
      const fellBack: string[] = [];
      const same = async (state: string, expectFallback = false) => {
        for (const task of s.tasks) {
          s.mode.longWay = true;
          const long = await s.chat.projectStatus(s.project, task.session);
          s.mode.longWay = false;
          s.mode.calls = [];
          const short = await s.chat.projectStatus(s.project, task.session);
          // The longer read is the only one that asks where HEAD points by this question.
          if (s.mode.calls.some((args) => args.includes("--symbolic-full-name"))) fellBack.push(`${state} (${task.session})`);
          const kept = await s.chat.projectStatus(s.project, task.session);
          expect(short, `${state}, task ${task.session}`).toEqual(long);
          expect(kept, `${state}, task ${task.session}, second read`).toEqual(long);
        }
        if (!expectFallback) expect(fellBack, state).toEqual([]);
        fellBack.length = 0;
      };

      await same("clean, two commits ahead");
      const first = (await s.chat.projectStatus(s.project, "a")).task!;
      expect(first.commits.map((item) => item.subject)).toEqual(["a: second", "a: first"]);
      expect(first.changedFiles).toEqual([{ status: "A", path: "a.txt" }]);
      expect(first).toMatchObject({ behindCount: 0, uncommitted: [], pr: { state: "open", number: 40 } });

      writeFileSync(join(a.folder, "a.txt"), "edited and not committed\n");
      writeFileSync(join(b.folder, "b.txt"), "edited and not committed\n");
      await same("an edit that is not committed");

      writeFileSync(join(a.folder, "new file é.txt"), "untracked, with a space and an accent in its name\n");
      mkdirSync(join(b.folder, "notes"));
      writeFileSync(join(b.folder, "notes", "todo.txt"), "untracked folder\n");
      await same("untracked files");

      git(["add", "-A"], a.folder);
      await same("staged and not committed");
      git(["commit", "-q", "-m", "a: third"], a.folder);
      git(["mv", "b.txt", "renamed.txt"], b.folder);
      git(["commit", "-q", "-am", "b: renamed"], b.folder);
      await same("a new commit, and a rename");
      expect((await s.chat.projectStatus(s.project, "a")).task!.commits[0]!.subject).toBe("a: third");

      s.originMoves("elsewhere.txt", "one\n");
      await same("behind: the base moved on and was fetched");
      expect((await s.chat.projectStatus(s.project, "a")).task!.behindCount).toBe(1);

      s.originMoves("elsewhere.txt", "two\n", false);
      await same("the base moved on at origin and nobody fetched");
      git(["fetch", "-q", "origin"], s.repo);
      await same("origin moved again: diverged by two");
      expect((await s.chat.projectStatus(s.project, "b")).task!.behindCount).toBe(2);

      git(["checkout", "-q", "--detach"], a.folder);
      git(["checkout", "-q", "-b", "side"], b.folder);
      await same("a detached copy, and a copy on another branch");
      expect((await s.chat.projectStatus(s.project, "a")).task!.offBranch).toEqual({ on: null });
      expect((await s.chat.projectStatus(s.project, "b")).task!.offBranch).toEqual({ on: "side" });
      commit(a.folder, "stray.txt", "on no branch\n", "a: made while detached");
      commit(b.folder, "side.txt", "on the side branch\n", "b: made on the side branch");
      await same("commits made away from the task branch");
      git(["checkout", "-q", a.branch], a.folder);
      git(["checkout", "-q", b.branch], b.folder);
      await same("back on the task branch");
      expect((await s.chat.projectStatus(s.project, "a")).task!.offBranch).toBeUndefined();

      // GitHub says the pull request conflicts, and it does: the base and the task both changed one file.
      s.originMoves("a.txt", "the base's own a.txt\n");
      s.github.mergeable = "CONFLICTING";
      await same("a pull request that conflicts with its base");
      expect((await s.chat.projectStatus(s.project, "a")).task).toMatchObject({ pr: { conflicted: true }, conflictingFiles: ["a.txt"] });

      try { git(["merge", "--no-edit", "refs/remotes/origin/main"], a.folder); } catch { /* It conflicts: that is the state. */ }
      await same("in the middle of a merge, with a file unmerged");
      expect((await s.chat.projectStatus(s.project, "a")).task!.conflictingFiles).toEqual(["a.txt"]);
      writeFileSync(join(a.folder, "a.txt"), "both sides kept\n");
      git(["add", "-A"], a.folder);
      await same("the merge resolved and not yet committed");
      git(["commit", "-q", "--no-edit"], a.folder);
      s.github.mergeable = "MERGEABLE";
      await same("the merge committed");
      expect((await s.chat.projectStatus(s.project, "a")).task).toMatchObject({ behindCount: 0, pr: { conflicted: false } });

      // A repository inside the copy: git is kept out of it, so it shows as one untracked folder.
      const nested = join(b.folder, "vendor", "lib");
      mkdirSync(nested, { recursive: true });
      git(["init", "-q", "-b", "main"], nested);
      commit(nested, "lib.txt", "nested\n", "nested: initial");
      await same("a repository nested in the copy");
      expect((await s.chat.projectStatus(s.project, "b")).task!.uncommitted).toContain("?? vendor/");

      // The project's own folder: unsaved work there, and a tag with its branch's name.
      writeFileSync(join(s.repo, "loose.txt"), "in the project folder\n");
      git(["tag", "main"], s.repo);
      await same("the project folder with unsaved work and a tag named like its branch");
      git(["tag", "-d", "main"], s.repo);
      git(["checkout", "-q", "--detach"], s.repo);
      await same("the project folder detached");
      git(["checkout", "-q", "main"], s.repo);

      git(["update-ref", "-d", "refs/remotes/origin/main"], s.repo);
      await same("no base known from origin");
      expect((await s.chat.projectStatus(s.project, "a")).task!.behindCount).toBeUndefined();
      git(["fetch", "-q", "origin"], s.repo);
      await same("the base known again");

      // A task branch that is gone leaves the short read nothing to read: the longer one answers.
      git(["checkout", "-q", "--detach"], b.folder);
      git(["branch", "-D", b.branch], s.repo);
      await same("the task's branch deleted", true);
    } finally {
      await s.chat.dispose();
    }
  }, 600_000);

  it("falls back to the longer read when git says something the short read does not take on trust", async () => {
    const s = scene([{ session: "a" }]);
    try {
      const long = await (async () => { s.mode.longWay = true; try { return await s.chat.projectStatus(s.project, "a"); } finally { s.mode.longWay = false; } })();
      // The first of the short read's two questions fails once, as on a computer too busy to answer in time.
      let failed = 0;
      s.mode.fail = (args) => args[0] === "rev-parse" && args.length === 4 && failed++ === 0;
      s.mode.calls = [];
      expect(await s.chat.projectStatus(s.project, "a")).toEqual(long);
      expect(failed).toBeGreaterThan(0);
      expect(s.mode.calls.some((args) => args.includes("--symbolic-full-name"))).toBe(true);
      // And a question about the commits that fails is asked again on the next read, not kept as an answer.
      let logFailed = 0;
      s.mode.fail = (args) => args[0] === "log" && logFailed++ === 0;
      commit(s.tasks[0]!.folder, "more.txt", "more\n", "a: third");
      expect((await s.chat.projectStatus(s.project, "a")).task!.commits).toEqual([]);
      expect((await s.chat.projectStatus(s.project, "a")).task!.commits.map((item) => item.subject)).toEqual(["a: third", "a: second", "a: first"]);
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);
});

describe("the status read: nothing stale for what is on this computer", () => {
  it("keeps answers for the captured commits when both branches move during a read and then move back", async () => {
    const s = scene([{ session: "a", pr: true }]);
    const a = s.tasks[0]!;
    const read = async () => (await s.chat.projectStatus(s.project, "a")).task!;
    try {
      const tip = git(["rev-parse", "HEAD"], a.folder);
      const base = git(["rev-parse", "refs/remotes/origin/main"], a.folder);
      s.mode.afterIds = () => {
        s.mode.afterIds = null;
        commit(a.folder, "later.txt", "later\n", "a: later");
        s.originMoves("other.txt", "other\n");
      };
      const first = await read();
      expect(s.mode.afterIds).toBeNull();
      const counted = s.mode.calls.filter(([cmd]) => cmd === "rev-list").map((args) => args.at(-1));

      git(["reset", "-q", "--hard", tip], a.folder);
      git(["update-ref", "refs/remotes/origin/main", base], s.repo);
      s.mode.calls = [];
      const kept = await read();
      expect(s.mode.calls.some(([cmd]) => cmd === "log" || cmd === "diff" || cmd === "rev-list")).toBe(false);
      for (const task of [first, kept]) {
        expect(task.headSha).toBe(tip);
        expect(task.commits.map((item) => item.subject)).toEqual(["a: second", "a: first"]);
        expect(task.changedFiles).toEqual([{ status: "A", path: "a.txt" }]);
        expect(task.behindCount).toBe(0);
      }
      expect(counted).toEqual(expect.arrayContaining([`${base}..${tip}`, `${tip}..${base}`]));
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);

  it("shows a new commit, an edit, a branch change and a fetch on the very next read, from four git processes", async () => {
    const s = scene([{ session: "a", pr: true }]);
    const [a] = s.tasks as [typeof s.tasks[number]];
    const read = async () => {
      s.mode.calls = [];
      return (await s.chat.projectStatus(s.project, "a", { github: "background" })).task!;
    };
    try {
      await read();
      // Nothing moved: the project's branch and status, and the copy's status and three commit ids.
      expect((await read()).commits).toHaveLength(2);
      expect(s.mode.calls.map((args) => args[0])).toEqual(["symbolic-ref", "status", "status", "rev-parse"]);

      writeFileSync(join(a.folder, "a.txt"), "an edit\n");
      expect((await read()).uncommitted).toEqual([" M a.txt"]);
      expect(s.mode.calls).toHaveLength(4);

      git(["commit", "-q", "-am", "a: third"], a.folder);
      const afterCommit = await read();
      expect(afterCommit.commits.map((item) => item.subject)).toEqual(["a: third", "a: second", "a: first"]);
      expect(afterCommit.uncommitted).toEqual([]);
      expect(afterCommit.headSha).toBe(git(["rev-parse", "HEAD"], a.folder));
      expect((await s.chat.listSessions("shop")).find((row) => row.id === "a")!.commits).toBe(3);

      git(["checkout", "-q", "-b", "elsewhere"], a.folder);
      expect((await read()).offBranch).toEqual({ on: "elsewhere" });
      git(["checkout", "-q", a.branch], a.folder);
      expect((await read()).offBranch).toBeUndefined();

      s.originMoves("elsewhere.txt", "one\n");
      expect((await read()).behindCount).toBe(1);

      // A commit made by hand and taken back: the earlier commit's answers are not shown for the new one.
      git(["reset", "-q", "--hard", "HEAD~1"], a.folder);
      expect((await read()).commits.map((item) => item.subject)).toEqual(["a: second", "a: first"]);
    } finally {
      await s.chat.dispose();
    }
  }, 180_000);
});

describe("the status read: what is kept is taken again within a minute", () => {
  it("shows a change to git's own settings once the kept answers are a minute old", async () => {
    const s = scene([{ session: "a" }]);
    const [a] = s.tasks as [typeof s.tasks[number]];
    // A slow git process must not carry the 59-second check past the minute boundary.
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const read = async () => {
      s.mode.calls = [];
      return (await s.chat.projectStatus(s.project, "a", { github: "background" })).task!;
    };
    try {
      git(["mv", "a.txt", "moved.txt"], a.folder);
      git(["commit", "-q", "-m", "a: moved"], a.folder);
      await until(async () => !(await read()).githubPending, "the lookup for an outside pull request is over");
      const before = await read();
      expect(before.commits[0]!.sha).toHaveLength(7);
      expect(before.changedFiles).toEqual([{ status: "A", path: "moved.txt" }]);

      // A setting that changes how git prints the same commits: the length of a short commit id.
      git(["config", "core.abbrev", "12"], s.repo);
      commit(a.folder, "zz.txt", "last\n", "a: another file");
      const fresh = await read();
      expect(fresh.commits[0]!.sha).toHaveLength(12);

      git(["config", "core.abbrev", "9"], s.repo);
      const askedForCommits = () => s.mode.calls.some((args) => args[0] === "log");
      // Kept: the commits have not moved, so the earlier form is still shown and git is not asked for them...
      expect((await read()).commits[0]!.sha).toHaveLength(12);
      expect(askedForCommits()).toBe(false);
      clock.mockReturnValue(start + 59_000);
      expect((await read()).commits[0]!.sha).toHaveLength(12);
      expect(askedForCommits()).toBe(false);
      // ...and a minute after it was worked out, git is asked again and the setting shows.
      clock.mockReturnValue(start + 61_000);
      expect((await read()).commits[0]!.sha).toHaveLength(9);
      expect(askedForCommits()).toBe(true);
      expect((await read()).commits[0]!.sha).toHaveLength(9);
      expect(askedForCommits()).toBe(false);
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);
});

describe("the status read and GitHub", () => {
  it("shows failed checks from the background read and ignores an older reply after an acting read", async () => {
    const s = scene([{ session: "a", pr: true }]);
    const panel = async () => (await s.chat.projectStatus(s.project, "a", { github: "background" })).task!;
    const check = { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "FAILURE" };
    let release!: () => void;
    try {
      s.github.checks = [check];
      await panel();
      await until(async () => !(await panel()).githubPending, "the background check finished");
      expect((await panel()).pr?.checks).toMatchObject({ state: "failed", failed: ["build"] });
      expect(s.github.views).toBe(1);

      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
      s.github.checks = [{ ...check, conclusion: "SUCCESS" }];
      s.github.gate = new Promise<void>((done) => { release = done; });
      expect((await panel()).githubPending).toBe(true);
      s.github.gate = null;
      s.github.checks = [check];
      const fresh = await s.chat.projectStatus(s.project, "a");
      expect(fresh.task?.pr?.checks?.state).toBe("failed");
      expect(s.github.views).toBe(3);
      release();
      await new Promise<void>((done) => setImmediate(done));
      const tasks = await s.chat.listSessions("shop");
      expect(tasks.find((task) => task.id === "a")?.pr?.checks?.state).toBe("failed");
    } finally {
      release?.();
      await s.chat.dispose();
    }
  }, 120_000);

  it("does not wait for a GitHub that does not answer, asks it once, and shows its answer on a later read", async () => {
    const s = scene([{ session: "a", pr: true }]);
    let skew = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const panel = async () => (await s.chat.projectStatus(s.project, "a", { github: "background" })).task!;
    try {
      let release!: () => void;
      s.github.gate = new Promise<void>((done) => { release = done; });
      s.github.mergeable = "CONFLICTING";
      // Three windows polling at once, and again: every read answers from the task's row; GitHub is asked once.
      const reads = await Promise.all([panel(), panel(), panel()]);
      for (const task of reads) expect(task.pr).toMatchObject({ state: "open", number: 40 });
      // Each says GitHub is still being asked, which is what makes the panel read again a second later.
      for (const task of reads) expect(task.githubPending).toBe(true);
      expect((await panel()).pr!.conflicted).toBeFalsy();
      expect(s.github.views).toBe(1);

      // GitHub answers at last: the next read has it, with no new question.
      release();
      s.github.gate = null;
      await until(async () => Boolean((await panel()).pr!.conflicted), "the conflict GitHub reported is shown");
      expect(s.github.views).toBe(1);
      // Answered: nothing is pending.
      expect((await panel()).githubPending).toBeUndefined();

      // Asked again only once a few seconds have gone by.
      s.github.mergeable = "MERGEABLE";
      await panel();
      expect(s.github.views).toBe(1);
      skew += 6_000;
      await panel();
      await until(async () => !(await panel()).pr!.conflicted, "the conflict is shown as gone");
      expect(s.github.views).toBe(2);

      // GitHub down: the panel keeps answering with what the row holds.
      s.github.down = true;
      skew += 6_000;
      expect((await panel()).pr).toMatchObject({ state: "open", conflicted: false });
      await until(() => s.github.views === 3, "GitHub was asked");
      expect((await panel()).pr).toMatchObject({ state: "open" });
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);

  it("shows a pull request merged outside one read later in the panel, and in the same read to a caller that waits", async () => {
    const s = scene([{ session: "a", pr: true }]);
    try {
      expect((await s.chat.projectStatus(s.project, "a", { github: "background" })).task!.pr!.state).toBe("open");
      await until(() => s.github.views === 1, "GitHub was asked");
      s.github.state = "MERGED";

      // Automation and every other caller wait for GitHub in the read, as they always did.
      expect((await s.chat.projectStatus(s.project, "a")).task!.pr).toMatchObject({ state: "merged", number: 40 });

      // The panel shows what the last answer said; a fresh scene proves the one-read lag on its own.
      const t = scene([{ session: "a", pr: true }]);
      try {
        t.github.state = "MERGED";
        expect((await t.chat.projectStatus(t.project, "a", { github: "background" })).task!.pr!.state).toBe("open");
        await until(async () => (await t.chat.projectStatus(t.project, "a", { github: "background" })).task!.pr!.state === "merged", "the merge is shown");
        // The read reports it; it starts no cleanup, exactly as before.
        expect((await t.chat.listSessions("shop")).find((row) => row.id === "a")!.pr!.state).toBe("open");
        // Reopened on GitHub: shown as open again once GitHub says so.
        t.github.state = "OPEN";
        const later = Date.now() + 6_000;
        vi.spyOn(Date, "now").mockImplementation(() => later);
        await t.chat.projectStatus(t.project, "a", { github: "background" });
        await until(async () => (await t.chat.projectStatus(t.project, "a", { github: "background" })).task!.pr!.state === "open", "the pull request is shown as open again");
      } finally {
        vi.restoreAllMocks();
        await t.chat.dispose();
      }
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);

  it.each(["no commits", "no origin"])("does not request quick polls with %s, then checks as soon as eligible", async (reason) => {
    const s = scene([{ session: "a" }]);
    const a = s.tasks[0]!;
    const read = async () => (await s.chat.projectStatus(s.project, "a", { github: "background" })).task!;
    const origin = git(["remote", "get-url", "origin"], s.repo);
    try {
      if (reason === "no commits") git(["reset", "-q", "--hard", "main"], a.folder);
      else git(["remote", "remove", "origin"], s.repo);
      for (const longWay of [false, false, true]) {
        s.mode.longWay = longWay;
        expect((await read()).githubPending).toBeUndefined();
      }
      expect(s.github.lists).toBe(0);
      s.mode.longWay = false;
      if (reason === "no commits") commit(a.folder, "first.txt", "one\n", "first");
      else git(["remote", "add", "origin", origin], s.repo);
      expect((await read()).githubPending).toBe(true);
      await until(async () => !(await read()).githubPending, "the outside lookup finished");
      expect(s.github.lists).toBe(1);
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);

  it("does not hold the panel while a pull request opened outside is looked for, and shows it once found", async () => {
    const s = scene([{ session: "a" }]);
    const [a] = s.tasks as [typeof s.tasks[number]];
    try {
      s.github.listed = [{
        number: 77, url: "https://example.test/o/r/pull/77", state: "OPEN", baseRefName: "main", headRefName: a.branch,
        headRefOid: git(["rev-parse", "HEAD"], a.folder), isCrossRepository: false, mergedAt: null, mergeCommit: null,
      }];
      let release!: () => void;
      s.github.gate = new Promise<void>((done) => { release = done; });
      // The panel's read returns with no pull request while GitHub is still being asked...
      expect((await s.chat.projectStatus(s.project, "a", { github: "background" })).task!.pr).toBeNull();
      expect((await s.chat.projectStatus(s.project, "a", { github: "background" })).task).toMatchObject({ pr: null, githubPending: true });
      await until(() => s.github.lists === 1, "GitHub was asked for the branch's pull requests");
      // ...and has it once GitHub answered, having asked once.
      release();
      s.github.gate = null;
      await until(async () => (await s.chat.projectStatus(s.project, "a", { github: "background" })).task!.pr?.number === 77, "the pull request is the task's");
      expect(s.github.lists).toBe(1);
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);
});

describe("a review's read of the copy", () => {
  function runner(s: ReturnType<typeof scene>, gitRunner: GitRunner) {
    return new TaskReviewRunner(s.dataDir, new ReviewSettingsStore(s.dataDir), {
      getTask: (project: string, session: string) => s.chat.getTaskForReview(project, session),
      getAvailableModels: async () => [{ id: "claude:claude-opus-4-6", label: "Claude" }],
      resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
      spawnCli: () => { throw new Error("No reviewer may start."); },
      git: gitRunner,
    });
  }

  it.runIf(process.platform === "win32")("reuses only the three display reads and checks again for actions", async () => {
    const s = scene([{ session: "a", pr: true }]);
    const review = runner(s, async (args, cwd, timeout) => {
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

  it.runIf(process.platform === "win32")("invalidates both files and refs, including changes made from the project", async () => {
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

  it.runIf(process.platform === "win32")("can close, land and remove a plan step with live watches", async () => {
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

  it("is worked out once per pair of commits, again when either moves, and always matches a fresh read", async () => {
    const s = scene([{ session: "a", pr: true }]);
    const [a] = s.tasks as [typeof s.tasks[number]];
    const calls: string[][] = [];
    let fail: ((args: string[]) => boolean) | null = null;
    const counted: GitRunner = async (args, cwd, timeoutMs) => {
      calls.push(args);
      if (fail?.(args)) return { code: 1, stdout: "", stderr: "git did not answer in time." };
      return runGit(args, cwd, timeoutMs);
    };
    const kept = runner(s, counted);
    /** What a runner that has kept nothing answers: the read as it always was. */
    const fresh = async () => {
      const other = runner(s, runGit);
      try { return await other.snapshot("shop", "a"); } finally { await other.dispose(); }
    };
    const same = async (state: string) => expect(await kept.snapshot("shop", "a"), state).toEqual(await fresh());
    try {
      const first = await kept.snapshot("shop", "a");
      expect(first).toMatchObject({ headSha: git(["rev-parse", "HEAD"], a.folder), suggestedLane: expect.any(String) });
      expect(calls.length).toBeGreaterThan(4);
      // Nothing moved: one git process, to read HEAD.
      calls.length = 0;
      expect(await kept.snapshot("shop", "a")).toEqual(first);
      expect(calls).toEqual([["rev-parse", "HEAD"]]);
      await same("unchanged");

      // A review that is starting, and automation's read, ask for a fresh base: they take nothing kept.
      calls.length = 0;
      expect(await kept.snapshot("shop", "a", { freshBase: true })).toEqual(first);
      expect(calls.filter((args) => args[0] === "diff")).toHaveLength(2);
      // And what is kept is taken again once it is a minute old.
      const realNow = Date.now.bind(Date);
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61_000);
      calls.length = 0;
      expect(await kept.snapshot("shop", "a")).toMatchObject({ headSha: first.headSha, suggestedLane: first.suggestedLane });
      expect(calls.filter((args) => args[0] === "diff")).toHaveLength(2);
      clock.mockRestore();

      // Reads that arrive together share one working-out.
      const together = runner(s, counted);
      calls.length = 0;
      const three = await Promise.all([together.snapshot("shop", "a"), together.snapshot("shop", "a"), together.snapshot("shop", "a")]);
      expect(three[1]).toEqual(three[0]);
      expect(three[2]).toEqual(three[0]);
      expect(calls.filter((args) => args[0] === "diff")).toHaveLength(2);
      await together.dispose();

      // A new commit that touches the UI and a large file: counted and judged again at once.
      mkdirSync(join(a.folder, "apps", "ui", "src"), { recursive: true });
      commit(a.folder, join("apps", "ui", "src", "Panel.tsx"), `${"export const line = 1;\n".repeat(700)}`, "a: a screen");
      await same("a new commit");
      expect((await kept.snapshot("shop", "a")).uiFilesTouched).toBe(true);

      writeFileSync(join(a.folder, "a.txt"), "not committed\n");
      await same("an edit that is not committed");

      s.originMoves("elsewhere.txt", "one\n");
      await same("the base moved on");
      git(["merge", "-q", "--no-edit", "refs/remotes/origin/main"], a.folder);
      await same("the base merged into the task");
      git(["reset", "-q", "--hard", "HEAD~1"], a.folder);
      await same("the merge taken back");

      // An answer git did not give is not kept: the next read asks again and gets it.
      commit(a.folder, "more.txt", "more\n", "a: more");
      let failed = 0;
      fail = (args) => args[0] === "diff" && args.includes("--numstat") && failed++ === 0;
      await kept.snapshot("shop", "a");
      expect(failed).toBe(1);
      fail = null;
      calls.length = 0;
      await same("after a question git did not answer");
      expect(calls.some((args) => args[0] === "diff" && args.includes("--numstat"))).toBe(true);
    } finally {
      await kept.dispose();
      await s.chat.dispose();
    }
  }, 300_000);
});
