import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTermhostProxyPath } from "../routes-table.js";
import {
  branchBehindCount, checkSessionClose, clearRemnants, commandRunner, commitTaskWork, createFolderInUseChecker, deleteRemoteBranch, detectConflictingFiles,
  fastForwardFolder, findProcessesInFolder, forgetTask, formatProcessesInFolder, isDisposableCachePath, isMergeConflict, matchProcessesInFolder,
  openPullRequest, originRepo, parseUnmergedPaths, prepareRevertWorktree, pullRequestChecks, pullRequestState, baseBranchChecks, rerunFailedJobs, pullRequestRepo, pushTaskBranch, recordSeeded, relinkShared,
  removeSessionWorktree, runGit, runtimeFirstProcessSnapshot, syncBranchWithBase, taskStand, type GitRunner, type ProcessCheckResult,
} from "./worktree.js";

let root: string;
const git = (args: string[], cwd = root) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-session-worktree-"));
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(root, ".gitignore"), ".env\nconfig/local/\nnode_modules\ndist/\n");
  git(["add", ".gitignore"]);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it("exempts only seeded files that still have the hash they were copied with", async () => {
  writeFileSync(join(root, ".env"), "KEY=1\n");
  mkdirSync(join(root, "config", "local"), { recursive: true });
  writeFileSync(join(root, "config", "local", "a.json"), "{}");
  const seeded = recordSeeded(root, [".env", "config/local"]);
  expect(seeded.map(({ path }) => path).sort()).toEqual([".env", "config/local/a.json"]);
  expect(await checkSessionClose(root, seeded, [])).toEqual({ dirty: [], extraIgnored: [] });

  // The task edits the copied .env: that is its work now.
  writeFileSync(join(root, ".env"), "KEY=2\n");
  expect((await checkSessionClose(root, seeded, [])).extraIgnored.map(({ path }) => path)).toEqual([".env"]);
  writeFileSync(join(root, ".env"), "KEY=1\n");

  // A new file beside a seeded one, inside an ignored folder.
  writeFileSync(join(root, "config", "local", "mine.json"), "{}");
  expect((await checkSessionClose(root, seeded, [])).extraIgnored.map(({ path }) => path)).toEqual(["config"]);
  rmSync(join(root, "config", "local", "mine.json"));

  // Build output and untracked work.
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "out.js"), "x");
  writeFileSync(join(root, "notes.txt"), "work");
  const before = await checkSessionClose(root, seeded, []);
  expect(before.dirty).toEqual(["notes.txt"]);
  expect(before.extraIgnored.map(({ path }) => path)).toEqual(["dist"]);
  // The stamp covers what is inside: a file added to the folder changes it.
  writeFileSync(join(root, "dist", "more.js"), "y");
  const after = await checkSessionClose(root, seeded, []);
  expect(after.extraIgnored[0]!.stamp).not.toBe(before.extraIgnored[0]!.stamp);
});

it("treats a linked shared folder as safe only while it is still a link, and never deletes through it", async () => {
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "pkg.js"), "x");
  const task = join(root, ".meridian-sessions", "t1");
  git(["worktree", "add", "-q", "-b", "task/t1", task, "HEAD"]);
  const link = join(task, "node_modules");
  symlinkSync(join(root, "node_modules"), link, process.platform === "win32" ? "junction" : "dir");
  expect(await checkSessionClose(task, [], ["node_modules"])).toEqual({ dirty: [], extraIgnored: [] });

  // Untracked work makes git refuse the removal: the link is put back and the task is intact.
  writeFileSync(join(task, "notes.txt"), "work");
  const refused = await removeSessionWorktree(root, task, ["node_modules"]);
  expect(refused.removed).toBe(false);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(existsSync(join(task, "notes.txt"))).toBe(true);

  // Replaced by a real folder, it is the task's own content.
  unlinkSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "local.js"), "x");
  expect((await checkSessionClose(task, [], ["node_modules"])).extraIgnored.map(({ path }) => path)).toEqual(["node_modules"]);
  rmSync(link, { recursive: true });
  symlinkSync(join(root, "node_modules"), link, process.platform === "win32" ? "junction" : "dir");

  // An interrupted close leaves the link missing; settling puts it back, and leaves a present path alone.
  unlinkSync(link);
  relinkShared(root, task, ["node_modules"]);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(existsSync(join(link, "pkg.js"))).toBe(true);

  // A name git would quote arrives intact.
  writeFileSync(join(task, "résumé.txt"), "x");
  expect((await checkSessionClose(task, [], ["node_modules"])).dirty).toEqual(["notes.txt", "résumé.txt"]);
  rmSync(join(task, "résumé.txt"));

  rmSync(join(task, "notes.txt"));
  expect((await removeSessionWorktree(root, task, ["node_modules"])).removed).toBe(true);
  expect(existsSync(task)).toBe(false);
  // The project's own folder behind the link is untouched, and the branch is kept.
  expect(existsSync(join(root, "node_modules", "pkg.js"))).toBe(true);
  expect(git(["branch", "--list", "task/t1"])).toContain("task/t1");
});

it("unlinks unrecorded ignored cache links before automatic removal and never traverses their targets", async () => {
  const outside = join(root, "shared");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "shared data");
  writeFileSync(join(root, ".git", "info", "exclude"), "output/\n");
  const task = join(root, "copy");
  git(["worktree", "add", "-q", "-b", "task/cache-links", task, "HEAD"]);
  const type = process.platform === "win32" ? "junction" : "dir";
  const cache = join(task, "node_modules");
  const nested = join(task, "output", "app", "dist");
  const unknown = join(task, "output", "notes");
  mkdirSync(join(task, "output", "app"), { recursive: true });
  for (const link of [cache, nested, unknown]) symlinkSync(outside, link, type);
  const check = () => checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true });
  expect((await check()).extraIgnored.map((e) => e.path)).toEqual(["output/notes"]);
  expect((await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true })).removed).toBe(false);
  for (const link of [cache, nested, unknown]) expect(lstatSync(link).isSymbolicLink()).toBe(true);
  unlinkSync(unknown);
  expect((await checkSessionClose(task, [], [])).extraIgnored.map((e) => e.path)).toContain("node_modules");
  expect(await check()).toEqual({ dirty: [], extraIgnored: [] });
  const spy: GitRunner = async (args, cwd, timeout) => {
    if (args[0] === "worktree" && args[1] === "remove") {
      expect(existsSync(cache)).toBe(false);
      expect(existsSync(nested)).toBe(false);
    }
    return runGit(args, cwd, timeout);
  };
  expect(await removeSessionWorktree(root, task, [], spy, { removeCacheDirs: true })).toEqual({ removed: true });
  expect(existsSync(task)).toBe(false);
  expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("shared data");
});

