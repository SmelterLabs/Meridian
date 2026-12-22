import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { TaskReviewRunner } from "./project-chat/review.js";
import { ReviewSettingsStore } from "./review-settings.js";
import { TaskWorktreeSweeper } from "./sessions/sweep.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";
import { TRANSCRIPTS_DIR_NAME as TRANSCRIPTS } from "./project-chat/store.js";

/** A task's screen must not contradict itself: these cover the three ways it did. A pull request opened or
 *  merged outside Meridian, a copy that is not on its task branch, and a plan step whose own session said it
 *  did not do the step. Every repository, branch, pull request and reply here is invented. */

const tempDirs: string[] = [];
const noProcesses = async () => ({ status: "ok" as const, processes: [] });

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-task-truth-"));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "pipe" }).toString().trim();
}

/** A stand-in CLI that does what its prompt's `[[...]]` words say: `[[write:NAME]]` writes a file,
 *  `[[blocked:REASON]]` ends the reply with the blocked line, `[[quote]]` only quotes that line mid-reply. */
function fakeCli(dir: string): string {
  const scriptPath = join(dir, "fake-step-cli.mjs");
  writeFileSync(scriptPath, `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const text = JSON.stringify(msg.message);
  const write = /\\[\\[write:([a-z0-9.-]+)\\]\\]/.exec(text);
  if (write) writeFileSync(join(process.cwd(), write[1]), "made by the step\\n");
  const blocked = /\\[\\[blocked:([^\\]]+)\\]\\]/.exec(text);
  let reply = "The step is done.";
  if (blocked) reply = "I could not do this step.\\n\\nMERIDIAN-STEP-BLOCKED: " + blocked[1] + "\\n";
  else if (text.includes("[[quote]]")) reply = "The plan says to end with\\nMERIDIAN-STEP-BLOCKED: some reason\\nwhen a step cannot be done. This one could, and is done.";
  send({ type: "system", subtype: "init", session_id: "sess-step", cwd: process.cwd() });
  send({ type: "assistant", message: { id: "m" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess-step" });
});
`, "utf8");
  return scriptPath;
}

interface FakePr {
  number: number; state: "OPEN" | "MERGED" | "CLOSED"; headRefName: string; headRefOid: string;
  isCrossRepository?: boolean; mergedAt?: string; mergeCommit?: { oid: string } | null;
}

