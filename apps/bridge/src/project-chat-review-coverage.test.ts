import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REVIEW_RUNNING_NOTICE } from "../../../shared/review-coverage.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { REVIEWS_DIR_NAME, reviewFileName, TaskReviewRunner, type TaskReviewInfo } from "./project-chat/review.js";
import { TRANSCRIPTS_DIR_NAME as TRANSCRIPTS } from "./project-chat/store.js";
import { ReviewSettingsStore } from "./review-settings.js";
import type { GitRunner } from "./sessions/worktree.js";

/** What a review says when the task's copy changed while it ran, and who it holds responsible. The task
 *  service and the review runner are the real ones, on a real repository; the two CLIs are stand-ins that
 *  wait until the test lets them go on, so each order of events is set up exactly. Everything is invented. */

const tempDirs: string[] = [];
const REVIEWER = "claude:claude-opus-4-6";

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-covers-"));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "pipe" }).toString().trim();
}

/**
 * One stand-in for both CLIs. A prompt that asks for a `meridian-review` block is a review (so no folder
 * a task is told about may have that word in its name): it says it has
 * started, waits for the file `review-go`, and answers as that file says (`approve`, `changes`, or `write`,
 * which also writes a file into the copy the way only a reviewer with a shell could). Anything else is a
 * task turn: `[[write:NAME]]` writes a file and `[[hold]]` waits for the file `task-go` before replying.
 */
function fakeCli(dir: string): string {
  const scriptPath = join(dir, "fake-cli.mjs");
  writeFileSync(scriptPath, `
import { createInterface } from "node:readline";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const gates = process.argv[2];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const until = async (name) => { while (!existsSync(join(gates, name))) await new Promise((r) => setTimeout(r, 15)); return readFileSync(join(gates, name), "utf8").trim(); };
let busy = false;
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  // A message that arrives mid-turn joins the turn that is running: it gets no reply of its own.
  if (msg.type !== "user" || busy) return;
  busy = true;
  const text = JSON.stringify(msg.message);
  send({ type: "system", subtype: "init", session_id: "sess-fake", cwd: process.cwd() });
  let reply = "Done.";
  if (text.includes("meridian-review")) {
    writeFileSync(join(gates, "review-started"), "1");
    const how = await until("review-go");
    if (how === "write") writeFileSync(join(process.cwd(), "left-by-reviewer.txt"), "x\\n");
    const verdict = how === "changes"
      ? { verdict: "changes_requested", summary: "One thing to fix.", findings: [{ severity: "blocker", title: "Wrong total", detail: "The total skips the last row." }] }
      : { verdict: "approve", summary: "All good.", findings: [] };
    reply = "\`\`\`meridian-review\\n" + JSON.stringify(verdict) + "\\n\`\`\`";
  } else {
    const write = /\\[\\[write:([A-Za-z0-9.-]+)\\]\\]/.exec(text);
    if (write) writeFileSync(join(process.cwd(), write[1]), "written by the task\\n");
    if (text.includes("[[hold]]")) await until("task-go");
  }
  send({ type: "assistant", message: { id: "m" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: "sess-fake" });
  busy = false;
});
`, "utf8");
  return scriptPath;
}