it("moves an ignored link's stamp when the link is pointed somewhere else", async () => {
  const [one, two] = ["one", "two"].map((name) => {
    const dir = join(root, "dist", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pkg.js"), "x"); // git does not list an empty ignored folder
    return dir;
  });
  const link = join(root, "node_modules");
  const type = process.platform === "win32" ? "junction" : "dir";
  const stamp = async () => (await checkSessionClose(root, [], [])).extraIgnored.find(({ path }) => path === "node_modules")!.stamp;
  symlinkSync(one!, link, type);
  const shown = await stamp();
  expect(shown).toMatch(/^[0-9a-f]{64}$/);
  unlinkSync(link);
  symlinkSync(two!, link, type);
  expect(await stamp()).not.toBe(shown);
});

it("removes the whole folder when git leaves the parts that held links, without following a link", async () => {
  const outside = mkdtempSync(join(tmpdir(), "meridian-session-outside-"));
  try {
    writeFileSync(join(outside, "keep.txt"), "not the task's");
    const task = join(root, ".meridian-sessions", "t2");
    git(["worktree", "add", "-q", "-b", "task/t2", task, "HEAD"]);
    const type = process.platform === "win32" ? "junction" : "dir";
    // pnpm's layout: a real ignored folder whose entries are links, here one inward and one that leaves the task.
    mkdirSync(join(task, "node_modules", ".pnpm", "pkg"), { recursive: true });
    writeFileSync(join(task, "node_modules", ".pnpm", "pkg", "index.js"), "x");
    symlinkSync(join(task, "node_modules", ".pnpm", "pkg"), join(task, "node_modules", "pkg"), type);
    symlinkSync(outside, join(task, "node_modules", "elsewhere"), type);
    expect((await removeSessionWorktree(root, task, [])).removed).toBe(true);
    expect(existsSync(task)).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("does not call a task forgotten while git still lists its worktree", async () => {
  const place = { root, folder: join(root, "home", "project", "t3"), branch: "task/t3" };
  git(["worktree", "add", "-q", "-b", place.branch, place.folder, "HEAD"]);
  // A record git will not prune (locked), on no branch, so the branch can go while the record stays.
  git(["checkout", "-q", "--detach"], place.folder);
  git(["worktree", "lock", place.folder]);
  rmSync(place.folder, { recursive: true, force: true });
  expect(await forgetTask(place)).toBe(false);
  expect(git(["worktree", "list"])).toContain("t3");
  git(["worktree", "unlock", place.folder]);
  // An emptied folder of an earlier task that something held open when it was removed: nobody's, so it goes too.
  mkdirSync(join(root, "home", "project", "emptied-earlier"));
  // An empty folder that is some task's (one being made, for a moment) is not.
  const beingMade = join(root, "home", "project", "being-made");
  mkdirSync(beingMade);
  expect(await forgetTask(place, undefined, (folder) => folder === beingMade)).toBe(true);
  expect(git(["worktree", "list"])).not.toContain("t3");
  expect(existsSync(join(root, "home", "project", "emptied-earlier"))).toBe(false);
  expect(existsSync(beingMade)).toBe(true);
  rmdirSync(beingMade);
  expect(await forgetTask(place)).toBe(true);
  // The project's folder in the task home went with its last task.
  expect(existsSync(join(root, "home", "project"))).toBe(false);
});

it("forgets a closed task without dropping another worktree whose folder is missing just now", async () => {
  const place = { root, folder: join(root, "home", "project", "t4"), branch: "task/t4" };
  const bystander = join(root, "home", "project", "bystander");
  git(["worktree", "add", "-q", "-b", place.branch, place.folder, "HEAD"]);
  git(["worktree", "add", "-q", "-b", "task/bystander", bystander, "HEAD"]);
  // The bystander's folder is out of reach (its drive is away); the task is removed the ordinary way.
  rmSync(bystander, { recursive: true, force: true });
  expect((await removeSessionWorktree(root, place.folder, [])).removed).toBe(true);
  expect(await forgetTask(place)).toBe(true);
  expect(git(["worktree", "list"])).toContain("bystander");
  expect(git(["branch", "--list", "task/*"]).trim()).toBe("+ task/bystander");
});

it("says which commit hook refused, with what it wrote on both streams, and how many files are left loose", async () => {
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  const folder = join(root, "home", "project", "hooks");
  git(["worktree", "add", "-q", "-b", "task/hooks", folder, "HEAD"]);
  const hooks = join(root, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  const hook = (name: string, body: string) => writeFileSync(join(hooks, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  // pre-commit refuses: the verdict is on standard output, the detail on standard error. Both are kept.
  hook("pre-commit", "echo 'checking for private terms'\necho 'notes.txt: matches a private term' >&2\nexit 1");
  writeFileSync(join(folder, "notes.txt"), "x");
  writeFileSync(join(folder, "more.txt"), "y");
  const refused = await commitTaskWork(folder, await taskStand(folder), "never");
  expect(refused).toEqual({
    failed: "notes.txt: matches a private term",
    blocked: { step: "pre-commit", output: expect.stringContaining("checking for private terms"), files: 2 },
  });
  expect("blocked" in refused && refused.blocked?.output).toContain("notes.txt: matches a private term");
  expect(git(["status", "--porcelain"], folder)).not.toBe("");

  // commit-msg refuses after pre-commit let the commit by.
  hook("pre-commit", "exit 0");
  hook("commit-msg", "echo 'the message needs a ticket' >&2\nexit 1");
  expect(await commitTaskWork(folder, await taskStand(folder), "never")).toEqual({
    failed: "the message needs a ticket",
    blocked: { step: "commit-msg", output: "the message needs a ticket", files: 2 },
  });

  // With the hooks gone the same changes are committed.
  rmSync(join(hooks, "pre-commit"));
  rmSync(join(hooks, "commit-msg"));
  expect(await commitTaskWork(folder, await taskStand(folder), "now")).toEqual({ files: 2 });
});

it("counts the commits a turn made, not where a checkout left the copy, and commits only in the task's own worktree", async () => {
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  const folder = join(root, "home", "project", "t5");
  git(["worktree", "add", "-q", "-b", "task/t5", folder, "HEAD"]);

  // An edit on the task's branch: one commit, one file.
  let stand = await taskStand(folder);
  expect(stand.ref).toBe("refs/heads/task/t5");
  writeFileSync(join(folder, "a.txt"), "a");
  expect(await commitTaskWork(folder, stand, "one")).toEqual({ files: 1 });
  expect(git(["status", "--porcelain"], folder)).toBe("");

  // Checking out an older commit changes files and commits nothing.
  stand = await taskStand(folder);
  git(["checkout", "-q", "--detach", "HEAD~1"], folder);
  expect(await commitTaskWork(folder, stand, "none")).toEqual({ files: 0 });
  // Nor does going back, or moving to another branch that is ahead.
  stand = await taskStand(folder);
  expect(stand.ref).toBe("");
  git(["checkout", "-q", "task/t5"], folder);
  expect(await commitTaskWork(folder, stand, "none")).toEqual({ files: 0 });
  git(["checkout", "-q", "-b", "ahead"], folder);
  writeFileSync(join(folder, "b.txt"), "b");
  git(["add", "-A"], folder);
  // Dated ahead of the turn, so that only the branch it is on tells it from a commit made in the turn.
  execFileSync("git", ["commit", "-q", "-m", "made earlier, elsewhere"], { cwd: folder, stdio: "pipe", env: { ...process.env, GIT_COMMITTER_DATE: "2099-01-01T00:00:00Z" } });
  git(["checkout", "-q", "task/t5"], folder);
  stand = await taskStand(folder);
  git(["checkout", "-q", "ahead"], folder);
  expect(await commitTaskWork(folder, stand, "none")).toEqual({ files: 0 });
  // An edit made after such a move is still committed, where the copy now is, and counted on its own.
  stand = await taskStand(folder);
  git(["checkout", "-q", "task/t5"], folder);
  writeFileSync(join(folder, "c.txt"), "c");
  expect(await commitTaskWork(folder, stand, "after a move")).toEqual({ files: 1 });

  // The branch moved forward onto commits that were already there: nothing was committed in the turn.
  git(["checkout", "-q", "-b", "later"], folder);
  writeFileSync(join(folder, "made-long-ago.txt"), "x");
  git(["add", "-A"], folder);
  execFileSync("git", ["commit", "-q", "-m", "made long ago"], { cwd: folder, stdio: "pipe", env: { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" } });
  git(["checkout", "-q", "task/t5"], folder);
  stand = await taskStand(folder);
  git(["reset", "-q", "--hard", "later"], folder);
  expect(await commitTaskWork(folder, stand, "none")).toEqual({ files: 0 });
  // Nor is a copy that is on no branch, moved forward onto such a commit. A commit made there in the turn is counted.
  git(["checkout", "-q", "--detach", "HEAD~1"], folder);
  stand = await taskStand(folder);
  git(["checkout", "-q", "--detach", "later"], folder);
  expect(await commitTaskWork(folder, stand, "none")).toEqual({ files: 0 });
  stand = await taskStand(folder);
  writeFileSync(join(folder, "on-no-branch.txt"), "x");
  git(["add", "-A"], folder);
  git(["commit", "-q", "-m", "the CLI's own, on no branch"], folder);
  expect(await commitTaskWork(folder, stand, "none")).toEqual({ files: 1 });
  git(["checkout", "-q", "task/t5"], folder);

  // A new file a hook leaves behind is seen whatever the repository's own status settings hide.
  git(["config", "status.showUntrackedFiles", "no"]);
  const hooked: GitRunner = async (args, cwd, timeoutMs) => {
    const result = await runGit(args, cwd, timeoutMs);
    if (args[0] === "commit") writeFileSync(join(cwd, "left-by-a-hook.txt"), "x");
    return result;
  };
  stand = await taskStand(folder);
  writeFileSync(join(folder, "d.txt"), "d");
  expect(await commitTaskWork(folder, stand, "hooked", hooked)).toEqual({
    failed: expect.stringContaining("files are still changed after it"),
    blocked: { step: "left-changed", output: expect.stringContaining("files are still changed after it"), files: 1 },
  });
  git(["config", "--unset", "status.showUntrackedFiles"]);
  rmSync(join(folder, "left-by-a-hook.txt"));

  // A folder that is not the top of its own worktree: git would take the repository around it. Nothing is staged.
  const inside = join(root, "inside");
  mkdirSync(inside);
  writeFileSync(join(root, "the-owners-loose-file.txt"), "x");
  expect(await commitTaskWork(inside, await taskStand(inside), "never")).toEqual({ failed: expect.stringContaining("no longer the task's own copy") });
  expect(git(["status", "--porcelain"])).toContain("?? the-owners-loose-file.txt");
});

it("leaves a conflict as it is, and commits a submodule's new commit whatever the diff settings say", async () => {
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  const folder = join(root, "home", "project", "t6");
  git(["worktree", "add", "-q", "-b", "task/t6", folder, "HEAD"]);

  // A cherry-pick the CLI left in conflict: staging would record the marked file as the resolution.
  git(["checkout", "-q", "-b", "theirs"], folder);
  writeFileSync(join(folder, "same.txt"), "theirs\n");
  git(["add", "-A"], folder);
  git(["commit", "-q", "-m", "theirs"], folder);
  git(["checkout", "-q", "task/t6"], folder);
  writeFileSync(join(folder, "same.txt"), "ours\n");
  git(["add", "-A"], folder);
  git(["commit", "-q", "-m", "ours"], folder);
  let stand = await taskStand(folder);
  expect(() => git(["cherry-pick", "theirs"], folder)).toThrow();
  expect(git(["ls-files", "--unmerged"], folder)).not.toBe("");
  expect(await commitTaskWork(folder, stand, "never")).toEqual({ failed: expect.stringContaining("unresolved merge conflicts") });
  expect(git(["ls-files", "--unmerged"], folder)).not.toBe("");
  expect(git(["log", "-1", "--format=%s"], folder).trim()).toBe("ours");
  git(["cherry-pick", "--abort"], folder);

  // A submodule moved to a new commit, in a repository told to leave submodules out of every diff.
  const library = join(root, "library");
  mkdirSync(library);
  git(["init", "-q", "-b", "main"], library);
  writeFileSync(join(library, "lib.txt"), "1");
  git(["add", "-A"], library);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "library"], library);
  git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"], folder);
  stand = await taskStand(folder);
  expect(await commitTaskWork(folder, stand, "adds the library")).toEqual({ files: 2 });
  git(["config", "diff.ignoreSubmodules", "all"]);
  writeFileSync(join(folder, "lib", "lib.txt"), "2");
  git(["add", "-A"], join(folder, "lib"));
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "library moves on"], join(folder, "lib"));
  stand = await taskStand(folder);
  expect(await commitTaskWork(folder, stand, "takes the library's new commit")).toEqual({ files: 1 });
  expect(git(["log", "-1", "--format=%s"], folder).trim()).toBe("takes the library's new commit");
});

it("pushes a task's branch and opens its pull request with what the task's model wrote", async () => {
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  const origin = join(root, "origin.git");
  git(["init", "-q", "--bare", origin]);
  git(["remote", "add", "origin", origin]);
  const place = { root, folder: join(root, "home", "project", "t7"), branch: "task/t7" };
  git(["worktree", "add", "-q", "-b", place.branch, place.folder, "HEAD"]);
  writeFileSync(join(place.folder, "a.txt"), "a");
  expect(await commitTaskWork(place.folder, await taskStand(place.folder), "one")).toEqual({ files: 1 });
  const there = () => git(["ls-remote", "origin", `refs/heads/${place.branch}`]).split(/\s/)[0];
  const here = () => git(["rev-parse", "HEAD"], place.folder).trim();
  const asked: string[][] = [];
  let answers: Array<{ code: number; stdout: string; stderr: string }> = [];
  const gh: GitRunner = async (args) => { asked.push(args); return answers.shift() ?? { code: 1, stdout: "", stderr: "" }; };

  // The title is the first line, without a heading mark; the rest is the description.
  answers = [{ code: 0, stdout: "https://example.test/o/r/pull/7\n", stderr: "" }];
  expect(await openPullRequest(place, "# Add a file\n\nAdds a.txt.\nIt holds an a.\n", "T7", runGit, gh))
    .toEqual({ number: 7, url: "https://example.test/o/r/pull/7", state: "open" });
  expect(asked).toEqual([["pr", "create", "--head", "task/t7", "--title", "Add a file", "--body", "Adds a.txt.\nIt holds an a."]]);
  expect(there()).toBe(here());
  // A model that wrote nothing: the task's title stands in.
  asked.length = 0;
  answers = [{ code: 0, stdout: "https://example.test/o/r/pull/8\n", stderr: "" }];
  await openPullRequest(place, "  ", "T7", runGit, gh);
  expect(asked[0]!.slice(4)).toEqual(["--title", "T7", "--body", ""]);
  // GitHub refuses, and there is no open pull request for the branch: its reason is the answer.
  answers = [{ code: 1, stdout: "", stderr: "trying\nGraphQL: not allowed\n" }, { code: 1, stdout: "", stderr: "no pull requests found" }];
  expect(await openPullRequest(place, "Title", "T7", runGit, gh)).toEqual({ failed: "GraphQL: not allowed" });
  // GitHub refuses because one is open already: that one is the task's. A merged one is not.
  answers = [{ code: 1, stdout: "", stderr: "already exists" }, { code: 0, stdout: "OPEN 9 https://example.test/o/r/pull/9\n", stderr: "" }];
  expect(await openPullRequest(place, "Title", "T7", runGit, gh)).toEqual({ number: 9, url: "https://example.test/o/r/pull/9", state: "open" });
  expect(asked.at(-1)).toEqual(["pr", "view", "task/t7", "--json", "number,url,state", "--jq", '"\\(.state) \\(.number) \\(.url)"']);
  answers = [{ code: 1, stdout: "", stderr: "nope" }, { code: 0, stdout: "MERGED 9 https://example.test/o/r/pull/9\n", stderr: "" }];
  expect(await openPullRequest(place, "Title", "T7", runGit, gh)).toEqual({ failed: "nope" });

  // A push that is refused while the remote already has the commit (the project's own hook pushed it at the
  // same moment) is a push. One that leaves the remote behind is not, and nothing is asked of GitHub.
  // The reason is what the remote and the hook said, not git's last line, which is the same for every refusal.
  const said = "remote: error: checks did not pass\nTo origin\n ! [remote rejected] task/t7 -> task/t7 (pre-receive hook declined)\nerror: failed to push some refs to 'origin'\nhint: try again\n";
  const reason = "error: checks did not pass / [remote rejected] task/t7 -> task/t7 (pre-receive hook declined)";
  const refusing: GitRunner = async (args, cwd, timeoutMs) => args[0] === "push"
    ? { code: 1, stdout: "", stderr: said } : runGit(args, cwd, timeoutMs);
  expect(await pushTaskBranch(place, refusing)).toBeNull();
  writeFileSync(join(place.folder, "b.txt"), "b");
  expect(await commitTaskWork(place.folder, await taskStand(place.folder), "two")).toEqual({ files: 1 });
  expect(await pushTaskBranch(place, refusing)).toBe(reason);
  asked.length = 0;
  expect(await openPullRequest(place, "Title", "T7", refusing, gh)).toEqual({ failed: `its branch could not be pushed: ${reason}` });
  expect(asked).toEqual([]);
  expect(await pushTaskBranch(place)).toBeNull();
  expect(there()).toBe(here());

  // GitHub is asked about the repository origin names, not whichever one its command line would pick.
  expect(originRepo("https://github.com/o/r.git\n")).toBe("o/r");
  expect(originRepo("git@github.com:o/r.git")).toBe("o/r");
  expect(originRepo("ssh://git@github.com/o/r")).toBe("o/r");
  expect(originRepo("https://git.example.test/o/r")).toBe("git.example.test/o/r");
  expect(originRepo(origin)).toBeNull();
  // That is the one it pushes to, when the remote pushes somewhere other than it fetches from.
  const named: GitRunner = async (args, cwd, timeoutMs) => args[0] === "remote"
    ? { code: 0, stdout: args.includes("--push") ? "git@github.com:o/fork.git\n" : "git@github.com:o/upstream.git\n", stderr: "" } : runGit(args, cwd, timeoutMs);
  asked.length = 0;
  answers = [{ code: 1, stdout: "", stderr: "already exists" }, { code: 0, stdout: "OPEN 9 https://example.test/o/r/pull/9\n", stderr: "" }];
  await openPullRequest(place, "Title", "T7", named, gh);
  expect(asked[0]!.slice(0, 6)).toEqual(["pr", "create", "--repo", "o/fork", "--head", "task/t7"]);
  expect(asked[1]!.slice(0, 5)).toEqual(["pr", "view", "task/t7", "--repo", "o/fork"]);
  // And whether a refused push is there already is asked of the place pushed to.
  const fork = join(root, "fork.git");
  git(["init", "-q", "--bare", fork]);
  git(["config", "remote.origin.pushurl", fork]);
  writeFileSync(join(place.folder, "c.txt"), "c");
  expect(await commitTaskWork(place.folder, await taskStand(place.folder), "three")).toEqual({ files: 1 });
  expect(await pushTaskBranch(place)).toBeNull();
  expect(git(["ls-remote", fork, `refs/heads/${place.branch}`]).split(/\s/)[0]).toBe(here());
  expect(there()).not.toBe(here());
  expect(await pushTaskBranch(place, refusing)).toBeNull();
});

it("says why a command that never ran gave no answer", async () => {
  expect((await commandRunner("meridian-no-such-command")([], root)).stderr).toBe("meridian-no-such-command was not found on this computer.");
  const slow = await commandRunner(process.execPath)(["-e", "setTimeout(() => {}, 20000)"], root, 300);
  expect(slow.code).not.toBe(0);
  expect(slow.stderr).toContain("did not answer in time.");
});

it("updates a project's folder only by a fast-forward to the merge, on the merged branch, with nothing changed in it, and deletes a remote branch only where it was merged", async () => {
  const base = mkdtempSync(join(tmpdir(), "meridian-landing-"));
  try {
    const project = join(base, "project");
    const origin = join(base, "origin.git");
    const other = join(base, "other");
    mkdirSync(project);
    const at = (cwd: string) => (args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
    const here = at(project);
    here(["init", "-q", "-b", "main"]);
    here(["config", "user.name", "t"]);
    here(["config", "user.email", "t@t"]);
    writeFileSync(join(project, "a.txt"), "a");
    writeFileSync(join(project, ".gitignore"), ".env\n");
    here(["add", "-A"]);
    here(["commit", "-q", "-m", "first"]);
    at(base)(["init", "-q", "--bare", "-b", "main", origin]);
    here(["remote", "add", "origin", origin]);
    here(["push", "-q", "origin", "main"]);
    at(base)(["clone", "-q", origin, other]);
    const there = at(other);
    there(["config", "user.name", "o"]);
    there(["config", "user.email", "o@o"]);
    /** A merge on the remote's main that the project's folder does not have yet: the commit it made. */
    const land = (name: string) => {
      writeFileSync(join(other, name), name);
      there(["add", "-A"]);
      there(["commit", "-q", "-m", name]);
      there(["push", "-q", "origin", "HEAD:main"]);
      return there(["rev-parse", "HEAD"]).trim();
    };
    const head = () => here(["rev-parse", "HEAD"]).trim();

    const first = land("b.txt");
    const stood = head();
    // On another branch, or with a file of the person's in it, the folder is left as it is.
    here(["checkout", "-q", "-b", "side"]);
    expect(await fastForwardFolder(project, "main")).toEqual({ updated: false, said: "The project folder is on side, not main, so it was not updated." });
    here(["checkout", "-q", "main"]);
    writeFileSync(join(project, "stray.txt"), "x");
    expect(await fastForwardFolder(project, "main")).toEqual({ updated: false, said: "The project folder has uncommitted changes, so it was not updated." });
    expect(head()).toBe(stood);
    rmSync(join(project, "stray.txt"));
    // Clean and on the branch: it fast-forwards.
    expect(await fastForwardFolder(project, "main")).toEqual({ updated: true, said: "The project folder was updated." });
    expect(head()).toBe(first);
    // A folder with a commit of its own cannot be fast-forwarded, and is not merged for the person.
    writeFileSync(join(project, "mine.txt"), "mine");
    here(["add", "-A"]);
    here(["commit", "-q", "-m", "mine"]);
    const mine = head();
    land("c.txt");
    const refused = await fastForwardFolder(project, "main");
    expect(refused.updated).toBe(false);
    expect(refused.said).toMatch(/^The project folder could not be updated: /);
    expect(head()).toBe(mine);

    // Best-effort remote branch deletion removes both the remote branch and local tracking ref.
    const place = { root: project, folder: join(base, "home", "project", "t8"), branch: "task/t8" };
    here(["worktree", "add", "-q", "-b", place.branch, place.folder, "HEAD"]);
    writeFileSync(join(place.folder, "t8.txt"), "8");
    expect(await commitTaskWork(place.folder, await taskStand(place.folder), "t8")).toEqual({ files: 1 });
    expect(await pushTaskBranch(place)).toBeNull();
    const remote = () => here(["ls-remote", "origin", "refs/heads/task/t8"]).split(/\s/)[0] ?? "";
    expect(remote()).not.toBe("");
    expect(await deleteRemoteBranch(place)).toBeNull();
    expect(remote()).toBe("");
    expect(here(["branch", "-r", "--list", "origin/task/t8"]).trim()).toBe("");
    // Already-deleted remote branch is not an error.
    expect(await deleteRemoteBranch(place)).toBeNull();
    // A real refusal or timeout from `git push --delete` is returned rather than swallowed.
    expect(await deleteRemoteBranch(place, async (args) => args[0] === "push"
      ? { code: 1, stdout: "", stderr: "remote: permission denied\n ! [remote rejected] task/t8 (permission denied)\nerror: failed to push some refs to 'origin'\n" }
      : { code: 0, stdout: "https://example.test/o/r.git\n", stderr: "" })).toBe("permission denied / [remote rejected] task/t8 (permission denied)");

    // forgetTask prunes the worktree record and deletes the local branch.
    rmSync(place.folder, { recursive: true, force: true });
    expect(await forgetTask(place)).toBe(true);
    expect(here(["branch", "--list", "task/t8"]).trim()).toBe("");
    expect(here(["worktree", "list"])).not.toContain("t8");

    // pullRequestState parses JSON cleanly from gh pr view.
    const asked: string[][] = [];
    const url = "https://example.test/o/r/pull/7";
    let answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "MERGED", baseRefName: "main" }), stderr: "" };
    const gh: GitRunner = async (args) => { asked.push(args); return answer; };
    expect(await pullRequestState(project, url, gh)).toEqual({ number: 7, url, state: "merged", base: "main" });
    expect(asked[0]).toEqual(["pr", "view", url, "--json", "number,url,state,baseRefName,mergeable,headRefOid,mergedAt,mergeCommit"]);
    // GitHub's merge time and merge commit SHA ride along on a merged pull request, and only there.
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "MERGED", baseRefName: "main", mergedAt: "2026-12-01T10:00:00Z", mergeCommit: { oid: "abc1234" } }), stderr: "" };
    expect(await pullRequestState(project, url, gh)).toEqual({ number: 7, url, state: "merged", base: "main", mergedAt: "2026-12-01T10:00:00.000Z", mergeCommitSha: "abc1234" });
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "MERGED", baseRefName: "main", mergedAt: "not a time" }), stderr: "" };
    expect(await pullRequestState(project, url, gh)).toEqual({ number: 7, url, state: "merged", base: "main" });
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "OPEN", baseRefName: "main", mergedAt: null }), stderr: "" };
    expect(await pullRequestState(project, url, gh)).toEqual({ number: 7, url, state: "open", base: "main" });
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "OPEN", baseRefName: "main" }), stderr: "" };
    expect(await pullRequestState(project, url, gh)).toEqual({ number: 7, url, state: "open", base: "main" });
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "OPEN", baseRefName: "main", mergeable: "CONFLICTING" }), stderr: "" };
    expect(await pullRequestState(project, url, gh)).toEqual({ number: 7, url, state: "open", base: "main", mergeable: "CONFLICTING" });
    // Asked for, the checks of the head commit come with the same question, for an open pull request only.
    const checked = "4be1c07d9a3f5e2b6c8d0a1f2e3b4c5d6e7f8a90";
    const rollup = [{ __typename: "CheckRun", name: "semgrep", status: "COMPLETED", conclusion: "FAILURE" }, { __typename: "CheckRun", name: "tests", status: "COMPLETED", conclusion: "SUCCESS" }];
    asked.length = 0;
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "OPEN", baseRefName: "main", mergeable: "MERGEABLE", headRefOid: checked, statusCheckRollup: rollup }), stderr: "" };
    expect(await pullRequestState(project, url, gh, { checks: true }))
      .toEqual({ number: 7, url, state: "open", base: "main", headSha: checked, mergeable: "MERGEABLE", checks: { state: "failed", headSha: checked, total: 2, failed: ["semgrep"], succeeded: ["tests"], details: [{ name: "semgrep", conclusion: "failure", codeFailure: true }] } });
    expect(asked[0]).toEqual(["pr", "view", url, "--json", "number,url,state,baseRefName,mergeable,headRefOid,mergedAt,mergeCommit,statusCheckRollup"]);
    expect((await pullRequestState(project, url, gh))?.checks).toBeUndefined();
    // Checks GitHub did not list are unreadable, never passed.
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "OPEN", baseRefName: "main", headRefOid: checked }), stderr: "" };
    expect((await pullRequestState(project, url, gh, { checks: true }))?.checks).toEqual({ state: "unreadable" });
    answer = { code: 0, stdout: JSON.stringify({ number: 7, url, state: "MERGED", baseRefName: "main", headRefOid: checked, statusCheckRollup: rollup }), stderr: "" };
    expect((await pullRequestState(project, url, gh, { checks: true }))?.checks).toBeUndefined();
    expect(isMergeConflict("Pull request #7 is not mergeable: the merge commit cannot be cleanly created.")).toBe(true);
    // A branch rule and a required check are worded "not mergeable" too, and are not conflicts.
    expect(isMergeConflict("Pull request #7 is not mergeable: the base branch policy prohibits the merge.")).toBe(false);
    expect(isMergeConflict('GraphQL: Required status check "semgrep" is expected. (mergePullRequest)')).toBe(false);
    expect(isMergeConflict("GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)")).toBe(false);
    expect(isMergeConflict("GraphQL: Base branch was modified. Review and try the merge again.")).toBe(false);
    answer = { code: 0, stdout: "not json", stderr: "" };
    expect(await pullRequestState(project, url, gh)).toBeNull();
    answer = { code: 1, stdout: "", stderr: "not found" };
    expect(await pullRequestState(project, url, gh)).toBeNull();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 60_000);

