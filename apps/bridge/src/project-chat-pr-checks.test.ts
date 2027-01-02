import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MERGE_WAIT_CANCELLED, ProjectChat } from "./project-chat.js";
import { TaskAutomation } from "./project-chat/automation.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { TRANSCRIPTS_DIR_NAME, transcriptFileName } from "./project-chat/store.js";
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

async function setUp(opts: { open?: boolean; automation?: Record<string, string>; deps?: Record<string, unknown> } = {}) {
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
  const modeFile = join(root, "cli-mode.json");
  writeFileSync(script, `
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const say = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const modePath = ${JSON.stringify(modeFile)};
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    say({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: "interrupted", session_id: "sess-pr" });
    return;
  }
  if (msg.type !== "user") return;
  let mode = {};
  if (existsSync(modePath)) {
    try { mode = JSON.parse(readFileSync(modePath, "utf8")); } catch {}
    if (mode.once) try { unlinkSync(modePath); } catch {}
  }
  if (mode.writeFile) writeFileSync(join(process.cwd(), mode.writeFile.name), mode.writeFile.content);
  say({ type: "system", subtype: "init", session_id: "sess-pr", cwd: process.cwd() });
  const text = mode.text ?? "Cart totals\\n\\nAdds the totals.";
  say({ type: "assistant", message: { id: "m1", content: [{ type: "text", text }] } });
  const finish = () => {
    if (mode.outcome === "failed") {
      say({ type: "result", subtype: "error_during_execution", is_error: true, errors: [mode.error ?? "Repair turn crashed"], session_id: "sess-pr" });
    } else if (mode.outcome === "interrupted") {
      say({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: "interrupted", session_id: "sess-pr" });
    } else {
      say({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess-pr" });
    }
  };
  if (mode.hangMs) setTimeout(finish, mode.hangMs);
  else finish();
});
`, "utf8");
  const setCliMode = (mode: {
    outcome?: "success" | "failed" | "interrupted";
    error?: string;
    text?: string;
    writeFile?: { name: string; content: string };
    hangMs?: number;
    once?: boolean;
  } | null) => {
    if (!mode) rmSync(modeFile, { force: true });
    else writeFileSync(modeFile, JSON.stringify(mode), "utf8");
  };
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
    /** Closed on GitHub without being merged. */
    closed: false,
    views: [] as string[],
    /** How many more reads still show `staleHead` as the pull request's head: a push GitHub has not taken in. */
    staleReads: 0,
    staleHead: "",
    /** The checks of a head, when they differ from one head to the next. */
    rollupFor: null as ((head: string) => unknown) | null,
    /** Whether the branch has a pull request yet. A task that has none gets one from `gh pr create`. */
    exists: opts.open !== false,
    /** What `gh pr create` is refused with, when it is. */
    createRefused: "",
    /** Every `gh run rerun` that was asked for, as it was asked. */
    reruns: [] as string[][],
    rerunRefused: false,
    /** What GitHub does once it has taken a rerun: the checks run again. */
    onRerun: null as (() => void) | null,
    /** The base branch's latest commits, newest first, each with its checks; null when that cannot be read. */
    base: null as { oid: string; checks: unknown[] }[] | null,
    baseReads: [] as string[][],
  };
  const head = () => git(["for-each-ref", "--format=%(objectname)", "refs/heads/task/"], origin).split(/\r?\n/).filter(Boolean)[0] ?? "";
  const gh: GitRunner = async (args) => {
    if (args[0] === "pr" && args[1] === "create") {
      if (github.createRefused) return { code: 1, stdout: "", stderr: github.createRefused };
      github.exists = true;
      return { code: 0, stdout: `${URL}\n`, stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      if (!github.exists) return { code: 1, stdout: "", stderr: "no pull requests found for branch" };
      github.views.push(args[4] ?? "");
      if (!github.readable) return { code: 1, stdout: "", stderr: "gh: could not reach GitHub" };
      const shown = github.staleReads > 0 ? github.staleHead : github.merged ? github.staleHead || head() : head();
      if (github.staleReads > 0) github.staleReads -= 1;
      return { code: 0, stdout: JSON.stringify({
        number: 21, url: URL, state: github.merged ? "MERGED" : github.closed ? "CLOSED" : "OPEN", baseRefName: "main", mergeable: github.mergeable, headRefOid: shown,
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
    if (args[0] === "run" && args[1] === "rerun") {
      github.reruns.push(args.slice(2));
      if (github.rerunRefused) return { code: 1, stdout: "", stderr: "run 555 cannot be rerun; its workflow file may be broken" };
      github.onRerun?.();
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "api" && args[1] === "graphql") {
      github.baseReads.push(args.slice(2));
      if (!github.base) return { code: 1, stdout: "", stderr: "gh: could not reach GitHub" };
      const nodes = github.base.map((commit) => ({ oid: commit.oid, statusCheckRollup: { contexts: { nodes: commit.checks } } }));
      return { code: 0, stdout: JSON.stringify({ data: { repository: { ref: { target: { history: { nodes } } } } } }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  const start = () => new ProjectChat(dataDir, {
    spawnCli, gh, mergeRetryDelayMs: 0, findProcessesInFolder: noProcesses, closeRetryDelayMs: 0, ...opts.deps,
    ...(opts.automation ? { projectSettings: async () => ({ automation: opts.automation }) } : {}),
  } as never);
  const chat = start();
  const task = await chat.createSession({ key: "proj", folder: repo }, { title: "Cart totals" });
  writeFileSync(join(task.folder!, "cart.txt"), "totals\n");
  git(["add", "-A"], task.folder!);
  git(["commit", "-q", "-m", "totals"], task.folder!);
  const target = { key: "proj", folder: task.folder!, session: task.id };
  const row = async () => (await chat.listSessions("proj")).find((s) => s.id === task.id);
  if (opts.open !== false) {
    await chat.openPr(target, { merge: false });
    for (let i = 0; i < 100; i++) {
      const seen = await row();
      if (seen && !seen.running && seen.pr?.state === "open") break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const status = async () => (await chat.projectStatus({ key: "proj", folder: repo }, task.id)).task!;
  /** Lands a commit on `main` at origin, so the task's branch is behind its base. */
  const moveBase = () => {
    writeFileSync(join(repo, "other.txt"), `${Date.now()}\n`);
    git(["add", "-A"], repo);
    git(["commit", "-q", "-m", "another task landed"], repo);
    git(["push", "-q", "origin", "main"], repo);
  };
  /** Meridian's own lines in the task's conversation, as saved. */
  const notices = () => {
    const file = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName(`proj\u0000${task.id}`));
    // Nothing is saved before the first line of the conversation is.
    if (!existsSync(file)) return [];
    return (JSON.parse(readFileSync(file, "utf8")) as { role: string; text: string }[])
      .filter((message) => message.role === "notice").map((message) => message.text);
  };
  return { chat, github, target, row, status, head, start, moveBase, notices, id: task.id, setCliMode };
}

const RECHECK_MS = 250;
/** Long enough for a waiting merge to have been read again at least once. */
const aRecheck = () => new Promise((r) => setTimeout(r, RECHECK_MS * 2));

/** The part of the Bridge that makes a remembered merge: it is told when something happens to a task, as
 *  the running Bridge tells it. No review is ever read for a merge a person asked for, so none is offered. */
function attach(chat: ProjectChat, timing: { recheckMs?: number; settleMs?: number; baseRecheckMs?: number } = {}) {
  const noReviews = {
    activeRuns: 0,
    snapshot: async () => { throw new Error("a merge a person asked for reads no review"); },
    start: async () => { throw new Error("a merge a person asked for starts no review"); },
  };
  // The re-read while a merge waits is far apart enough for one look at the task to end before the next.
  const automation = new TaskAutomation(chat, noReviews as never, { recheckMs: RECHECK_MS, settleMs: 0, ...timing });
  chat.addTaskSettledListener((projectKey, session) => automation.notify(projectKey, session));
  return automation;
}

async function until(what: string, done: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${what}`);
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

describe("unfinished checks of a task nobody has open", () => {
  // Only the task list is read here: no Details panel, and no automation, asks about the pull request.
  it("are asked about again behind the task list, which then shows that they finished", async () => {
    const { chat, github, row, status, head } = await setUp({ deps: { pendingChecksRecheckMs: 0 } });
    try {
      github.rollup = [run("unit tests", null)];
      expect((await status()).pr?.checks).toEqual({ state: "pending", headSha: head(), failed: [] });
      github.rollup = [run("unit tests", "SUCCESS")];
      await until("the list shows the checks passed", async () => (await row())?.pr?.checks?.state === "passed");
      // Finished checks are not asked about again by the list.
      await new Promise((r) => setTimeout(r, 100));
      const asked = github.views.length;
      for (let i = 0; i < 3; i++) await row();
      await new Promise((r) => setTimeout(r, 100));
      expect(github.views.length).toBe(asked);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("end with the pull request when it is closed on GitHub, which is said once and survives a restart", async () => {
    const { chat, github, row, status, head, start, notices, id } = await setUp({ deps: { pendingChecksRecheckMs: 0 } });
    let restarted: ProjectChat | undefined;
    const closed = { number: 21, url: URL, state: "closed", base: "main", headSha: head() };
    const said = () => notices().filter((text) => text === "Pull request #21 was closed without being merged.");
    try {
      github.rollup = [run("unit tests", null)];
      expect((await status()).pr?.checks?.state).toBe("pending");
      github.closed = true;
      await until("the list shows the pull request closed", async () => (await row())?.pr?.state === "closed");
      expect((await row())?.pr).toEqual(closed);
      expect((await status()).pr).toEqual(closed);
      await until("the conversation says so", () => said().length > 0);
      // Nothing is left to ask GitHub about it.
      const asked = github.views.length;
      for (let i = 0; i < 3; i++) await row();
      await new Promise((r) => setTimeout(r, 100));
      expect(github.views.length).toBe(asked);
      expect(said()).toHaveLength(1);
      restarted = start();
      expect((await restarted.listSessions("proj")).find((s) => s.id === id)?.pr).toEqual(closed);
    } finally {
      await restarted?.dispose();
      await chat.dispose();
    }
  }, 60_000);

  it("end a merge that waited for them when the pull request is closed", async () => {
    const { chat, github, target, row, status, notices } = await setUp();
    try {
      github.rollup = [run("unit tests", null)];
      expect(await chat.openPr(target, { merge: true })).toMatchObject({ waitingForChecks: true });
      github.closed = true;
      await status();
      const after = await row();
      expect(after?.pr?.state).toBe("closed");
      expect(after?.mergeWhenChecksPass).toBeUndefined();
      await until("the conversation says so", () => notices().some((text) => text.startsWith(MERGE_WAIT_CANCELLED)));
      expect(github.merges).toBe(0);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("are asked about at most once in each interval, however often the list is read", async () => {
    const { chat, github, row, status } = await setUp();
    try {
      github.rollup = [run("unit tests", null)];
      expect((await status()).pr?.checks?.state).toBe("pending");
      const asked = github.views.length;
      for (let i = 0; i < 5; i++) {
        await row();
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(github.views.length).toBe(asked + 1);
      expect((await row())?.pr?.checks?.state).toBe("pending");
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("are marked overdue when they never finish, which a restart keeps and a finished run clears", async () => {
    const { chat, github, row, status, head, start, id } = await setUp({ deps: { pendingChecksRecheckMs: 0, pendingChecksOverdueMs: 0 } });
    let restarted: ProjectChat | undefined;
    try {
      github.rollup = [run("unit tests", null)];
      // The first reading starts the count: nothing is overdue yet.
      expect((await status()).pr?.checks).toEqual({ state: "pending", headSha: head(), failed: [] });
      await until("the list says the checks are overdue", async () => (await row())?.pr?.checks?.overdue === true);
      expect((await row())?.pr?.checks).toEqual({ state: "pending", headSha: head(), failed: [], overdue: true });
      restarted = start();
      expect((await restarted.listSessions("proj")).find((s) => s.id === id)?.pr?.checks).toMatchObject({ state: "pending", overdue: true });
      await restarted.dispose();
      restarted = undefined;
      github.rollup = [run("unit tests", "SUCCESS")];
      expect((await status()).pr?.checks).toEqual({ state: "passed", headSha: head(), failed: [] });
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

  it("does not merge while checks are still running: the merge is remembered for that commit, and a press once they have passed merges", async () => {
    const { chat, github, target, row, head } = await setUp();
    try {
      github.rollup = [run("semgrep", null), run("unit tests", "SUCCESS")];
      // Nothing is refused and nothing merges: the answer says the merge is waiting for the checks.
      expect(await chat.openPr(target, { merge: true })).toEqual({
        waitingForChecks: true,
        message: `Waiting for checks: the checks of pull request #21 are still running on commit ${head().slice(0, 7)}. Meridian merges it when they pass; nothing is needed from you.`,
      });
      expect(github.merges).toBe(0);
      const checkedHead = head();
      expect((await row())?.pr?.checks).toMatchObject({ state: "pending", headSha: checkedHead });
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: checkedHead });
      github.rollup = [run("semgrep", "SUCCESS"), run("unit tests", "SUCCESS")];
      await chat.openPr(target, { merge: true });
      expect(github.merges).toBe(1);
      // Every merge is pinned to the commit whose checks were read, even when nothing was pushed.
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", checkedHead]);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("after bringing the base in, does not merge and says the checks start again on the new commit", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      const reviewed = head();
      // Every check passed on the commit the person saw; the push of the base merge makes another commit.
      github.rollupFor = (sha) => sha === reviewed ? [run("semgrep", "SUCCESS")] : [];
      moveBase();
      const answer = await chat.openPr(target, { merge: true });
      const pushed = head();
      expect(pushed).not.toBe(reviewed);
      // Not merged and not refused: the merge now waits for the checks of the commit Meridian pushed.
      expect(answer).toEqual({
        waitingForChecks: true,
        message: `Waiting for checks: Meridian brought main into the task's branch and pushed it as commit ${pushed.slice(0, 7)}, so the checks of pull request #21 start again on that commit. Meridian merges it when they pass; nothing is needed from you.`,
      });
      expect(github.merges).toBe(0);
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: pushed });
      // The task's screen shows them as running on the new commit, and no refusal is on record.
      const held = (await row())?.pr;
      expect(held).toMatchObject({ state: "open", headSha: pushed, checks: { state: "pending", headSha: pushed } });
      expect(held?.mergeError).toBeUndefined();

      // Still running at the next press: still waiting, and still nothing merged. Passed: merged.
      github.rollupFor = () => [run("semgrep", null)];
      expect(await chat.openPr(target, { merge: true })).toMatchObject({ waitingForChecks: true });
      expect(github.merges).toBe(0);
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
      expect(await chat.openPr(target, { merge: true })).toMatchObject({ waitingForChecks: true });
      const held = (await row())?.pr;
      expect(held).toMatchObject({ state: "open", headSha: head(), checks: { state: "pending", headSha: head() } });
      expect(held?.mergeError).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("after bringing the base in, a failing check of the new commit is not merged over either", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      const reviewed = head();
      github.rollupFor = (sha) => sha === reviewed ? [run("semgrep", "SUCCESS")] : [run("semgrep", "FAILURE")];
      moveBase();
      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({ status: 409, detail: { mergeHeld: "failed" } });
      expect(github.merges).toBe(0);
      // A failed check is not waited on: nothing is remembered, and the person is asked.
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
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

  it("does not ask for a merge while GitHub has not taken in Meridian's push, gives up asking after a bounded number of reads, and waits", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    try {
      github.staleHead = head();
      moveBase();
      const pressed = chat.openPr(target, { merge: true });
      github.staleReads = 1000;
      // Nothing is asked of GitHub's merge, and the person is not asked to press again: the merge waits.
      expect(await pressed).toMatchObject({ waitingForChecks: true, message: expect.stringContaining("Meridian merges it when they pass") });
      expect(github.merges).toBe(0);
      expect((await row())?.mergeWhenChecksPass?.head).toMatch(/^[0-9a-f]{40}$/);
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

describe("a merge a person asked for waits for the pull request's checks", () => {
  it("Ship & Merge, pressed once: opens the pull request, merges nothing while its checks run, and merges by itself when they pass", async () => {
    const { chat, github, target, row, head, notices } = await setUp({ open: false });
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      // Every automation setting is off, and no review exists: the press is the whole authority.
      expect((await row())?.automation?.values).toMatchObject({ autoMerge: "off", autoReview: "off" });
      const answer = await chat.openPr(target);
      expect(answer).toEqual({ waitingForChecks: true, message: expect.stringContaining("Waiting for checks: a pull request is being opened") });
      await until("the pull request to open", async () => { const seen = await row(); return Boolean(seen && !seen.running && seen.pr?.state === "open"); });
      const waiting = await row();
      expect(waiting?.mergeWhenChecksPass).toMatchObject({ head: head() });
      // The turn that opened it did not merge, and neither do the re-reads while a check is running.
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      expect((await row())?.automationStatus).toMatchObject({ state: "waiting_checks" });
      expect(notices()).toContain(`Pull request #21 is open: ${URL} It is merged by itself once its checks have passed.`);

      github.rollup = [run("semgrep", "SUCCESS")];
      await until("the merge", () => github.merges === 1);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
      // Exactly the commit the press was for.
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", waiting!.mergeWhenChecksPass!.head]);
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
      expect(notices().some((text) => text.startsWith("Merging pull request #21") && text.endsWith("as you asked: its checks passed."))).toBe(true);
      // Nothing was switched on by the press.
      expect((await row())?.automation?.values).toMatchObject({ autoMerge: "off", autoReview: "off", autoSendFindings: "off" });
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("in a repository with no checks, Ship & Merge stops and says no checks ran, and Merge PR then merges", async () => {
    const { chat, github, target, row, notices } = await setUp({ open: false });
    const automation = attach(chat, { settleMs: 400 });
    try {
      github.rollup = [];
      await chat.openPr(target);
      await until("the stop", async () => Boolean((await row())?.automationPaused));
      expect(github.merges).toBe(0);
      const reason = "No checks ran on pull request #21, so Meridian did not merge it.";
      expect((await row())?.automationPaused).toMatchObject({ by: "automation", reason, cause: { kind: "no_checks", pr: 21 } });
      expect(notices().filter((text) => text.includes(reason))).toHaveLength(1);
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      // By hand it works as it always did: one press.
      await chat.openPr(target, { merge: true });
      expect(github.merges).toBe(1);
      expect((await row())?.pr?.state).toBe("merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("watches again after Resume automation, and stops again with the same words when still no checks run", async () => {
    const { chat, github, target, row, notices, id } = await setUp({ open: false });
    const automation = attach(chat, { settleMs: 200 });
    try {
      github.rollup = [];
      await chat.openPr(target);
      await until("the stop", async () => Boolean((await row())?.automationPaused));
      await chat.setTaskAutomationPaused("proj", id, null);
      await until("the second stop", async () => notices().filter((text) => text.includes("No checks ran on pull request #21")).length === 2);
      await until("the pause", async () => (await row())?.automationPaused?.cause?.kind === "no_checks");
      expect(github.merges).toBe(0);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("where the project allows a merge without checks, merges after the short settle time and not at once", async () => {
    const { chat, github, target, row, notices } = await setUp({ open: false, automation: { mergeWithoutChecks: "on" } });
    const automation = attach(chat, { settleMs: 1500 });
    try {
      github.rollup = [];
      await chat.openPr(target);
      await until("the pull request to open", async () => { const seen = await row(); return Boolean(seen && !seen.running && seen.pr?.state === "open"); });
      // A commit that has only just reached GitHub shows no checks before they register: not merged yet.
      await automation.idle();
      expect(github.merges).toBe(0);
      const since = Date.parse((await row())!.mergeWhenChecksPass!.since);
      await until("the merge", () => github.merges === 1);
      expect(Date.now() - since).toBeGreaterThanOrEqual(1500);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
      expect(notices().some((text) => text.endsWith("as you asked: GitHub reports no checks for it, which this project allows."))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("Merge PR on an open pull request whose checks are running: one press, and it merges when they pass", async () => {
    const { chat, github, target, row, head } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      const pressedAt = head();
      expect(await chat.openPr(target, { merge: true })).toMatchObject({ waitingForChecks: true });
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      github.rollup = [run("semgrep", "SUCCESS")];
      await until("the merge", () => github.merges === 1);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", pressedAt]);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("after a sync with the base restarts the checks, goes on by itself for the commit Meridian pushed", async () => {
    const { chat, github, target, row, head, moveBase } = await setUp();
    const automation = attach(chat);
    try {
      const reviewed = head();
      let passed = false;
      github.rollupFor = (sha) => sha === reviewed || passed ? [run("semgrep", "SUCCESS")] : [run("semgrep", null)];
      moveBase();
      expect(await chat.openPr(target, { merge: true })).toMatchObject({ waitingForChecks: true });
      const pushed = head();
      expect(pushed).not.toBe(reviewed);
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      // Meridian's own merge of the base is not "new work": the merge is still remembered, for that commit.
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: pushed });
      passed = true;
      // No second press.
      await until("the merge", () => github.merges === 1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", pushed]);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("survives a Bridge restart while it waits", async () => {
    const first = await setUp();
    const { github, target, head, start, id } = first;
    const before = attach(first.chat);
    github.rollup = [run("semgrep", null)];
    const pressedAt = head();
    expect(await first.chat.openPr(target, { merge: true })).toMatchObject({ waitingForChecks: true });
    await before.stop();
    await first.chat.dispose();
    expect(github.merges).toBe(0);

    const chat = start();
    const automation = attach(chat);
    try {
      const row = async () => (await chat.listSessions("proj")).find((s) => s.id === id);
      // Read from disk: the press is still there, for the same commit.
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: pressedAt });
      // The pass a Bridge makes over every task once it has started.
      automation.notifyAll();
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      github.rollup = [run("semgrep", "SUCCESS")];
      await until("the merge", () => github.merges === 1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", pressedAt]);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("never merges after a check fails, stops with the check named, and goes on when that check passes on a rerun", async () => {
    const { chat, github, target, row, status, head, notices } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null), run("unit tests", "SUCCESS")];
      await chat.openPr(target, { merge: true });
      github.rollup = [run("semgrep", "FAILURE"), run("unit tests", "SUCCESS")];
      await until("the stop", async () => Boolean((await row())?.automationPaused));
      const stopped = await row();
      expect(stopped?.automationPaused).toMatchObject({
        by: "automation", reason: "Checks failed on pull request #21: semgrep.", cause: { kind: "checks_failed", pr: 21, head: head(), failed: ["semgrep"] },
      });
      // Still remembered, and still not merged, however often the task is looked at.
      expect(stopped?.mergeWhenChecksPass).toMatchObject({ head: head() });
      automation.notify("proj", target.session);
      await automation.idle();
      expect(github.merges).toBe(0);

      // The check is run again on GitHub and passes. The next read of the pull request finds that.
      github.rollup = [run("semgrep", "SUCCESS"), run("unit tests", "SUCCESS")];
      await status();
      await until("the merge", () => github.merges === 1);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
      expect(notices().some((text) => text.startsWith("Automation resumed for this task: the checks that had failed on pull request #21 have passed"))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("a repair of the failed check is part of the same merge: its commit is merged once its checks pass", async () => {
    const { chat, github, target, row, head } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const failedAt = head();
      github.rollupFor = (sha) => sha === failedAt ? [run("semgrep", "FAILURE")] : [run("semgrep", "SUCCESS")];
      await until("the stop", async () => Boolean((await row())?.automationPaused));
      // The person hands the failure to the task, which commits a fix.
      writeFileSync(join(target.folder, "fix.txt"), "fixed\n");
      await chat.sendFailedChecks(target);
      await until("the merge", () => github.merges === 1);
      const repaired = github.mergeArgs[0]?.[2];
      expect(repaired).toMatch(/^[0-9a-f]{40}$/);
      expect(repaired).not.toBe(failedAt);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("is cancelled from the Pull Request card: checks that pass afterwards merge nothing", async () => {
    const { chat, github, target, row, status, notices } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      expect(chat.cancelMergeByPerson(target)).toBe(true);
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
      expect(notices().filter((text) => text.startsWith(MERGE_WAIT_CANCELLED))).toEqual([
        `${MERGE_WAIT_CANCELLED} you cancelled it. Press Merge PR when you want it merged.`,
      ]);
      github.rollup = [run("semgrep", "SUCCESS")];
      await status();
      automation.notify("proj", target.session);
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      expect((await row())?.pr?.state).toBe("open");
      // Nothing to cancel a second time.
      expect(chat.cancelMergeByPerson(target)).toBe(false);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("is cancelled by new work: a message whose reply commits ends it, in one line, and nothing merges", async () => {
    const { chat, github, target, row, status, notices } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const turnBefore = (await row())?.lastTurnAt;
      // A message that changes nothing leaves the merge waiting.
      chat.send(target, "what does this do?", []);
      await until("the reply", async () => { const seen = await row(); return Boolean(seen && !seen.running && seen.lastTurnAt !== turnBefore); });
      expect((await row())?.mergeWhenChecksPass).toBeDefined();

      // One that leads to a commit is not what the person asked to merge.
      const asked = (await row())?.lastTurnAt;
      writeFileSync(join(target.folder, "more.txt"), "one more thing\n");
      chat.send(target, "add one more thing", []);
      await until("the reply", async () => { const seen = await row(); return Boolean(seen && !seen.running && seen.lastTurnAt !== asked); });
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
      const said = notices().filter((text) => text.startsWith(MERGE_WAIT_CANCELLED));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/this reply committed new work \([0-9a-f]{7}\)\. Press Merge PR when you want it merged\.$/);

      github.rollup = [run("semgrep", "SUCCESS")];
      await status();
      automation.notify("proj", target.session);
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("is cancelled by Pause and by Stop, with every automation setting off", async () => {
    const { chat, github, target, row, notices, id } = await setUp();
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      await chat.setTaskAutomationPaused("proj", id, { reason: "Paused by you." });
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
      expect(notices()).toContain(`${MERGE_WAIT_CANCELLED} you paused the task.`);
      // The pause itself is kept, not only the cancelled merge.
      expect((await row())?.automationPaused?.reason).toBe("Paused by you.");

      await chat.setTaskAutomationPaused("proj", id, null);
      await chat.openPr(target, { merge: true });
      expect((await row())?.mergeWhenChecksPass).toBeDefined();
      await chat.pauseAutomationForPerson("proj", id, "You stopped the task.");
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
      expect(notices()).toContain(`${MERGE_WAIT_CANCELLED} you stopped the task.`);
      expect(github.merges).toBe(0);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("is for the commit the person saw: a copy that moved by hand ends it instead of merging something else", async () => {
    const { chat, github, target, row, notices } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      await automation.idle();
      writeFileSync(join(target.folder, "by-hand.txt"), "typed in a terminal\n");
      git(["add", "-A"], target.folder);
      git(["commit", "-q", "-m", "by hand"], target.folder);
      github.rollup = [run("semgrep", "SUCCESS")];
      automation.notify("proj", target.session);
      await until("the merge to be given up", async () => !(await row())?.mergeWhenChecksPass);
      await automation.idle();
      expect(github.merges).toBe(0);
      expect(notices().some((text) => text.startsWith(MERGE_WAIT_CANCELLED) && text.includes("not the commit you asked to merge"))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("a Ship & Merge whose pull request could not be opened leaves nothing waiting", async () => {
    const { chat, github, target, row, notices } = await setUp({ open: false });
    const automation = attach(chat);
    try {
      github.createRefused = "GraphQL: Resource not accessible by personal access token (createPullRequest)";
      await chat.openPr(target);
      await until("the refusal to be said", () => notices().some((text) => text.startsWith("The pull request could not be opened")));
      await until("the turn to end", async () => !(await row())?.running);
      await automation.idle();
      expect((await row())?.pr ?? null).toBeNull();
      expect((await row())?.mergeWhenChecksPass).toBeUndefined();
      expect(github.merges).toBe(0);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);
});

describe("a failed check is judged before the task is asked to fix it", () => {
  /** A check run of this repository's GitHub Actions, which can be run again. */
  const actionsRun = (name: string, conclusion: string | null, runId = 555) =>
    ({ ...run(name, conclusion), detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/9`, workflowName: "CI" });
  const said = (notices: () => string[], start: string) => notices().filter((text) => text.startsWith(start));

  it("runs it once more on GitHub, says so in one line, and merges when it passes: the task is never asked", async () => {
    const { chat, github, target, row, head, notices } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [actionsRun("unit tests", null), run("lint", "SUCCESS")];
      await chat.openPr(target, { merge: true });
      const at = head();
      github.onRerun = () => { github.rollup = [actionsRun("unit tests", null), run("lint", "SUCCESS")]; };
      github.rollup = [actionsRun("unit tests", "FAILURE"), run("lint", "SUCCESS")];
      await until("the rerun", () => github.reruns.length === 1);
      // Exactly the failed jobs of that run, in the pull request's own repository.
      expect(github.reruns).toEqual([["555", "--failed", "--repo", "github.com/o/r"]]);
      await automation.idle();
      expect(said(notices, "Merge when checks pass: The check")).toEqual([
        `Merge when checks pass: The check “unit tests” failed on pull request #21 at ${at.slice(0, 7)}. Running it once more on GitHub before anything else is done.`,
      ]);
      expect(github.merges).toBe(0);
      expect((await row())?.automationPaused ?? null).toBeNull();
      // From here it is a merge that waits for running checks, like any other.
      await until("the wait for the rerun", async () => (await row())?.automationStatus?.detail === "its checks are still running");

      github.rollup = [actionsRun("unit tests", "SUCCESS"), run("lint", "SUCCESS")];
      await until("the merge", () => github.merges === 1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", at]);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
      // No turn was spent on it and nobody was stopped for it.
      expect(github.reruns).toHaveLength(1);
      expect(github.baseReads).toEqual([]);
      expect(notices().some((text) => text.includes("sent the failed checks") || text.includes("paused"))).toBe(false);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("asks for the rerun once per commit, across a Bridge restart, and then holds the failure against the base branch", async () => {
    const first = await setUp();
    const { github, target, head, start, id } = first;
    const before = attach(first.chat);
    github.rollup = [actionsRun("unit tests", null)];
    await first.chat.openPr(target, { merge: true });
    const at = head();
    github.onRerun = () => { github.rollup = [actionsRun("unit tests", null)]; };
    github.rollup = [actionsRun("unit tests", "FAILURE")];
    await until("the rerun", () => github.reruns.length === 1);
    await before.stop();
    await first.chat.dispose();

    // The Bridge restarts while the rerun is running, and the rerun then fails as well.
    github.rollup = [actionsRun("unit tests", "FAILURE")];
    const chat = start();
    const automation = attach(chat);
    try {
      const row = async () => (await chat.listSessions("proj")).find((s) => s.id === id);
      automation.notifyAll();
      await until("the stop", async () => Boolean((await row())?.automationPaused));
      // Not asked again: the rerun is on the task's row for this commit.
      expect(github.reruns).toHaveLength(1);
      // The base branch was asked about, by name, with every value passed as a plain string.
      expect(github.baseReads).toHaveLength(1);
      expect(github.baseReads[0]).toEqual(expect.arrayContaining(["--hostname", "github.com", "owner=o", "name=r", "ref=refs/heads/main"]));
      expect(github.baseReads[0]).not.toContain("-F");
      // It could not be read, so the failure is the task's: with nothing switched on, it is reported and waits.
      expect((await row())?.automationPaused).toMatchObject({
        by: "automation", reason: "Checks failed on pull request #21: unit tests.", cause: { kind: "checks_failed", pr: 21, head: at, failed: ["unit tests"] },
      });
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: at });
      expect(github.merges).toBe(0);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("goes straight to the base branch when GitHub refuses the rerun; a check that fails there too makes the merge wait for the base, across a restart, and it goes on by itself when the base passes", async () => {
    const { chat, github, target, row, head, start, notices, moveBase, id } = await setUp({ automation: { autoSendFindings: "blockers" } });
    const automation = attach(chat, { baseRecheckMs: RECHECK_MS });
    let restarted: ProjectChat | undefined;
    try {
      github.rollup = [actionsRun("unit tests", null)];
      await chat.openPr(target, { merge: true });
      const at = head();
      github.rerunRefused = true;
      // main's newest commit is still being checked; the one before it finished, with the same check red.
      github.base = [
        { oid: "b".repeat(40), checks: [run("unit tests", null)] },
        { oid: "c".repeat(40), checks: [run("unit tests", "FAILURE"), run("lint", "SUCCESS")] },
      ];
      github.rollup = [actionsRun("unit tests", "FAILURE"), run("lint", "SUCCESS")];
      await until("the wait for the base", async () => (await row())?.automationStatus?.state === "waiting_base");
      expect(github.reruns).toHaveLength(1);
      const waiting = await row();
      // Nobody is asked anything: no pause, no question, and nothing was sent to the task although sending
      // back is on. The merge is still asked for.
      expect(waiting?.automationPaused ?? null).toBeNull();
      expect(waiting?.pr?.checksSent).toBeUndefined();
      expect(waiting?.pr?.checksOnBase).toEqual({ headSha: at, base: "main", failed: ["unit tests"], waiting: expect.any(String) });
      expect(waiting?.automationStatus).toEqual({ state: "waiting_base", detail: "main" });
      expect(waiting?.mergeWhenChecksPass).toMatchObject({ head: at });
      expect(notices().some((text) => text.includes("sent the failed checks") || text.includes("paused"))).toBe(false);
      const line = "Merge when checks pass: The check “unit tests” failed on pull request #21 and already fails on main, so the task was not asked to fix it. " +
        "Nothing is needed from you: Meridian watches main and carries on when its checks pass. To merge now, press Merge PR and choose Merge anyway.";
      expect(said(notices, "Merge when checks pass: The check “unit tests” failed on pull request #21 and already")).toEqual([line]);
      await expect(chat.sendFailedChecks(target, { by: "automation", onBase: { base: "main", failed: ["unit tests"] } })).rejects.toMatchObject({
        status: 409, detail: { checksSend: "on_base" },
        message: "Checks failed on pull request #21: unit tests. The same failure is on main, so it is not this task's to fix. Nothing was sent.",
      });
      // The base is read again while it waits, and it is still not merged.
      const reads = github.baseReads.length;
      await until("another read of the base", () => github.baseReads.length > reads);
      expect(github.merges).toBe(0);

      // Said once, and the wait is kept across a restart.
      await automation.stop();
      await chat.dispose();
      restarted = start();
      const again = attach(restarted, { baseRecheckMs: RECHECK_MS });
      try {
        const now = async () => (await restarted!.listSessions("proj")).find((s) => s.id === id);
        expect((await now())?.pr?.checksOnBase).toMatchObject({ headSha: at, base: "main", waiting: waiting?.pr?.checksOnBase?.waiting });
        again.notifyAll();
        await until("the wait after the restart", async () => (await now())?.automationStatus?.state === "waiting_base");
        expect(said(notices, "Merge when checks pass: The check “unit tests” failed on pull request #21 and already")).toEqual([line]);
        expect(github.reruns).toHaveLength(1);
        expect(github.merges).toBe(0);
        // main is fixed by a new commit whose checks pass. Meridian brings it into the branch, the checks
        // run on the new commit, and the merge is made for that commit, with nobody pressing anything.
        moveBase();
        github.base = [{ oid: "d".repeat(40), checks: [run("unit tests", "SUCCESS"), run("lint", "SUCCESS")] }];
        github.rollupFor = (sha) => sha === at
          ? [actionsRun("unit tests", "FAILURE"), run("lint", "SUCCESS")]
          : [actionsRun("unit tests", "SUCCESS"), run("lint", "SUCCESS")];
        await until("the merge", () => github.merges === 1);
        const mergedAt = github.mergeArgs[0]?.[2];
        expect(mergedAt).toMatch(/^[0-9a-f]{40}$/);
        expect(mergedAt).not.toBe(at);
        expect(notices()).toContain("Merge when checks pass: the checks of main pass again, so main is being brought into the task's branch. Pull request #21 is merged once the checks of the new commit have passed.");
        await until("the task to land", async () => (await now())?.pr?.state === "merged");
        expect(notices().some((text) => text.includes("paused"))).toBe(false);
      } finally {
        await again.stop();
      }
    } finally {
      await automation.stop();
      await (restarted ?? chat).dispose();
    }
  }, 60_000);

  it("sends a failure that is the task's own back for a merge a person asked for, when sending back is on, and merges the fix", async () => {
    const { chat, github, target, row, head, notices } = await setUp({ automation: { autoSendFindings: "blockers" } });
    const automation = attach(chat);
    try {
      github.rollup = [run("unit tests", null)];
      await chat.openPr(target, { merge: true });
      const failedAt = head();
      // The base branch is green, and the check is not a run that can be run again.
      github.base = [{ oid: "b".repeat(40), checks: [run("unit tests", "SUCCESS")] }];
      // What the task's reply commits.
      writeFileSync(join(target.folder, "fix.txt"), "fixed\n");
      github.rollupFor = (sha) => sha === failedAt ? [run("unit tests", "FAILURE")] : [run("unit tests", "SUCCESS")];
      await until("the merge", () => github.merges === 1);
      expect(github.reruns).toEqual([]);
      expect(github.baseReads).toHaveLength(1);
      expect(said(notices, "Merge when checks pass: sent the failed checks")).toEqual([
        `Merge when checks pass: sent the failed checks of pull request #21 at ${failedAt.slice(0, 7)} back to the task (unit tests; “Send findings automatically: blockers” is on for this project; commit 1 of 2).`,
      ]);
      expect(github.mergeArgs[0]?.[2]).not.toBe(failedAt);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);
});

describe("limits and records that outlast a Bridge restart", () => {
  const actionsRun = (name: string, conclusion: string | null, runId = 555) =>
    ({ ...run(name, conclusion), detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/9`, workflowName: "CI" });

  it("brings the base into one pull request at most three times, however often the Bridge restarts", async () => {
    const first = await setUp();
    const { start, id } = first;
    let chat = first.chat;
    try {
      expect(chat.countBaseUpdate("proj", id)).toBe(true);
      expect(chat.countBaseUpdate("proj", id)).toBe(true);
      await chat.dispose();
      chat = start();
      expect(chat.countBaseUpdate("proj", id)).toBe(true);
      expect(chat.countBaseUpdate("proj", id)).toBe(false);
      await chat.dispose();
      chat = start();
      expect(chat.countBaseUpdate("proj", id)).toBe(false);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("runs failed checks again at most twice for a commit and six times for a pull request, counted on the task's row", async () => {
    const first = await setUp();
    const { github, head, start, id } = first;
    let chat = first.chat;
    try {
      const at = head();
      github.rollup = [actionsRun("web", "FAILURE")];
      const now = new Date("2026-12-01T12:00:00.000Z");
      expect(await chat.rerunFailedChecks("proj", id, at, now)).toMatchObject({ outcome: "rerun", checks: ["web"] });
      // Once per commit unless a second run is asked for by name; never a third.
      expect(await chat.rerunFailedChecks("proj", id, at, now)).toEqual({ outcome: "done" });
      expect(await chat.rerunFailedChecks("proj", id, at, now, { again: true })).toMatchObject({ outcome: "rerun" });
      expect(await chat.rerunFailedChecks("proj", id, at, now, { again: true })).toEqual({ outcome: "done" });
      expect(github.reruns).toHaveLength(2);
      await chat.dispose();
      // The count and the names are on the row.
      chat = start();
      const task = chat.automationTask("proj", id);
      expect(task?.wait).toMatchObject({ head: at, rerun: { runs: 1, times: 2, checks: ["web"] } });
      expect(await chat.rerunFailedChecks("proj", id, at, now, { again: true })).toEqual({ outcome: "done" });
      expect(github.reruns).toHaveLength(2);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("asks GitHub to run the base's failed check again once for a base commit, and not again after a restart", async () => {
    const first = await setUp({ automation: { autoSendFindings: "blockers" } });
    const { github, target, head, start, notices, id } = first;
    const automation = attach(first.chat, { baseRecheckMs: RECHECK_MS });
    let restarted: ProjectChat | undefined;
    try {
      github.rollup = [actionsRun("unit tests", null)];
      await first.chat.openPr(target, { merge: true });
      const at = head();
      // The pull request's own failed run cannot be run again here; the base's can.
      github.rollup = [run("unit tests", "FAILURE")];
      github.base = [{ oid: "c".repeat(40), checks: [actionsRun("unit tests", "FAILURE", 777), run("lint", "SUCCESS")] }];
      await until("the rerun on the base", () => github.reruns.length === 1);
      expect(github.reruns).toEqual([["777", "--failed", "--repo", "github.com/o/r"]]);
      await until("the line that says so", () => notices().some((text) => text.includes("once more on main")));
      expect(notices()).toContain("Merge when checks pass: asked GitHub to run the check “unit tests” once more on main, in case it failed there for no reason of the code's.");
      const row = async () => (await first.chat.listSessions("proj")).find((s) => s.id === id);
      expect((await row())?.pr?.checksOnBase).toMatchObject({ headSha: at, rerunBase: "c".repeat(40) });
      // Read again and again while the base still fails: not asked a second time.
      await aRecheck();
      await aRecheck();
      expect(github.reruns).toHaveLength(1);
      await automation.stop();
      await first.chat.dispose();
      restarted = start();
      const again = attach(restarted, { baseRecheckMs: RECHECK_MS });
      try {
        again.notifyAll();
        await aRecheck();
        await aRecheck();
        expect(github.reruns).toHaveLength(1);
        expect(github.merges).toBe(0);
      } finally {
        await again.stop();
      }
    } finally {
      await automation.stop();
      await (restarted ?? first.chat).dispose();
    }
  }, 60_000);

  it("records a check as unreliable when it failed and then passed on the same commit, whoever ran it again", async () => {
    const { chat, github, status, head, notices } = await setUp();
    try {
      github.rollup = [run("web", "FAILURE"), run("lint", "SUCCESS")];
      expect((await status()).pr?.checks).toMatchObject({ state: "failed", headSha: head(), fixable: ["web"] });
      expect(chat.knownUnreliableChecks("proj")).toEqual([]);
      // Somebody ran it again on GitHub, and it passed there.
      github.rollup = [run("web", "SUCCESS"), run("lint", "SUCCESS")];
      expect((await status()).pr?.checks?.state).toBe("passed");
      expect(chat.knownUnreliableChecks("proj")).toEqual(["web"]);
      expect(notices().filter((text) => text.includes("unreliable"))).toEqual(["web failed once and passed when run again, so the test is unreliable, not this change."]);
      // Said once for the commit, however often it is read.
      await status();
      expect(notices().filter((text) => text.includes("unreliable"))).toHaveLength(1);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  it("does not call a check unreliable when it passed on another commit, or was cancelled and then passed", async () => {
    const { chat, github, status, notices } = await setUp();
    try {
      github.rollup = [run("web", "CANCELLED")];
      await status();
      github.rollup = [run("web", "SUCCESS")];
      await status();
      expect(chat.knownUnreliableChecks("proj")).toEqual([]);
      expect(notices().some((text) => text.includes("unreliable"))).toBe(false);
    } finally {
      await chat.dispose();
    }
  }, 60_000);

  /** A merge a person asked for that waits on a base branch failing the same check. */
  const waitingOnBase = async (opts: Parameters<typeof setUp>[0] = {}) => {
    const made = await setUp(opts);
    const automation = attach(made.chat, { baseRecheckMs: RECHECK_MS });
    made.github.rollup = [actionsRun("unit tests", null)];
    await made.chat.openPr(made.target, { merge: true });
    made.github.rerunRefused = true;
    made.github.base = [{ oid: "c".repeat(40), checks: [run("unit tests", "FAILURE")] }];
    made.github.rollup = [actionsRun("unit tests", "FAILURE")];
    await until("the wait for the base", async () => (await made.row())?.automationStatus?.state === "waiting_base");
    expect((await made.row())?.pr?.checksOnBase?.waiting).toEqual(expect.any(String));
    return { ...made, automation };
  };
  /** The record says where the check fails and no longer that Meridian waits; it stays so over later reads. */
  const waitEnded = async (made: Awaited<ReturnType<typeof waitingOnBase>>) => {
    await until("the wait to end", async () => !(await made.row())?.pr?.checksOnBase?.waiting);
    const reads = made.github.baseReads.length;
    await new Promise((done) => setTimeout(done, RECHECK_MS * 3));
    const row = await made.row();
    // The base commit already asked to run again stays on record, so it is not asked a second time.
    expect(row?.pr?.checksOnBase).toEqual({ headSha: made.head(), base: "main", failed: ["unit tests"], rerunBase: "c".repeat(40) });
    expect(row?.automationStatus?.state).not.toBe("waiting_base");
    expect(row?.mergeWhenChecksPass).toBeUndefined();
    expect(made.github.merges).toBe(0);
    return reads;
  };

  it("a person's Pause ends the wait for the base at once, and the pause is kept", async () => {
    const made = await waitingOnBase({ automation: { autoSendFindings: "blockers" } });
    const { chat, github, row, id, automation } = made;
    try {
      await chat.setTaskAutomationPaused("proj", id, { reason: "Paused by you." });
      expect((await row())?.automationPaused?.reason).toBe("Paused by you.");
      // Before anything else looks at the task: the pause itself ended the wait.
      expect((await row())?.pr?.checksOnBase?.waiting).toBeUndefined();
      const reads = await waitEnded(made);
      // A paused task is not watched: the base is not asked about for it.
      expect(github.baseReads.length).toBe(reads);
      expect((await row())?.automationPaused?.reason).toBe("Paused by you.");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("Stop ends the wait for the base with every automation setting off", async () => {
    const made = await waitingOnBase();
    try {
      await made.chat.pauseAutomationForPerson("proj", made.id, "You stopped the task.");
      expect((await made.row())?.pr?.checksOnBase?.waiting).toBeUndefined();
      await waitEnded(made);
    } finally {
      await made.automation.stop();
      await made.chat.dispose();
    }
  }, 60_000);

  it("cancelling the merge ends the wait for the base when nothing else would carry the task on", async () => {
    const made = await waitingOnBase();
    try {
      expect(made.chat.cancelMergeByPerson(made.target)).toBe(true);
      await waitEnded(made);
    } finally {
      await made.automation.stop();
      await made.chat.dispose();
    }
  }, 60_000);
});

describe("a requested merge holds when a repair or conflict resolution did not end cleanly", () => {
  it("does not advance mergeWhenChecksPass or merge when a failed-checks repair fails after committing, and plainly ends on resume", async () => {
    const { chat, github, target, row, head, notices, id, setCliMode } = await setUp({
      automation: { autoSendFindings: "blockers" },
    });
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      // The repair commits a partial edit and fails; even when checks on that commit pass, nothing merges.
      setCliMode({ outcome: "failed", error: "Repair crashed mid-way", writeFile: { name: "partial.txt", content: "half done\n" }, once: true });
      github.rollupFor = (sha) => sha === original ? [run("semgrep", "FAILURE")] : [run("semgrep", "SUCCESS")];
      await until("the failed repair to settle", async () => Boolean((await row())?.automationPaused));
      await aRecheck();
      await automation.idle();

      const afterFail = await row();
      const partialHead = head();
      expect(partialHead).not.toBe(original);
      expect(github.merges).toBe(0);
      expect(afterFail?.mergeWhenChecksPass).toMatchObject({ head: original });
      expect(afterFail?.automationPaused).toMatchObject({ by: "automation" });
      expect(afterFail?.automationPaused?.reason).toContain("Repair crashed mid-way");
      expect(afterFail?.automationPaused?.cause).toBeUndefined();

      // Once the person resumes automation after inspecting it, the requested merge plainly ends because the branch moved.
      await chat.setTaskAutomationPaused("proj", id, null);
      await until("the merge wait to end", async () => !(await row())?.mergeWhenChecksPass);
      await automation.idle();
      expect(github.merges).toBe(0);
      expect(notices().some((text) => text.startsWith(MERGE_WAIT_CANCELLED) && text.includes(partialHead.slice(0, 7)) && text.includes(original.slice(0, 7)))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("holds when a failed-checks repair asks a question, and merges the original commit once answered if unchanged", async () => {
    const { chat, github, target, row, head, setCliMode } = await setUp({
      automation: { autoSendFindings: "blockers" },
    });
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      setCliMode({
        text: "I need clarification.\nMERIDIAN-TASK-WAITING: Should I drop the legacy flag?",
        once: true,
      });
      github.rollup = [run("semgrep", "FAILURE")];
      await until("the task to ask its question", async () => Boolean((await row())?.waitingFor));
      // Checks pass on the original commit while the question is open: still nothing merges.
      github.rollup = [run("semgrep", "SUCCESS")];
      automation.notify("proj", target.session);
      await aRecheck();
      await automation.idle();
      expect(github.merges).toBe(0);
      expect((await row())?.waitingFor).toBe("Should I drop the legacy flag?");
      expect((await row())?.automationPaused).toBeUndefined();
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: original });

      // The person replies; no new commit is needed, so the requested merge goes on for the original commit.
      chat.send(target, "Keep it as is, the check was flaky.", []);
      await until("the merge", () => github.merges === 1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", original]);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("holds when a conflict resolution asks a question after committing, and plainly ends once answered", async () => {
    const { chat, github, target, row, head, notices, setCliMode } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      github.mergeable = "CONFLICTING";
      setCliMode({
        text: "Merged part of it.\nMERIDIAN-TASK-WAITING: Which timeout value should win?",
        writeFile: { name: "resolved.txt", content: "partial\n" },
        once: true,
      });
      await chat.openPr(target, { merge: true, resolveConflicts: true });
      await until("the conflict turn to finish waiting", async () => Boolean((await row())?.waitingFor));

      // Even if the PR is no longer conflicted and checks pass on the partial commit, nothing merges.
      github.mergeable = "MERGEABLE";
      github.rollup = [run("semgrep", "SUCCESS")];
      automation.notify("proj", target.session);
      await aRecheck();
      await automation.idle();
      const partialHead = head();
      expect(partialHead).not.toBe(original);
      expect(github.merges).toBe(0);
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: original });

      // Answering in chat clears the question; because the branch moved off the original commit, the merge plainly ends.
      chat.send(target, "Use 30s.", []);
      await until("the merge wait to end", async () => !(await row())?.mergeWhenChecksPass);
      await automation.idle();
      expect(github.merges).toBe(0);
      expect(notices().some((text) => text.startsWith(MERGE_WAIT_CANCELLED))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("still merges a clean conflict resolution once its checks pass", async () => {
    const { chat, github, target, row, head, setCliMode } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      github.mergeable = "CONFLICTING";
      setCliMode({ writeFile: { name: "resolved-clean.txt", content: "clean\n" }, once: true });
      await chat.openPr(target, { merge: true, resolveConflicts: true });
      await until("the conflict resolution commit", () => head() !== original);
      await until("the turn to end", async () => !(await row())?.running);
      const resolved = head();
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: resolved });

      github.mergeable = "MERGEABLE";
      github.rollup = [run("semgrep", "SUCCESS")];
      automation.notify("proj", target.session);
      await until("the merge", () => github.merges === 1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", resolved]);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("holds when a failed-checks repair fails without committing, and merges the original commit once resumed", async () => {
    const { chat, github, target, row, head, id, setCliMode } = await setUp({
      automation: { autoSendFindings: "blockers" },
    });
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      setCliMode({ outcome: "failed", error: "Temporary outage", once: true });
      github.rollup = [run("semgrep", "FAILURE")];
      await until("the stop on the failed repair", async () => Boolean((await row())?.automationPaused));

      // Checks pass on the original commit (for example after a flaky rerun): still nothing merges until the person resumes.
      github.rollup = [run("semgrep", "SUCCESS")];
      automation.notify("proj", target.session);
      await aRecheck();
      await automation.idle();
      expect(head()).toBe(original);
      expect(github.merges).toBe(0);
      expect((await row())?.automationPaused?.reason).toContain("Temporary outage");
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: original });

      // Resuming lets the requested merge go on for the original commit.
      await chat.setTaskAutomationPaused("proj", id, null);
      await until("the merge", () => github.merges === 1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", original]);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("does not advance mergeWhenChecksPass or merge when a conflict resolution fails after committing, and plainly ends on resume", async () => {
    const { chat, github, target, row, head, notices, id, setCliMode } = await setUp();
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      github.mergeable = "CONFLICTING";
      setCliMode({ outcome: "failed", error: "Conflict solver failed", writeFile: { name: "half-merge.txt", content: "partial\n" }, once: true });
      await chat.openPr(target, { merge: true, resolveConflicts: true });
      await until("the stop on failed conflict resolution", async () => Boolean((await row())?.automationPaused));

      // Even if the PR becomes mergeable and checks pass on the partial commit, nothing merges.
      github.mergeable = "MERGEABLE";
      github.rollup = [run("semgrep", "SUCCESS")];
      automation.notify("proj", target.session);
      await aRecheck();
      await automation.idle();
      const partialHead = head();
      expect(partialHead).not.toBe(original);
      expect(github.merges).toBe(0);
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: original });
      expect((await row())?.automationPaused?.reason).toContain("Conflict solver failed");

      // Resuming plainly ends the merge request because HEAD moved off the requested commit.
      await chat.setTaskAutomationPaused("proj", id, null);
      await until("the merge wait to end", async () => !(await row())?.mergeWhenChecksPass);
      await automation.idle();
      expect(github.merges).toBe(0);
      expect(notices().some((text) => text.startsWith(MERGE_WAIT_CANCELLED) && text.includes(partialHead.slice(0, 7)))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("does not advance mergeWhenChecksPass or merge when a repair turn is stopped mid-flight after editing", async () => {
    const { chat, github, target, row, head, notices, id, setCliMode } = await setUp({
      automation: { autoSendFindings: "blockers" },
    });
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      // The repair edits a file and hangs until cancelled directly (without pauseAutomationForPerson cancelling ship).
      setCliMode({ writeFile: { name: "stopped-partial.txt", content: "halfway\n" }, hangMs: 10_000, once: true });
      github.rollupFor = (sha) => sha === original ? [run("semgrep", "FAILURE")] : [run("semgrep", "SUCCESS")];
      await until("the repair turn to start", async () => Boolean((await row())?.running));
      await until("the partial file to be written", () => existsSync(join(target.folder, "stopped-partial.txt")));
      const turnId = (chat as unknown as { projects: Map<string, { turn?: { id: string } }> }).projects.get(`proj\u0000${id}`)?.turn?.id;
      expect(turnId).toBeTruthy();
      chat.cancel(target, turnId!);
      await until("the stop on the interrupted repair", async () => Boolean((await row())?.automationPaused));

      await aRecheck();
      await automation.idle();
      const partialHead = head();
      expect(partialHead).not.toBe(original);
      expect(github.merges).toBe(0);
      expect((await row())?.mergeWhenChecksPass).toMatchObject({ head: original });
      expect((await row())?.automationPaused?.reason).toContain("stopped before it finished");

      await chat.setTaskAutomationPaused("proj", id, null);
      await until("the merge wait to end", async () => !(await row())?.mergeWhenChecksPass);
      await automation.idle();
      expect(github.merges).toBe(0);
      expect(notices().some((text) => text.startsWith(MERGE_WAIT_CANCELLED) && text.includes(partialHead.slice(0, 7)))).toBe(true);
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);

  it("advances mergeWhenChecksPass.since when Merge PR is pressed again after a bad reply so checks passing merges it", async () => {
    const { chat, github, target, row, head, id, setCliMode } = await setUp({
      automation: { autoSendFindings: "blockers" },
    });
    const automation = attach(chat);
    try {
      github.rollup = [run("semgrep", null)];
      await chat.openPr(target, { merge: true });
      const original = head();

      // Repair turn ends with a question and no new commit.
      setCliMode({ text: "Need your input.\nMERIDIAN-TASK-WAITING: Which threshold should this check use?", once: true });
      github.rollup = [run("semgrep", "FAILURE")];
      automation.notify("proj", id);
      await until("the waiting question from the repair", async () => Boolean((await row())?.waitingFor));

      // Checks are now running again, and the person explicitly presses Merge PR again.
      github.rollup = [run("semgrep", null)];
      const beforeSince = (await row())?.mergeWhenChecksPass?.since;
      const again = await chat.openPr(target, { merge: true });
      expect(again.waitingForChecks).toBe(true);
      const afterSince = (await row())?.mergeWhenChecksPass?.since;
      expect(afterSince).toBeTruthy();
      expect(Date.parse(afterSince!)).toBeGreaterThan(Date.parse(beforeSince!));

      // Once checks pass, the new Merge PR press carries through and merges.
      github.rollup = [run("semgrep", "SUCCESS")];
      await until("the merge after pressing Merge PR again", () => github.merges === 1);
      await until("the task to land", async () => (await row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await chat.dispose();
    }
  }, 60_000);
});

describe("merge gate: skipped/neutral checks and head-pinned manual merges", () => {
  it("treats all-skipped or all-neutral checks as no checks ran, never says passed, and follows mergeWithoutChecks", async () => {
    const first = await setUp({ open: false });
    const automation = attach(first.chat, { settleMs: 10 });
    try {
      first.github.rollup = [run("docs", "SKIPPED"), run("lint", "NEUTRAL")];
      await first.chat.openPr(first.target);
      await until("the no-checks stop", async () => Boolean((await first.row())?.automationPaused));
      const stopped = await first.row();
      expect(first.github.merges).toBe(0);
      expect(stopped?.automationPaused).toMatchObject({
        by: "automation",
        reason: "No checks ran on pull request #21, so Meridian did not merge it.",
        cause: { kind: "no_checks", pr: 21, head: first.head() },
      });
      await first.status();
      expect((await first.row())?.pr?.checks?.state).toBe("none");

      // A real check succeeding beside skipped/neutral checks counts as passed and merges.
      first.github.rollup = [run("docs", "SKIPPED"), run("lint", "NEUTRAL"), run("unit tests", "SUCCESS")];
      await first.status();
      expect((await first.row())?.pr?.checks?.state).toBe("passed");
      await until("the merge after a real check passes", () => first.github.merges === 1);
      await until("the task to land", async () => (await first.row())?.pr?.state === "merged");
    } finally {
      await automation.stop();
      await first.chat.dispose();
    }

    // With mergeWithoutChecks on, all-skipped checks still follow that setting and merge after settle time.
    const allowed = await setUp({ open: false, automation: { mergeWithoutChecks: "on" } });
    const autoAllowed = attach(allowed.chat, { settleMs: 10 });
    try {
      allowed.github.rollup = [run("docs", "SKIPPED"), run("lint", "NEUTRAL")];
      await allowed.chat.openPr(allowed.target);
      await until("the merge when no checks are allowed", () => allowed.github.merges === 1);
      await until("the task to land", async () => (await allowed.row())?.pr?.state === "merged");
      expect(allowed.notices().some((text) => text.endsWith("as you asked: GitHub reports no checks for it, which this project allows."))).toBe(true);
    } finally {
      await autoAllowed.stop();
      await allowed.chat.dispose();
    }
  }, 60_000);

  it("pins a manual Merge PR to the commit whose checks were read, and refuses with plain words if GitHub moved on", async () => {
    const { chat, github, target, row, head } = await setUp();
    try {
      const checkedHead = head();
      github.rollup = [run("semgrep", "SUCCESS")];
      github.refuse = "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)";

      await expect(chat.openPr(target, { merge: true })).rejects.toMatchObject({
        status: 409,
        detail: { mergeRefusal: "head_moved" },
        message: "Pull request #21 was not merged: its branch on GitHub was not at the commit Meridian was merging. Something pushed to it, or GitHub had not caught up. Look at the pull request's commits, then press Merge PR again.",
      });
      // Pinned to the checked commit, and not retried because Meridian did not push.
      expect(github.merges).toBe(1);
      expect(github.mergeArgs[0]).toEqual(["--squash", "--match-head-commit", checkedHead]);
      expect((await row())?.pr?.state).toBe("open");

      // Once GitHub matches the checked commit again, the next press merges with --match-head-commit.
      github.refuse = "";
      await chat.openPr(target, { merge: true });
      expect(github.merges).toBe(2);
      expect(github.mergeArgs[1]).toEqual(["--squash", "--match-head-commit", checkedHead]);
      expect((await row())?.pr?.state).toBe("merged");
    } finally {
      await chat.dispose();
    }
  }, 60_000);
});
