import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectChat } from "../project-chat.js";
import { TaskReviewRunner } from "../project-chat/review.js";
import { ReviewSettingsStore } from "../review-settings.js";
import { runGit, type GitRunner } from "../sessions/worktree.js";

export function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "pipe" }).toString().trim();
}

export const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFileSync(join(cwd, file), text);
  git(["add", "-A"], cwd);
  git(["commit", "-q", "-m", message], cwd);
};

export const until = async (holds: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (await holds()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`never happened: ${what}`);
};

export interface TaskSeed { session: string; pr?: boolean; noBase?: boolean }

/** A project with an `origin`, and tasks written straight into the saved task list, each with its own copy
 *  holding two commits. Git is real and counted; GitHub is a stand-in the test steers. */
export function createStatusReadScene(seeds: TaskSeed[], tempDirs: string[]) {
  const root = mkdtempSync(join(tmpdir(), "meridian-status-read-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const other = join(root, "other");
  const taskHome = join(root, "tasks");
  for (const dir of [dataDir, repo, join(taskHome, "shop")]) mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  commit(repo, "readme.txt", "base\n", "initial");
  git(["init", "-q", "--bare", "-b", "main", origin], root);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "-q", "origin", "main"], repo);
  git(["fetch", "-q", "origin"], repo);
  const base = git(["rev-parse", "HEAD"], repo);

  const rows: Record<string, unknown> = {};
  const tasks = seeds.map((seed, index) => {
    const branch = `task/${seed.session}`;
    const folder = join(taskHome, "shop", seed.session);
    git(["worktree", "add", "-q", "-b", branch, folder, base], repo);
    commit(folder, `${seed.session}.txt`, "one\n", `${seed.session}: first`);
    commit(folder, `${seed.session}.txt`, "two\n", `${seed.session}: second`);
    const number = 40 + index;
    const url = `https://example.test/o/r/pull/${number}`;
    rows[`shop\u0000${seed.session}`] = {
      provider: "claude", model: "claude:model-a", sessionId: `cli-${seed.session}`, messageCount: 2, project: "shop", session: seed.session,
      kind: "task", title: `Task ${seed.session}`, createdAt: "2026-01-20T00:00:00.000Z", updatedAt: "2026-01-20T00:00:00.000Z",
      root: repo, folder, branch, baseBranch: "main", commits: 2, lastTurn: { outcome: "finished", at: "2026-01-20T00:00:00.000Z" },
      ...(seed.noBase ? {} : { base }),
      ...(seed.pr ? { pr: { number, url, state: "open", base: "main", headSha: git(["rev-parse", "HEAD"], folder) } } : {}),
    };
    return { ...seed, branch, folder, number, url };
  });
  writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify(rows));

  /** `longWay`: the one `status` the short read starts with is refused, so the read falls back to asking git
   *  one question at a time, exactly as it did before the short read existed. */
  const mode = {
    longWay: false, calls: [] as string[][], fail: null as ((args: string[]) => boolean) | null,
    afterIds: null as (() => void) | null,
    afterStatus: null as ((cwd: string) => void | Promise<void>) | null,
  };
  const countedGit: GitRunner = async (args, cwd, timeoutMs) => {
    mode.calls.push(args);
    if (mode.longWay && args[0] === "status" && args.includes("--branch")) return { code: 1, stdout: "", stderr: "refused by the test" };
    if (mode.fail?.(args)) return { code: 1, stdout: "", stderr: "git did not answer in time." };
    const result = await runGit(args, cwd, timeoutMs);
    if (args[0] === "rev-parse" && args[1] === "HEAD^{commit}") mode.afterIds?.();
    if (args.includes("status") && mode.afterStatus) await mode.afterStatus(cwd);
    return result;
  };

  const github = {
    state: "OPEN" as "OPEN" | "MERGED" | "CLOSED", mergeable: "MERGEABLE", down: false,
    views: 0, lists: 0, listed: [] as Array<Record<string, unknown>>,
    checks: [] as Array<{ __typename: string; name: string; status: string; conclusion: string }>,
    /** While set, no call is answered until it is released. */
    gate: null as Promise<void> | null,
  };
  const gh: GitRunner = async (args) => {
    const statusCheckRollup = args.at(-1)?.includes("statusCheckRollup") ? github.checks : undefined;
    if (args[1] === "view") github.views++;
    if (args[1] === "list") github.lists++;
    await github.gate;
    if (github.down) return { code: 1, stdout: "", stderr: "gh did not answer in time." };
    if (args[0] === "pr" && args[1] === "list") {
      const branch = args[args.indexOf("--head") + 1];
      return { code: 0, stderr: "", stdout: JSON.stringify(github.listed.filter((pr) => pr.headRefName === branch)) };
    }
    const task = tasks.find((item) => item.url === args[2]);
    if (args[0] !== "pr" || args[1] !== "view" || !task) return { code: 1, stdout: "", stderr: "no pull requests found" };
    return {
      code: 0, stderr: "",
      stdout: JSON.stringify({
        number: task.number, url: task.url, state: github.state, baseRefName: "main", mergeable: github.mergeable, statusCheckRollup,
        headRefOid: git(["rev-parse", `refs/heads/${task.branch}`], repo),
        mergedAt: github.state === "MERGED" ? "2026-01-21T00:00:00Z" : null, mergeCommit: null,
      }),
    };
  };
  const chat = new ProjectChat(dataDir, {
    taskHome, git: countedGit, gh, closeRetryDelayMs: 0, idlePruneDelayMs: 3_600_000,
    findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
  });
  const project = { key: "shop", folder: repo };
  /** `origin`'s main moves on by a commit made somewhere else; `fetch` says whether this computer hears of it. */
  const originMoves = (file: string, text: string, fetch = true) => {
    try { git(["rev-parse", "HEAD"], other); } catch { git(["clone", "-q", origin, other], root); }
    git(["pull", "-q", "origin", "main"], other);
    commit(other, file, text, `main: ${file}`);
    git(["push", "-q", "origin", "main"], other);
    if (fetch) git(["fetch", "-q", "origin"], repo);
  };
  return { root, repo, dataDir, chat, project, tasks, mode, github, originMoves };
}

export function createStatusReadReviewRunner(s: ReturnType<typeof createStatusReadScene>, gitRunner: GitRunner) {
  return new TaskReviewRunner(s.dataDir, new ReviewSettingsStore(s.dataDir), {
    getTask: (project: string, session: string) => s.chat.getTaskForReview(project, session),
    getAvailableModels: async () => [{ id: "claude:claude-opus-4-6", label: "Claude" }],
    resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
    spawnCli: () => { throw new Error("No reviewer may start."); },
    git: gitRunner,
  });
}