it("exempts only disposable cache directories when allowDisposableCaches is set and cleans leftover caches on landing", async () => {
  writeFileSync(join(root, ".gitignore"), ".env\n.env.local\nconfig/local/\nnode_modules/\ndist/\n__pycache__/\n.vite/\n.turbo/\ntarget/\n");
  mkdirSync(join(root, "apps", "ui"), { recursive: true });
  mkdirSync(join(root, "apps", "runtime"), { recursive: true });
  mkdirSync(join(root, "scripts", "pm"), { recursive: true });
  writeFileSync(join(root, "apps", "ui", "index.ts"), "export {};\n");
  writeFileSync(join(root, "apps", "runtime", "main.rs"), "fn main() {}\n");
  writeFileSync(join(root, "scripts", "pm", "tool.py"), "x = 1\n");
  git(["add", "-A"]);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "layout"]);

  const task = join(root, ".meridian-sessions", "t-cache");
  git(["worktree", "add", "-q", "-b", "task/t-cache", task, "HEAD"]);

  // Populate disposable cache directories at root and nested paths.
  for (const dir of [
    "node_modules/pkg",
    "apps/ui/node_modules/dep",
    "dist",
    "apps/ui/dist",
    "scripts/pm/__pycache__",
    ".vite",
    ".turbo",
    "apps/runtime/target",
  ]) {
    mkdirSync(join(task, dir), { recursive: true });
    writeFileSync(join(task, dir, "artifact.bin"), "cache");
  }

  // Default (manual close): cache dirs are still reported as extraIgnored.
  const manual = await checkSessionClose(task, [], []);
  expect(manual.dirty).toEqual([]);
  expect(manual.extraIgnored.length).toBeGreaterThanOrEqual(8);

  // Landing mode: all disposable cache dirs are exempt.
  expect(await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true })).toEqual({ dirty: [], extraIgnored: [] });

  // Non-cache ignored files, untracked files, and tracked edits still block landing.
  writeFileSync(join(task, ".env.local"), "SECRET=1\n");
  expect((await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true })).extraIgnored.map(({ path }) => path)).toEqual([".env.local"]);
  rmSync(join(task, ".env.local"));

  writeFileSync(join(task, "scratch.txt"), "untracked");
  expect((await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true })).dirty).toEqual(["scratch.txt"]);
  rmSync(join(task, "scratch.txt"));

  writeFileSync(join(task, "apps", "ui", "index.ts"), "export const x = 1;\n");
  expect((await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true })).dirty).toEqual(["apps/ui/index.ts"]);
  git(["checkout", "--", "apps/ui/index.ts"], task);

  // If git worktree remove returns 0 but leaves disposable cache remnants behind, removeCacheDirs cleans them.
  const leavingCaches: GitRunner = async (args, cwd, timeoutMs) => {
    const result = await runGit(args, cwd, timeoutMs);
    if (args[0] === "worktree" && args[1] === "remove" && result.code === 0) {
      mkdirSync(join(task, "apps", "ui", "dist"), { recursive: true });
      writeFileSync(join(task, "apps", "ui", "dist", "bundle.js"), "leftover");
      mkdirSync(join(task, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(task, "node_modules", "pkg", "index.js"), "leftover");
    }
    return result;
  };
  expect((await removeSessionWorktree(root, task, [], leavingCaches, { removeCacheDirs: true })).removed).toBe(true);
  expect(existsSync(task)).toBe(false);
});

