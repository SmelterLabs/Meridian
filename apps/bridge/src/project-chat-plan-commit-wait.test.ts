import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PLAN_STEP_COMMIT_WAITING } from "../../../shared/commit-failure.js";
import { ProjectChat } from "./project-chat.js";
import { TaskAutomation } from "./project-chat/automation.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { TRANSCRIPTS_DIR_NAME } from "./project-chat/store.js";

/** A plan step whose work is finished and only waits for the person's OK to commit: one press commits it,
 *  counts the step done and carries the plan on. Everything here is invented. */

const dirs: string[] = [];
const chats = new Set<ProjectChat>();
afterEach(async () => {
  for (const chat of chats) await chat.dispose();
  chats.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const HOOK = "#!/bin/sh\nexit 0\n";
const storePath = (data: string) => join(data, "project-chat.json");
const git = (args: string[], cwd: string) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** A stand-in CLI that does what its prompt's `[[...]]` words say, and notes every prompt it is sent. It speaks
 *  Claude Code's lines, and ACP for the one thing only that says of a task's reply: that it was cut short. */
const CLI = (log: string, gates: string) => `
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const hook = (body) => writeFileSync(join(process.cwd(), ".githooks", "pre-commit"), body);
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  const acp = msg.jsonrpc === "2.0";
  const answer = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  if (acp && msg.method !== "session/prompt") {
    if (msg.id !== undefined) answer(msg.method === "initialize" ? { protocolVersion: 1 } : msg.method === "session/new" ? { sessionId: "sess" } : {});
    return;
  }
  if (!acp && msg.type !== "user") return;
  const text = JSON.stringify(acp ? msg.params : msg.message);
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const word = (name) => new RegExp("\\\\[\\\\[" + name + "(?::([^\\\\]]+))?\\\\]\\\\]").exec(text);
  const gate = word("gate");
  while (gate && !existsSync(join(${JSON.stringify(gates)}, gate[1]))) await new Promise((go) => setTimeout(go, 20));
  if (word("write")) writeFileSync(join(process.cwd(), word("write")[1]), "made by the task\\n");
  if (word("hook")) hook("#!/bin/sh\\n# " + word("hook")[1] + "\\nexit 0\\n");
  if (word("badhook")) hook("#!/bin/sh\\necho 'the new check says no' >&2\\nexit 1\\n");
  if (word("undo")) hook(${JSON.stringify(HOOK)});
  let reply = "Done.";
  if (word("blocked")) reply = "I stopped.\\n\\nMERIDIAN-STEP-BLOCKED: " + word("blocked")[1];
  if (word("ask")) reply = "Undone.\\n\\nMERIDIAN-TASK-WAITING: " + word("ask")[1];
  if (acp) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
    return answer({ stopReason: word("cut") ? "max_tokens" : "end_turn" });
  }
  send({ type: "system", subtype: "init", session_id: "sess", cwd: process.cwd() });
  send({ type: "assistant", message: { id: "m" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess" });
});
`;

type Step = { id?: string; title: string; prompt: string; dependsOn?: string[] };

async function scene(steps: Step[], model?: string) {
  const root = mkdtempSync(join(tmpdir(), "meridian-plan-ok-"));
  dirs.push(root);
  const [data, repo, gates, log, script] = [join(root, "data"), join(root, "repo"), join(root, "gates"), join(root, "prompts.log"), join(root, "cli.mjs")];
  for (const dir of [data, gates, join(repo, ".githooks")]) mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.test"], ["core.hooksPath", ".githooks"], ["core.autocrlf", "false"]]) git(["config", key!, value!], repo);
  writeFileSync(join(repo, ".githooks", "pre-commit"), HOOK, { mode: 0o755 });
  git(["add", "-A"], repo);
  git(["update-index", "--chmod=+x", ".githooks/pre-commit"], repo);
  git(["commit", "-qm", "initial"], repo);
  writeFileSync(log, "");
  writeFileSync(script, CLI(log, gates));
  const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const settled: string[] = [];
  /** The tool asks before every command, so a commit script it changed waits for the person. */
  const start = () => {
    const chat = new ProjectChat(data, {
      spawnCli, findProcessesInFolder: async () => ({ status: "ok", processes: [] }), closeRetryDelayMs: 0,
      toolSettings: { get: () => ({}), autoApproves: () => false } as never, sandboxed: () => false,
    });
    chat.addTaskSettledListener((_project, session) => settled.push(session));
    chats.add(chat);
    return chat;
  };
  let chat = start();
  const project = { key: "shop", folder: repo };
  const made = await chat.createSession(project, { title: "Faster checks", planSteps: steps, ...(model ? { model } : {}) });
  const target = { key: "shop", folder: made.folder!, session: made.id };
  const row = async () => (await chat.listSessions("shop")).find(({ id }) => id === made.id)!;
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 30_000; !await done();) {
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
      await new Promise((go) => setTimeout(go, 20));
    }
  };
  const rest = async () => {
    await until("the task to rest", async () => { const now = await row(); return !now.running && now.plan!.state !== "running"; });
    return row();
  };
  const question = async () => (await chat.projectStatus(project, made.id)).task!.commitFailure;
  return {
    data, folder: made.folder!, id: made.id, project, target, settled, row, rest, question, until,
    get chat() { return chat; },
    run: () => { chat.startPlan(project, made.id); return rest(); },
    allow: async () => chat.allowChecks(target, (await question())!.checks!.stamp),
    say: async (text: string) => { chat.send(target, text, []); return rest(); },
    open: (gate: string) => writeFileSync(join(gates, gate), ""),
    /** How many times the CLI was sent the step at this place in the plan. */
    sent: (step: number) => readFileSync(log, "utf8").split("\n").filter((line) => line.includes(`[Plan Step ${step}/`)).length,
    subjects: () => git(["log", "--format=%s", "main..HEAD"], made.folder!).split("\n").filter(Boolean),
    notices: () => readdirSync(join(data, TRANSCRIPTS_DIR_NAME)).flatMap((name) => JSON.parse(readFileSync(join(data, TRANSCRIPTS_DIR_NAME, name), "utf8")) as { role: string; text: string; status?: string }[])
      .filter(({ role }) => role === "notice"),
    /** Ends this Bridge, lets `edit` change what it saved about the task, and starts the next one. */
    restart: async (edit?: (saved: Record<string, any>) => void) => {
      await chat.dispose();
      chats.delete(chat);
      const file = JSON.parse(readFileSync(storePath(data), "utf8")) as Record<string, any>;
      edit?.(file[`shop\u0000${made.id}`]);
      writeFileSync(storePath(data), JSON.stringify(file));
      chat = start();
    },
  };
}