/** A project with a remote, one task with `commits` commits on its branch, and a GitHub that lists `prs`. */
async function scene(opts: {
  commits?: number; ghMissing?: boolean;
  /** Stands in front of real git: answer a call here, or return undefined to let git run. */
  git?: (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string } | undefined>;
  findProcessesInFolder?: typeof noProcesses;
  /** Waited for before GitHub answers a list of a branch's pull requests. */
  beforeList?: () => Promise<void>;
} = {}) {
  const root = makeTempDir();
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@example.test"], repo);
  writeFileSync(join(repo, "readme.txt"), "base\n");
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "initial"], repo);
  git(["init", "-q", "--bare", "-b", "main", origin], root);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "-q", "origin", "main"], repo);

  const prs: FakePr[] = [];
  const asked: string[][] = [];
  const gh: GitRunner = async (args) => {
    asked.push(args);
    if (opts.ghMissing) return { code: 1, stdout: "", stderr: "gh was not found on this computer." };
    if (args[0] === "pr" && args[1] === "list") {
      await opts.beforeList?.();
      const branch = args[args.indexOf("--head") + 1];
      return {
        code: 0, stderr: "",
        stdout: JSON.stringify(prs.filter((pr) => pr.headRefName === branch).map((pr) => ({
          number: pr.number, url: `https://example.test/o/r/pull/${pr.number}`, state: pr.state, baseRefName: "main",
          headRefName: pr.headRefName, headRefOid: pr.headRefOid, isCrossRepository: pr.isCrossRepository ?? false,
          mergedAt: pr.mergedAt ?? null, mergeCommit: pr.mergeCommit ?? null,
        }))),
      };
    }
    if (args[0] === "pr" && args[1] === "view") {
      const pr = prs.find((item) => args[2] === `https://example.test/o/r/pull/${item.number}`);
      if (!pr) return { code: 1, stdout: "", stderr: "no pull requests found" };
      return {
        code: 0, stderr: "",
        stdout: JSON.stringify({ number: pr.number, url: args[2], state: pr.state, baseRefName: "main", headRefOid: pr.headRefOid, mergeable: "MERGEABLE" }),
      };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  const script = fakeCli(root);
  const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const gitRunner: GitRunner | undefined = opts.git
    ? async (args, cwd, timeoutMs) => (await opts.git!(args, cwd)) ?? runGit(args, cwd, timeoutMs)
    : undefined;
  const chat = new ProjectChat(dataDir, {
    spawnCli, gh, findProcessesInFolder: opts.findProcessesInFolder ?? noProcesses, closeRetryDelayMs: 0,
    ...(gitRunner ? { git: gitRunner } : {}),
  });
  const project = { key: "shop", folder: repo };
  const task = await chat.createSession(project, { title: "Gift wrap" });
  const folder = task.folder!;
  const branch = task.branch!;
  for (let n = 1; n <= (opts.commits ?? 2); n++) {
    writeFileSync(join(folder, `wrap-${n}.txt`), `${n}\n`);
    git(["add", "-A"], folder);
    git(["commit", "-q", "-m", `Wrap part ${n}`], folder);
  }
  const target = { key: "shop", folder, session: task.id };
  const tip = () => git(["rev-parse", `refs/heads/${branch}`], repo);
  const row = async () => (await chat.listSessions("shop")).find((item) => item.id === task.id)!;
  const status = async () => (await chat.projectStatus(project, task.id)).task!;
  const settled = async (done: () => Promise<boolean>) => {
    for (let attempt = 0; !(await done()); attempt++) {
      if (attempt > 400) throw new Error("The task did not settle.");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  /** Every saved transcript of this Bridge as one text: the lines Meridian and the CLI left in the chats. */
  const transcript = () => {
    const dir = join(dataDir, TRANSCRIPTS);
    if (!existsSync(dir)) return "";
    return readdirSync(dir).map((name) => (JSON.parse(readFileSync(join(dir, name), "utf8")) as { messages?: Array<{ text: string }> }))
      .flatMap((file) => (Array.isArray(file) ? file : file.messages ?? []) as Array<{ text: string }>)
      .map((message) => message.text).join("\n");
  };
  /** What another session did by hand: push the branch, squash-merge it on the remote, leave the copy detached. */
  const mergeOutside = (number: number, head = tip()) => {
    git(["push", "-q", "origin", `${head}:refs/heads/${branch}`], repo);
    prs.push({ number, state: "MERGED", headRefName: branch, headRefOid: head, mergedAt: "2031-02-03T04:05:06Z" });
  };
  return { root, repo, dataDir, chat, project, task, folder, branch, target, prs, asked, gh, tip, row, status, settled, transcript, mergeOutside };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("a pull request opened or merged outside Meridian", () => {
  it("lands a task whose branch was merged elsewhere with the same tip, even with the copy left detached", async () => {
    const s = await scene();
    try {
      expect(await s.row()).toMatchObject({ commits: 2, pr: null });
      s.mergeOutside(41);
      git(["fetch", "-q", "origin"], s.folder);
      git(["checkout", "-q", "--detach", "origin/main"], s.folder);

      // Opening the task is enough: it reads Merged at once, and the usual landing removes the copy.
      const seen = await s.status();
      expect(seen.pr).toMatchObject({ number: 41, state: "merged" });
      expect(seen.offBranch).toBeUndefined();
      await s.settled(async () => (await s.row()).landed);
      expect(await s.row()).toMatchObject({ landed: true, pr: { number: 41, state: "merged", mergedAt: "2031-02-03T04:05:06.000Z" } });
      expect(existsSync(s.folder)).toBe(false);
      expect(git(["branch", "--list", s.branch], s.repo)).toBe("");
      expect(s.transcript()).toContain("Pull request #41 was merged.");
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("keeps the task open and names the commits a merged pull request did not include", async () => {
    const s = await scene();
    try {
      const merged = s.tip();
      s.mergeOutside(42, merged);
      writeFileSync(join(s.folder, "ribbon.txt"), "later\n");
      git(["add", "-A"], s.folder);
      git(["commit", "-q", "-m", "Add the ribbon"], s.folder);

      const seen = await s.status();
      expect(seen.pr).toBeNull();
      expect(seen.landed).toBe(false);
      expect(seen.outsideMerge).toMatchObject({ number: 42, missingCount: 1, missing: [{ subject: "Add the ribbon" }] });
      expect(await s.row()).toMatchObject({ landed: false, pr: null, commits: 3, outsideMerge: { number: 42, missingCount: 1 } });
      // Nothing was cleaned up: the copy, its branch and the later commit are all still there.
      expect(existsSync(join(s.folder, "ribbon.txt"))).toBe(true);
      expect(git(["branch", "--list", s.branch], s.repo)).not.toBe("");
      expect(s.transcript()).toContain("Pull request #42 was merged outside Meridian, but 1 commit on this task's branch is not in it");
      // Asked again, it says the same thing once: no second line in the transcript.
      await s.chat.adoptOutsidePullRequest("shop", s.task.id, { fresh: true });
      expect(s.transcript().split("was merged outside Meridian").length - 1).toBe(1);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("adopts a pull request opened elsewhere as the task's own", async () => {
    const s = await scene();
    try {
      s.prs.push({ number: 43, state: "OPEN", headRefName: s.branch, headRefOid: s.tip() });
      expect((await s.status()).pr).toMatchObject({ number: 43, state: "open" });
      expect(await s.row()).toMatchObject({ landed: false, pr: { number: 43, url: "https://example.test/o/r/pull/43", state: "open" } });
      expect(s.transcript()).toContain("Pull request #43 was opened for this task's branch outside Meridian");
      // Open PR has nothing left to open, and says so the way it does for its own pull request.
      await expect(s.chat.openPr(s.target, { merge: false })).rejects.toMatchObject({ status: 409, message: "Pull request #43 is already open for this task." });
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("ignores a fork's pull request with the same branch name, and one whose head is not the task's commit", async () => {
    const s = await scene();
    try {
      s.prs.push({ number: 44, state: "MERGED", headRefName: s.branch, headRefOid: s.tip(), isCrossRepository: true });
      s.prs.push({ number: 45, state: "OPEN", headRefName: s.branch, headRefOid: "0123456789abcdef0123456789abcdef01234567" });
      // The project's own first commit is nobody's task work, whatever the branch is called.
      s.prs.push({ number: 46, state: "MERGED", headRefName: s.branch, headRefOid: git(["rev-parse", "main"], s.repo) });
      const seen = await s.status();
      expect(seen.pr).toBeNull();
      expect(seen.outsideMerge).toBeUndefined();
      expect(await s.row()).toMatchObject({ landed: false, pr: null, commits: 2 });
      expect(existsSync(s.folder)).toBe(true);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("leaves the screen as it was when gh is missing, and does not ask on every refresh", async () => {
    const s = await scene({ ghMissing: true });
    try {
      const seen = await s.status();
      expect(seen).toMatchObject({ pr: null, landed: false });
      expect(seen.commits).toHaveLength(2);
      await s.status();
      await s.status();
      expect(s.asked.filter((args) => args[1] === "list")).toHaveLength(1);
      expect(await s.row()).toMatchObject({ landed: false, pr: null, commits: 2 });
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("asks GitHub once for an unchanged branch on refresh, and again when the branch moves", async () => {
    const s = await scene();
    try {
      await s.status();
      await s.status();
      expect(s.asked.filter((args) => args[1] === "list")).toHaveLength(1);
      writeFileSync(join(s.folder, "tag.txt"), "x\n");
      git(["add", "-A"], s.folder);
      git(["commit", "-q", "-m", "Add a tag"], s.folder);
      await s.status();
      expect(s.asked.filter((args) => args[1] === "list")).toHaveLength(2);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("lands instead of opening a second pull request on Ship & Merge, and refuses a review of merged work", async () => {
    const s = await scene();
    try {
      s.mergeOutside(47);
      await expect(s.chat.beforeTaskReview("shop", s.task.id)).rejects.toMatchObject({
        status: 409, message: "Pull request #47 for this task was already merged outside Meridian, so there is nothing left to review.",
      });
      await s.settled(async () => (await s.row()).landed);
      expect(s.asked.some((args) => args[1] === "create")).toBe(false);

      const again = await scene();
      try {
        again.mergeOutside(48);
        await again.chat.openPr(again.target, { merge: true });
        expect(await again.row()).toMatchObject({ landed: true, pr: { number: 48, state: "merged" } });
        expect(again.asked.some((args) => args[1] === "create" || args[1] === "merge")).toBe(false);
      } finally {
        await again.chat.dispose();
      }
    } finally {
      await s.chat.dispose();
    }
  }, 90_000);

  it("lands once when two reads find the same merge and the copy cannot be removed yet", async () => {
    // Something still runs in the copy, so cleanup is put off: a second landing behind the first would
    // pull the project folder again and say "merged" twice.
    // GitHub answers both lookups only once both have asked, so each hears "merged" before either lands.
    let asking = 0;
    let bothAsked = () => {};
    const both = new Promise<void>((resolve) => { bothAsked = resolve; });
    const s = await scene({
      findProcessesInFolder: async () => ({ status: "ok" as const, processes: [{ pid: 4242, name: "editor.exe" }] as never }),
      beforeList: async () => { if (++asking >= 2) bothAsked(); await both; },
    });
    try {
      s.mergeOutside(51);
      // A click and the sweep each ask for themselves, and each waits for whatever landing it started.
      const [first, second] = await Promise.all([
        s.chat.adoptOutsidePullRequest("shop", s.task.id, { fresh: true }),
        s.chat.adoptOutsidePullRequest("shop", s.task.id, { fresh: true }),
      ]);
      expect(first).toMatchObject({ found: "merged", pr: { number: 51 } });
      expect(second).toMatchObject({ found: "merged", pr: { number: 51 } });
      // Exactly one of them landed it.
      expect([first, second].filter((seen) => "landing" in seen && seen.landing)).toHaveLength(1);
      expect((await s.status()).pr).toMatchObject({ number: 51, state: "merged" });
      expect(await s.row()).toMatchObject({ landed: false, pr: { number: 51, state: "merged" } });
      expect(existsSync(s.folder)).toBe(true);
      expect(s.transcript().split("Pull request #51 was merged.").length - 1).toBe(1);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("does not take a commit for the task's own when git cannot count from the task's base", async () => {
    let unreadable = false;
    const s = await scene({
      git: async (args) => unreadable && args[0] === "rev-list" && args[2]?.includes("..") && !args[2].includes("refs/heads/")
        ? { code: 128, stdout: "", stderr: "fatal: bad revision" } : undefined,
    });
    try {
      // An open pull request whose head is below the tip is the task's only if it lies after the base.
      const below = git(["rev-parse", `${s.branch}~1`], s.repo);
      s.prs.push({ number: 52, state: "OPEN", headRefName: s.branch, headRefOid: below });
      unreadable = true;
      expect((await s.chat.adoptOutsidePullRequest("shop", s.task.id, { fresh: true })).found).toBe("none");
      expect(await s.row()).toMatchObject({ pr: null });
      unreadable = false;
      expect((await s.chat.adoptOutsidePullRequest("shop", s.task.id, { fresh: true })).found).toBe("open");
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("is found by the background sweep for a task nobody has open", async () => {
    const s = await scene();
    try {
      await s.row();
      s.mergeOutside(49);
      const sweeper = new TaskWorktreeSweeper({
        projectChat: s.chat, listProjects: async () => [s.project], gh: s.gh, findProcessesInFolder: noProcesses, removeRetryDelayMs: 1,
      });
      const report = await sweeper.sweepNow();
      expect(report.cleaned).toContainEqual(expect.objectContaining({ kind: "merged-pr", prNumber: 49 }));
      expect(await s.row()).toMatchObject({ landed: true, pr: { number: 49, state: "merged" } });
      await sweeper.dispose();
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);
});

describe("a copy that is not on its task branch", () => {
  it("says where a detached copy is, in the list, the status and the refusals", async () => {
    const s = await scene();
    try {
      git(["checkout", "-q", "--detach", "main"], s.folder);
      // The count is the branch's own, so the list and the cards still agree on two commits.
      expect(await s.row()).toMatchObject({ commits: 2, offBranch: { on: null } });
      const seen = await s.status();
      expect(seen.offBranch).toEqual({ on: null });
      expect(seen.commits).toHaveLength(2);
      const sentence = `This task's copy is on a detached HEAD (no branch), not on its branch ${s.branch}. Return it to the task branch before reviewing or opening a pull request.`;
      await expect(s.chat.openPr(s.target, { merge: false })).rejects.toMatchObject({ status: 409, message: sentence });
      await expect(s.chat.openPr(s.target, { merge: true })).rejects.toMatchObject({ status: 409, message: sentence });

      // Run Review says the same thing, never "no commits to review yet".
      const info = s.chat.getTaskForReview("shop", s.task.id)!;
      const runner = new TaskReviewRunner(s.dataDir, new ReviewSettingsStore(s.dataDir), {
        getTask: () => info,
        getAvailableModels: async () => [{ id: "claude:claude-opus-4-6", label: "Claude" }],
        resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
        spawnCli: () => { throw new Error("No reviewer may start."); },
      });
      await expect(runner.start("shop", s.task.id)).rejects.toMatchObject({ status: 409, message: sentence });
      await runner.dispose();
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("names the other branch, and returns to the task branch only when asked", async () => {
    const s = await scene();
    try {
      git(["checkout", "-q", "-b", "scratch/elsewhere", "main"], s.folder);
      expect(await s.row()).toMatchObject({ commits: 2, offBranch: { on: "scratch/elsewhere" } });
      expect((await s.status()).offBranch).toEqual({ on: "scratch/elsewhere" });
      await expect(s.chat.openPr(s.target, { merge: false })).rejects.toMatchObject({
        message: `This task's copy is on scratch/elsewhere, not on its branch ${s.branch}. Return it to the task branch before reviewing or opening a pull request.`,
      });
      // Reading never switched it back.
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], s.folder)).toBe("scratch/elsewhere");

      await s.chat.returnToTaskBranch(s.target);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], s.folder)).toBe(s.branch);
      expect((await s.row()).offBranch).toBeUndefined();
      expect((await s.status()).offBranch).toBeUndefined();
      expect(s.transcript()).toContain(`The task's copy was returned to its branch ${s.branch} (it was on scratch/elsewhere).`);
      // Already there: nothing to do, and nothing said twice.
      await s.chat.returnToTaskBranch(s.target);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("refuses to return while the copy has uncommitted changes or commits no branch holds", async () => {
    const s = await scene();
    try {
      git(["checkout", "-q", "--detach", "main"], s.folder);
      writeFileSync(join(s.folder, "loose.txt"), "not committed\n");
      await expect(s.chat.returnToTaskBranch(s.target)).rejects.toMatchObject({
        status: 409,
        message: "The copy has 1 uncommitted change on a detached HEAD (no branch). Commit or discard it there first; nothing was changed.",
      });
      expect(existsSync(join(s.folder, "loose.txt"))).toBe(true);

      git(["add", "-A"], s.folder);
      git(["commit", "-q", "-m", "Made on no branch"], s.folder);
      const stray = git(["rev-parse", "HEAD"], s.folder);
      await expect(s.chat.returnToTaskBranch(s.target)).rejects.toMatchObject({
        status: 409,
        message: "The copy's detached HEAD has 1 commit that is on no branch and would be left unreachable. Put it on a branch first (git branch <name>); nothing was changed.",
      });
      expect(git(["rev-parse", "HEAD"], s.folder)).toBe(stray);

      // Once a branch holds it, nothing would be lost and the return goes through.
      git(["branch", "kept/stray", stray], s.folder);
      await s.chat.returnToTaskBranch(s.target);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], s.folder)).toBe(s.branch);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("lets nothing else start in the copy while it is being returned to its branch", async () => {
    let held: { reached: () => void; go: Promise<void> } | undefined;
    const s = await scene({
      git: async (args) => {
        if (args[0] === "status" && args.includes("--untracked-files=all") && held) {
          const wait = held; held = undefined; wait.reached(); await wait.go;
        }
        return undefined;
      },
    });
    try {
      git(["checkout", "-q", "--detach", "main"], s.folder);
      let release = () => {};
      const reached = new Promise<void>((resolve) => {
        held = { reached: resolve, go: new Promise<void>((go) => { release = go; }) };
      });
      const returning = s.chat.returnToTaskBranch(s.target);
      await reached;
      // Mid-return: a message, Open PR and a second return are all refused, not run beside the checkout.
      expect(() => s.chat.send(s.target, "carry on", [])).toThrow("Project chat is busy.");
      await expect(s.chat.openPr(s.target, { merge: false })).rejects.toMatchObject({ status: 409 });
      await expect(s.chat.returnToTaskBranch(s.target)).rejects.toMatchObject({ status: 409 });
      release();
      await returning;
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], s.folder)).toBe(s.branch);
      // The guard is let go: the task takes work again.
      expect((await s.row()).offBranch).toBeUndefined();
      await expect(s.chat.returnToTaskBranch(s.target)).resolves.toBeUndefined();
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);

  it("takes the commit count again when the branch moved outside a turn", async () => {
    const s = await scene();
    try {
      expect(await s.row()).toMatchObject({ commits: 2 });
      writeFileSync(join(s.folder, "by-hand.txt"), "x\n");
      git(["add", "-A"], s.folder);
      git(["commit", "-q", "-m", "Committed by hand"], s.folder);
      expect(await s.row()).toMatchObject({ commits: 3 });
      git(["reset", "-q", "--hard", "HEAD~2"], s.folder);
      expect(await s.row()).toMatchObject({ commits: 1 });
      expect((await s.status()).commits).toHaveLength(1);
    } finally {
      await s.chat.dispose();
    }
  }, 60_000);
});

describe("a plan step whose session says it could not do the step", () => {
  type Step = { id?: string; title: string; prompt: string; dependsOn?: string[] };
  async function plan(steps: Step[]) {
    const s = await scene({ commits: 0 });
    const made = await s.chat.createSession(s.project, { title: "Wrap and ship", planSteps: steps });
    const read = async () => (await s.chat.listSessions("shop")).find((item) => item.id === made.id)!;
    const run = async () => {
      s.chat.startPlan(s.project, made.id);
      await s.settled(async () => {
        const now = await read();
        return !now.running && now.plan!.state !== "running";
      });
      return read();
    };
    return { ...s, made, read, run };
  }

  it("stops the plan on a blocked step, keeps what it committed and hides the line from the transcript", async () => {
    const p = await plan([
      { title: "Build", prompt: "[[write:built.txt]] Build it." },
      { title: "Release", prompt: "[[write:notes.txt]] [[blocked:A release needs this branch merged first.]]" },
      { title: "Announce", prompt: "Announce it." },
    ]);
    try {
      const after = await p.run();
      expect(after.plan).toMatchObject({ state: "failed", currentStepIndex: 1 });
      expect(after.plan!.steps.map((step) => step.status)).toEqual(["done", "failed", "pending"]);
      expect(after.plan!.steps[1]).toMatchObject({ blocked: true, error: "A release needs this branch merged first." });
      expect(after.plan!.steps[0]!.blocked).toBeUndefined();
      // What the blocked step did commit stays on the branch.
      expect(after.commits).toBe(2);
      expect(git(["log", "--format=%s", `main..${after.branch}`], p.repo)).toContain("Step 2/3: Release");
      const said = p.transcript();
      expect(said).toContain("Plan stopped on Step 2/3 (Release): the step is blocked: A release needs this branch merged first.");
      expect(said).toContain("I could not do this step.");
      expect(said).not.toContain("MERIDIAN-STEP-BLOCKED: A release needs");
      const log = p.chat.planStepLog("shop", p.made.id, 1);
      expect(log).toMatchObject({ status: "failed", outcome: "failed", error: "A release needs this branch merged first." });
      expect(log.messages.filter((message) => message.role === "assistant").at(-1)!.text).toBe("I could not do this step.");

      // The actions a failed step has still apply, and settle it as they always did.
      const done = p.chat.markPlanStepDone(p.project, p.made.id);
      expect(done.plan!.steps[1]).toMatchObject({ status: "done" });
      expect(done.plan!.steps[1]!.blocked).toBeUndefined();
      expect(done.plan!.steps[1]!.error).toBeUndefined();
      expect(done.plan!.state).toBe("paused");
    } finally {
      await p.chat.dispose();
    }
  }, 90_000);

  it("counts a step done when the line is only quoted mid-reply, and when the step changed nothing", async () => {
    const p = await plan([
      { title: "Explain", prompt: "[[quote]] Explain the rule." },
      { title: "Check", prompt: "Check that nothing needs changing." },
    ]);
    try {
      const after = await p.run();
      expect(after.plan!.state).toBe("completed");
      expect(after.plan!.steps.map((step) => step.status)).toEqual(["done", "done"]);
      expect(after.plan!.steps.some((step) => step.blocked)).toBe(false);
      expect(after.commits).toBe(0);
      expect(p.transcript()).toContain("MERIDIAN-STEP-BLOCKED: some reason");
    } finally {
      await p.chat.dispose();
    }
  }, 90_000);

  it("lets a parallel wave's other steps finish and merge, and does not start what depends on the blocked one", async () => {
    const p = await plan([
      { id: "a", title: "Wrap", prompt: "[[write:wrap.txt]] Wrap it.", dependsOn: [] },
      { id: "b", title: "Deploy", prompt: "[[write:half.txt]] [[blocked:Deploying needs the merged branch.]]", dependsOn: [] },
      { id: "c", title: "After deploy", prompt: "[[write:after.txt]] Follow up.", dependsOn: ["b"] },
    ]);
    try {
      const after = await p.run();
      expect(after.plan!.steps.map((step) => step.status)).toEqual(["done", "failed", "pending"]);
      expect(after.plan!.steps[1]).toMatchObject({ blocked: true, error: "Deploying needs the merged branch." });
      expect(after.plan!.state).toBe("failed");
      // Both steps' commits are on the plan's branch; the dependent step never ran.
      const files = git(["ls-tree", "--name-only", "-r", after.branch!], p.repo);
      expect(files).toContain("wrap.txt");
      expect(files).toContain("half.txt");
      expect(files).not.toContain("after.txt");
      const said = p.transcript();
      expect(said).toContain("Parallel Step 2/3 (Deploy) is blocked: Deploying needs the merged branch.");
      expect(said).toContain("Parallel wave finished with blocked step(s).");
      expect(p.chat.planStepLog("shop", p.made.id, 1).messages.some((message) => message.text.includes("MERIDIAN-STEP-BLOCKED"))).toBe(false);

      // Skip step settles it, and the plan can go on to the step that waited.
      const skipped = p.chat.skipPlanStep(p.project, p.made.id);
      expect(skipped.plan!.steps[1]).toMatchObject({ status: "skipped" });
      expect(skipped.plan!.steps[1]!.blocked).toBeUndefined();
    } finally {
      await p.chat.dispose();
    }
  }, 120_000);
});