it("checks ignored leaves again at removal and keeps custom configuration, links and deliverables", async () => {
  writeFileSync(join(root, ".git", "info", "exclude"), ".impeccable/\noutput/\nout/\n.local/\n.venv/\n.e2e/\n*.log\n");
  const task = join(root, "copy");
  git(["worktree", "add", "-q", "-b", "task/leaf", task, "HEAD"]);
  const hook = '{"version":1,"sessions":{}}';
  for (const dir of [".impeccable", "output/app/.impeccable", ".local", "out", ".venv", "web/.e2e"]) {
    mkdirSync(join(task, dir), { recursive: true });
  }
  const config = ".impeccable/config.json";
  const cache = "output/app/.impeccable/hook.cache.json";
  writeFileSync(join(task, config), '{"hook":{"quiet":true}}');
  writeFileSync(join(task, cache), hook);
  const seeded = recordSeeded(task, [config]);
  const check = () => checkSessionClose(task, seeded, [], runGit, { allowDisposableCaches: true });
  expect(await check()).toEqual({ dirty: [], extraIgnored: [] });
  expect((await checkSessionClose(task, seeded, [])).extraIgnored.map((e) => e.path)).toContain("output");

  // Files arriving after the initial check must block git itself, even with ignored parents.
  writeFileSync(join(task, config), '{"hook":{"quiet":false}}');
  writeFileSync(join(task, "output", "report.png"), "deliverable");
  let result = await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true, seeded });
  expect(result.removed).toBe(false);
  expect(result.reason).toContain(config);
  expect(result.reason).toContain("output/report.png");
  expect(readFileSync(join(task, cache), "utf8")).toBe(hook);
  expect(readFileSync(join(task, config), "utf8")).toContain("false");
  for (const rel of ["out/result.txt", ".local/state.db", ".venv/notes", "web/.e2e/login.json", "output/gate.log"]) {
    writeFileSync(join(task, rel), "important");
  }
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "hook.cache.json"), hook);
  const link = join(task, "output", ".impeccable");
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  result = await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true, seeded });
  expect(result.removed).toBe(false);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(outside, "hook.cache.json"), "utf8")).toBe(hook);
  for (const rel of ["out/result.txt", ".local/state.db", ".venv/notes", "web/.e2e/login.json", "output/gate.log", "output/report.png"]) {
    expect(existsSync(join(task, rel))).toBe(true);
    unlinkSync(join(task, rel));
  }
  expect((await check()).extraIgnored.map((e) => e.path)).toContain("output/.impeccable");
  unlinkSync(link);
  writeFileSync(join(task, config), '{"hook":{"quiet":true}}');
  for (const invalid of ["not json", '{"version":1,"sessions":{},"notes":"keep"}', '{"version":2,"sessions":{}}']) {
    writeFileSync(join(task, cache), invalid);
    expect((await check()).extraIgnored.map((e) => e.path)).toEqual([cache]);
  }
  writeFileSync(join(task, cache), hook);
  mkdirSync(join(task, "node_modules"));
  writeFileSync(join(task, "node_modules", "work.txt"), "keep");
  expect((await checkSessionClose(task, seeded, ["node_modules"], runGit, { allowDisposableCaches: true }))
    .extraIgnored.map((e) => e.path)).toEqual(["node_modules"]);
});

it("recognizes only stock pytest and Ruff cache files inside collapsed ignored folders", async () => {
  writeFileSync(join(root, ".git", "info", "exclude"), "output/\n");
  const task = join(root, "copy");
  git(["worktree", "add", "-q", "-b", "task/python", task, "HEAD"]);
  const python = join(task, "output", ".pytest_cache");
  const lint = join(task, "output", ".ruff_cache");
  mkdirSync(join(python, "v", "cache"), { recursive: true });
  mkdirSync(join(lint, "0.16.0"), { recursive: true });
  writeFileSync(join(python, ".gitignore"), "# Created by pytest automatically.\r\n*\r\n");
  writeFileSync(join(python, "v", "cache", "nodeids"), '["test_sample.py::test_sample"]');
  writeFileSync(join(lint, ".gitignore"), "# Automatically created by ruff.\n*\n");
  writeFileSync(join(lint, "0.16.0", "123456789"), task + "\0\0\0\0binary");
  writeFileSync(join(python, "README.md"), "keep my notes");
  const check = () => checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true });
  expect((await check()).extraIgnored.map((e) => e.path)).toEqual(["output/.pytest_cache/README.md"]);
  unlinkSync(join(python, "README.md"));
  expect(await check()).toEqual({ dirty: [], extraIgnored: [] });
  expect((await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true })).removed).toBe(true);
  expect(existsSync(task)).toBe(false);
});