/** A project with a remote and one task with two commits, one of them a UI file. */
async function scene() {
  const root = makeTempDir();
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const gates = join(root, "gates");
  for (const dir of [dataDir, repo, gates]) mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@example.test"], repo);
  writeFileSync(join(repo, "readme.txt"), "base\n");
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "initial"], repo);
  git(["init", "-q", "--bare", "-b", "main", origin], root);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "-q", "origin", "main"], repo);

  const prs: Array<{ number: number; headRefName: string; headRefOid: string }> = [];
  const gh: GitRunner = async (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      const branch = args[args.indexOf("--head") + 1];
      return {
        code: 0, stderr: "",
        stdout: JSON.stringify(prs.filter((pr) => pr.headRefName === branch).map((pr) => ({
          number: pr.number, url: `https://example.test/o/r/pull/${pr.number}`, state: "OPEN", baseRefName: "main",
          headRefName: pr.headRefName, headRefOid: pr.headRefOid, isCrossRepository: false, mergedAt: null, mergeCommit: null,
        }))),
      };
    }
    if (args[0] === "pr" && args[1] === "view") {
      const pr = prs.find((item) => args[2] === `https://example.test/o/r/pull/${item.number}`);
      if (!pr) return { code: 1, stdout: "", stderr: "no pull requests found" };
      return { code: 0, stderr: "", stdout: JSON.stringify({ number: pr.number, url: args[2], state: "OPEN", baseRefName: "main", headRefOid: pr.headRefOid, mergeable: "MERGEABLE" }) };
    }
    // GitHub refuses the merge itself: the test is about what Meridian did to the copy before asking.
    return { code: 1, stdout: "", stderr: "merging is not allowed here" };
  };
  const script = fakeCli(root);
  const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script, gates], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const chat = new ProjectChat(dataDir, { spawnCli, gh, findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }), closeRetryDelayMs: 0 });
  const project = { key: "shop", folder: repo };
  const task = await chat.createSession(project, { title: "Gift wrap" });
  const folder = task.folder!;
  const branch = task.branch!;
  writeFileSync(join(folder, "wrap.txt"), "1\n");
  git(["add", "-A"], folder);
  git(["commit", "-q", "-m", "Wrap"], folder);
  writeFileSync(join(folder, "Wrap.tsx"), "export const Wrap = () => null;\n");
  git(["add", "-A"], folder);
  git(["commit", "-q", "-m", "Wrap screen"], folder);

  const settings = new ReviewSettingsStore(dataDir);
  settings.save({ rankedModels: [REVIEWER], excludeAuthorProvider: false, verifyUiByDefault: false, instructions: "" });
  const runner = new TaskReviewRunner(dataDir, settings, {
    getTask: (projectKey, sessionId) => chat.getTaskForReview(projectKey, sessionId),
    getAvailableModels: async () => [{ id: REVIEWER, label: "Claude" }],
    resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
    spawnCli,
    // The fact a review goes by: asked of the service that runs the task's work.
    workInCopy: (projectKey, sessionId) => chat.workInCopy(projectKey, sessionId),
  });
  chat.setLatestReviewProvider(
    (projectKey, sessionId, head) => runner.latestSummary(projectKey, sessionId, head),
    (projectKey, sessionId, head) => runner.prepareSession(projectKey, sessionId, head),
  );

  const target = { key: "shop", folder, session: task.id };
  const wait = async (done: () => boolean | Promise<boolean>, what: string) => {
    for (let attempt = 0; !(await done()); attempt++) {
      if (attempt > 800) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const head = () => git(["rev-parse", "HEAD"], folder);
  const working = () => Boolean(chat.getTaskForReview("shop", task.id)?.running);
  /** Starts a review and returns once its reviewer is reading: the copy has been looked at by then. */
  const startReview = async (opts: { verifyUi?: boolean } = {}) => {
    rmSync(join(gates, "review-started"), { force: true });
    rmSync(join(gates, "review-go"), { force: true });
    const started = await runner.start("shop", task.id, opts);
    await wait(() => existsSync(join(gates, "review-started")), "the reviewer to start");
    return started.reviewId;
  };
  /** Lets the reviewer answer, and returns the finished run with the snapshot it is shown in. */
  const finishReview = async (how: "approve" | "changes" | "write" = "approve") => {
    writeFileSync(join(gates, "review-go"), how);
    let snapshot = await runner.snapshot("shop", task.id);
    await wait(async () => (snapshot = await runner.snapshot("shop", task.id)).latest?.status !== "running", "the review to end");
    return { snapshot, run: snapshot.latest! };
  };
  const releaseTask = () => writeFileSync(join(gates, "task-go"), "1");
  const transcript = () => {
    const dir = join(dataDir, TRANSCRIPTS);
    if (!existsSync(dir)) return [] as string[];
    return readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as { messages?: Array<{ text: string }> })
      .flatMap((file) => (Array.isArray(file) ? file : file.messages ?? []) as Array<{ text: string }>).map((message) => message.text);
  };
  const stop = async () => {
    releaseTask();
    writeFileSync(join(gates, "review-go"), "approve");
    await runner.dispose();
    await chat.dispose();
  };
  return { root, repo, dataDir, gates, chat, runner, task, folder, branch, target, prs, wait, head, working, startReview, finishReview, releaseTask, transcript, stop };
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("a task's copy that changes while its review runs", () => {
  it("keeps the review of the commit it started on when a turn starts during it, and tells the person beforehand", async () => {
    const s = await scene();
    try {
      const reviewed = s.head();
      await s.startReview();
      // A message is sent while the review runs. Its turn edits a file and is still going when the review ends.
      s.chat.send(s.target, "Add the changelog entry. [[write:CHANGELOG.md]] [[hold]]", []);
      await s.wait(() => existsSync(join(s.folder, "CHANGELOG.md")), "the task to write its file");
      s.chat.send(s.target, "And mention the date.", []);
      expect(s.working()).toBe(true);

      const { run, snapshot } = await s.finishReview("approve");
      // A finished review of the commit it started on, with its verdict: nobody is accused of anything.
      expect(run).toMatchObject({ status: "completed", verdict: "approve", summary: "All good.", commitSha: reviewed, changedDuring: "task" });
      expect(run.error ?? null).toBeNull();
      expect(run.dirtyWarning ?? null).toBeNull();
      expect(JSON.stringify(run)).not.toContain("violated");
      // It is out of date, also while the copy is still on the reviewed commit, and is never confirmed for a merge.
      expect(snapshot.headSha).toBe(reviewed);
      expect(snapshot.stale).toBe(true);
      expect(snapshot.comparisonConfirmed).toBe(false);
      expect(s.runner.latestSummary("shop", s.task.id, reviewed)).toMatchObject({ stale: true, changedDuring: "task", verdict: "approve" });
      // Said in the chat once, though two messages were sent during the review.
      expect(s.transcript().filter((text) => text === REVIEW_RUNNING_NOTICE)).toHaveLength(1);

      s.releaseTask();
      await s.wait(() => !s.working() && s.head() !== reviewed, "the turn to end and commit");
      const after = await s.runner.snapshot("shop", s.task.id);
      expect(after.stale).toBe(true);
      expect(after.latest).toMatchObject({ status: "completed", verdict: "approve", commitSha: reviewed, changedDuring: "task" });
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("knows the task was at work when a turn started and ended inside the review, and sends nothing back", async () => {
    const s = await scene();
    try {
      const reviewed = s.head();
      await s.startReview();
      s.chat.send(s.target, "Add notes. [[write:notes.txt]]", []);
      await s.wait(() => !s.working() && s.head() !== reviewed, "the turn to end and commit");
      // Nothing is running any more: only the record of work started says whose commit this is.
      expect(s.chat.workInCopy("shop", s.task.id)).toMatchObject({ active: false });

      const { run, snapshot } = await s.finishReview("changes");
      expect(run).toMatchObject({ status: "completed", verdict: "changes_requested", commitSha: reviewed, changedDuring: "task" });
      expect(run.findings).toHaveLength(1);
      expect(snapshot.stale).toBe(true);
      // Its findings are of the older commit: they are read, not sent to the task.
      await expect(s.runner.markSentBack("shop", s.task.id, run.id)).rejects.toMatchObject({ status: 409 });
      expect(() => s.runner.prepareHandoff("shop", s.task.id, run.id, "anything", s.head())).toThrow();
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("treats Meridian's own sync as the task's, and does not let that clean sync carry the approval to the new commit", async () => {
    const s = await scene();
    try {
      // The task has an open pull request, and the base has moved on.
      git(["push", "-q", "origin", `${s.branch}:refs/heads/${s.branch}`], s.folder);
      s.prs.push({ number: 7, headRefName: s.branch, headRefOid: s.head() });
      expect((await s.chat.projectStatus({ key: "shop", folder: s.repo }, s.task.id)).task?.pr).toMatchObject({ number: 7, state: "open" });
      writeFileSync(join(s.repo, "other.txt"), "someone else's work\n");
      git(["add", "-A"], s.repo);
      git(["commit", "-q", "-m", "Other work"], s.repo);
      git(["push", "-q", "origin", "main"], s.repo);

      const reviewed = s.head();
      await s.startReview();
      const before = s.chat.workInCopy("shop", s.task.id)!;
      // Merge PR: Meridian brings the base into the branch itself, with no turn, and nothing merges: the
      // checks start again on the new commit, and the merge waits for them.
      expect(await s.chat.openPr(s.target, { merge: true })).toMatchObject({ waitingForChecks: true });
      const synced = s.head();
      expect(synced).not.toBe(reviewed);
      expect(s.working()).toBe(false);
      expect(s.chat.workInCopy("shop", s.task.id)!.started).toBeGreaterThan(before.started);

      // Polled while the review is still running on the older commit, the clean sync neither carries it
      // forward nor stamps cleanMergeVerified onto the unfinished run.
      await s.runner.prepareSession("shop", s.task.id, synced);
      const whileRunning = await s.runner.snapshot("shop", s.task.id);
      expect(whileRunning).toMatchObject({ headSha: synced, stale: true, comparisonConfirmed: false });
      expect(whileRunning.syncedWithBase).toBeUndefined();
      expect(whileRunning.latest).toMatchObject({ status: "running", commitSha: reviewed });
      expect(whileRunning.latest?.cleanMergeVerified).toBeUndefined();

      const { run, snapshot } = await s.finishReview("approve");
      expect(run).toMatchObject({ status: "completed", verdict: "approve", commitSha: reviewed, changedDuring: "task" });
      // An ordinary approval would have been carried over this merge as a clean sync. This one is not.
      expect(snapshot.headSha).toBe(synced);
      expect(snapshot.stale).toBe(true);
      expect(snapshot.syncedWithBase).toBeUndefined();
      expect(snapshot.comparisonConfirmed).toBe(false);
      expect(s.runner.latestSummary("shop", s.task.id, synced)).toMatchObject({ stale: true });
      const settled = (await s.runner.snapshot("shop", s.task.id)).latest;
      expect(settled?.cleanMergeVerified).toBeUndefined();
      expect(settled?.verifiedHeadSha).toBeUndefined();

      // The next review is a whole review of the task, not a check of "what changed since the approval".
      await s.startReview();
      const next = (await s.finishReview("approve")).run;
      expect(next.kind).toBeUndefined();
      expect(next.incrementalFrom ?? null).toBeNull();
      expect(next).toMatchObject({ status: "completed", verdict: "approve", commitSha: synced });
      expect(next.changedDuring).toBeUndefined();
      expect((await s.runner.snapshot("shop", s.task.id)).stale).toBe(false);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("says quietly that files were uncommitted before the review started", async () => {
    const s = await scene();
    try {
      writeFileSync(join(s.folder, "scratch.txt"), "the task's, not committed\n");
      const reviewed = s.head();
      await s.startReview();
      const { run, snapshot } = await s.finishReview("approve");
      expect(run).toMatchObject({ status: "completed", verdict: "approve" });
      expect(run.dirtyWarning).toBe(`The task has uncommitted changes (scratch.txt). This review covers only ${reviewed.slice(0, 7)}.`);
      expect(run.changedDuring).toBeUndefined();
      expect(run.error ?? null).toBeNull();
      expect(snapshot.stale).toBe(false);
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("names no culprit when something outside Meridian changed the files of a review that could not write", async () => {
    const s = await scene();
    try {
      const reviewed = s.head();
      await s.startReview();
      // A person, an editor, another program: nothing Meridian started.
      writeFileSync(join(s.folder, "edited-by-hand.txt"), "x\n");
      const { run, snapshot } = await s.finishReview("approve");
      expect(run).toMatchObject({ status: "completed", verdict: "approve", commitSha: reviewed, changedDuring: "files" });
      expect(JSON.stringify(run)).not.toContain("violated");
      expect(snapshot.stale).toBe(true);
      expect(snapshot.comparisonConfirmed).toBe(false);
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("still fails a reviewer that could run commands and changed the copy with nobody else at work", async () => {
    const s = await scene();
    try {
      // The live UI check is the one review whose CLI is allowed to run commands.
      await s.startReview({ verifyUi: true });
      const { run } = await s.finishReview("write");
      expect(run.status).toBe("failed");
      expect(run.verdict).toBeNull();
      expect(run.error).toBe("Reviewer violated read-only rule and modified worktree files (?? left-by-reviewer.txt).");
      // Said in one field, so one place on the screen.
      expect(run.dirtyWarning ?? null).toBeNull();
      expect(run.changedDuring).toBeUndefined();
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("does not blame even that reviewer while the task itself was at work", async () => {
    const s = await scene();
    try {
      await s.startReview({ verifyUi: true });
      s.chat.send(s.target, "Carry on. [[write:more.txt]] [[hold]]", []);
      await s.wait(() => existsSync(join(s.folder, "more.txt")), "the task to write its file");
      const { run } = await s.finishReview("approve");
      expect(run).toMatchObject({ status: "completed", verdict: "approve", changedDuring: "task" });
    } finally {
      await s.stop();
    }
  }, 90_000);
});

describe("a review saved with the old blame", () => {
  const OLD = "Reviewer violated read-only rule and modified worktree files ( M CHANGELOG.md). Also modified git refs (HEAD, refs/heads/task/gift-wrap).";
  const block = "```meridian-review\n" + JSON.stringify({ verdict: "approve", summary: "Clean.", findings: [] }) + "\n```";

  function saved(overrides: Record<string, unknown> = {}, task: Partial<TaskReviewInfo> = {}) {
    const dataDir = makeTempDir();
    mkdirSync(join(dataDir, REVIEWS_DIR_NAME), { recursive: true });
    writeFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("shop\u0000t1")), JSON.stringify([{
      id: "old-1", round: 1, commitSha: "aaaaaaa1111", model: REVIEWER, authorModel: "codex:gpt-5.4",
      status: "failed", verdict: null, summary: "Clean.", findings: [], screenshots: [],
      messages: [{ id: "m1", role: "assistant", text: block }],
      startedAt: "2031-03-01T10:00:00.000Z", finishedAt: "2031-03-01T10:01:50.000Z",
      error: OLD, dirtyWarning: OLD, ...overrides,
    }]), "utf8");
    const info: TaskReviewInfo = {
      root: dataDir, folder: dataDir, branch: "task/gift-wrap", title: "Gift wrap", model: "codex:gpt-5.4",
      landed: true, running: false, ...task,
    };
    const runner = new TaskReviewRunner(dataDir, new ReviewSettingsStore(dataDir), {
      getTask: () => info,
      getAvailableModels: async () => [],
      resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
    });
    return { dataDir, runner };
  }

  it("is shown as a finished, out-of-date review when the record shows the task's own branch moved", async () => {
    const { dataDir, runner } = saved();
    const summary = runner.latestSummary("shop", "t1", "bbbbbbb2222");
    expect(summary).toMatchObject({ status: "completed", verdict: "approve", changedDuring: "task", stale: true });
    // Saved once put right, so the next start reads it the same way.
    const onDisk = JSON.parse(readFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("shop\u0000t1")), "utf8")) as Array<Record<string, unknown>>;
    expect(onDisk[0]).toMatchObject({ status: "completed", verdict: "approve", changedDuring: "task" });
    expect(onDisk[0]!.error).toBeUndefined();
    expect(onDisk[0]!.dirtyWarning).toBeUndefined();
    await runner.dispose();
  });

  it("is shown the same way when only files changed and a turn of the task is recorded inside the review", async () => {
    const files = "Reviewer violated read-only rule and modified worktree files ( M CHANGELOG.md).";
    const { runner } = saved({ error: files, dirtyWarning: files }, { lastTurnAt: "2031-03-01T10:01:39.000Z" });
    expect(runner.latestSummary("shop", "t1", "aaaaaaa1111")).toMatchObject({ status: "completed", verdict: "approve", changedDuring: "task", stale: true });
    await runner.dispose();
  });

  it("reads a note saved in the old words as the task's own files", async () => {
    const { runner } = saved({
      status: "completed", verdict: "approve", error: null,
      dirtyWarning: "Reviewer left uncommitted changes in the worktree (?? notes.txt,  M CHANGELOG.md).",
    });
    const run = (await runner.snapshot("shop", "t1")).latest;
    expect(run).toMatchObject({ status: "completed", verdict: "approve" });
    expect(run?.dirtyWarning).toBe("The task has uncommitted changes (notes.txt, CHANGELOG.md). This review covers only aaaaaaa.");
    await runner.dispose();
  });

  it.each([
    ["no turn is recorded inside it and its branch did not move", { error: "Reviewer violated read-only rule and modified worktree files ( M a.txt).", dirtyWarning: null }, { lastTurnAt: "2031-03-01T11:30:00.000Z" }],
    ["only HEAD moved", { error: "Reviewer violated read-only rule and modified git refs (HEAD)." }, {}],
    ["its reviewer ran the live UI check and could write", { uiVerifyMode: "visible" }, { lastTurnAt: "2031-03-01T10:01:00.000Z" }],
    ["nothing the reviewer wrote was kept", { messages: [] }, {}],
  ])("is left as it was saved when %s", async (_why, overrides, task) => {
    const { runner } = saved(overrides, task);
    expect(runner.latestSummary("shop", "t1", "aaaaaaa1111")).toMatchObject({ status: "failed", verdict: null });
    expect(runner.latestSummary("shop", "t1", "aaaaaaa1111")?.changedDuring).toBeUndefined();
    await runner.dispose();
  });
});