const statuses = (row: { plan?: { steps: { status: string }[] } | undefined }) => row.plan!.steps.map(({ status }) => status);
const three: Step[] = [
  { title: "Prepare", prompt: "[[write:one.txt]]" },
  { title: "Change the check", prompt: "[[hook:faster]] [[write:two.txt]]" },
  { title: "Finish", prompt: "[[write:three.txt]]" },
];

it("waits as a question, and one press commits the work, finishes the step and starts the next", async () => {
  const s = await scene(three);
  const waiting = await s.run();
  expect(waiting.plan).toMatchObject({ state: "failed", currentStepIndex: 1 });
  expect(waiting.plan!.steps[1]).toMatchObject({ status: "failed", commitWaiting: true, error: PLAN_STEP_COMMIT_WAITING });
  expect(waiting.commitFailure).toMatchObject({ step: "checks-changed" });
  // One quiet line, and nothing that says the plan stopped or failed.
  expect(s.notices().map(({ text, status }) => [text, status])).toEqual([["Committed 1 file.", undefined], ["Waiting for your OK to commit (see Pull Request).", "commit-wait"]]);
  // Nothing can redo the step or go past it meanwhile, whatever asks.
  for (const act of ["startPlan", "retryPlanStep", "skipPlanStep", "markPlanStepDone"] as const) {
    expect(() => s.chat[act](s.project, s.id)).toThrow("Step 2/3 (Change the check) is finished and waits for your OK to commit.");
  }

  await s.allow();
  const after = await s.rest();
  expect(statuses(after)).toEqual(["done", "done", "done"]);
  expect(after.plan!.state).toBe("completed");
  expect(after.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(after.plan!.steps[1]!.error).toBeUndefined();
  expect(s.subjects()).toEqual(["Faster checks — Step 3/3: Finish", "Faster checks — Step 2/3: Change the check", "Faster checks — Step 1/3: Prepare"]);
  expect(after.plan!.steps[1]!.commitSha).toBe(git(["rev-parse", "HEAD~1"], s.folder));
  expect([1, 2, 3].map(s.sent)).toEqual([1, 1, 1]);
  expect(s.notices().map(({ text }) => text)).toContain("You allowed the changed scripts. Committed 2 files. Step 2/3 (Change the check) is done.");
  expect(s.chat.planStepLog("shop", s.id, 1)).toMatchObject({ status: "done", outcome: "done" });
  expect(s.chat.planStepLog("shop", s.id, 1).error).toBeUndefined();
}, 90_000);

it("completes the plan when the last step was the one waiting, so that a review follows", async () => {
  const s = await scene(three.slice(0, 2));
  const started: string[] = [];
  const reviews = {
    activeRuns: 0,
    snapshot: async () => ({ latest: null, history: [], suggestedModel: "claude:reviewer", authorModel: null, headSha: null, uiFilesTouched: false, stale: false, comparisonConfirmed: true, lane: "standard" }),
    start: async (_project: unknown, session: string) => { started.push(session); return {}; },
  };
  const automation = new TaskAutomation(s.chat, reviews as never, { settleMs: 0 });
  await s.chat.setTaskAutomation("shop", s.id, { autoReview: "on", autoSendFindings: "blockers_and_warnings", autoMerge: "on" });
  s.chat.addTaskSettledListener((project, session) => automation.notify(project, session));
  await s.run();
  // A question asked meanwhile leaves the step waiting, and does not stand in the review's way later.
  const asked = await s.say("What did you change?");
  expect(asked.plan!.steps[1]!.commitWaiting).toBe(true);
  // Every setting is on, and automation neither gives the OK nor reviews an unfinished plan.
  automation.notify("shop", s.id);
  await new Promise((go) => setTimeout(go, 1500));
  expect((await s.question())!.checks!.files).toEqual([".githooks/pre-commit"]);
  expect(s.subjects()).toHaveLength(1);
  expect(started).toEqual([]);

  await s.allow();
  expect((await s.row()).plan).toMatchObject({ state: "completed", currentStepIndex: 2 });
  await s.until("the review to start", () => started.length > 0);
  expect(started[0]).toBe(s.id);
  expect(s.notices().map(({ text }) => text)).toContain("Plan complete (2/2 steps finished). Ready to preview, review, and ship.");
}, 90_000);

it("does not finish the step when the commit still fails after the OK, and says why", async () => {
  const s = await scene([three[0]!, { title: "Change the check", prompt: "[[badhook]] [[write:two.txt]]" }, three[2]!]);
  await s.run();
  await s.allow();
  const after = await s.rest();
  expect(statuses(after)).toEqual(["done", "failed", "pending"]);
  expect(after.plan!.state).toBe("failed");
  expect(after.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(after.plan!.steps[1]!.error).toBe("You allowed the changed scripts, and its changes could still not be committed: the new check says no");
  expect(await s.question()).toMatchObject({ step: "pre-commit", reason: "the new check says no" });
  expect(s.sent(3)).toBe(0);
  // An ordinary failed step again, with its ordinary ways out.
  expect(s.chat.markPlanStepDone(s.project, s.id, 1).plan!.state).toBe("paused");
}, 90_000);

it("keeps a paused plan paused: the step is done, and Resume starts the next one", async () => {
  const s = await scene([three[0]!, { title: "Change the check", prompt: "[[gate:go]] [[hook:faster]]" }, three[2]!]);
  s.chat.startPlan(s.project, s.id);
  await s.until("step 2 to run", async () => (await s.row()).plan!.steps[1]!.status === "running" && s.sent(2) === 1);
  s.chat.pausePlan(s.project, s.id);
  s.open("go");
  const waiting = await s.rest();
  expect(waiting.plan!.state).toBe("paused");
  expect(waiting.plan!.steps[1]!.commitWaiting).toBe(true);
  await s.allow();
  const after = await s.rest();
  expect(after.plan).toMatchObject({ state: "paused", currentStepIndex: 2 });
  expect(statuses(after)).toEqual(["done", "done", "pending"]);
  expect(s.sent(3)).toBe(0);
  s.chat.startPlan(s.project, s.id);
  expect(statuses(await s.rest())).toEqual(["done", "done", "done"]);
}, 90_000);

it.each([
  ["cut short", "[[hook:faster]] [[cut]]", { error: "The model's reply was cut short." }],
  ["blocked", "[[hook:faster]] [[blocked:It needs a release first.]]", { error: "It needs a release first.", blocked: true }],
])("leaves a step that was %s to the person, also when its commit waits as well", async (_what, prompt, said) => {
  const s = await scene([three[0]!, { title: "Change the check", prompt }, three[2]!], "grok:grok-4.7");
  const stopped = await s.run();
  expect(stopped.plan!.steps[1]).toMatchObject({ status: "failed", ...said });
  expect(stopped.plan!.steps[1]!.commitWaiting).toBeUndefined();
  await s.allow();
  const after = await s.rest();
  expect(after.commitFailure).toBeUndefined();
  expect(after.plan!.state).toBe("failed");
  expect(after.plan!.steps[1]).toMatchObject({ status: "failed", ...said });
  expect(s.sent(3)).toBe(0);
}, 90_000);

it("asks again for a file that changed since it was shown, and the step goes on waiting", async () => {
  const s = await scene(three);
  await s.run();
  const { stamp } = (await s.question())!.checks!;
  writeFileSync(join(s.folder, ".githooks", "pre-commit"), "#!/bin/sh\n# something else\nexit 0\n");
  await expect(s.chat.allowChecks(s.target, stamp)).rejects.toMatchObject({ status: 409 });
  const still = await s.row();
  expect(still.plan!.steps[1]!.commitWaiting).toBe(true);
  expect(statuses(still)).toEqual(["done", "failed", "pending"]);
  expect(s.subjects()).toHaveLength(1);
  // The task looks once more, the question names the new version, and that is what is allowed.
  await s.say("Anything else?");
  expect((await s.question())!.checks!.stamp).not.toBe(stamp);
  await s.allow();
  expect((await s.rest()).plan!.state).toBe("completed");
}, 90_000);

it("carries on by itself once the task has put the files back", async () => {
  const s = await scene(three);
  await s.run();
  const after = await s.say("[[undo]] Undo your changes to the scripts.");
  await s.until("the plan to finish", async () => (await s.row()).plan!.state === "completed");
  expect(after.commitFailure).toBeUndefined();
  expect(statuses(await s.row())).toEqual(["done", "done", "done"]);
  expect([1, 2, 3].map(s.sent)).toEqual([1, 1, 1]);
  expect(git(["show", "HEAD:.githooks/pre-commit"], s.folder)).toBe(HOOK.trim());
  expect(git(["ls-tree", "--name-only", "HEAD"], s.folder)).toContain("two.txt");
}, 90_000);

it("starts nothing by itself when the reply that put the files back asks something", async () => {
  const s = await scene(three);
  await s.run();
  const after = await s.say("[[undo]] [[ask:Is that what you meant?]]");
  expect(after.plan).toMatchObject({ state: "paused", currentStepIndex: 2 });
  expect(statuses(after)).toEqual(["done", "done", "pending"]);
  expect(s.sent(3)).toBe(0);
}, 90_000);

it("does not call the step done when its changes went away outside Meridian", async () => {
  const s = await scene(three);
  await s.run();
  git(["reset", "-q", "--hard"], s.folder);
  git(["clean", "-fdq"], s.folder);
  const after = await s.row();
  expect(after.commitFailure).toBeUndefined();
  expect(after.plan!.steps[1]).toMatchObject({ status: "failed", error: expect.stringContaining("no longer wait for your OK") });
  expect(after.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(s.chat.retryPlanStep(s.project, s.id, 1).plan!.steps[1]!.status).toBe("running");
  await s.rest();
}, 90_000);

it("starts the next step once when Allow and commit is pressed twice", async () => {
  const s = await scene(three);
  await s.run();
  const { stamp } = (await s.question())!.checks!;
  const presses = await Promise.allSettled([s.chat.allowChecks(s.target, stamp), s.chat.allowChecks(s.target, stamp)]);
  expect(presses.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  // Pressed again while the next step runs, and again when the plan is over.
  await expect(s.chat.allowChecks(s.target, stamp)).rejects.toMatchObject({ status: 409 });
  await s.rest();
  await s.chat.allowChecks(s.target, stamp);
  expect((await s.rest()).plan!.state).toBe("completed");
  expect(s.sent(3)).toBe(1);
  expect(s.subjects()).toHaveLength(3);
}, 90_000);

it("keeps the question over a restart, and answers it the same way", async () => {
  const s = await scene(three);
  await s.run();
  const { stamp } = (await s.question())!.checks!;
  await s.restart();
  expect(await s.chat.resumeInterruptedTasks()).toBe(0);
  expect((await s.row()).plan!.steps[1]!.commitWaiting).toBe(true);
  expect((await s.question())!.checks!.stamp).toBe(stamp);
  await s.allow();
  expect((await s.rest()).plan!.state).toBe("completed");
  expect(s.sent(2)).toBe(1);
}, 90_000);

it("reads a plan an earlier version left waiting in the old form, and one whose question was answered there", async () => {
  const s = await scene(three);
  await s.run();
  /** What the earlier version saved: a failed step and the words, with nothing that says it only waits. */
  const older = (saved: Record<string, any>) => { delete saved.plan.steps[1].commitWaiting; };
  await s.restart(older);
  expect((await s.row()).plan!.steps[1]!.commitWaiting).toBe(true);
  await s.restart((saved) => { older(saved); delete saved.lastCommitFailure; });
  const answered = await s.row();
  expect(answered.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(answered.plan!.steps[1]!.error).toContain("no longer wait for your OK");
  await s.restart((saved) => {
    saved.plan.steps[1].error = PLAN_STEP_COMMIT_WAITING;
    saved.lastCommitFailure = { at: new Date().toISOString(), step: "checks-changed", reason: "Waiting for your OK", files: 2 };
  });
  // The question is asked with its files at the next look; the OK is for the files as they are.
  await s.say("Anything else?");
  await s.allow();
  expect((await s.rest()).plan!.state).toBe("completed");
}, 90_000);

it("goes on to a parallel wave, whose steps never wait, and stops for the OK where their work is next committed", async () => {
  const s = await scene([
    { id: "a", title: "Change the check", prompt: "[[hook:first]]", dependsOn: [] },
    { id: "b", title: "Left", prompt: "[[hook:left]] [[write:left.txt]]", dependsOn: ["a"] },
    { id: "c", title: "Right", prompt: "[[write:right.txt]]", dependsOn: ["a"] },
    { id: "d", title: "Join", prompt: "[[write:join.txt]]", dependsOn: ["b", "c"] },
  ]);
  expect((await s.run()).plan!.steps[0]!.commitWaiting).toBe(true);
  await s.allow();
  // The wave's own copies commit without running any script, so neither step waits. The step after them
  // commits in the task's copy, with a check changed again since the OK: that is asked about.
  const second = await s.rest();
  expect(statuses(second)).toEqual(["done", "done", "done", "failed"]);
  expect(second.plan!.steps[3]!.commitWaiting).toBe(true);
  expect([2, 3, 4].map(s.sent)).toEqual([1, 1, 1]);
  await s.allow();
  const after = await s.rest();
  expect(after.plan!.state).toBe("completed");
  expect(git(["ls-tree", "--name-only", "HEAD"], s.folder).split("\n")).toEqual(expect.arrayContaining(["left.txt", "right.txt", "join.txt"]));
}, 120_000);
