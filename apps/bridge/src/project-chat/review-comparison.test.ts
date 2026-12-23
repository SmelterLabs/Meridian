import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReviewSettingsStore } from "../review-settings.js";
import { computeFeatureDiffHash, reviewFileName, REVIEWS_DIR_NAME, TaskReviewRunner, type TaskReviewInfo } from "./review.js";

/* A task shares one repository with its project, so it can move the names a review could compare with. These
 * cases play each way it could make its own changes look smaller, on real repositories. */

const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `meridian-compare-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5 }); });

let root: string;
let copy: string;
let origin: string;
let dataDir: string;
let task: TaskReviewInfo;
let runners: TaskReviewRunner[];

const git = (args: string[], cwd = copy) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const commit = (file: string, text: string, cwd = copy) => {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(join(cwd, file), text);
  git(["add", "-A"], cwd);
  git(["commit", "-q", "-m", `change ${file}`], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};

beforeEach(() => {
  [root, origin, dataDir] = [temp("root"), temp("origin"), temp("data")];
  runners = [];
  git(["init", "-q", "--bare", "-b", "main"], origin);
  git(["init", "-q", "-b", "main"], root);
  const base = commit("README.md", "start\n", root);
  git(["remote", "add", "origin", origin], root);
  git(["push", "-q", "-u", "origin", "main"], root);
  copy = join(temp("copy"), "task");
  git(["worktree", "add", "-q", "-b", "task/one", copy, "main"], root);
  task = {
    root, folder: copy, branch: "task/one", base, baseBranch: "main", title: "One", model: "codex:author",
    landed: false, running: false,
  };
});
afterEach(async () => { for (const runner of runners) await runner.dispose(); });

const runnerFor = () => {
  const runner = new TaskReviewRunner(dataDir, new ReviewSettingsStore(dataDir), {
    getTask: () => task, getAvailableModels: async () => [], resolveAccountEnv: async () => ({ env: {}, accountId: undefined }),
  });
  runners.push(runner);
  return runner;
};
/** An approval on file, of what `base...commitSha` showed. */
const approve = async (commitSha: string, base: string) => {
  mkdirSync(join(dataDir, REVIEWS_DIR_NAME), { recursive: true });
  writeFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000one")), JSON.stringify({ runs: [{
    id: "r1", round: 1, commitSha, diffHash: await computeFeatureDiffHash(copy, base, undefined, commitSha), model: "claude:reviewer",
    authorModel: "codex:author", status: "completed", verdict: "approve", summary: "Fine.", findings: [], screenshots: [], messages: [],
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z",
  }] }));
};
const look = () => runnerFor().snapshot("proj", "one");

describe("a task cannot hide its changes from its review", () => {
  it("sees every change when nothing was moved", async () => {
    commit("src/auth/login.ts", "export const open = true;\n");
    expect(await look()).toMatchObject({ suggestedLane: "deep" });
  });

  it.each([
    ["the local origin/main", (hidden: string) => git(["update-ref", "refs/remotes/origin/main", hidden])],
    ["a tag called origin/main", (hidden: string) => git(["tag", "origin/main", hidden])],
    ["main and origin/main", (hidden: string) => { git(["update-ref", "refs/remotes/origin/main", hidden]); git(["update-ref", "refs/heads/main", hidden]); }],
    ["a stand-in for the base commit", (hidden: string) => git(["replace", task.base!, git(["commit-tree", `${hidden}^{tree}`, "-m", "x"])])],
    ["the parents of commits, in a grafts file", (hidden: string) => {
      const meeting = git(["commit-tree", `${hidden}^{tree}`, "-m", "x"]);
      mkdirSync(join(root, ".git", "info"), { recursive: true });
      writeFileSync(join(root, ".git", "info", "grafts"), `${task.base} ${meeting}\n${git(["rev-parse", "HEAD"])} ${meeting}\n`);
    }],
  ])("still sees the high-risk file after the task moves %s", async (_name, move) => {
    const hidden = commit("src/auth/login.ts", "export const open = true;\n");
    commit("docs/note.md", "a note\n");
    move(hidden);
    expect(await look()).toMatchObject({ suggestedLane: "deep" });
  });

  it("does not carry an approval over to code brought in as a base merge", async () => {
    const reviewed = commit("src/app.ts", "export const a = 1;\n");
    await approve(reviewed, task.base!);
    // Unreviewed work, merged in under the name of the base.
    git(["checkout", "-q", "-b", "side", task.base!], copy);
    const side = commit("src/auth/login.ts", "export const open = true;\n");
    git(["checkout", "-q", "task/one"]);
    git(["merge", "-q", "--no-ff", "--no-edit", side]);
    git(["update-ref", "refs/remotes/origin/main", side]);
    expect(await look()).toMatchObject({ stale: true });
  });

  it("does not keep a clean merge that was judged while origin was taken away", async () => {
    const reviewed = commit("src/app.ts", "export const a = 1;\n");
    await approve(reviewed, task.base!);
    git(["checkout", "-q", "-b", "side", task.base!], copy);
    const side = commit("src/auth/login.ts", "export const open = true;\n");
    git(["checkout", "-q", "task/one"]);
    git(["merge", "-q", "--no-ff", "--no-edit", side]);
    git(["checkout", "-q", "--detach"], root);
    git(["update-ref", "refs/heads/main", side]);
    git(["remote", "rename", "origin", "away"], root);
    const runner = runnerFor();
    // There is only the local name to go by, and it lies. Nothing can merge without an origin either.
    expect(await runner.snapshot("proj", "one")).toMatchObject({ comparisonConfirmed: false });
    git(["remote", "rename", "away", "origin"], root);
    expect(await runner.snapshot("proj", "one", { freshBase: true })).toMatchObject({ stale: true, comparisonConfirmed: false });
    // And nothing was saved that a restarted Bridge would believe.
    expect(await runnerFor().snapshot("proj", "one")).toMatchObject({ stale: true, comparisonConfirmed: false });
  });

  it("does not count an approval of less than what would merge", async () => {
    const hidden = commit("src/auth/login.ts", "export const open = true;\n");
    const head = commit("docs/note.md", "a note\n");
    // The review was shown the note only.
    await approve(head, hidden);
    expect(await look()).toMatchObject({ stale: true });
  });

  it("does not count an approval made for another branch once the pull request goes into this one", async () => {
    const hidden = commit("src/auth/login.ts", "export const open = true;\n");
    git(["push", "-q", "origin", `${hidden}:refs/heads/staging`]);
    const head = commit("docs/note.md", "a note\n");
    await approve(head, hidden);
    const pr = { number: 1, url: "https://example.com/o/r/pull/1", state: "open" as const };
    task = { ...task, pr: { ...pr, base: "staging" } };
    expect(await look()).toMatchObject({ stale: false });
    task = { ...task, pr: { ...pr, base: "main" } };
    expect(await look()).toMatchObject({ stale: true });
  });

  it("keeps an approval when the base moves on, and when it is merged in cleanly", async () => {
    const reviewed = commit("src/app.ts", "export const a = 1;\n");
    await approve(reviewed, task.base!);
    const runner = runnerFor();
    expect(await runner.snapshot("proj", "one")).toMatchObject({ stale: false });
    // Landed by somebody else: the copy's own origin/main does not know yet.
    const other = join(temp("other"), "clone");
    git(["clone", "-q", origin, other], root);
    commit("src/other.ts", "export const b = 2;\n", other);
    git(["push", "-q", "origin", "main"], other);
    expect(await runner.snapshot("proj", "one", { freshBase: true })).toMatchObject({ stale: false });
    git(["fetch", "-q", "origin", "main"]);
    git(["merge", "-q", "--no-edit", "FETCH_HEAD"]);
    // The base was asked for a moment ago and has moved since: the merge is recognised all the same.
    expect(await runner.snapshot("proj", "one")).toMatchObject({ stale: false, syncedWithBase: true, comparisonConfirmed: true });
  });
});