it("detects behind count and exact conflicting files read-only via merge-tree and active porcelain status", async () => {
  expect(parseUnmergedPaths([
    " M clean-mod.ts",
    "?? untracked.txt",
    "UU src/a.ts",
    "AA src/b.ts",
    "DU src/c.ts",
    "UD src/d.ts",
    'UU "src/with space.ts"',
  ].join("\n"))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/with space.ts"]);

  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  writeFileSync(join(root, "a.txt"), "base-a\n");
  writeFileSync(join(root, "b.txt"), "base-b\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base files"]);

  const origin = join(root, "origin-conflicts.git");
  git(["init", "-q", "--bare", "-b", "main", origin]);
  git(["remote", "add", "origin", origin]);
  git(["push", "-q", "origin", "main"]);

  const task = join(root, ".meridian-sessions", "t-conflict");
  git(["worktree", "add", "-q", "-b", "task/t-conflict", task, "HEAD"]);
  writeFileSync(join(task, "a.txt"), "task-a\n");
  writeFileSync(join(task, "b.txt"), "task-b\n");
  git(["add", "-A"], task);
  git(["commit", "-q", "-m", "task edits"], task);

  // Advance main by two commits touching both files and push to origin/main.
  writeFileSync(join(root, "a.txt"), "main-a\n");
  git(["add", "a.txt"]);
  git(["commit", "-q", "-m", "main edits a"]);
  writeFileSync(join(root, "b.txt"), "main-b\n");
  git(["add", "b.txt"]);
  git(["commit", "-q", "-m", "main edits b"]);
  git(["push", "-q", "origin", "main"]);
  git(["fetch", "-q", "origin"], task);

  expect(await branchBehindCount(task, "main")).toBe(2);
  expect((await detectConflictingFiles(task, "main")).sort()).toEqual(["a.txt", "b.txt"]);
  // Read-only: the task worktree must remain completely clean.
  expect(git(["status", "--porcelain"], task)).toBe("");

  // During an active merge conflict, porcelain unmerged paths take precedence and track live resolution.
  expect(() => git(["merge", "origin/main"], task)).toThrow();
  const activePorcelain = git(["status", "--porcelain"], task);
  expect((await detectConflictingFiles(task, "main", runGit, activePorcelain)).sort()).toEqual(["a.txt", "b.txt"]);

  writeFileSync(join(task, "a.txt"), "resolved-a\n");
  git(["add", "a.txt"], task);
  const oneLeft = git(["status", "--porcelain"], task);
  expect(parseUnmergedPaths(oneLeft)).toEqual(["b.txt"]);
  git(["merge", "--abort"], task);
});

it("syncBranchWithBase handles up-to-date, dirty, clean origin/main merge, and real conflicts", async () => {
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@t"]);
  writeFileSync(join(root, "shared.txt"), "base-line\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base"]);

  const origin = join(root, "origin-sync.git");
  git(["init", "-q", "--bare", "-b", "main", origin]);
  git(["remote", "add", "origin", origin]);
  git(["push", "-q", "origin", "main"]);

  const task = join(root, ".meridian-sessions", "t-sync");
  git(["worktree", "add", "-q", "-b", "task/t-sync", task, "HEAD"]);
  writeFileSync(join(task, "feature.txt"), "feature-work\n");
  git(["add", "-A"], task);
  git(["commit", "-q", "-m", "feature commit"], task);

  // 1. Already up to date with origin/main.
  expect(await syncBranchWithBase(task, "main")).toEqual({ synced: false, upToDate: true });

  // 2. Dirty worktree refuses without mutating anything.
  writeFileSync(join(task, "dirty.txt"), "uncommitted\n");
  expect(await syncBranchWithBase(task, "main")).toEqual({ synced: false, dirty: true });
  rmSync(join(task, "dirty.txt"));

  // 3. Non-conflicting commit lands on origin/main -> clean merge advances HEAD without firing post-merge hook.
  const hooksDir = join(root, ".test-hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hookMarker = join(root, "post-merge-fired.txt");
  writeFileSync(
    join(hooksDir, "post-merge"),
    `#!/bin/sh\necho fired > "${hookMarker.replace(/\\/g, "/")}"\n`,
    { mode: 0o755 },
  );
  git(["config", "core.hooksPath", hooksDir]);

  writeFileSync(join(root, "other.txt"), "from-main\n");
  git(["add", "other.txt"]);
  git(["commit", "-q", "-m", "main adds other.txt"]);
  git(["push", "-q", "origin", "main"]);

  const headBefore = git(["rev-parse", "HEAD"], task).trim();
  const cleanResult = await syncBranchWithBase(task, "main");
  const headAfter = git(["rev-parse", "HEAD"], task).trim();
  expect(cleanResult).toEqual({ synced: true, conflicted: false, headSha: headAfter });
  expect(headAfter).not.toBe(headBefore);
  expect(existsSync(join(task, "other.txt"))).toBe(true);
  expect(existsSync(join(task, "feature.txt"))).toBe(true);
  expect(existsSync(hookMarker)).toBe(false);
  expect(git(["status", "--porcelain"], task)).toBe("");
  git(["config", "--unset", "core.hooksPath"]);

  // Calling again is now up to date.
  expect(await syncBranchWithBase(task, "main")).toEqual({ synced: false, upToDate: true });

  // 4. Real merge conflict -> aborts cleanly and reports conflicted: true.
  writeFileSync(join(task, "shared.txt"), "task-side\n");
  git(["add", "shared.txt"], task);
  git(["commit", "-q", "-m", "task edits shared.txt"], task);

  writeFileSync(join(root, "shared.txt"), "main-side\n");
  git(["add", "shared.txt"]);
  git(["commit", "-q", "-m", "main edits shared.txt"]);
  git(["push", "-q", "origin", "main"]);

  const headBeforeConflict = git(["rev-parse", "HEAD"], task).trim();
  const conflictResult = await syncBranchWithBase(task, "main", runGit, "task/t-sync");
  expect(conflictResult).toEqual({ synced: false, conflicted: true });
  // Worktree must be left completely clean (merge aborted) and at the pre-merge HEAD.
  expect(git(["status", "--porcelain"], task)).toBe("");
  expect(git(["rev-parse", "HEAD"], task).trim()).toBe(headBeforeConflict);

  // 5. Wrong branch / detached HEAD refuses to merge when expectedBranch is provided.
  git(["checkout", "-q", "--detach", "HEAD"], task);
  expect(await syncBranchWithBase(task, "main", runGit, "task/t-sync")).toEqual({ synced: false, wrongBranch: true });
  git(["checkout", "-q", "-b", "other-local"], task);
  expect(await syncBranchWithBase(task, "main", runGit, "task/t-sync")).toEqual({ synced: false, wrongBranch: true });
  git(["checkout", "-q", "task/t-sync"], task);

  // 6. Non-conflict merge failure (e.g. refusing hook, no unmerged paths) reports error, not conflicted.
  const hookFailGit: GitRunner = async (args) => {
    if (args[0] === "symbolic-ref") return { code: 0, stdout: "refs/heads/task/t-sync\n", stderr: "" };
    if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "merge-base") return { code: 1, stdout: "", stderr: "" };
    if (args.includes("merge") && args.includes("--no-edit")) return { code: 1, stdout: "", stderr: "merge refused" };
    if (args[0] === "diff" && args.includes("--diff-filter=U")) return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "merge" && args[1] === "--abort") return { code: 0, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  expect(await syncBranchWithBase(task, "main", hookFailGit, "task/t-sync")).toEqual({
    synced: false,
    conflicted: false,
    error: "merge refused",
  });
});

it("takes the base branch, never a tag that has its name, to fast-forward, compare, sync and revert", async () => {
  const origin = join(root, "origin-tags.git");
  const project = join(root, "project");
  const other = join(root, "other");
  git(["init", "-q", "--bare", "-b", "main", origin]);
  for (const folder of [project, other]) {
    git(["init", "-q", "-b", "main", folder]);
    git(["remote", "add", "origin", origin], folder);
    git(["config", "user.name", "t"], folder);
    git(["config", "user.email", "t@t"], folder);
    git(["config", "core.autocrlf", "false"], folder);
  }
  const commit = (folder: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
    git(["add", "-A"], folder);
    git(["commit", "-q", "-m", Object.keys(files).join(" ")], folder);
    return git(["rev-parse", "HEAD"], folder).trim();
  };
  commit(project, { "shared.txt": "base\n" });
  git(["push", "-q", "origin", "HEAD:refs/heads/main"], project);
  const task = join(root, "home", "t-tag");
  git(["worktree", "add", "-q", "-b", "task/t-tag", task, "HEAD"], project);
  commit(task, { "feature.txt": "task\n" });

  // One commit lands on the branch. Two more, on a branch nobody merged, carry both tags.
  git(["fetch", "-q", "origin"], other);
  git(["checkout", "-q", "-B", "main", "refs/remotes/origin/main"], other);
  const landed = commit(other, { "landed.txt": "landed\n" });
  git(["push", "-q", "origin", "refs/heads/main:refs/heads/main"], other);
  git(["checkout", "-q", "-b", "side"], other);
  commit(other, { "unreviewed.txt": "unreviewed\n" });
  const tagged = commit(other, { "feature.txt": "unreviewed\n" });
  git(["tag", "main"], other);
  git(["tag", "origin/main"], other);
  git(["push", "-q", "origin", "refs/heads/side", "refs/tags/main", "refs/tags/origin/main"], other);

  // The project's folder is pulled to the branch.
  expect(await fastForwardFolder(project, "main")).toEqual({ updated: true, said: "The project folder was updated." });
  expect(git(["rev-parse", "HEAD"], project).trim()).toBe(landed);

  // A plain fetch brings the unmerged branch in, and with it a local tag named like the remote-tracking branch.
  git(["fetch", "-q", "origin"], project);
  expect(git(["rev-parse", "refs/tags/origin/main"], project).trim()).toBe(tagged);
  expect(await branchBehindCount(task, "main")).toBe(1);
  expect(await detectConflictingFiles(task, "main")).toEqual([]);

  expect(await syncBranchWithBase(task, "main", runGit, "task/t-tag")).toMatchObject({ synced: true, conflicted: false });
  expect(git(["rev-parse", "HEAD^2"], task).trim()).toBe(landed);
  expect(existsSync(join(task, "unreviewed.txt"))).toBe(false);
  expect(await branchBehindCount(task, "main")).toBe(0);

  const revert = { root: project, folder: join(root, "home", "r-tag"), branch: "revert/r-tag" };
  expect(await prepareRevertWorktree(revert, "main", landed)).toEqual({ ok: true, baseSha: landed });
  expect(git(["rev-parse", "HEAD~1"], revert.folder).trim()).toBe(landed);
  expect(existsSync(join(revert.folder, "landed.txt"))).toBe(false);
  expect(existsSync(join(revert.folder, "unreviewed.txt"))).toBe(false);
});

