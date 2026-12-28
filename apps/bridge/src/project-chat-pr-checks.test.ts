import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import type { GitRunner } from "./sessions/worktree.js";

/** What a task's pull request is recorded as when GitHub's checks fail, when a merge is refused in words
 *  that sound like a conflict, and when a later read says otherwise. GitHub is a stand-in the test steers. */

const tempDirs: string[] = [];
const noProcesses = async () => ({ status: "ok" as const, processes: [] });
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const URL = "https://github.com/o/r/pull/21";
const run = (name: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion });

async function setUp() {
  const root = mkdtempSync(join(tmpdir(), "meridian-pr-checks-"));
  tempDirs.push(root);
  const [dataDir, repo, origin] = [join(root, "data"), join(root, "repo"), join(root, "origin.git")];
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@t"], repo);
  writeFileSync(join(repo, "shared.txt"), "base\n");
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "initial"], repo);
  git(["init", "-q", "--bare", "-b", "main", origin], root);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "-q", "origin", "main"], repo);

  const script = join(root, "fake-cli.mjs");
  writeFileSync(script, `
import { createInterface } from "node:readline";
const say = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  say({ type: "system", subtype: "init", session_id: "sess-pr", cwd: process.cwd() });
  say({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Cart totals\\n\\nAdds the totals." }] } });
  say({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess-pr" });
});
`, "utf8");
  const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  /** What the stand-in GitHub answers, changed by each test as it goes. */
  const github = {
    mergeable: "MERGEABLE" as "MERGEABLE" | "CONFLICTING" | "UNKNOWN",
    rollup: [] as unknown,
    readable: true,
    refuse: "" as string,
    /** Refusals answered first, one per merge call, before `refuse` (or success) answers the rest. */
    refusals: [] as string[],
    merges: 0,
    mergeArgs: [] as string[][],
    merged: false,
    views: [] as string[],
    /** How many more reads still show `staleHead` as the pull request's head: a push GitHub has not taken in. */
    staleReads: 0,
    staleHead: "",
    /** The checks of a head, when they differ from one head to the next. */
    rollupFor: null as ((head: string) => unknown) | null,
  };
  const head = () => git(["for-each-ref", "--format=%(objectname)", "refs/heads/task/"], origin).split(/\r?\n/).filter(Boolean)[0] ?? "";
  const gh: GitRunner = async (args) => {
    if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: `${URL}\n`, stderr: "" };
    if (args[0] === "pr" && args[1] === "view") {
      github.views.push(args[4] ?? "");
      if (!github.readable) return { code: 1, stdout: "", stderr: "gh: could not reach GitHub" };
      const shown = github.staleReads > 0 ? github.staleHead : github.merged ? github.staleHead || head() : head();
      if (github.staleReads > 0) github.staleReads -= 1;
      return { code: 0, stdout: JSON.stringify({
        number: 21, url: URL, state: github.merged ? "MERGED" : "OPEN", baseRefName: "main", mergeable: github.mergeable, headRefOid: shown,
        statusCheckRollup: github.rollupFor ? github.rollupFor(shown) : github.rollup,
      }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "merge") {
      github.merges += 1;
      github.mergeArgs.push(args.slice(3));
      const refused = github.refusals.shift() ?? github.refuse;
      if (refused) return { code: 1, stdout: "", stderr: refused };
      // The branch is deleted after a merge: the head is remembered for the reads that follow.
      github.staleHead = head();
      github.merged = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  const start = () => new ProjectChat(dataDir, { spawnCli, gh, mergeRetryDelayMs: 0, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0 });
  const chat = start();
  const task = await chat.createSession({ key: "proj", folder: repo }, { title: "Cart totals" });
  writeFileSync(join(task.folder!, "cart.txt"), "totals\n");
  git(["add", "-A"], task.folder!);
  git(["commit", "-q", "-m", "totals"], task.folder!);
  const target = { key: "proj", folder: task.folder!, session: task.id };
  const row = async () => (await chat.listSessions("proj")).find((s) => s.id === task.id);
  await chat.openPr(target, { merge: false });
  for (let i = 0; i < 100; i++) {
    const seen = await row();
    if (seen && !seen.running && seen.pr?.state === "open") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const status = async () => (await chat.projectStatus({ key: "proj", folder: repo }, task.id)).task!;
  /** Lands a commit on `main` at origin, so the task's branch is behind its base. */
  const moveBase = () => {
    writeFileSync(join(repo, "other.txt"), `${Date.now()}\n`);
    git(["add", "-A"], repo);
    git(["commit", "-q", "-m", "another task landed"], repo);
    git(["push", "-q", "origin", "main"], repo);
  };
  return { chat, github, target, row, status, head, start, moveBase, id: task.id };
}

describe("an open pull request's checks, as the status read records them", () => {
  it("records failed checks by name for the head they ran on, keeps them over an unreadable read, and follows them when they pass", async () => {
    const { chat, github, row, status, head, start, id } = await setUp();
    let restarted: ProjectChat | undefined;
    try {
      github.rollup = [run("semgrep", "FAILURE"), run("unit tests", "SUCCESS"), run("gitleaks", "CANCELLED")];
      // `fixable`: the one that ran to its end and failed. A cancelled check stops the merge and is not one.
      const failed = { state: "failed", headSha: head(), failed: ["semgrep", "gitleaks"], fixable: ["semgrep"] };
      expect((await status()).pr).toMatchObject({ state: "open", conflicted: false, mergeableHead: head(), checks: failed });
      // One question to GitHub carries both answers, and the list's row has what the status read found.
      expect(github.views.at(-1)).toBe("number,url,state,baseRefName,mergeable,headRefOid,mergedAt,mergeCommit,statusCheckRollup");
      expect((await row())?.pr?.checks).toEqual(failed);
      // It is saved with the task: a Bridge started again knows it before it has asked GitHub anything.
      restarted = start();
      expect((await restarted.listSessions("proj")).find((s) => s.id === id)?.pr?.checks).toEqual(failed);
      await restarted.dispose();
      restarted = undefined;

      // GitHub cannot be read: a known failure is not forgotten, and is not turned into a pass.
      github.readable = false;
      expect((await status()).pr?.checks).toEqual(failed);
      github.readable = true;
      github.rollup = "not a list";
      expect((await status()).pr?.checks).toEqual(failed);

      // Run again: still going, then passed.
      github.rollup = [run("semgrep", null), run("unit tests", "SUCCESS")];
      expect((await status()).pr?.checks).toEqual({ state: "pending", headSha: head(), failed: [] });
      github.rollup = [run("semgrep", "SUCCESS"), run("unit tests", "SUCCESS")];
      expect((await status()).pr?.checks).toEqual({ state: "passed", headSha: head(), failed: [] });
      expect((await row())?.pr?.checks?.state).toBe("passed");
    } finally {
      await restarted?.dispose();
      await chat.dispose();
    }
  }, 60_000);
});

describe("a merge GitHub refuses in words that sound like a conflict", () => {
  const POLICY = "Pull request #21 is not mergeable: the base branch policy prohibits the merge.";

  it("is not called a conflict when GitHub says the pull request is mergeable", async () => {
    const { chat, github, target, row, status } = await setUp();
    try {
      github.rollup = [run("semgrep", "FAILURE")];
      github.refuse = POLICY;
      // The person was asked about the failed check and chose to merge; a rule on the base refuses it.
      await expect(chat.openPr(target, { merge: true, overChecks: true })).rejects.toMatchObject({
        status: 409, detail: { mergeRefusal: "protected" },
        message: "Pull request #21 was not merged: a rule on main does not allow it yet (a required check or approval is missing). Open the pull request to see which rule, and merge once it is met. Meridian does not go round a branch rule.",
      });
      expect(github.merges).toBe(1);
      expect((await row())?.pr).toMatchObject({ state: "open", conflicted: false, mergeError: POLICY });
      // The refusal stays on record with the checks beside it: nothing tells the person to resolve a conflict.
      const seen = (await status()).pr;
      expect(seen).toMatchObject({ conflicted: false, mergeError: POLICY, checks: { state: "failed", failed: ["semgrep"] } });
      expect(JSON.stringify(seen)).not.toMatch(/merge conflicts|Resolve conflicts/i);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it.each([["says it conflicts", "CONFLICTING" as const], ["is still working it out", "UNKNOWN" as const]])(
    "stays a conflict while GitHub %s, and the mark goes only when GitHub says mergeable", async (_name, mergeable) => {
      const { chat, github, target, row, status } = await setUp();
      try {
        // The status read before the press saw a mergeable pull request; the merge is refused after it.
        expect((await status()).pr?.conflicted).toBe(false);
        github.refuse = "Pull request #21 is not mergeable: the merge commit cannot be cleanly created.";
        const press = chat.openPr(target, { merge: true });
        github.mergeable = mergeable;
        await expect(press).rejects.toMatchObject({ status: 409, message: "Pull request #21 has merge conflicts. Use Resolve conflicts to fix them." });
        expect((await row())?.pr).toMatchObject({ conflicted: true });
        // Unknown is not success: a read that cannot say leaves the conflict and its message in place.
        github.mergeable = "UNKNOWN";
        expect((await status()).pr).toMatchObject({ conflicted: true, mergeError: expect.any(String) });
        github.readable = false;
        expect((await status()).pr).toMatchObject({ conflicted: true });
        github.readable = true;
        github.mergeable = "CONFLICTING";
        expect((await status()).pr).toMatchObject({ conflicted: true });
        // GitHub now says it can merge: the conflict and its message both go.
        github.mergeable = "MERGEABLE";
        const recovered = (await status()).pr;
        expect(recovered?.conflicted).toBe(false);
        expect(recovered?.mergeError).toBeUndefined();
        expect((await row())?.pr?.mergeError).toBeUndefined();
      } finally {
        await chat.dispose();
      }
    }, 60_000);
});

const BASE_MODIFIED = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";

describe("Merge PR, pressed by a person, and the pull request's checks", () => {
  it("does not merge over a failed check until the person has chosen to", async () => {
    const { chat, github, target, row, head } = await setUp();
    try {
      github.rollup = [run("security mistakes (semgrep)", "FAILURE"), run("unit tests", "SUCCESS")];
      const short = head().slice(0, 7);
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({
        status: 409, detail: { mergeHeld: "failed" },
        message: `Pull request #21 was not merged: its checks failed on commit ${short} (security mistakes (semgrep)). Send the failed checks to the task, or press Merge PR again and choose to merge anyway.`,
      });
      // Nothing was asked of GitHub, nothing was refused, and the row has the checks the press just read.
      expect(github.merges).toBe(0);
      const held = (await row())?.pr;
      expect(held).toMatchObject({ state: "open", checks: { state: "failed", headSha: head(), failed: ["security mistakes (semgrep)"] } });
      expect(held?.mergeError).toBeUndefined();
      // Asked and answered: the same press, with the choice, merges.
      await chat.openPr(target, { merge: true, overChecks: true });
      expect(github.merges).toBe(1);
      expect((await row())?.pr?.state).toBe("merged");
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("does not merge while checks are still running, and merges once they have passed", async () => {
    const { chat, github, target, row, head } = await setUp();
    try {
      github.rollup = [run("semgrep", null), run("unit tests", "SUCCESS")];
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({
        status: 409, detail: { mergeHeld: "pending" }, message: expect.stringContaining(`its checks are still running on commit ${head().slice(0, 7)}`),
      });
      expect(github.merges).toBe(0);
      expect((await row())?.pr?.checks).toMatchObject({ state: "pending", headSha: head() });
      github.rollup = [run("semgrep", "SUCCESS"), run("unit tests", "SUCCESS")];
      await chat.openPr(target, { merge: true });
      expect(github.merges).toBe(1);
      // Nothing was pushed, so the merge is not pinned to a commit Meridian made.
      expect(github.mergeArgs[0]).toEqual(["--squash"]);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("after bringing the base in, stops and says the checks start again on the new commit", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      const reviewed = head();
      // Every check passed on the commit the person saw; the push of the base merge makes another commit.
      github.rollupFor = (sha) => sha === reviewed ? [run("semgrep", "SUCCESS")] : [];
      moveBase();
      const press = chat.openPr(target, { merge: true });
      await expect(press).rejects.toMatchObject({ status: 409, detail: { mergeHeld: "restarted" } });
      const pushed = head();
      expect(pushed).not.toBe(reviewed);
      await expect(press).rejects.toMatchObject({
        message: `Pull request #21 was not merged: Meridian brought main into the task's branch and pushed it as commit ${pushed.slice(0, 7)}, so GitHub's checks start again on that commit. Press Merge PR again when they finish.`,
      });
      expect(github.merges).toBe(0);
      // The task's screen shows them as running on the new commit, and no refusal is on record.
      const held = (await row())?.pr;
      expect(held).toMatchObject({ state: "open", headSha: pushed, checks: { state: "pending", headSha: pushed } });
      expect(held?.mergeError).toBeUndefined();

      // Still running at the next press: held again, as running. Passed: merged.
      github.rollupFor = () => [run("semgrep", null)];
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ detail: { mergeHeld: "pending" } });
      github.rollupFor = () => [run("semgrep", "SUCCESS")];
      await chat.openPr(target, { merge: true });
      expect(github.merges).toBe(1);
      expect((await row())?.pr?.state).toBe("merged");
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("drops an earlier commit's refusal when a later press pushes a new commit and is held for its checks", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      const reviewed = head();
      github.rollupFor = (sha) => sha === reviewed ? [run("semgrep", "SUCCESS")] : [];
      github.refuse = BASE_MODIFIED;
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ detail: { mergeRefusal: "base_modified" } });
      expect((await row())?.pr?.mergeError).toBe(BASE_MODIFIED);

      github.refuse = "";
      moveBase();
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ status: 409, detail: { mergeHeld: "restarted" } });
      const held = (await row())?.pr;
      expect(held).toMatchObject({ state: "open", headSha: head(), checks: { state: "pending", headSha: head() } });
      expect(held?.mergeError).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("after bringing the base in, a failing check of the new commit is not merged over either", async () => {
    const { chat, github, target, head, moveBase } = await setUp();
    try {
      const reviewed = head();
      github.rollupFor = (sha) => sha === reviewed ? [run("semgrep", "SUCCESS")] : [run("semgrep", "FAILURE")];
      moveBase();
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ status: 409, detail: { mergeHeld: "failed" } });
      expect(github.merges).toBe(0);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("in a repository that runs no checks, brings the base in and merges exactly the commit it pushed", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      const before = head();
      moveBase();
      // GitHub shows the old head for two reads after the push: the merge waits for it to catch up.
      github.staleHead = before;
      const pressed = chat.openPr(target, { merge: true });
      // The first read happens before the push; the stale ones are those after it.
      github.staleReads = 3;
      await pressed;
      expect(github.merges).toBe(1);
      expect(github.mergeArgs[0]?.[0]).toBe("--squash");
      expect(github.mergeArgs[0]?.[1]).toBe("--match-head-commit");
      expect(github.mergeArgs[0]?.[2]).toMatch(/^[0-9a-f]{40}$/);
      expect(github.mergeArgs[0]?.[2]).not.toBe(before);
      expect((await row())?.pr?.state).toBe("merged");
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("does not ask for a merge while GitHub has not taken in Meridian's push, and gives up asking after a bounded number of reads", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      github.staleHead = head();
      moveBase();
      const pressed = chat.openPr(target, { merge: true });
      github.staleReads = 1000;
      await expect(pressed).rejects.toMatchObject({
        status: 409, detail: { mergeHeld: "unseen" }, message: expect.stringMatching(/GitHub has not taken that push in yet\. Press Merge PR again in a moment\.$/),
      });
      expect(github.merges).toBe(0);
      // One read before the push, then the bounded reads after it (each asked with the checks).
      expect(1000 - github.staleReads).toBeLessThanOrEqual(7);
      expect((await row())?.pr?.mergeError).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  }, 60_000);
});

describe("a merge GitHub refuses because it has not caught up", () => {
  it("is asked for again and merges", async () => {
    const { chat, github, target, row } = await setUp();
    try {
      github.refusals = [BASE_MODIFIED, BASE_MODIFIED];
      await chat.openPr(target, { merge: true });
      expect(github.merges).toBe(3);
      expect((await row())?.pr?.state).toBe("merged");
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("is asked for a bounded number of times, then said in Meridian's words with the next step", async () => {
    const { chat, github, target, row } = await setUp();
    try {
      github.refuse = BASE_MODIFIED;
      const pressed = chat.openPr(target, { merge: true });
      await expect(pressed).rejects.toMatchObject({
        status: 409, detail: { mergeRefusal: "base_modified" },
        message: "Pull request #21 was not merged: GitHub was still taking in a change to the branch or to main when the merge was asked for. Nothing is wrong with the pull request. Press Merge PR again.",
      });
      await expect(pressed).rejects.not.toMatchObject({ message: expect.stringMatching(/GraphQL|mergePullRequest/) });
      expect(github.merges).toBe(3);
      // What GitHub said is kept as it was said, for the details line; it is not a conflict.
      expect((await row())?.pr).toMatchObject({ state: "open", conflicted: false, mergeError: BASE_MODIFIED });
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("asks only once when the refusal is not one that passes by itself", async () => {
    const { chat, github, target } = await setUp();
    try {
      github.refuse = "GraphQL: At least 1 approving review is required by reviewers with write access. (mergePullRequest)";
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ status: 409, detail: { mergeRefusal: "protected" } });
      expect(github.merges).toBe(1);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("stops saying a merge was refused for a required check once the checks have passed", async () => {
    const { chat, github, target, row, status } = await setUp();
    try {
      const REQUIRED = 'GraphQL: Required status check "semgrep" is expected. (mergePullRequest)';
      github.refuse = REQUIRED;
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ detail: { mergeRefusal: "checks_running" } });
      github.rollup = [run("semgrep", null)];
      expect((await status()).pr).toMatchObject({ mergeError: REQUIRED, checks: { state: "pending" } });
      github.rollup = [run("semgrep", "SUCCESS")];
      expect((await status()).pr?.mergeError).toBeUndefined();
      expect((await row())?.pr?.mergeError).toBeUndefined();
      // Any other refusal stays on record until the next merge or push.
      github.refuse = BASE_MODIFIED;
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ detail: { mergeRefusal: "base_modified" } });
      expect((await status()).pr?.mergeError).toBe(BASE_MODIFIED);
    } finally {
      await chat.dispose();
    }
  }, 60_000);
});
