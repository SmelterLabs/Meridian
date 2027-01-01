import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTOMATION_DEFAULTS } from "../../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../../shared/contracts/automation.js";
import { createReviewFeature } from "../features/review.js";
import { ProjectChat, type ProjectChatDeps } from "../project-chat.js";
import type { ChatSpawnFn } from "./cli-drivers.js";
import type { GitRunner } from "../sessions/worktree.js";
import { FAILED_CHECKS_SEND_PREFIX } from "./failed-checks.js";
import { TASK_WAITING_MARKER } from "./plan-run.js";
import { TRANSCRIPTS_DIR_NAME, transcriptFileName } from "./store.js";

/** For tests only. Automation from end to end: a real repository, the chat service and the review service wired as the
 *  Bridge wires them, a stand-in task CLI that commits what it is told to and a stand-in reviewer that
 *  answers with the verdicts the test queued. Every project, reply and finding is invented. */

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-automation-flow-"));
  dirs.push(dir);
  return dir;
}
/** Removes the folders the tests made: what `afterEach` runs. */
export function removeWorlds(): void {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** The task's CLI: `[[write:NAME]]` writes a file, `[[update]]` merges the remote's main into the task's
 *  branch, `[[ask]]` ends the reply with the waiting line,
 *  `[[hold]]` keeps the reply back until the test releases it (`releaseTask`), and a
 *  message that hands back review findings is answered with a fix (a new file). A message that hands back a
 *  pull request's failed checks is answered as the file FAKE_CHECKS_MODE holds says: `fix` (a new file, the
 *  default), `idle` (a reply and no change) or `ask` (the waiting line). */
function taskCli(dir: string): string {
  const path = join(dir, "fake-task-cli.mjs");
  writeFileSync(path, `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let n = 0;
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const text = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
  appendFileSync(process.env.FAKE_TASK_PROMPTS, JSON.stringify(text) + "\\n");
  const write = /\\[\\[write:([a-z0-9.-]+)\\]\\]/.exec(text);
  if (write) writeFileSync(join(process.cwd(), write[1]), "made by the task\\n");
  // [[two:TEXT]] rewrites line two of shared.txt, which is where two tasks collide.
  const two = /\\[\\[two:([a-zA-Z ]+)\\]\\]/.exec(text);
  if (two) writeFileSync(join(process.cwd(), "shared.txt"), "one\\n" + two[1] + "\\nthree\\n");
  let reply = "Done.";
  // [[update]] brings the base branch's newer work into the task's branch, as a merge commit of its own.
  if (text.includes("[[update]]")) {
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: process.cwd(), stdio: "pipe" });
    execFileSync("git", ["merge", "--no-edit", "origin/main"], { cwd: process.cwd(), stdio: "pipe" });
    reply = "Merged the newer main into this branch.";
  }
  if (text.includes("pull request has merge conflicts with")) {
    const git = (...args) => execFileSync("git", args, { cwd: process.cwd(), stdio: "pipe" });
    git("fetch", "-q", "origin");
    try { git("merge", "--no-edit", "origin/main"); } catch {
      // Keep both sides: drop the three marker lines and nothing else.
      const file = join(process.cwd(), "shared.txt");
      writeFileSync(file, readFileSync(file, "utf8").split("\\n").filter((line) => !/^(<<<<<<<|=======|>>>>>>>)/.test(line)).join("\\n"));
      git("add", "-A");
      git("commit", "-q", "--no-edit");
    }
    reply = "Resolved the conflict in shared.txt, keeping both changes.";
  }
  if (text.includes("Please address the findings from the automated PR review")) {
    writeFileSync(join(process.cwd(), "fix-" + Date.now() + "-" + (n++) + ".txt"), "a fix\\n");
    reply = "Fixed what the review found.";
  }
  if (text.includes(${JSON.stringify(FAILED_CHECKS_SEND_PREFIX)})) {
    const mode = existsSync(process.env.FAKE_CHECKS_MODE) ? readFileSync(process.env.FAKE_CHECKS_MODE, "utf8").trim() : "fix";
    if (mode === "fix") {
      writeFileSync(join(process.cwd(), "checks-fix-" + Date.now() + "-" + (n++) + ".txt"), "a fix\\n");
      reply = "Fixed what the check found.";
    } else if (mode === "ask") {
      reply = "I cannot fix this one.\\n\\n${TASK_WAITING_MARKER} The scanner needs a token I do not have.\\n";
    } else {
      reply = "I ran the failed job again.";
    }
  }
  if (text.includes("[[ask]]")) reply = "I need to know one thing first.\\n\\n${TASK_WAITING_MARKER} Which currency should totals use?\\n";
  // [[hold]] keeps the task working until the test lets it go.
  while (text.includes("[[hold]]") && !existsSync(process.env.FAKE_TASK_PROMPTS + ".go")) await new Promise((resolve) => setTimeout(resolve, 20));
  send({ type: "system", subtype: "init", session_id: "task-sess", cwd: process.cwd() });
  send({ type: "assistant", message: { id: "m" + Date.now() + n, content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "task-sess" });
});
`, "utf8");
  return path;
}

