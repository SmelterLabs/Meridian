import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { FAILED_CHECKS_SEND_PREFIX } from "./project-chat/failed-checks.js";
import type { GitRunner } from "./sessions/worktree.js";

/** The Send failed checks to task action, against a real repository with a remote and a stand-in GitHub
 *  the test steers: what it sends, what it refuses, and what it records. Everything here is invented. */

const tempDirs: string[] = [];
const noProcesses = async () => ({ status: "ok" as const, processes: [] });
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const URL = "https://github.com/o/r/pull/21";
const run = (name: string, conclusion: string | null, extra: Record<string, unknown> = {}) =>
  ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, ...extra });
const SEMGREP = run("Semgrep", "FAILURE", { workflowName: "security", detailsUrl: "https://github.com/o/r/actions/runs/9001/job/42" });

async function setUp() {
  const root = mkdtempSync(join(tmpdir(), "meridian-failed-checks-"));
  tempDirs.push(root);
  const [dataDir, repo, origin, prompts] = [join(root, "data"), join(root, "repo"), join(root, "origin.git"), join(root, "prompts.jsonl")];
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

  // The task's CLI keeps every message it is given, and answers a hand-over of failed checks with a fix.
  const script = join(root, "fake-cli.mjs");
  writeFileSync(script, `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const say = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let n = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const text = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
  appendFileSync(process.env.FAKE_PROMPTS, JSON.stringify(text) + "\\n");
  if (text.includes(${JSON.stringify(FAILED_CHECKS_SEND_PREFIX)})) writeFileSync(join(process.cwd(), "fix-" + (n++) + ".txt"), "a fix\\n");
  say({ type: "system", subtype: "init", session_id: "sess-pr", cwd: process.cwd() });
  say({ type: "assistant", message: { id: "m" + Date.now() + n, content: [{ type: "text", text: "Cart totals\\n\\nAdds the totals." }] } });
  say({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess-pr" });
});
`, "utf8");
  /** `missing`: the CLI cannot be started at all. `dies`: it starts and ends before it answers. */
  const cli = { broken: "" as "" | "missing" | "dies" };
  const spawnCli: ChatSpawnFn = ({ cwd, env }) => {
    if (cli.broken === "missing") throw new Error("the CLI is not installed");
    return cli.broken === "dies"
      ? spawn(process.execPath, ["-e", "process.exit(3)"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(process.execPath, [script], { cwd, env: { ...env, FAKE_PROMPTS: prompts }, stdio: ["pipe", "pipe", "pipe"] });
  };

  /** What the stand-in GitHub answers, changed by each test as it goes. */
  const github = { rollup: [] as unknown, readable: true, state: "OPEN", head: "" };
  const head = () => git(["for-each-ref", "--format=%(objectname)", "refs/heads/task/"], origin).split(/\r?\n/).filter(Boolean)[0] ?? "";
  const gh: GitRunner = async (args) => {
    if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: `${URL}\n`, stderr: "" };
    if (args[0] === "pr" && args[1] === "view") {
      if (!github.readable) return { code: 1, stdout: "", stderr: "gh: could not reach GitHub" };
      return { code: 0, stdout: JSON.stringify({ number: 21, url: URL, state: github.state, baseRefName: "main", mergeable: "MERGEABLE", headRefOid: github.head || head(), statusCheckRollup: github.rollup }), stderr: "" };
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
  const rowOf = (service: ProjectChat) => async () => (await service.listSessions("proj")).find((s) => s.id === task.id);
  const row = rowOf(chat);
  const rest = async (service = chat) => {
    for (let i = 0; i < 400; i++) {
      const seen = await rowOf(service)();
      if (seen && !seen.running) return seen;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("the task did not come to rest");
  };
  await chat.openPr(target, { merge: false });
  await rest();
  const said = () => existsSync(prompts) ? readFileSync(prompts, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string) : [];
  const handovers = () => said().filter((text) => text.includes(FAILED_CHECKS_SEND_PREFIX));
  const copyHead = () => git(["rev-parse", "HEAD"], task.folder!);
  const status = async () => (await chat.projectStatus({ key: "proj", folder: repo }, task.id)).task!;
  return { chat, github, cli, target, row, rest, status, head, copyHead, said, handovers, start, id: task.id, folder: task.folder! };
}

describe("Send failed checks to task", () => {
  it("hands the task its pull request, the verified commit, the failed checks and their runs, once per commit", async () => {
    const s = await setUp();
    let restarted: ProjectChat | undefined;
    try {
      const failedAt = s.copyHead();
      expect(s.head()).toBe(failedAt);
      s.github.rollup = [SEMGREP, run("unit tests", "SUCCESS"), run("deploy preview", "CANCELLED")];
      // The status read is what makes the button the recommended one.
      expect((await s.status()).pr?.checks).toEqual({ state: "failed", headSha: failedAt, failed: ["Semgrep", "deploy preview"], fixable: ["Semgrep"] });

      const sent = await s.chat.sendFailedChecks(s.target);
      expect(sent).toEqual({ pr: 21, head: failedAt, failed: ["Semgrep"], sends: 1 });
      // Acknowledged once the message is in the conversation: the record says delivered, and by whom.
      expect((await s.row())?.pr?.checksSent).toEqual([{ headSha: failedAt, at: expect.any(String), failed: ["Semgrep"], by: "person", delivered: true }]);
      // Pressed again while the task works on it: nothing is sent mid-turn or twice.
      await expect(s.chat.sendFailedChecks(s.target)).rejects.toMatchObject({ status: 409, detail: { checksSend: "busy" } });
      await s.rest();

      const [message] = s.handovers();
      expect(s.handovers()).toHaveLength(1);
      expect(message).toContain(`${FAILED_CHECKS_SEND_PREFIX} #21 (${URL}) at commit ${failedAt}, which is the commit your copy is on.`);
      expect(message).toContain('- "Semgrep" (workflow "security"), run 9001, job 42: https://github.com/o/r/actions/runs/9001/job/42');
      expect(message).toContain('"deploy preview" (cancelled)');
      expect(message).toContain("Do not weaken, skip, disable or delete a check");

      // The task committed a fix and Meridian pushed it: a new head, whose checks are a new question.
      const fixedAt = s.copyHead();
      expect(fixedAt).not.toBe(failedAt);
      expect(s.head()).toBe(fixedAt);
      // The old failure is not sent for the new commit before GitHub has checked it...
      s.github.rollup = [run("Semgrep", null)];
      await expect(s.chat.sendFailedChecks(s.target)).rejects.toMatchObject({ status: 409, detail: { checksSend: "not_failed" }, message: "The checks of pull request #21 are running again. Nothing was sent." });
      // ...and when the new commit fails too, that is sent, once, and counted.
      s.github.rollup = [SEMGREP];
      expect(await s.chat.sendFailedChecks(s.target)).toMatchObject({ head: fixedAt, sends: 2 });
      await s.rest();
      expect(s.handovers()).toHaveLength(2);
      expect((await s.row())?.pr?.checksSent?.map((entry) => entry.headSha)).toEqual([failedAt, fixedAt]);

      // A Bridge that starts again still knows what was sent: the same commit is refused, not sent twice.
      await s.chat.dispose();
      restarted = s.start();
      const thirdHead = s.copyHead();
      expect((await restarted.listSessions("proj")).find((row) => row.id === s.id)?.pr?.checksSent).toHaveLength(2);
      s.github.rollup = [SEMGREP];
      expect(await restarted.sendFailedChecks(s.target)).toMatchObject({ head: thirdHead, sends: 3 });
      await s.rest(restarted);
      // The task answered with a commit again; put GitHub's failure back on the commit that was just sent.
      s.github.head = thirdHead;
      git(["reset", "-q", "--hard", thirdHead], s.folder);
      await expect(restarted.sendFailedChecks(s.target)).rejects.toMatchObject({
        status: 409, detail: { checksSend: "already_sent" }, message: `The failed checks of commit ${thirdHead.slice(0, 7)} were already sent to the task.`,
      });
      expect(s.handovers()).toHaveLength(3);
    } finally {
      await restarted?.dispose();
      await s.chat.dispose();
    }
  }, 120_000);

  it("sends nothing for checks that are running, missing, passed, unreadable, cancelled, or of another commit", async () => {
    const s = await setUp();
    try {
      const refused = async (code: string) => {
        await expect(s.chat.sendFailedChecks(s.target)).rejects.toMatchObject({ status: 409, detail: { checksSend: code } });
        expect((await s.row())?.pr?.checksSent).toBeUndefined();
      };
      s.github.rollup = [run("Semgrep", null), run("lint", "FAILURE")];
      await refused("not_failed");
      s.github.rollup = [];
      await refused("not_failed");
      s.github.rollup = [run("Semgrep", "SUCCESS")];
      await refused("not_failed");
      s.github.rollup = "not a list";
      await refused("unreadable");
      s.github.rollup = [run("Semgrep", "SOMETHING_NEW")];
      await refused("unreadable");
      s.github.readable = false;
      await refused("unreadable");
      s.github.readable = true;
      // Cancelled, timed out and stale stop a merge and are not a failure of the work.
      s.github.rollup = [run("build", "CANCELLED"), run("e2e", "TIMED_OUT"), run("old", "STALE")];
      await refused("not_fixable");
      // GitHub has another head than the copy: its checks say nothing about this work.
      s.github.rollup = [SEMGREP];
      s.github.head = "1111111111111111111111111111111111111111";
      await refused("head_mismatch");
      s.github.head = "";
      // The copy moved on without a push.
      writeFileSync(join(s.folder, "later.txt"), "later\n");
      git(["add", "-A"], s.folder);
      git(["commit", "-q", "-m", "later"], s.folder);
      await refused("head_mismatch");
      git(["reset", "-q", "--hard", "HEAD~1"], s.folder);
      // Off its branch.
      git(["checkout", "-q", "--detach"], s.folder);
      await refused("head_mismatch");
      git(["checkout", "-q", "-"], s.folder);
      // A pull request that is no longer open.
      s.github.state = "CLOSED";
      await refused("not_open");
      s.github.state = "OPEN";
      // Through all of it the task was told nothing.
      expect(s.handovers()).toEqual([]);
      // With the failure real and current, it goes.
      expect(await s.chat.sendFailedChecks(s.target)).toMatchObject({ pr: 21, sends: 1 });
      await s.rest();
      expect(s.handovers()).toHaveLength(1);
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);

  it("does not keep a hand-over the task never got to work on, and can send it again", async () => {
    const s = await setUp();
    try {
      s.github.rollup = [SEMGREP];
      // The task's session is gone and its CLI will not start.
      await s.chat.dispose();
      const chat = s.start();
      try {
        const sent = async () => (await chat.listSessions("proj")).find((row) => row.id === s.id)?.pr?.checksSent;
        // It cannot be started: the message is in the conversation and the turn fails at once, so once the
        // task is at rest nothing says it was told.
        s.cli.broken = "missing";
        await chat.sendFailedChecks(s.target).catch(() => undefined);
        await s.rest(chat);
        expect(await sent()).toBeUndefined();
        expect((await chat.listSessions("proj")).find((row) => row.id === s.id)?.running).toBe(false);
        // It starts and dies before it answers: the turn failed, so the hand-over does not stand either.
        s.cli.broken = "dies";
        await chat.sendFailedChecks(s.target).catch(() => undefined);
        await s.rest(chat);
        expect(await sent()).toBeUndefined();
        expect(s.handovers()).toEqual([]);
        // Once the CLI works again the same commit's failure is sent: nothing recorded it as done.
        s.cli.broken = "";
        expect(await chat.sendFailedChecks(s.target)).toMatchObject({ sends: 1 });
        await s.rest(chat);
        expect(s.handovers()).toHaveLength(1);
      } finally {
        await chat.dispose();
      }
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);

  it("forgets what was sent once the checks pass, so advice about an old failure does not outlive it", async () => {
    const s = await setUp();
    try {
      s.github.rollup = [SEMGREP];
      await s.chat.sendFailedChecks(s.target);
      await s.rest();
      expect((await s.row())?.pr?.checksSent).toHaveLength(1);
      // Still running on the new commit: what was sent is kept, because nothing has passed yet.
      s.github.rollup = [run("Semgrep", null)];
      expect((await s.status()).pr).toMatchObject({ checks: { state: "pending" }, checksSent: [expect.anything()] });
      s.github.rollup = [run("Semgrep", "SUCCESS")];
      const passed = (await s.status()).pr;
      expect(passed?.checks).toEqual({ state: "passed", headSha: s.head(), failed: [] });
      expect(passed?.checksSent).toBeUndefined();
      expect((await s.row())?.pr?.checksSent).toBeUndefined();
    } finally {
      await s.chat.dispose();
    }
  }, 120_000);
});