it("recognizes expanded disposable build/test caches and pre-clears them before git worktree remove", async () => {
  expect(isDisposableCachePath("src-tauri/target", true)).toBe(true);
  expect(isDisposableCachePath("src-tauri/target/debug/app.exe", false)).toBe(true);
  expect(isDisposableCachePath("src-tauri/gen", true)).toBe(true);
  expect(isDisposableCachePath("playwright-report", true)).toBe(true);
  expect(isDisposableCachePath("test-results", true)).toBe(true);
  expect(isDisposableCachePath(".review-ui", true)).toBe(true);
  expect(isDisposableCachePath(".review-ui/07-quick-task.png", false)).toBe(true);
  expect(isDisposableCachePath("coverage", true)).toBe(true);
  expect(isDisposableCachePath(".next", true)).toBe(true);
  expect(isDisposableCachePath(".cache", true)).toBe(true);
  expect(isDisposableCachePath("build", true)).toBe(false);
  expect(isDisposableCachePath("out", true)).toBe(false);
  expect(isDisposableCachePath("apps/bridge/tsconfig.tsbuildinfo", false)).toBe(true);
  expect(isDisposableCachePath(".env", false)).toBe(false);
  expect(isDisposableCachePath("notes.txt", false)).toBe(false);

  writeFileSync(
    join(root, ".gitignore"),
    ".env\nnode_modules/\ndist/\nsrc-tauri/target/\nsrc-tauri/gen/\nplaywright-report/\n*.tsbuildinfo\n",
  );
  git(["add", ".gitignore"]);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "expand gitignore"]);

  const outside = mkdtempSync(join(tmpdir(), "meridian-cache-outside-"));
  try {
    writeFileSync(join(outside, "precious.txt"), "keep");
    const task = join(root, ".meridian-sessions", "t-caches");
    git(["worktree", "add", "-q", "-b", "task/t-caches", task, "HEAD"]);

    mkdirSync(join(task, "src-tauri", "target", "debug"), { recursive: true });
    writeFileSync(join(task, "src-tauri", "target", "debug", "app.exe"), "bin");
    mkdirSync(join(task, "src-tauri", "gen"), { recursive: true });
    writeFileSync(join(task, "src-tauri", "gen", "schema.json"), "{}");
    mkdirSync(join(task, "playwright-report"), { recursive: true });
    writeFileSync(join(task, "playwright-report", "index.html"), "<html>");
    writeFileSync(join(task, "tsconfig.tsbuildinfo"), "{}");
    // A junction inside node_modules pointing outside must be unlinked without deleting the target.
    mkdirSync(join(task, "node_modules"), { recursive: true });
    symlinkSync(outside, join(task, "node_modules", "ext"), process.platform === "win32" ? "junction" : "dir");

    // checkSessionClose with allowDisposableCaches treats all of these as disposable.
    expect(await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true })).toEqual({
      dirty: [],
      extraIgnored: [],
    });

    // Spy on git to verify disposable caches are ALREADY gone before `git worktree remove` runs.
    let targetExistedAtWorktreeRemove = true;
    let tsbuildinfoExistedAtWorktreeRemove = true;
    const spyGit: GitRunner = async (args, cwd, timeoutMs) => {
      if (args[0] === "worktree" && args[1] === "remove") {
        targetExistedAtWorktreeRemove = existsSync(join(task, "src-tauri", "target"));
        tsbuildinfoExistedAtWorktreeRemove = existsSync(join(task, "tsconfig.tsbuildinfo"));
      }
      return runGit(args, cwd, timeoutMs);
    };

    const res = await removeSessionWorktree(root, task, [], spyGit, { removeCacheDirs: true });
    expect(res.removed).toBe(true);
    expect(targetExistedAtWorktreeRemove).toBe(false);
    expect(tsbuildinfoExistedAtWorktreeRemove).toBe(false);
    expect(existsSync(task)).toBe(false);
    expect(existsSync(join(outside, "precious.txt"))).toBe(true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("matches running processes targeting a copy folder with path-boundary accuracy", () => {
  const folder = "C:\\tasks\\sample-app\\fix-1";
  const procs = [
    { pid: 100, name: "sample-app.exe", executablePath: "C:\\tasks\\sample-app\\fix-1\\src-tauri\\target\\debug\\sample-app.exe" },
    { pid: 101, name: "node.exe", commandLine: "node C:/tasks/sample-app/fix-1/node_modules/.bin/vite" },
    { pid: 102, name: "cargo.exe", commandLine: "cargo build --manifest-path \"C:\\tasks\\sample-app\\fix-1\\Cargo.toml\"" },
    { pid: 103, name: "app.exe", executablePath: "\\\\?\\C:\\tasks\\sample-app\\fix-1\\app.exe" },
    { pid: 104, name: "browser.exe", commandLine: "browser file:///C:/tasks/sample-app/fix-1/index.html" },
    { pid: 105, name: "git.exe", commandLine: "git -CC:\\tasks\\sample-app\\fix-1 status" },
    { pid: 106, name: "cmd.exe", commandLine: "cmd /c cd C:\\tasks\\sample-app\\fix-1&echo hi" },
    { pid: 107, name: "node.exe", commandLine: 'node -e "{\\"cwd\\":\\"C:\\\\tasks\\\\sample-app\\\\fix-1\\"}"' },
    // Sibling folder whose name shares a prefix must NOT match.
    { pid: 200, name: "sample-app.exe", executablePath: "C:\\tasks\\sample-app\\fix-10\\src-tauri\\target\\debug\\sample-app.exe" },
    // Meridian's own PID must be excluded.
    { pid: process.pid, name: "node.exe", commandLine: "node C:\\tasks\\sample-app\\fix-1\\test.js" },
    // PowerShell query process itself must be excluded.
    { pid: 300, name: "powershell.exe", commandLine: "powershell Get-CimInstance Win32_Process | ConvertTo-Json C:\\tasks\\sample-app\\fix-1" },
  ];
  const matched = matchProcessesInFolder(folder, procs, { caseInsensitive: true });
  expect(matched.map((p) => p.pid)).toEqual([100, 101, 102, 103, 104, 105, 106, 107]);
  expect(formatProcessesInFolder(matched)).toContain("sample-app.exe (PID 100)");
  expect(formatProcessesInFolder(matched)).toContain("cargo.exe (PID 102)");
});

it("recognizes untracked generated tool files on landing while protecting config.json and naming the exact file", async () => {
  const task = join(root, ".meridian-sessions", "t-untracked-tool");
  git(["worktree", "add", "-q", "-b", "task/t-untracked-tool", task, "HEAD"]);
  const hook = JSON.stringify({ version: 1, sessions: { s1: { updatedAt: 1, files: {} } } });
  mkdirSync(join(task, ".impeccable"), { recursive: true });
  writeFileSync(join(task, ".impeccable", "hook.cache.json"), hook);

  // Manual close still treats untracked .impeccable as uncommitted changes.
  const manual = await checkSessionClose(task, [], []);
  expect(manual.dirty).toEqual([".impeccable"]);

  // Landing recognizes untracked generated tool files when nothing else is in the folder.
  expect(await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true })).toEqual({
    dirty: [],
    extraIgnored: [],
  });

  // Adding .impeccable/config.json blocks landing and names the exact file, not just the folder.
  const configPath = join(task, ".impeccable", "config.json");
  writeFileSync(configPath, '{"detector":{"ignoreRules":["keep"]}}');
  const blocked = await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true });
  expect(blocked.dirty).toEqual([".impeccable/config.json"]);
  const refused = await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true });
  expect(refused.removed).toBe(false);
  expect(refused.reason).toContain(".impeccable/config.json");
  expect(readFileSync(configPath, "utf8")).toContain("keep");
  expect(existsSync(join(task, ".impeccable", "hook.cache.json"))).toBe(true);

  // An untracked symlink inside .impeccable pointing outside must not be followed and must block landing.
  const outside = mkdtempSync(join(tmpdir(), "meridian-untracked-link-"));
  try {
    writeFileSync(join(outside, "hook.cache.json"), hook);
    const link = join(task, ".impeccable", "linked");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    rmSync(configPath);
    const linkBlocked = await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true });
    expect(linkBlocked.removed).toBe(false);
    expect(linkBlocked.reason).toContain(".impeccable/linked");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "hook.cache.json"), "utf8")).toBe(hook);
    unlinkSync(link);

    // Once only generated tool files remain, landing deletes the copy cleanly.
    expect(await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true })).toEqual({ removed: true });
    expect(existsSync(task)).toBe(false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("supports per-project merge-only cleanup paths (folders and files) without affecting manual close or linked targets", async () => {
  expect(isDisposableCachePath("out", true, ["out", ".venv", "debug.log"])).toBe(true);
  expect(isDisposableCachePath("apps/web/out/index.js", false, ["out"])).toBe(true);
  expect(isDisposableCachePath("debug.log", false, ["debug.log"])).toBe(true);
  expect(isDisposableCachePath("output/notes.txt", false, ["out"])).toBe(false);
  expect(isDisposableCachePath("out.txt", false, ["out"])).toBe(false);
  expect(isDisposableCachePath(".env", false, ["out", "debug.log"])).toBe(false);

  writeFileSync(join(root, ".gitignore"), "out\n.venv/\ndebug.log\nkeep-ignored/\n");
  git(["add", ".gitignore"]);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "ignore custom outputs"]);
  const task = join(root, ".meridian-sessions", "t-extra-paths");
  git(["worktree", "add", "-q", "-b", "task/t-extra-paths", task, "HEAD"]);

  const outside = mkdtempSync(join(tmpdir(), "meridian-extra-link-"));
  try {
    writeFileSync(join(outside, "precious.txt"), "untouched");
    symlinkSync(outside, join(task, "out"), process.platform === "win32" ? "junction" : "dir");
    mkdirSync(join(task, ".venv", "lib"), { recursive: true });
    writeFileSync(join(task, ".venv", "lib", "pkg.py"), "x");
    writeFileSync(join(task, "debug.log"), "line");
    // An untracked file with a listed name is NOT ignored and must still block landing.
    writeFileSync(join(task, "untracked-extra.txt"), "keep");

    const extra = ["out", ".venv", "debug.log", "untracked-extra.txt"];
    // Manual close behaves as before and lists ignored paths.
    const manual = await checkSessionClose(task, [], [], runGit, { extraCleanupPaths: extra });
    expect(manual.extraIgnored.map((e) => e.path).sort()).toEqual([".venv", "debug.log", "out"]);

    // Landing still blocks the untracked file even though its name is in extraCleanupPaths.
    expect((await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true, extraCleanupPaths: extra })).dirty).toEqual(["untracked-extra.txt"]);
    rmSync(join(task, "untracked-extra.txt"));

    // Unlisted ignored folder stays protected.
    mkdirSync(join(task, "keep-ignored"), { recursive: true });
    writeFileSync(join(task, "keep-ignored", "a.txt"), "keep");
    expect((await checkSessionClose(task, [], [], runGit, { allowDisposableCaches: true, extraCleanupPaths: extra })).extraIgnored.map((e) => e.path)).toEqual(["keep-ignored/a.txt"]);
    rmSync(join(task, "keep-ignored"), { recursive: true, force: true });

    // Landing removes the worktree and unlinks the `out` junction without touching its external target.
    expect(await removeSessionWorktree(root, task, [], runGit, { removeCacheDirs: true, extraCleanupPaths: extra })).toEqual({ removed: true });
    expect(existsSync(task)).toBe(false);
    expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("untouched");

    // clearRemnants also respects extraCleanupPaths while keeping unlisted files.
    mkdirSync(join(task, "out"), { recursive: true });
    writeFileSync(join(task, "out", "a.js"), "1");
    writeFileSync(join(task, "debug.log"), "2");
    writeFileSync(join(task, "retain.txt"), "3");
    const retained: string[] = [];
    expect(await clearRemnants(task, true, retained, ["out", "debug.log"])).toBe(false);
    expect(retained).toEqual(["retain.txt"]);
    expect(existsSync(join(task, "out"))).toBe(false);
    expect(existsSync(join(task, "debug.log"))).toBe(false);
    rmSync(join(task, "retain.txt"));
    expect(await clearRemnants(task, true, [], ["out", "debug.log"])).toBe(true);
    expect(existsSync(task)).toBe(false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("preserves the underlying git status error and handles Windows long paths via core.longpaths=true", async () => {
  const task = join(root, ".meridian-sessions", "t-longpath");
  writeFileSync(join(root, ".gitignore"), "node_modules/\nout/\n");
  git(["add", ".gitignore"]);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "ignore dirs"]);
  git(["worktree", "add", "-q", "-b", "task/t-longpath", task, "HEAD"]);

  // 1. Underlying git stderr detail is preserved in the thrown error.
  const failingGit: GitRunner = async () => ({
    code: 0,
    stdout: "",
    stderr: "warning: could not open directory 'node_modules/deep/path': Permission denied\n",
  });
  await expect(checkSessionClose(task, [], [], failingGit, { allowDisposableCaches: true })).rejects.toThrow(
    /Permission denied/,
  );

  // 2. git status is invoked with -c core.longpaths=true and handles >260-char paths both inside
  //    an ignored folder and behind a linked node_modules junction without touching the linked target.
  const seenArgs: string[][] = [];
  const spyGit: GitRunner = async (args, cwd, timeoutMs) => {
    seenArgs.push(args);
    return runGit(args, cwd, timeoutMs);
  };
  const winLong = (p: string) => (process.platform === "win32" ? "\\\\?\\" + resolve(p) : p);
  const outside = mkdtempSync(join(tmpdir(), "meridian-longpath-outside-"));
  try {
    const longRel = ["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(60)];
    const outsideLong = winLong(join(outside, ...longRel));
    mkdirSync(outsideLong, { recursive: true });
    writeFileSync(join(outsideLong, "keep.txt"), "outside-target");
    symlinkSync(outside, join(task, "node_modules"), process.platform === "win32" ? "junction" : "dir");

    const localLong = winLong(join(task, "out", ...longRel));
    mkdirSync(localLong, { recursive: true });
    writeFileSync(join(localLong, "artifact.bin"), "build-output");

    const check = await checkSessionClose(task, [], ["node_modules"], spyGit, {
      allowDisposableCaches: true,
      extraCleanupPaths: ["out"],
    });
    expect(check).toEqual({ dirty: [], extraIgnored: [] });
    expect(seenArgs.some((args) => args.includes("core.longpaths=true") && args.includes("status"))).toBe(true);

    expect(await removeSessionWorktree(root, task, ["node_modules"], runGit, {
      removeCacheDirs: true,
      extraCleanupPaths: ["out"],
    })).toEqual({ removed: true });
    expect(existsSync(task)).toBe(false);
    expect(readFileSync(join(outsideLong, "keep.txt"), "utf8")).toBe("outside-target");
  } finally {
    rmSync(winLong(outside), { recursive: true, force: true });
  }
});