/** The reviewer: answers each review with the next verdict in the queue file, and counts the reviews. A
 *  verdict queued with `hold` is answered only once the test releases it (`releaseReview`). */
function reviewerCli(dir: string): string {
  const path = join(dir, "fake-reviewer-cli.mjs");
  writeFileSync(path, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const queue = JSON.parse(readFileSync(process.env.FAKE_VERDICTS, "utf8"));
  const { hold, ...verdict } = queue.pending.shift() ?? { verdict: "approve", summary: "Fine.", findings: [] };
  queue.done += 1;
  writeFileSync(process.env.FAKE_VERDICTS, JSON.stringify(queue));
  // A held review answers only once the test lets it go.
  while (hold && !existsSync(process.env.FAKE_VERDICTS + ".go")) await new Promise((resolve) => setTimeout(resolve, 20));
  send({ type: "system", subtype: "init", session_id: "rev-sess", cwd: process.cwd() });
  const reply = "Reviewed.\\n\\n\`\`\`meridian-review\\n" + JSON.stringify({ riskLevel: "low", changeGroups: [], ...verdict }) + "\\n\`\`\`";
  send({ type: "assistant", message: { id: "r" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "rev-sess" });
});
`, "utf8");
  return path;
}

export const blocker = (title: string, file: string) => ({ severity: "blocker", file, line: 3, title, detail: `${title}.` });
export const warning = (title: string, file: string) => ({ severity: "warning", file, line: 8, title, detail: `${title}.` });

export interface World { dataDir: string; repo: string; taskHome: string; scripts: string; origin?: string }

/** GitHub for a project with a remote: pull requests by branch, their checks, and a real squash merge onto
 *  the remote's main, so a second task's branch really is behind, or really conflicts, afterwards. */
function fakeGitHub(world: World) {
  const origin = world.origin!;
  const scratch = join(world.scripts, "merge-clone");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const prs: { number: number; url: string; branch: string; state: "OPEN" | "MERGED" | "CLOSED"; mergeCommit?: string; mergedAt?: string }[] = [];
  const seen = { merges: [] as string[], duringMerge: [] as unknown[], reruns: [] as string[] };
  /** What the checks of a pull request say: one that passed, until a test replaces it. `base`: the base branch's latest commits,
   *  newest first, each with its checks, or null when that cannot be read. `onRerun`: whether GitHub takes a
   *  rerun of that run. */
  const control = {
    rollup: (_branch: string): unknown[] => [{ __typename: "CheckRun", name: "tests", status: "COMPLETED", conclusion: "SUCCESS" }],
    onMerge: (): unknown => undefined,
    base: (): { oid: string; checks: unknown[] }[] | null => null,
    onRerun: (_runId: string): boolean => false,
  };
  const tip = (branch: string) => { try { return git(origin, "rev-parse", `refs/heads/${branch}`); } catch { return ""; } };
  const view = (pr: (typeof prs)[number]) => {
    let mergeable = "UNKNOWN";
    if (pr.state === "OPEN" && tip(pr.branch)) {
      try { git(origin, "merge-tree", "--write-tree", "refs/heads/main", `refs/heads/${pr.branch}`); mergeable = "MERGEABLE"; } catch { mergeable = "CONFLICTING"; }
    }
    return {
      number: pr.number, url: pr.url, state: pr.state, baseRefName: "main", headRefName: pr.branch, mergeable,
      headRefOid: tip(pr.branch) || pr.mergeCommit || "", isCrossRepository: false,
      mergedAt: pr.mergedAt ?? null, mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
      statusCheckRollup: control.rollup(pr.branch),
    };
  };
  const gh: GitRunner = async (args) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]!;
      const number = 100 + prs.length + 1;
      const pr = { number, url: `https://example.test/o/r/pull/${number}`, branch, state: "OPEN" as const };
      prs.push(pr);
      return ok(`${pr.url}\n`);
    }
    if (args[0] === "pr" && args[1] === "list") {
      const branch = args[args.indexOf("--head") + 1];
      return ok(JSON.stringify(prs.filter((pr) => pr.branch === branch).map(view)));
    }
    const pr = prs.find((item) => item.url === args[2] || item.branch === args[2]);
    if (args[0] === "pr" && args[1] === "view") {
      return pr ? ok(JSON.stringify(view(pr))) : { code: 1, stdout: "", stderr: "no pull requests found" };
    }
    if (args[0] === "pr" && args[1] === "merge" && pr) {
      seen.duringMerge.push(control.onMerge());
      if (!existsSync(scratch)) git(world.scripts, "clone", "-q", origin, scratch);
      git(scratch, "fetch", "-q", "origin");
      git(scratch, "checkout", "-q", "-B", "main", "origin/main");
      try {
        git(scratch, "merge", "--squash", `origin/${pr.branch}`);
      } catch {
        git(scratch, "reset", "-q", "--hard", "origin/main");
        return { code: 1, stdout: "", stderr: `Pull request #${pr.number} is not mergeable: the merge commit cannot be cleanly created.` };
      }
      git(scratch, "-c", "user.name=gh", "-c", "user.email=gh@example.test", "commit", "-q", "-m", `Squash #${pr.number}`);
      git(scratch, "push", "-q", "origin", "main");
      pr.state = "MERGED";
      pr.mergeCommit = git(scratch, "rev-parse", "HEAD");
      pr.mergedAt = new Date().toISOString();
      seen.merges.push(pr.branch);
      return ok("");
    }
    if (args[0] === "api" && args[1] === "graphql") {
      const commits = control.base();
      if (!commits) return { code: 1, stdout: "", stderr: "gh: could not reach GitHub" };
      const nodes = commits.map((commit) => ({ oid: commit.oid, statusCheckRollup: { contexts: { nodes: commit.checks } } }));
      return ok(JSON.stringify({ data: { repository: { ref: { target: { history: { nodes } } } } } }));
    }
    if (args[0] === "run" && args[1] === "rerun") {
      seen.reruns.push(args[2] ?? "");
      return control.onRerun(args[2] ?? "") ? ok("") : { code: 1, stdout: "", stderr: "this run cannot be rerun" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { gh, prs, seen, control, mainFile: (name: string) => git(origin, "show", `refs/heads/main:${name}`) };
}

export function start(
  world: World,
  automation: Partial<AutomationSettings>,
  opts: { now?: () => number; pendingChecksRecheckMs?: number; overdueChecksRecheckMs?: number; automationStallMs?: number; deps?: Partial<ProjectChatDeps> } = {},
) {
  const { dataDir, repo, taskHome, scripts } = world;
  const prompts = join(scripts, "task-prompts.jsonl");
  const verdicts = join(scripts, "verdicts.json");
  if (!existsSync(verdicts)) writeFileSync(verdicts, JSON.stringify({ pending: [], done: 0 }));
  if (!existsSync(prompts)) writeFileSync(prompts, "");
  const spawnTask: ChatSpawnFn = (req) => spawn(process.execPath, [join(scripts, "fake-task-cli.mjs")], {
    stdio: "pipe", cwd: req.cwd, env: { ...req.env, FAKE_TASK_PROMPTS: prompts, FAKE_CHECKS_MODE: join(scripts, "checks-mode.txt") },
  });
  const spawnReviewer: ChatSpawnFn = (req) => spawn(process.execPath, [join(scripts, "fake-reviewer-cli.mjs")], {
    stdio: "pipe", cwd: req.cwd, env: { ...req.env, FAKE_VERDICTS: verdicts },
  });
  const github = world.origin ? fakeGitHub(world) : null;
  const chat = new ProjectChat(dataDir, {
    taskHome, spawnCli: spawnTask, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    ...(github ? { gh: github.gh, closeRetryDelayMs: 0 } : {}),
    ...(opts.pendingChecksRecheckMs !== undefined ? { pendingChecksRecheckMs: opts.pendingChecksRecheckMs } : {}),
    ...(opts.overdueChecksRecheckMs !== undefined ? { overdueChecksRecheckMs: opts.overdueChecksRecheckMs } : {}),
    ...(opts.automationStallMs !== undefined ? { automationStallMs: opts.automationStallMs } : {}),
    projectRoot: async () => ({ key: "alpha", folder: repo }), mergeRetryDelayMs: 5,
    ...opts.deps,
  });
  const feature = createReviewFeature({
    config: { appDataDir: dataDir, maxBodyBytes: 1_000_000 },
    // A waiting merge is read again at once, and a commit without checks is given no time to show any.
    options: {
      projectChatSpawn: spawnReviewer,
      registryPath: join(scripts, "projects.json"),
      automationTiming: { recheckMs: 40, settleMs: 0, baseRecheckMs: 40, ...(opts.now ? { now: opts.now } : {}) },
    },
    requireAuth: () => true, isClosing: () => false, log: () => {},
  } as never, chat);
  const project = { key: "alpha", folder: repo };
  let reviewer = "";
  let author = "";

  /** One reviewer of the author's own provider, so both stand-ins speak the same protocol. */
  const configure = async () => {
    const claude = (await chat.getAvailableModels()).map((model) => model.id).filter((id) => id.startsWith("claude:"));
    [author, reviewer] = [claude[0]!, claude[1]!];
    feature.settingsStore.save({
      rankedModels: [reviewer], excludeAuthorProvider: false, verifyUiByDefault: false, instructions: "",
      automation: { ...AUTOMATION_DEFAULTS, ...automation },
    });
  };
  const row = async (id: string) => (await chat.listSessions("alpha")).find((session) => session.id === id)!;
  /** Waits until nothing is running for the task: no turn, no review, no evaluation. */
  const settle = async (id: string) => {
    let quiet = 0;
    for (let i = 0; i < 1200 && quiet < 4; i++) {
      await feature.automation.idle();
      quiet = !(await row(id)).running && feature.activeRuns === 0 ? quiet + 1 : 0;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (quiet < 4) throw new Error("the task did not come to rest");
  };
  const task = async (prompt: string) => {
    const session = await chat.createSession(project, { title: "Cart totals", model: author, prompt, start: true });
    await settle(session.id);
    return session.id;
  };
  const queue = (...pending: object[]) => writeFileSync(verdicts, JSON.stringify({ pending, done: reviewsRun() }));
  const reviewsRun = () => (JSON.parse(readFileSync(verdicts, "utf8")) as { done: number }).done;
  const taskPrompts = () => readFileSync(prompts, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string);
  const transcript = (id: string) => {
    const file = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName(`alpha\u0000${id}`));
    return (JSON.parse(readFileSync(file, "utf8")) as { role: string; text: string }[]);
  };
  const notices = (id: string) => transcript(id).filter((message) => message.role === "notice" && message.text.startsWith("Automation")).map((message) => message.text);
  const history = async (id: string) => (await feature.runner.snapshot("alpha", id)).history;
  const saved = (id: string) =>
    (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, Record<string, unknown>>)[`alpha\u0000${id}`]!;
  const stop = async () => { await feature.stop(); await chat.dispose(); };
  /** Lets a task that was told to `[[hold]]` give its reply. */
  const releaseTask = () => writeFileSync(`${prompts}.go`, "");
  /** Lets a review queued with `hold` give its answer. */
  const releaseReview = () => writeFileSync(`${verdicts}.go`, "");
  /** What sending a message from the task's composer does: the route calls this and nothing else. */
  const message = async (id: string, text: string) => chat.send({ key: "alpha", folder: await chat.sessionFolder(project, id), session: id }, text, []);
  const until = async (what: string, done: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 1200; i++) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`never happened: ${what}`);
  };
  /** Waits until a task's pull request is merged and the task is landed. */
  const merged = async (id: string) => {
    for (let i = 0; i < 4800; i++) {
      const task = await row(id);
      if (task?.pr?.state === "merged" && task.landed && !task.merging) return task;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`the task was not merged: ${JSON.stringify(notices(id))}`);
  };
  const begin = async (prompt: string) =>
    (await chat.createSession(project, { title: "Cart totals", model: author, prompt, start: true })).id;
  return {
    chat, feature, project, configure, row, settle, task, begin, merged, queue, reviewsRun, taskPrompts, transcript, notices, history,
    saved, stop, releaseReview, releaseTask, message, until, github: github!,
  };
}

export function newWorld(opts: { remote?: boolean } = {}): World {
  const world: World = { dataDir: tempDir(), repo: tempDir(), taskHome: tempDir(), scripts: tempDir() };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: world.repo, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(world.repo, "README.md"), "v1\n", "utf8");
  writeFileSync(join(world.repo, "shared.txt"), "one\ntwo\nthree\n", "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  if (opts.remote) {
    world.origin = join(tempDir(), "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", world.origin], { stdio: "pipe" });
    git("remote", "add", "origin", world.origin);
    git("push", "-q", "origin", "main");
  }
  taskCli(world.scripts);
  reviewerCli(world.scripts);
  writeFileSync(join(world.scripts, "projects.json"), JSON.stringify([{ key: "alpha", folder: world.repo }]));
  return world;
}
