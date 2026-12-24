import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recommendNextAction } from "../../../../shared/review-recommendation.js";
import type { TaskReviewRun } from "../../../../shared/contracts/review.js";
import { ReviewSettingsStore } from "../review-settings.js";
import { runGit, type GitRunner } from "../sessions/worktree.js";
import type { ChatSpawnFn } from "./cli-drivers.js";
import { readChangesSinceReview } from "./review-resolution.js";
import { formatReviewPrComment, TaskReviewRunner, type TaskReviewInfo } from "./review.js";

/** A re-review after the base was merged into an approved task looks at how the merge was resolved, and
 *  at nothing else. Every repository here is a real temporary one; the reviewer is a stand-in that
 *  saves the prompt it was sent and answers with the verdict the test chose. */

// Dozens of git calls per test: about ten seconds for the longest on an idle Windows computer.
vi.setConfig({ testTimeout: 60_000 });

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-conflict-check-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakeReviewer(dir: string): string {
  const path = join(dir, "fake-reviewer.mjs");
  writeFileSync(path, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const text = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
  writeFileSync(process.env.FAKE_PROMPT_FILE, text);
  send({ type: "system", subtype: "init", session_id: "rev", cwd: process.cwd() });
  const reply = "Checked.\\n\\n\`\`\`meridian-review\\n" + process.env.FAKE_VERDICT + "\\n\`\`\`";
  send({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "rev" });
});
`, "utf8");
  return path;
}

const APPROVE = { verdict: "approve", riskLevel: "low", summary: "Fine.", changeGroups: [], findings: [] };
const BLOCKED = {
  verdict: "changes_requested", riskLevel: "medium", summary: "The task's line was dropped.", changeGroups: [],
  findings: [{ severity: "blocker", file: "app.txt", line: 2, title: "The task's change to line two is gone", detail: "The resolution kept only the base's line." }],
};

const BASE_FILE = "one\ntwo\nthree\nfour\nfive\n";

/** A project on `main`, a task copy on `task/x` with one commit that changes line two of app.txt. */
function scene(opts: { git?: GitRunner } = {}) {
  const dataDir = makeTempDir();
  const root = makeTempDir();
  const folder = join(root, "copy");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args],
      { cwd, stdio: "pipe" }).toString().trim();
  const write = (cwd: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  };
  const commit = (cwd: string, message: string, files: Record<string, string>) => {
    write(cwd, files);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  git(root, "init", "-qb", "main");
  const base = commit(root, "base", { "app.txt": BASE_FILE, "notes.txt": "notes\n", "extra.txt": "extra\n" });
  git(root, "worktree", "add", "-qb", "task/x", folder);
  const taskCommit = commit(folder, "task: line two", { "app.txt": BASE_FILE.replace("two\n", "two from the task\n") });

  /** Merges main into the task. With `resolve`, the merge is expected to stop and those files are what is committed. */
  const mergeMain = (resolve?: Record<string, string>) => {
    try {
      git(folder, "merge", "--no-ff", "--no-edit", "main");
      if (resolve) throw new Error("expected a conflict");
    } catch (error) {
      if (!resolve) throw error;
      write(folder, resolve);
      git(folder, "add", "-A");
      git(folder, "commit", "-q", "--no-edit");
    }
    return git(folder, "rev-parse", "HEAD");
  };

  const task: TaskReviewInfo = {
    root, folder, branch: "task/x", base, baseBranch: "main", title: "Line two", model: "codex:author",
    lastCommitModel: "codex:author", landed: false, running: false,
  };
  const scriptPath = fakeReviewer(dataDir);
  const promptFile = join(dataDir, "prompt.txt");
  let verdict: unknown = APPROVE;
  const spawnCli: ChatSpawnFn = () => spawn(process.execPath, [scriptPath], {
    cwd: folder, env: { ...process.env, FAKE_PROMPT_FILE: promptFile, FAKE_VERDICT: JSON.stringify(verdict) }, stdio: ["pipe", "pipe", "pipe"],
  });
  const runner = new TaskReviewRunner(dataDir, new ReviewSettingsStore(dataDir), {
    getTask: () => task,
    getAvailableModels: async () => [{ id: "claude:reviewer", label: "Reviewer" }],
    resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
    spawnCli,
    ...(opts.git ? { git: opts.git } : {}),
  });

  /** Runs one review to its end and returns the run with the prompt the reviewer was sent. */
  const review = async (answer: unknown = APPROVE): Promise<{ run: TaskReviewRun; prompt: string }> => {
    verdict = answer;
    const started = await runner.start("proj", "task-1");
    for (let i = 0; i < 400; i++) {
      const latest = (await runner.snapshot("proj", "task-1")).latest;
      if (latest?.id === started.reviewId && latest.status !== "running" && latest.finishedAt) {
        return { run: latest, prompt: readFileSync(promptFile, "utf8") };
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("the review did not finish");
  };
  const head = () => git(folder, "rev-parse", "HEAD");
  return { runner, review, git, commit, mergeMain, root, folder, task, base, taskCommit, head };
}

/** main changes the same line the task changed, and an unrelated file. */
function conflictOnMain(s: ReturnType<typeof scene>, baseLine = "two from the base") {
  return s.commit(s.root, "base: line two", {
    "app.txt": BASE_FILE.replace("two\n", `${baseLine}\n`),
    "notes.txt": "notes rewritten on the base\n",
  });
}
const BOTH = BASE_FILE.replace("two\n", "two from the task\ntwo from the base\n");
const BASE_ONLY = BASE_FILE.replace("two\n", "two from the base\n");

describe("conflict check: a re-review of only the resolution", () => {
  it("gives the reviewer the resolution, the conflicted path and both sides, and restores the approval", async () => {
    const s = scene();
    try {
      const first = await s.review();
      expect(first.run).toMatchObject({ round: 1, verdict: "approve" });
      expect(first.run.kind).toBeUndefined();
      expect(first.prompt).toContain("### Diff");

      conflictOnMain(s);
      const merge = s.mergeMain({ "app.txt": BOTH });
      expect((await s.runner.snapshot("proj", "task-1")).stale).toBe(true);

      const check = await s.review();
      expect(check.run).toMatchObject({
        kind: "conflict_check", round: 1, commitSha: merge, verdict: "approve", status: "completed", incrementalFrom: s.taskCommit,
      });
      const prompt = check.prompt;
      expect(prompt).toContain("This is a conflict check, not a review of the whole task.");
      expect(prompt).toContain("### Conflict check scope (locked)");
      expect(prompt).toContain(`An earlier review approved this task at commit \`${s.taskCommit.slice(0, 7)}\``);
      expect(prompt).toContain("was either side's change lost, duplicated or combined wrongly?");
      expect(prompt).toContain("Findings outside the resolution are out of scope.");
      expect(prompt).toContain("Conflicted paths: `app.txt`");
      // What the resolver decided: the conflict markers go, both lines stay.
      expect(prompt).toContain("remerge CONFLICT (content): Merge conflict in app.txt");
      expect(prompt).toMatch(/-<<<<<<< /);
      expect(prompt).toMatch(/->>>>>>> /);
      // Each side's own change to the conflicted path.
      expect(prompt).toContain("What the task had changed in the conflicted paths before the merge:");
      expect(prompt).toContain("+two from the task");
      expect(prompt).toContain("What `main` had changed in the same paths:");
      expect(prompt).toContain("+two from the base");
      // Not the whole task again, and not what the base changed in a file that did not conflict.
      expect(prompt).not.toContain("### Diff");
      expect(prompt).not.toContain("### Re-review scope");
      expect(prompt).not.toContain("notes rewritten on the base");

      // The approval stands for exactly this commit.
      const snapshot = await s.runner.snapshot("proj", "task-1");
      expect(snapshot.stale).toBe(false);
      const summary = s.runner.latestSummary("proj", "task-1", merge);
      expect(summary).toMatchObject({ kind: "conflict_check", verdict: "approve", stale: false, round: 1, commitSha: merge });
      expect(recommendNextAction({
        commits: 2, review: { status: "completed", verdict: "approve", stale: false, round: 1, conflictCheck: true },
      })?.action).toBe("ship_merge");
      expect(formatReviewPrComment(check.run)).toContain("Conflict check: reviewed only how the merges since the approval");
      // One more commit and the approval is for an older commit again.
      const later = s.commit(s.folder, "more", { "extra.txt": "more\n" });
      expect(s.runner.latestSummary("proj", "task-1", later)?.stale).toBe(true);
    } finally {
      await s.runner.dispose();
    }
  });

  it("shows a side that was dropped, and its blocker is sent back without using up a round", async () => {
    const s = scene();
    try {
      // Three approved rounds: the task is at the round cap before the conflict.
      await s.review();
      s.commit(s.folder, "two", { "extra.txt": "two\n" });
      await s.review();
      s.commit(s.folder, "three", { "extra.txt": "three\n" });
      const third = await s.review();
      expect(third.run.round).toBe(3);

      conflictOnMain(s);
      s.mergeMain({ "app.txt": BASE_ONLY });
      const check = await s.review(BLOCKED);
      expect(check.run).toMatchObject({ kind: "conflict_check", round: 3, verdict: "changes_requested" });
      // The resolution threw the task's line away: the reviewer is shown exactly that.
      const resolution = check.prompt.slice(
        check.prompt.indexOf("What was decided in the merge commit:"),
        check.prompt.indexOf("What the task had changed in the conflicted paths"),
      );
      expect(resolution).toMatch(/\n-two from the task\n/);
      expect(resolution).toMatch(/\n two from the base\n/);

      const summary = s.runner.latestSummary("proj", "task-1", s.head())!;
      expect(summary).toMatchObject({ kind: "conflict_check", round: 3, blockerCount: 1, stale: false });
      const state = (conflictCheck: boolean) => recommendNextAction({
        commits: 4,
        review: { status: "completed", verdict: "changes_requested", blockerCount: 1, stale: false, round: summary.round!, conflictCheck },
      });
      // A normal third round with a blocker is a decision. The conflict check is not a round.
      expect(state(false)?.action).toBe("decide");
      expect(state(true)).toMatchObject({ action: "send_findings" });

      // The fix is an ordinary commit: an ordinary re-review of it, with the check's finding carried in.
      s.commit(s.folder, "restore the task's line", { "app.txt": BOTH });
      const fixed = await s.review();
      expect(fixed.run).toMatchObject({ round: 4, verdict: "approve" });
      expect(fixed.run.kind).toBeUndefined();
      expect(fixed.prompt).toContain("### Re-review scope (locked)");
      expect(fixed.prompt).toContain("The task's change to line two is gone");
      expect(fixed.prompt).not.toContain("Conflict resolutions since");
    } finally {
      await s.runner.dispose();
    }
  });

  it("shows an edit hidden inside a merge commit that Git merged without a conflict", async () => {
    const s = scene();
    try {
      await s.review();
      s.commit(s.root, "base: notes only", { "notes.txt": "notes rewritten on the base\n" });
      s.mergeMain();
      // The merge was clean. Somebody then changed an unrelated file inside the same commit.
      writeFileSync(join(s.folder, "extra.txt"), "extra\nslipped into the merge\n");
      s.git(s.folder, "add", "-A");
      s.git(s.folder, "commit", "-q", "--amend", "--no-edit");
      expect((await s.runner.snapshot("proj", "task-1")).stale).toBe(true);

      const check = await s.review();
      expect(check.run).toMatchObject({ kind: "conflict_check", round: 1 });
      expect(check.prompt).toContain("Git merged these two commits without a conflict, and the merge commit still differs from that result");
      expect(check.prompt).toContain("+slipped into the merge");
      expect(check.prompt).toContain("A change in that diff to a file that is not listed as conflicted is an edit made inside the merge commit.");
      expect(check.prompt).not.toContain("Conflicted paths:");
      expect(check.prompt).not.toContain("notes rewritten on the base");
    } finally {
      await s.runner.dispose();
    }
  });

  it("covers two merges in a row, and a clean sync between them adds nothing", async () => {
    const s = scene();
    try {
      await s.review();
      conflictOnMain(s);
      const firstMerge = s.mergeMain({ "app.txt": BOTH });
      s.commit(s.root, "base: notes again", { "notes.txt": "a clean sync\n" });
      s.mergeMain();
      s.commit(s.root, "base: line two again", { "app.txt": BASE_FILE.replace("two\n", "two from the base, again\n") });
      const secondMerge = s.mergeMain({ "app.txt": BOTH.replace("two from the base\n", "two from the base, again\n") });

      const since = await readChangesSinceReview(s.folder, "refs/heads/main", s.taskCommit, secondMerge);
      expect(since).toMatchObject({ cleanSyncs: 1, commitRanges: [] });
      expect(since?.resolutions.map((item) => item.merge)).toEqual([firstMerge, secondMerge]);

      const check = await s.review();
      expect(check.run).toMatchObject({ kind: "conflict_check", round: 1, commitSha: secondMerge });
      expect(check.prompt).toContain(`#### Resolution 1 of 2: merge \`${firstMerge.slice(0, 7)}\``);
      expect(check.prompt).toContain(`#### Resolution 2 of 2: merge \`${secondMerge.slice(0, 7)}\``);
      expect(check.prompt).toContain("2 of those merges needed");
      expect(check.prompt).not.toContain("a clean sync");
    } finally {
      await s.runner.dispose();
    }
  });

  it("reviews ordinary commits and the resolution together, as a round, and never skips unreviewed work", async () => {
    const s = scene();
    try {
      const first = await s.review(BLOCKED);
      expect(first.run).toMatchObject({ round: 1, verdict: "changes_requested" });
      const before = s.commit(s.folder, "before the merge", { "extra.txt": "written before the merge\n" });
      conflictOnMain(s);
      const merge = s.mergeMain({ "app.txt": BOTH });
      const after = s.commit(s.folder, "after the merge", { "extra.txt": "written before the merge\nwritten after the merge\n" });

      const since = await readChangesSinceReview(s.folder, "refs/heads/main", s.taskCommit, after);
      expect(since?.commitRanges).toEqual([{ from: s.taskCommit, to: before }, { from: merge, to: after }]);

      const second = await s.review();
      expect(second.run).toMatchObject({ round: 2, verdict: "approve", incrementalFrom: s.taskCommit });
      expect(second.run.kind).toBeUndefined();
      const prompt = second.prompt;
      expect(prompt).toContain("### Re-review scope (locked)");
      expect(prompt).toContain("Verify ONLY three things");
      // The earlier findings are carried in.
      expect(prompt).toContain("#### Earlier findings");
      expect(prompt).toContain("The task's change to line two is gone");
      // Both runs of the task's own commits.
      expect(prompt).toContain("+written before the merge");
      expect(prompt).toContain("+written after the merge");
      // And the resolution.
      expect(prompt).toContain(`#### Conflict resolutions since \`${s.taskCommit.slice(0, 7)}\``);
      expect(prompt).toContain("Conflicted paths: `app.txt`");
      expect(prompt).toContain("remerge CONFLICT (content): Merge conflict in app.txt");
      // What the base changed by itself is not the task's work.
      expect(prompt).not.toContain("notes rewritten on the base");
      expect(prompt).not.toContain("### Conflict check scope");
    } finally {
      await s.runner.dispose();
    }
  });

  it("keeps an approval across a clean sync with no review at all", async () => {
    const s = scene();
    try {
      const first = await s.review();
      s.commit(s.root, "base: notes only", { "notes.txt": "notes rewritten on the base\n" });
      const merge = s.mergeMain();
      const snapshot = await s.runner.snapshot("proj", "task-1");
      expect(snapshot).toMatchObject({ stale: false, syncedWithBase: true, headSha: merge });
      expect(snapshot.latest?.id).toBe(first.run.id);
      expect(snapshot.history).toHaveLength(1);
      expect(await readChangesSinceReview(s.folder, "refs/heads/main", s.taskCommit, merge))
        .toMatchObject({ cleanSyncs: 1, resolutions: [], commitRanges: [] });
      // Asked for anyway, it is an ordinary review of the whole task: there is no resolution to check.
      const again = await s.review();
      expect(again.run.kind).toBeUndefined();
      expect(again.run.round).toBe(2);
      expect(again.prompt).toContain("### Diff");
    } finally {
      await s.runner.dispose();
    }
  });

  it("falls back to a review of the whole task when Git has no --remerge-diff", async () => {
    const olderGit: GitRunner = async (args, cwd, timeout) => args.includes("--remerge-diff")
      ? { code: 129, stdout: "", stderr: "fatal: unrecognized argument: --remerge-diff" }
      : runGit(args, cwd, timeout);
    const s = scene({ git: olderGit });
    try {
      await s.review();
      conflictOnMain(s);
      const merge = s.mergeMain({ "app.txt": BOTH });
      expect(await readChangesSinceReview(s.folder, "refs/heads/main", s.taskCommit, merge, olderGit)).toBeNull();
      const again = await s.review();
      expect(again.run.kind).toBeUndefined();
      expect(again.run).toMatchObject({ round: 2, commitSha: merge });
      expect(again.run.incrementalFrom).toBeUndefined();
      expect(again.prompt).toContain("### Diff");
      expect(again.prompt).not.toContain("Conflict check");
    } finally {
      await s.runner.dispose();
    }
  });

  it("does a normal review when the last review was not an approval and only a merge followed", async () => {
    const s = scene();
    try {
      await s.review(BLOCKED);
      conflictOnMain(s);
      s.mergeMain({ "app.txt": BOTH });
      const again = await s.review();
      expect(again.run.kind).toBeUndefined();
      expect(again.run.round).toBe(2);
      expect(again.prompt).toContain("### Diff");
      expect(again.prompt).not.toContain("### Conflict check scope");
    } finally {
      await s.runner.dispose();
    }
  });

  it("builds on the approval before a conflict check that ended without a decision", async () => {
    const s = scene();
    try {
      await s.review();
      conflictOnMain(s);
      s.mergeMain({ "app.txt": BOTH });
      const unclear = await s.review({ ...APPROVE, verdict: "comment", summary: "Could not finish." });
      expect(unclear.run).toMatchObject({ kind: "conflict_check", round: 1, verdict: "comment" });
      // Not an approval: the commit is still unchecked, and the next run is a conflict check again.
      expect(recommendNextAction({
        commits: 2, review: { status: "completed", verdict: "comment", stale: false, round: 1, conflictCheck: true },
      })?.action).toBe("re_review");
      const retry = await s.review();
      expect(retry.run).toMatchObject({ kind: "conflict_check", round: 1, verdict: "approve" });
    } finally {
      await s.runner.dispose();
    }
  });
});