it("reads a pull request's checks, and never reads something it does not know as passed", async () => {
  const url = "https://example.test/o/r/pull/7";
  const head = "4be1c07d9a3f5e2b6c8d0a1f2e3b4c5d6e7f8a90";
  const asked: string[][] = [];
  const read = (rollup: unknown, extra: Record<string, unknown> = {}) => pullRequestChecks("/work/project", url, async (args) => {
    asked.push(args);
    return { code: 0, stdout: JSON.stringify({ headRefOid: head, statusCheckRollup: rollup, ...extra }), stderr: "" };
  });
  const run = (name: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status, conclusion });
  const status = (context: string, state: string) => ({ __typename: "StatusContext", context, state });

  expect(await read([run("tests", "COMPLETED", "SUCCESS"), run("docs", "COMPLETED", "SKIPPED"), run("lint", "COMPLETED", "NEUTRAL"), status("deploy preview", "SUCCESS")]))
    .toEqual({ state: "passed", headSha: head, total: 4, failed: [], succeeded: ["tests", "deploy preview"] });
  expect(asked[0]).toEqual(["pr", "view", url, "--json", "headRefOid,statusCheckRollup"]);
  // No check has reported for this commit, or every check was skipped or neutral without any succeeding.
  expect(await read([])).toEqual({ state: "none", headSha: head, total: 0, failed: [], succeeded: [] });
  expect(await read([run("docs", "COMPLETED", "SKIPPED")])).toEqual({ state: "none", headSha: head, total: 1, failed: [], succeeded: [] });
  expect(await read([run("docs", "COMPLETED", "NEUTRAL")])).toEqual({ state: "none", headSha: head, total: 1, failed: [], succeeded: [] });
  expect(await read([run("docs", "COMPLETED", "SKIPPED"), run("lint", "COMPLETED", "NEUTRAL")]))
    .toEqual({ state: "none", headSha: head, total: 2, failed: [], succeeded: [] });
  // One still running makes the whole pending, whatever else failed.
  expect(await read([run("tests", "IN_PROGRESS", null), run("lint", "COMPLETED", "FAILURE")])).toMatchObject({ state: "pending" });
  expect(await read([run("tests", "QUEUED", null)])).toMatchObject({ state: "pending" });
  expect(await read([status("ci", "PENDING")])).toMatchObject({ state: "pending" });
  expect(await read([status("required", "EXPECTED")])).toMatchObject({ state: "pending" });
  // Failed, cancelled and timed out are all failures, and are named.
  expect(await read([run("tests", "COMPLETED", "FAILURE"), run("build", "COMPLETED", "CANCELLED"), run("e2e", "COMPLETED", "TIMED_OUT"), status("ci", "ERROR"), run("lint", "COMPLETED", "SUCCESS")]))
    .toEqual({
      state: "failed", headSha: head, total: 5, failed: ["tests", "build", "e2e", "ci"], succeeded: ["lint"],
      // Only a check that ran to its end and failed is a verdict on the code.
      details: [
        { name: "tests", conclusion: "failure", codeFailure: true },
        { name: "build", conclusion: "cancelled", codeFailure: false },
        { name: "e2e", conclusion: "timed_out", codeFailure: false },
        { name: "ci", conclusion: "error", codeFailure: false },
      ],
    });
  // Where a check ran and the workflow it belongs to are kept as GitHub gave them, for the hand-over to judge.
  expect(await read([{ ...run("semgrep", "COMPLETED", "FAILURE"), workflowName: " security ", detailsUrl: "https://example.test/o/r/actions/runs/9/job/3" }, { ...status("ci/outside", "FAILURE"), targetUrl: "https://ci.example/build/1" }]))
    .toMatchObject({ details: [
      { name: "semgrep", codeFailure: true, workflow: "security", link: "https://example.test/o/r/actions/runs/9/job/3" },
      { name: "ci/outside", conclusion: "failure", codeFailure: true, link: "https://ci.example/build/1" },
    ] });
  // Anything this does not know, and any answer that is not what was asked for, is unreadable.
  expect(await read([run("tests", "COMPLETED", "SOMETHING_NEW")])).toEqual({ state: "unreadable" });
  expect(await read([run("tests", "COMPLETED", null)])).toEqual({ state: "unreadable" });
  expect(await read([status("ci", "SOMETHING_NEW")])).toEqual({ state: "unreadable" });
  expect(await read([{ __typename: "Mystery", name: "x" }])).toEqual({ state: "unreadable" });
  expect(await read(null)).toEqual({ state: "unreadable" });
  expect(await read([], { headRefOid: "" })).toEqual({ state: "unreadable" });
  expect(await pullRequestChecks("/work/project", url, async () => ({ code: 1, stdout: "", stderr: "gh: not signed in" }))).toEqual({ state: "unreadable" });
  expect(await pullRequestChecks("/work/project", url, async () => ({ code: 0, stdout: "not json", stderr: "" }))).toEqual({ state: "unreadable" });
  expect(await pullRequestChecks("/work/project", url, async () => { throw new Error("spawn failed"); })).toEqual({ state: "unreadable" });
});

it("never commits a local file Meridian brought in, not even when its ignore rule goes away later", async () => {
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@example.com"]);
  const turn = async () => commitTaskWork(root, await taskStand(root), "work", runGit, [".env"]);
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(root, "work.txt"), "one");
  expect(await turn()).toEqual({ files: 1 });

  writeFileSync(join(root, ".gitignore"), "dist/\n");
  writeFileSync(join(root, "work.txt"), "two");
  expect(await turn()).toMatchObject({
    failed: expect.stringMatching(/^\.env came from the project's own folder/), blocked: { step: "other", files: 3 },
  });
  expect(git(["diff", "--cached", "--name-only"])).toBe("");

  // Put right, the work goes in and the local file still does not.
  writeFileSync(join(root, ".gitignore"), "dist/\n.env\n");
  expect(await turn()).toEqual({ files: 2 });
  expect(git(["ls-files"])).not.toContain(".env");
});

