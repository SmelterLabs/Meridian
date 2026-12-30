import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitRefusalNext, commitStopQuestion, readCommitSends, type KeptCommitFailure } from "../project-chat/commit-refusal.js";
import { hookFault, workFingerprint } from "./commit-fault.js";
import { commandRunner, runGit, type GitRunner } from "./git-runner.js";
import { commitTaskWork, taskStand } from "./worktree.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
/** A task's copy as Meridian makes one: a worktree of a project with a check. */
function copy(hook: string, named = true): string {
  const root = mkdtempSync(join(tmpdir(), "meridian-fault-"));
  dirs.push(root);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  run(repo, "config", "core.autocrlf", "false");
  run(repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "initial");
  if (named) { run(repo, "config", "user.name", "t"); run(repo, "config", "user.email", "t@example.test"); }
  else run(repo, "config", "user.useConfigOnly", "true");
  writeFileSync(join(repo, ".git", "hooks", "pre-commit"), hook, { mode: 0o755 });
  const folder = join(root, "copy");
  run(repo, "worktree", "add", "-q", "-b", "task/x", folder);
  writeFileSync(join(folder, "a.txt"), "one\n");
  return folder;
}
const commit = async (folder: string, git: GitRunner = runGit) => {
  const done = await commitTaskWork(folder, await taskStand(folder, git), "work", git);
  return "blocked" in done ? done.blocked : done;
};

describe("a commit the task cannot settle", () => {
  it.each([
    [".githooks/pre-commit: line 3: linter: command not found", { kind: "missing-program", program: "linter" }],
    ["checking…\n/work/.git/hooks/commit-msg: 3: linter: not found\nhusky - commit-msg script failed (code 127)", { kind: "missing-program", program: "linter" }],
    ["env: ‘node20’: No such file or directory", { kind: "missing-program", program: "node20" }],
    ["error: cannot run .githooks/pre-commit: No such file or directory", { kind: "missing-program" }],
    [".githooks/pre-commit: line 4:  4242 Segmentation fault      node check.js", { kind: "crashed" }],
    ["error: .githooks/pre-commit died of signal 11", { kind: "crashed" }],
  ])("is known by the last line: %s", (said, fault) => expect(hookFault(said)).toEqual(fault));

  it.each([
    "a.ts: command not found in the table",
    ".githooks/pre-commit: line 3: linter: command not found\na.txt: one problem",
    "scripts/check.sh: line 9: linter: command not found",
    "Error: test timed out after 5000 ms",
    "Segmentation fault is not a valid title",
    "",
  ])("is not guessed at: %s", (said) => expect(hookFault(said)).toBeUndefined());

  it("is told by git itself when there is no name to commit with", async () => {
    // Whatever name this computer has is kept out of it.
    const git: GitRunner = (args, cwd, ms) => runGit(["-c", "user.name=", "-c", "user.email=", ...args], cwd, ms);
    expect(await commit(copy("#!/bin/sh\nexit 0\n", false), git)).toMatchObject({ step: "other", fault: { kind: "identity" } });
  });

  it("is told by the runner when the check took too long", async () => {
    const git: GitRunner = (args, cwd, ms) => runGit(args, cwd, args.includes("commit") ? 1500 : ms);
    expect(await commit(copy("#!/bin/sh\nsleep 6\n"), git)).toMatchObject({ step: "pre-commit", fault: { kind: "timeout" } });
    // Long enough for the check that was left behind to end, so that its folder can be removed.
    await new Promise((go) => setTimeout(go, 5500));
  }, 30_000);

  it("has no fault when the check refused the changes", async () => {
    const blocked = await commit(copy("#!/bin/sh\necho 'a.txt: one problem' >&2\nexit 1\n"));
    expect(blocked).toMatchObject({ step: "pre-commit" });
    expect(blocked).not.toHaveProperty("fault");
  });

  it("does not call a command that failed by itself timed out", async () => {
    expect(await commandRunner("git")(["no-such-command"], tmpdir())).not.toHaveProperty("timedOut");
  });
});

it("gives the same work the same value, whatever a check does with the files after staging", async () => {
  const folder = copy("#!/bin/sh\nexit 1\n");
  await commit(folder);
  const first = await workFingerprint(folder, runGit);
  expect(await workFingerprint(folder, runGit)).toEqual(first);
  await commit(folder);
  expect(await workFingerprint(folder, runGit)).toEqual(first);
  writeFileSync(join(folder, "a.txt"), "two\n");
  const loose = await workFingerprint(folder, runGit);
  expect(loose!.work).not.toBe(first!.work);
  writeFileSync(join(folder, "a.txt"), "one\n");
  expect(await workFingerprint(folder, runGit)).toEqual(first);
});

describe("what automation does about a refusal", () => {
  const failure: KeptCommitFailure = { at: "2026-01-01T00:00:00.000Z", step: "pre-commit", reason: "a.txt: one problem", files: 1, finished: true, work: "a".repeat(64) };
  const sent = (work?: string) => ({ at: failure.at, by: "person" as const, delivered: true as const, ...(work ? { work } : {}) });
  it("sends twice at most, never the same work twice, and leaves the rest to the person", () => {
    expect(commitRefusalNext(failure, undefined)).toBe("send");
    expect(commitRefusalNext(failure, [{ at: failure.at, by: "automation", work: failure.work! }])).toBe("send");
    expect(commitRefusalNext(failure, [sent("b".repeat(64))])).toBe("send");
    expect(commitRefusalNext(failure, [sent(failure.work)])).toBe("unchanged");
    expect(commitRefusalNext(failure, [sent()])).toBe("unchanged");
    expect(commitRefusalNext(failure, [sent("b".repeat(64)), sent("c".repeat(64))])).toBe("limit");
    expect(commitRefusalNext({ ...failure, fault: { kind: "crashed" } }, undefined)).toBe("fault");
    expect(commitRefusalNext({ ...failure, step: "checks-changed" }, undefined)).toBe("person");
    const { finished: _finished, ...older } = failure;
    expect(commitRefusalNext(older, undefined)).toBe("person");
  });
  it("asks one question that fits in a pause", () => {
    for (const next of ["limit", "unchanged"] as const) {
      const question = commitStopQuestion({ ...failure, reason: "x".repeat(300) }, next, 2);
      expect(question.length).toBeLessThanOrEqual(200);
      expect(question).toMatch(/…” Let it try again, or look yourself\?$/);
    }
  });
  it("counts a send it cannot read", () => {
    expect(commitRefusalNext(failure, readCommitSends("damaged"))).toBe("limit");
    expect(commitRefusalNext(failure, readCommitSends([{ at: "?" }]))).toBe("unchanged");
    expect(readCommitSends(undefined)).toBeUndefined();
  });
});
