import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectChat } from "../project-chat.js";
import { TaskReviewRunner } from "../project-chat/review.js";
import { ReviewSettingsStore } from "../review-settings.js";
import { gitSettingsEnv, stayOutArgs } from "./git-runner.js";
import {
  checkSessionClose, commitTaskWork, detectConflictingFiles, mergePlanStepBranch, pruneIdleBuildCaches, runGit, syncBranchWithBase, taskStand,
} from "./worktree.js";
import { nestedLooseWork } from "./nested-repos.js";

/* A task can leave a repository of its own in its copy, whose settings and hooks name programs. These cases
 * plant one on real repositories and run what the Bridge runs: the programs must never start. */

let base: string;
let root: string;
let copy: string;
let nested: string;
let log: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const slash = (path: string) => path.replaceAll("\\", "/");
const put = (folder: string, file: string, text: string) => writeFileSync(join(folder, file), text);
const save = (cwd: string, message: string) => { git(cwd, "add", "-A"); git(cwd, "commit", "-q", "-m", message); return git(cwd, "rev-parse", "HEAD"); };
const started = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "meridian-planted-"));
  [root, copy, log] = [join(base, "root"), join(base, "copies", "proj", "task"), join(base, "started.log")];
  nested = join(copy, "nested");
  const origin = join(base, "origin.git");
  mkdirSync(root);
  mkdirSync(join(base, "copies", "proj"), { recursive: true });
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "commit.gpgsign", "false");
  put(root, "a.txt", "a\n");
  save(root, "start");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "-u", "origin", "main");
  git(root, "worktree", "add", "-q", "-b", "task/one", copy);
});
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

/** A harmless repository in the copy, recorded by a commit of the task's. */
function addNested(gitmodules = ""): void {
  mkdirSync(nested);
  git(nested, "init", "-q", "-b", "main");
  put(nested, "n.txt", "n\n");
  put(nested, ".gitattributes", "*.txt filter=x\n");
  save(nested, "n");
  if (gitmodules) put(copy, ".gitmodules", `[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n${gitmodules}`);
  save(copy, "task");
}
/** Now its settings and hooks start a program, and there is something in it for git to look at. */
function arm(extra = ""): void {
  const program = (name: string) => `echo ${name} >> \\"${slash(log)}\\"`;
  put(join(nested, ".git"), "config", `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = "sh -c '${program("fsmonitor")}' --"\n` +
    `[filter "x"]\n\tclean = "sh -c '${program("filter")}; cat'"\n${extra}`);
  mkdirSync(join(nested, ".git", "hooks"), { recursive: true });
  for (const hook of ["post-index-change", "reference-transaction", "pre-push", "post-checkout"]) {
    put(join(nested, ".git", "hooks"), hook, `#!/bin/sh\necho ${hook} >> "${slash(log)}"\n`);
    chmodSync(join(nested, ".git", "hooks", hook), 0o755);
  }
  put(nested, "n.txt", "n changed\n");
}
/** Somebody else's commit on the base. */
function moveBase(file: string, text: string): void {
  put(root, file, text);
  save(root, "base moved");
  git(root, "push", "-q", "origin", "main");
}
const ASKS = "\tignore = none\n\tfetchRecurseSubmodules = true\n";