it("takes the process list from the Runtime, and from the system whenever the Runtime's answer cannot be trusted", async () => {
  const self = { pid: 4321, execPath: "C:\\Program Files\\nodejs\\node.exe" };
  const me = { pid: 4321, name: "node.exe", executablePath: "c:/program files/nodejs/NODE.EXE", commandLine: "node bridge" };
  const other = { pid: 77, name: "vite.exe", commandLine: "vite --port 5173" };
  const system: ProcessCheckResult = { status: "ok", processes: [{ pid: 1, name: "from-the-system" }] };
  let systemAsked = 0;
  const logged: string[] = [];
  const asked: Array<{ url: string; headers: Record<string, string> }> = [];
  const snapshotWith = (answer: (signal: AbortSignal) => Promise<Response>, fallback: ProcessCheckResult = system) => runtimeFirstProcessSnapshot(
    { origin: "http://127.0.0.1:1", token: "secret" },
    {
      self, timeoutMs: 40, log: (message) => logged.push(message),
      fallback: async () => { systemAsked++; return fallback; },
      fetch: (async (url: string, init: RequestInit) => {
        asked.push({ url, headers: init.headers as Record<string, string> });
        return answer(init.signal!);
      }) as never,
    },
  );
  const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  // A list that holds this Bridge under its own executable path is this computer's list: it is used as it is,
  // including when Windows prefixes the path with `\\?\`, when Node sits behind a junction or symlink while the
  // Runtime reports the resolved image path, and never through a browser-proxied route prefix.
  expect(isTermhostProxyPath("/host/processes")).toBe(false);
  const fast = snapshotWith(json({ processes: [me, other] }));
  expect(await fast()).toEqual({ status: "ok", processes: [me, other] });
  const verbatimMe = { ...me, executablePath: "\\\\?\\C:\\Program Files\\nodejs\\node.exe" };
  expect(await snapshotWith(json({ processes: [verbatimMe, other] }))()).toEqual({ status: "ok", processes: [verbatimMe, other] });
  const realBinDir = join(root, "nvm", "v22.14.0");
  const linkBinDir = join(root, "nodejs-link");
  mkdirSync(realBinDir, { recursive: true });
  writeFileSync(join(realBinDir, "node.exe"), "");
  symlinkSync(realBinDir, linkBinDir, process.platform === "win32" ? "junction" : "dir");
  const resolvedMe = { pid: 4321, name: "node.exe", executablePath: realpathSync.native(join(linkBinDir, "node.exe")), commandLine: "node bridge" };
  const linkedSnapshot = runtimeFirstProcessSnapshot(
    { origin: "http://127.0.0.1:1", token: "secret" },
    {
      self: { pid: 4321, execPath: join(linkBinDir, "node.exe") },
      timeoutMs: 40,
      log: (message) => logged.push(message),
      fallback: async () => { systemAsked++; return system; },
      fetch: json({ processes: [resolvedMe, other] }) as never,
    },
  );
  expect(await linkedSnapshot()).toEqual({ status: "ok", processes: [resolvedMe, other] });
  expect(systemAsked).toBe(0);
  expect(asked[0]).toMatchObject({ url: "http://127.0.0.1:1/host/processes", headers: { Authorization: "Bearer secret" } });
  expect(logged).toEqual([]);

  // `findProcessesInFolder` and `createFolderInUseChecker` read the same snapshot and fail closed when unknown.
  const copyFolder = join(root, "task-copy");
  const busySnap = snapshotWith(json({
    processes: [
      me,
      { pid: 88, name: "cargo.exe", executablePath: "C:\\cargo\\bin\\cargo.exe", commandLine: `cargo test --manifest-path "${copyFolder}\\Cargo.toml"` },
    ],
  }));
  expect(await findProcessesInFolder(copyFolder, 5_000, busySnap)).toEqual({
    status: "ok",
    processes: [{ pid: 88, name: "cargo.exe", executablePath: "C:\\cargo\\bin\\cargo.exe", commandLine: `cargo test --manifest-path "${copyFolder}\\Cargo.toml"` }],
  });
  const checker = await createFolderInUseChecker(busySnap);
  expect(await checker(copyFolder)).toBe(true);
  expect(await checker(join(root, "other-copy"))).toBe(false);

  // Everything else is answered by the system's own query.
  const refused: Array<[string, (signal: AbortSignal) => Promise<Response>]> = [
    ["status 400", json({ error: "unknown route" }, 400)], // a Runtime from before the route
    ["status 500", json({ error: "process snapshot failed" }, 500)],
    ["no answer", async () => { throw new TypeError("fetch failed"); }], // no Runtime
    ["no answer in time", (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))],
    ["no answer", async () => new Response("<html>", { status: 200 })],
    ["no process list in the answer", json({})],
    ["the list does not hold this Bridge", json({ processes: [] })],
    ["the list does not hold this Bridge", json({ processes: [other] })],
    // The same process id on another computer, or seen by another user, is not this Bridge.
    ["the list does not hold this Bridge", json({ processes: [{ ...me, executablePath: "D:\\other\\node.exe" }, other] })],
    ["a malformed row in the process list", json({ processes: [me, { pid: "77", name: "vite.exe" }] })],
    ["a malformed row in the process list", json({ processes: [me, { pid: 77, name: "vite.exe", commandLine: 5 }] })],
  ];
  for (const [reason, answer] of refused) {
    systemAsked = 0;
    logged.length = 0;
    const snapshot = snapshotWith(answer);
    expect(await snapshot(), reason).toEqual(system);
    expect(systemAsked, reason).toBe(1);
    // The same reason is said once, however many closes meet it.
    expect(await snapshot(), reason).toEqual(system);
    expect(logged, reason).toEqual([`[bridge] the Runtime's process list was not used (${reason}); asking the system instead`]);
  }

  // When neither can say what is running the answer is "unknown", never an empty list, and pruning fails safe (`true`).
  const unknown: ProcessCheckResult = { status: "unknown", reason: "process query timed out" };
  const bothDown = snapshotWith(json({ error: "unknown route" }, 400), unknown);
  expect(await bothDown()).toEqual(unknown);
  expect(await findProcessesInFolder(copyFolder, 5_000, bothDown)).toEqual(unknown);
  expect(await (await createFolderInUseChecker(bothDown))(copyFolder)).toBe(true);
});

describe("what the checks say of a base branch", () => {
  const url = "https://github.com/example-owner/shop/pull/7";
  const check = (name: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion });
  const answer = (commits: { oid: string; checks: unknown }[]) => JSON.stringify({ data: { repository: { ref: { target: { history: {
    nodes: commits.map((commit) => ({ oid: commit.oid, statusCheckRollup: commit.checks === null ? null : { contexts: { nodes: commit.checks } } })),
  } } } } } });
  const read = (stdout: string, asked: string[][] = [], base = "main") => baseBranchChecks("/work/project", url, base, async (args) => {
    asked.push(args);
    return { code: 0, stdout, stderr: "" };
  });

  it("reads the latest commit whose checks have finished, and names only the checks that failed the code there", async () => {
    const asked: string[][] = [];
    const found = await read(answer([
      // Still running, none reported, or all skipped/neutral: none is a finished check answer, so the one before is read.
      { oid: "a".repeat(40), checks: [check("unit tests", null), check("lint", "SUCCESS")] },
      { oid: "b".repeat(40), checks: null },
      { oid: "e".repeat(40), checks: [check("docs", "SKIPPED"), check("lint", "NEUTRAL")] },
      { oid: "c".repeat(40), checks: [check("unit tests", "FAILURE"), check("lint", "SUCCESS"), check("deploy", "CANCELLED"), { __typename: "StatusContext", context: "license", state: "FAILURE" }] },
      { oid: "d".repeat(40), checks: [check("unit tests", "SUCCESS")] },
    ]), asked);
    expect(found).toMatchObject({ headSha: "c".repeat(40), failed: ["unit tests", "license"], succeeded: ["lint"] });
    // A newer commit is still being checked: what the branch's tip will say is not known yet.
    expect(found?.newerRunning).toBe(true);
    // What failed the code there, with where it ran, is what could be run again on the base.
    expect(found?.details.map((detail) => detail.name)).toEqual(["unit tests", "license"]);
    // One question, to the pull request's own host and repository, with every value passed as plain text.
    expect(asked).toHaveLength(1);
    expect(asked[0]!.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "github.com"]);
    expect(asked[0]).toEqual(expect.arrayContaining(["owner=example-owner", "name=shop", "ref=refs/heads/main"]));
    expect(asked[0]).not.toContain("-F");
  });

  it("names the checks that failed on any recent commit, so one that passes now and failed lately is known", async () => {
    const found = await read(answer([
      { oid: "a".repeat(40), checks: [check("unit tests", "SUCCESS"), check("lint", "SUCCESS")] },
      { oid: "b".repeat(40), checks: [check("unit tests", "FAILURE"), check("deploy", "CANCELLED")] },
      { oid: "c".repeat(40), checks: [check("unit tests", null), check("e2e", "FAILURE")] },
      { oid: "d".repeat(40), checks: [check("lint", "FAILURE")] },
    ]));
    // The latest finished commit passes; nothing newer is running.
    expect(found).toMatchObject({ headSha: "a".repeat(40), failed: [], newerRunning: false });
    // Failed the code on a finished commit: yes. Cancelled, or on a commit still being checked: no.
    expect(found?.recent).toEqual(["unit tests", "lint"]);
  });

  it("is unknown, never failing, when it cannot be read or nothing has finished", async () => {
    expect(await read(answer([{ oid: "a".repeat(40), checks: [check("unit tests", null)] }]))).toBeNull();
    expect(await read(answer([{ oid: "a".repeat(40), checks: [check("docs", "SKIPPED"), check("lint", "NEUTRAL")] }]))).toBeNull();
    expect(await read(answer([]))).toBeNull();
    expect(await read("not json")).toBeNull();
    expect(await read(JSON.stringify({ data: { repository: { ref: null } } }))).toBeNull();
    // A conclusion this does not know makes that commit unreadable; an older finished one still answers.
    expect(await read(answer([
      { oid: "a".repeat(40), checks: [check("unit tests", "SOMETHING_NEW")] },
      { oid: "b".repeat(40), checks: [check("unit tests", "SUCCESS")] },
    ]))).toMatchObject({ headSha: "b".repeat(40), failed: [], succeeded: ["unit tests"], recent: [], newerRunning: false });
    expect(await baseBranchChecks("/work/project", url, "main", async () => ({ code: 1, stdout: "", stderr: "gh: not signed in" }))).toBeNull();
    expect(await baseBranchChecks("/work/project", url, "main", async () => { throw new Error("spawn failed"); })).toBeNull();
    // Nothing is asked for a pull request address or a branch name that is not plainly one.
    const asked: string[][] = [];
    expect(await baseBranchChecks("/work/project", "http://github.com/example-owner/shop/pull/7", "main", async (args) => { asked.push(args); return { code: 0, stdout: "", stderr: "" }; })).toBeNull();
    expect(await read(answer([]), asked, "main branch")).toBeNull();
    expect(await read(answer([]), asked, "")).toBeNull();
    expect(asked).toEqual([]);
  });

  it("asks GitHub to run the failed jobs of one run again, in the pull request's repository, and reports a refusal", async () => {
    const asked: string[][] = [];
    const gh = (code: number) => async (args: string[]) => { asked.push(args); return { code, stdout: "", stderr: code ? "cannot be rerun" : "" }; };
    expect(await rerunFailedJobs("/work/project", url, "555", gh(0))).toBe(true);
    expect(asked).toEqual([["run", "rerun", "555", "--failed", "--repo", "github.com/example-owner/shop"]]);
    expect(await rerunFailedJobs("/work/project", url, "555", gh(1))).toBe(false);
    expect(await rerunFailedJobs("/work/project", url, "555", async () => { throw new Error("spawn failed"); })).toBe(false);
    // A run id that is not a number, and an address that is not a pull request's, ask nothing.
    asked.length = 0;
    expect(await rerunFailedJobs("/work/project", url, "555 --debug", gh(0))).toBe(false);
    expect(await rerunFailedJobs("/work/project", "https://github.com/example-owner/shop/issues/7", "555", gh(0))).toBe(false);
    expect(asked).toEqual([]);
    expect(pullRequestRepo("https://user:secret@github.com/example-owner/shop/pull/7")).toBeNull();
  });
});