describe("readChangesSinceReview: histories it will not read", () => {
  it("answers null for a merge of anything but the base, and for a commit that is not on the branch's own line", async () => {
    const s = scene();
    try {
      // Another branch merged into the task brings work nobody reviewed.
      s.git(s.root, "branch", "side", s.base);
      const sideDir = join(s.root, "side-copy");
      s.git(s.root, "worktree", "add", "-q", sideDir, "side");
      s.commit(sideDir, "side work", { "side.txt": "side\n" });
      s.git(s.folder, "merge", "--no-ff", "--no-edit", "side");
      expect(await readChangesSinceReview(s.folder, "refs/heads/main", s.taskCommit, s.head())).toBeNull();
      // A commit the branch does not descend from on its first-parent line.
      expect(await readChangesSinceReview(s.folder, "refs/heads/main", s.git(sideDir, "rev-parse", "HEAD"), s.head())).toBeNull();
      expect(await readChangesSinceReview(s.folder, "refs/heads/main", "0000000000000000000000000000000000000000", s.head())).toBeNull();
    } finally {
      await s.runner.dispose();
    }
  });

  it("reads plain commits as one run with nothing to resolve", async () => {
    const s = scene();
    try {
      const next = s.commit(s.folder, "next", { "extra.txt": "next\n" });
      expect(await readChangesSinceReview(s.folder, "refs/heads/main", s.taskCommit, next))
        .toEqual({ reviewed: s.taskCommit, head: next, commitRanges: [{ from: s.taskCommit, to: next }], resolutions: [], cleanSyncs: 0 });
    } finally {
      await s.runner.dispose();
    }
  });
});