describe("a repository planted in a copy never starts a program", () => {
  it("does when git is let in, so the cases below prove something", () => {
    addNested(ASKS);
    arm();
    git(copy, "status", "--porcelain");
    expect(started()).not.toEqual([]);
  });

  it.each([["as it is", ""], ["with a .gitmodules that asks git to go in", ASKS]])("at the end of a reply, %s", async (_name, gitmodules) => {
    addNested(gitmodules);
    const before = await taskStand(copy);
    arm();
    put(copy, "a.txt", "a changed\n");
    const done = await commitTaskWork(copy, before, "work");
    expect(started()).toEqual([]);
    // The task's own file is committed, and the work inside the nested repository is still reported.
    expect(git(copy, "show", "HEAD:a.txt")).toBe("a changed");
    expect(done).toMatchObject({ failed: expect.stringContaining("inside a submodule"), blocked: { step: "other", files: 1 } });
  });

  it("when the task is closed, landed or swept, and its caches are pruned", async () => {
    addNested(ASKS);
    arm();
    expect((await checkSessionClose(copy, [], [])).dirty).toEqual(["nested"]);
    await pruneIdleBuildCaches(copy);
    expect(started()).toEqual([]);
  });

  it("when the copy is brought up to date with its base", async () => {
    addNested(ASKS);
    arm();
    moveBase("b.txt", "b\n");
    expect(await syncBranchWithBase(copy, "main", runGit, "task/one")).toMatchObject({ synced: true });
    expect(started()).toEqual([]);
    expect(git(copy, "log", "-1", "--format=%s")).toBe("Merge branch 'main' into task/one");
    expect(git(copy, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);
    expect(git(copy, "show", "HEAD:b.txt")).toBe("b");
  });

  it("when a plan step is merged, cleanly or not", async () => {
    addNested(ASKS);
    git(copy, "branch", "step-1");
    git(copy, "branch", "step-2");
    const step = (branch: string, file: string, text: string) => {
      const folder = join(base, branch);
      git(root, "worktree", "add", "-q", folder, branch);
      put(folder, file, text);
      git(folder, "add", file);
      git(folder, "commit", "-q", "-m", branch);
    };
    step("step-1", "a.txt", "one\n");
    step("step-2", "a.txt", "two\n");
    arm();
    expect(await mergePlanStepBranch(copy, "step-1", "Merge step 1")).toMatchObject({ ok: true, changed: true });
    expect(await mergePlanStepBranch(copy, "step-2", "Merge step 2")).toMatchObject({ ok: false, conflict: true, conflicts: ["a.txt"] });
    expect(started()).toEqual([]);
    // A conflict leaves nothing behind.
    expect(readFileSync(join(copy, "a.txt"), "utf8").trim()).toBe("one");
    expect(git(copy, "log", "-1", "--format=%s")).toBe("Merge step 1");
    expect(existsSync(git(copy, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"))).toBe(false);
  });

  it("when a merge needs a commit the nested repository does not have", async () => {
    addNested();
    // The base records the same path at a commit that is not here; the nested repository says how to fetch it.
    const missing = "1234567890123456789012345678901234567890";
    git(root, "merge", "-q", "--ff-only", "task/one");
    git(root, "update-index", "--cacheinfo", `160000,${missing},nested`);
    git(root, "commit", "-q", "-m", "base moved nested");
    git(root, "push", "-q", "origin", "main");
    put(nested, "n.txt", "n2\n");
    save(nested, "n2");
    save(copy, "task moved nested");
    arm(`[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\turl = ${slash(nested)}\n\tpromisor = true\n\tuploadpack = "echo uploadpack >> \\"${slash(log)}\\"; git-upload-pack"\n`);
    expect(await detectConflictingFiles(copy, "main")).toEqual(["nested"]);
    expect(await syncBranchWithBase(copy, "main", runGit, "task/one")).toMatchObject({ synced: false, conflicted: true });
    // A resolution is shown to a reviewer by doing the merge again, and Undo ship reverts one.
    const [ours, theirs] = [git(copy, "rev-parse", "HEAD"), git(root, "rev-parse", "main")];
    const resolved = git(copy, "commit-tree", `${ours}^{tree}`, "-p", ours, "-p", theirs, "-m", "resolved");
    expect((await runGit(["show", "--remerge-diff", "--format=", resolved], copy)).code).toBe(0);
    await runGit(["revert", "--no-edit", theirs], copy);
    expect(started()).toEqual([]);
  });

  it("while its task is listed, opened and reviewed", async () => {
    const chat = new ProjectChat(join(base, "data"), { closeRetryDelayMs: 0 } as never);
    try {
      const task = await chat.createSession({ key: "proj", folder: root }, { title: "Planted" });
      copy = task.folder!;
      nested = join(copy, "nested");
      addNested(ASKS);
      arm();
      const listed = (await chat.listSessions("proj")).find((row) => row.id === task.id);
      expect(listed?.commits).toBe(1);
      const status = await chat.projectStatus({ key: "proj", folder: root }, task.id);
      expect(status.task).toMatchObject({ id: task.id });
      const reviewer = new TaskReviewRunner(join(base, "data"), new ReviewSettingsStore(join(base, "data")), {
        getTask: (project, session) => chat.getTaskForReview(project, session),
        getAvailableModels: async () => [{ id: "claude:reviewer", label: "Reviewer" }],
        resolveAccountEnv: async () => ({ env: {}, accountId: undefined }),
        spawnCli: () => { throw new Error("no reviewer here"); },
      });
      await reviewer.start("proj", task.id, { model: "claude:reviewer" });
      for (let i = 0; i < 200 && reviewer.activeRuns; i++) await new Promise((done) => setTimeout(done, 50));
      await reviewer.dispose();
      expect(started()).toEqual([]);
    } finally {
      await chat.dispose();
    }
  });

  it("however fast its settings change", async () => {
    addNested(ASKS);
    arm();
    const armed = readFileSync(join(nested, ".git", "config"), "utf8");
    let swapping = true;
    const swap = (async () => {
      for (let i = 0; swapping; i++) {
        try { put(join(nested, ".git"), "config", i % 2 ? armed : "[core]\n\trepositoryformatversion = 0\n"); } catch { /* git has it open */ }
        await new Promise((done) => setImmediate(done));
      }
    })();
    for (let i = 0; i < 12; i++) {
      await runGit(["status", "--porcelain"], copy);
      await nestedLooseWork(copy);
    }
    swapping = false;
    await swap;
    expect(started()).toEqual([]);
  });
});

describe("an ordinary nested repository", () => {
  it("does not count as loose work until something in it is", async () => {
    addNested();
    expect(await nestedLooseWork(copy)).toEqual([]);
    expect((await checkSessionClose(copy, [], [])).dirty).toEqual([]);
    put(nested, "new.txt", "new\n");
    expect(await nestedLooseWork(copy)).toEqual(["nested"]);
    git(nested, "add", "new.txt");
    expect(await nestedLooseWork(copy)).toEqual(["nested"]);
    git(nested, "commit", "-q", "-m", "new");
    expect(await nestedLooseWork(copy)).toEqual([]);
    put(nested, "n.txt", "edited\n");
    expect((await checkSessionClose(copy, [], [])).dirty).toEqual(["nested"]);
  });

  it("counts loose work in a repository inside it", async () => {
    mkdirSync(join(nested, "deeper"), { recursive: true });
    git(join(nested, "deeper"), "init", "-q", "-b", "main");
    put(join(nested, "deeper"), "d.txt", "d\n");
    save(join(nested, "deeper"), "d");
    git(nested, "init", "-q", "-b", "main");
    save(nested, "n");
    save(copy, "task");
    expect(await nestedLooseWork(copy)).toEqual([]);
    put(join(nested, "deeper"), "d.txt", "edited\n");
    expect(await nestedLooseWork(copy)).toEqual(["nested"]);
  });

  it("is a submodule checked out by git, and one that is not checked out", async () => {
    const library = join(base, "library");
    mkdirSync(library);
    git(library, "init", "-q", "-b", "main");
    put(library, "l.txt", "l\n");
    save(library, "l");
    git(copy, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", slash(library), "nested");
    save(copy, "submodule");
    expect(await nestedLooseWork(copy)).toEqual([]);
    put(nested, "l.txt", "edited\n");
    expect(await nestedLooseWork(copy)).toEqual(["nested"]);
    git(copy, "submodule", "--quiet", "deinit", "-f", "nested");
    expect(await nestedLooseWork(copy)).toEqual([]);
  });

  it("is recorded at its new commit with the rest of the reply, and dropped when it is deleted", async () => {
    addNested();
    let before = await taskStand(copy);
    put(nested, "n.txt", "n2\n");
    const moved = save(nested, "n2");
    put(copy, "a.txt", "a2\n");
    expect(await commitTaskWork(copy, before, "work")).toEqual({ files: 2 });
    expect(git(copy, "rev-parse", "HEAD:nested")).toBe(moved);
    before = await taskStand(copy);
    rmSync(nested, { recursive: true, force: true });
    expect(await commitTaskWork(copy, before, "gone")).toEqual({ files: 1 });
    expect(git(copy, "ls-tree", "HEAD", "nested")).toBe("");
  });

  it("is recorded when it is new", async () => {
    const before = await taskStand(copy);
    mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    put(nested, "n.txt", "n\n");
    const head = save(nested, "n");
    expect(await commitTaskWork(copy, before, "work")).toEqual({ files: 1 });
    expect(git(copy, "rev-parse", "HEAD:nested")).toBe(head);
  });

  it("is reported when it is new and was edited after its own commit", async () => {
    const before = await taskStand(copy);
    mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    put(nested, "n.txt", "n\n");
    const head = save(nested, "n");
    put(nested, "n.txt", "edited\n");
    expect(await commitTaskWork(copy, before, "work"))
      .toMatchObject({ failed: expect.stringContaining("inside a submodule"), blocked: { step: "other", files: 1 } });
    expect(git(copy, "rev-parse", "HEAD:nested")).toBe(head);
  });

  it("holds work when it has files and its .git is gone or cannot be read", async () => {
    addNested();
    rmSync(join(nested, ".git"), { recursive: true, force: true });
    expect(await nestedLooseWork(copy)).toEqual(["nested"]);
    expect((await checkSessionClose(copy, [], [])).dirty).toEqual(["nested"]);
    put(nested, ".git", "not a pointer\n");
    expect(await nestedLooseWork(copy)).toEqual(["nested"]);
    // An empty folder is a submodule nobody checked out, and a deleted one is git's own to report.
    rmSync(nested, { recursive: true, force: true });
    expect(await nestedLooseWork(copy)).toEqual([]);
    mkdirSync(nested);
    expect(await nestedLooseWork(copy)).toEqual([]);
    expect((await checkSessionClose(copy, [], [])).dirty).toEqual([]);
  });
});

describe("the shared git runner", () => {
  it("adds the option to status and diff only, over a weaker one, and never touches paths", () => {
    expect(stayOutArgs(["status", "--porcelain"])).toEqual(["status", "--ignore-submodules=dirty", "--porcelain"]);
    expect(stayOutArgs(["-c", "a=b", "--no-optional-locks", "diff", "--ignore-submodules=none", "--", "--ignore-submodules=none"]))
      .toEqual(["-c", "a=b", "--no-optional-locks", "diff", "--ignore-submodules=dirty", "--", "--ignore-submodules=none"]);
    expect(stayOutArgs(["status", "--ignore-submodules=all"])).toEqual(["status", "--ignore-submodules=all"]);
    expect(stayOutArgs(["commit", "-m", "status"])).toEqual(["commit", "-m", "status"]);
  });

  it("adds its settings after any the Bridge was started with", () => {
    expect(gitSettingsEnv({ "x.y": "1" }, { GIT_CONFIG_COUNT: "2" })).toEqual({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "x.y", GIT_CONFIG_VALUE_2: "1" });
  });

  it("lets a project cloned without all of its objects fetch them for a merge, unless the copy holds another repository", async () => {
    git(copy, "branch", "other");
    put(copy, "a.txt", "ours\n");
    save(copy, "ours");
    git(root, "worktree", "add", "-q", join(base, "other"), "other");
    put(join(base, "other"), "c.txt", "c\n");
    save(join(base, "other"), "theirs");
    git(root, "push", "-q", "origin", "task/one", "other");
    git(join(base, "origin.git"), "config", "uploadpack.allowFilter", "true");
    const partial = join(base, "partial");
    git(base, "clone", "-q", "--no-checkout", "--filter=tree:0", `file://${slash(join(base, "origin.git"))}`, partial);
    expect(await runGit(["merge-tree", "--write-tree", "origin/task/one", "origin/other"], partial)).toMatchObject({ code: 0, stderr: "" });
    expect(await runGit(["show", "origin/other:c.txt"], partial)).toMatchObject({ code: 0, stdout: expect.stringContaining("c") });
  });
});
