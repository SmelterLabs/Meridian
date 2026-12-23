import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../shared/contracts/automation.js";
import { createReviewFeature } from "./features/review.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { TASK_WAITING_MARKER } from "./project-chat/plan-run.js";
import { TRANSCRIPTS_DIR_NAME, transcriptFileName } from "./project-chat/store.js";

/** Automation from end to end: a real repository, the chat service and the review service wired as the
 *  Bridge wires them, a stand-in task CLI that commits what it is told to and a stand-in reviewer that
 *  answers with the verdicts the test queued. Every project, reply and finding is invented. */

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-automation-flow-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** The task's CLI: `[[write:NAME]]` writes a file, `[[ask]]` ends the reply with the waiting line, and a
 *  message that hands back review findings is answered with a fix (a new file). */
function taskCli(dir: string): string {
  const path = join(dir, "fake-task-cli.mjs");
  writeFileSync(path, `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let n = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const text = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
  appendFileSync(process.env.FAKE_TASK_PROMPTS, JSON.stringify(text) + "\\n");
  const write = /\\[\\[write:([a-z0-9.-]+)\\]\\]/.exec(text);
  if (write) writeFileSync(join(process.cwd(), write[1]), "made by the task\\n");
  let reply = "Done.";
  if (text.includes("Please address the findings from the automated PR review")) {
    writeFileSync(join(process.cwd(), "fix-" + Date.now() + "-" + (n++) + ".txt"), "a fix\\n");
    reply = "Fixed what the review found.";
  }
  if (text.includes("[[ask]]")) reply = "I need to know one thing first.\\n\\n${TASK_WAITING_MARKER} Which currency should totals use?\\n";
  send({ type: "system", subtype: "init", session_id: "task-sess", cwd: process.cwd() });
  send({ type: "assistant", message: { id: "m" + Date.now() + n, content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "task-sess" });
});
`, "utf8");
  return path;
}

/** The reviewer: answers each review with the next verdict in the queue file, and counts the reviews. */
function reviewerCli(dir: string): string {
  const path = join(dir, "fake-reviewer-cli.mjs");
  writeFileSync(path, `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const queue = JSON.parse(readFileSync(process.env.FAKE_VERDICTS, "utf8"));
  const verdict = queue.pending.shift() ?? { verdict: "approve", summary: "Fine.", findings: [] };
  queue.done += 1;
  writeFileSync(process.env.FAKE_VERDICTS, JSON.stringify(queue));
  send({ type: "system", subtype: "init", session_id: "rev-sess", cwd: process.cwd() });
  const reply = "Reviewed.\\n\\n\`\`\`meridian-review\\n" + JSON.stringify({ riskLevel: "low", changeGroups: [], ...verdict }) + "\\n\`\`\`";
  send({ type: "assistant", message: { id: "r" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "rev-sess" });
});
`, "utf8");
  return path;
}

const blocker = (title: string, file: string) => ({ severity: "blocker", file, line: 3, title, detail: `${title}.` });
const warning = (title: string, file: string) => ({ severity: "warning", file, line: 8, title, detail: `${title}.` });

interface World { dataDir: string; repo: string; taskHome: string; scripts: string }

function start(world: World, automation: Partial<AutomationSettings>) {
  const { dataDir, repo, taskHome, scripts } = world;
  const prompts = join(scripts, "task-prompts.jsonl");
  const verdicts = join(scripts, "verdicts.json");
  if (!existsSync(verdicts)) writeFileSync(verdicts, JSON.stringify({ pending: [], done: 0 }));
  if (!existsSync(prompts)) writeFileSync(prompts, "");
  const spawnTask: ChatSpawnFn = (req) => spawn(process.execPath, [join(scripts, "fake-task-cli.mjs")], {
    stdio: "pipe", cwd: req.cwd, env: { ...req.env, FAKE_TASK_PROMPTS: prompts },
  });
  const spawnReviewer: ChatSpawnFn = (req) => spawn(process.execPath, [join(scripts, "fake-reviewer-cli.mjs")], {
    stdio: "pipe", cwd: req.cwd, env: { ...req.env, FAKE_VERDICTS: verdicts },
  });
  const chat = new ProjectChat(dataDir, {
    taskHome, spawnCli: spawnTask, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
  });
  const feature = createReviewFeature({
    config: { appDataDir: dataDir, maxBodyBytes: 1_000_000 },
    options: { projectChatSpawn: spawnReviewer, registryPath: join(scripts, "projects.json") },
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
  return { chat, feature, project, configure, row, settle, task, queue, reviewsRun, taskPrompts, transcript, notices, history, saved, stop };
}

function newWorld(): World {
  const world = { dataDir: tempDir(), repo: tempDir(), taskHome: tempDir(), scripts: tempDir() };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: world.repo, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(world.repo, "README.md"), "v1\n", "utf8");
  git("add", "README.md");
  git("commit", "-q", "-m", "initial");
  taskCli(world.scripts);
  reviewerCli(world.scripts);
  writeFileSync(join(world.scripts, "projects.json"), JSON.stringify([{ key: "alpha", folder: world.repo }]));
  return world;
}

describe("automation, end to end", () => {
  it("does nothing at all with every setting off", async () => {
    const s = start(newWorld(), {});
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]]");
      expect((await s.row(id)).commits).toBe(1);
      expect(s.reviewsRun()).toBe(0);
      expect(await s.history(id)).toEqual([]);
      expect(s.notices(id)).toEqual([]);
      expect(s.saved(id).automationActed).toBeUndefined();
      expect(s.saved(id).automationPaused).toBeUndefined();
      // The turn's end is still recorded, and the task was told about the waiting line.
      expect(s.saved(id).lastTurn).toMatchObject({ outcome: "finished" });
      expect(s.taskPrompts()[0]).toContain(`${TASK_WAITING_MARKER} <one-line reason>`);
    } finally {
      await s.stop();
    }
  }, 60_000);

  it("reviews, sends findings, re-reviews the fix, and sends new warnings after rounds 1 and 2 but not 3", async () => {
    const s = start(newWorld(), { autoReview: "on", autoSendFindings: "blockers_and_warnings" });
    try {
      await s.configure();
      s.queue(
        { verdict: "changes_requested", summary: "Totals break on an empty cart.", findings: [blocker("Totals are wrong for an empty cart", "totals.txt"), warning("The threshold is a magic number", "totals.txt")] },
        { verdict: "approve", summary: "Fixed. One thing to tidy.", findings: [warning("Shipping is rounded twice", "shipping.txt")] },
        { verdict: "approve", summary: "Fine. One note.", findings: [warning("The tax table is duplicated", "tax.txt")] },
      );
      const id = await s.task("Add the totals. [[write:totals.txt]]");

      const runs = (await s.history(id)).reverse();
      expect(runs.map((run) => [run.round, run.verdict, Boolean(run.sentBackAt)])).toEqual([
        [1, "changes_requested", true], [2, "approve", true], [3, "approve", false],
      ]);
      expect(s.reviewsRun()).toBe(3);
      expect(new Set(runs.map((run) => run.commitSha)).size).toBe(3);
      expect(s.notices(id)).toEqual([
        expect.stringMatching(/^Automation: started a review of [0-9a-f]{7} \(“Review automatically” is on\)\.$/),
        "Automation: sent 1 blocker and 1 warning back to the task (“Send findings automatically: blockers and warnings” is on).",
        expect.stringMatching(/^Automation: started a review of /),
        "Automation: sent 1 warning back to the task (“Send findings automatically: blockers and warnings” is on).",
        expect.stringMatching(/^Automation: started a review of /),
      ]);
      // The task was handed each finding set once, in its own conversation.
      const handed = s.taskPrompts().filter((text) => text.includes("Please address the findings"));
      expect(handed).toHaveLength(2);
      expect(handed[0]).toContain("Totals are wrong for an empty cart");
      expect(handed[1]).toContain("Shipping is rounded twice");
      // It ends approved with a warning, ready to merge, and automation is not paused.
      const summary = (await s.row(id)).latestReview!;
      expect(summary).toMatchObject({ verdict: "approve", round: 3, warningCount: 1, stale: false });
      expect((await s.row(id)).automationPaused).toBeUndefined();

      // Told about the task again, by a second window or a poll, nothing is repeated.
      s.feature.automation.notify("alpha", id);
      s.feature.automation.notifyAll();
      await s.settle(id);
      expect(s.reviewsRun()).toBe(3);
      expect(s.notices(id)).toHaveLength(5);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("stops with the decision for a person when the third review still has a blocker", async () => {
    const s = start(newWorld(), { autoReview: "on", autoSendFindings: "blockers" });
    try {
      await s.configure();
      s.queue(
        { verdict: "changes_requested", summary: "One.", findings: [blocker("Totals are wrong for an empty cart", "totals.txt")] },
        { verdict: "changes_requested", summary: "Two.", findings: [blocker("Shipping is charged twice", "shipping.txt")] },
        { verdict: "changes_requested", summary: "Three.", findings: [blocker("The tax table is never read", "tax.txt")] },
      );
      const id = await s.task("Add the totals. [[write:totals.txt]]");
      const runs = (await s.history(id)).reverse();
      expect(runs.map((run) => [run.round, Boolean(run.sentBackAt)])).toEqual([[1, true], [2, true], [3, false]]);
      expect(s.reviewsRun()).toBe(3);
      expect(s.notices(id).filter((text) => text.includes("sent"))).toHaveLength(2);
      // Nothing is paused: the decision card is what the person sees.
      expect((await s.row(id)).automationPaused).toBeUndefined();
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("does not review a reply that ends with the waiting line, pauses on a person's message, and carries on when resumed", async () => {
    const s = start(newWorld(), { autoReview: "on" });
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]] [[ask]]");
      expect((await s.row(id)).commits).toBe(1);
      expect(s.saved(id).lastTurn).toMatchObject({ outcome: "finished", waiting: "Which currency should totals use?" });
      expect(s.reviewsRun()).toBe(0);
      // The line is the machine's: the transcript shows the reply without it.
      const reply = s.transcript(id).filter((message) => message.role === "assistant").at(-1)!.text;
      expect(reply).toBe("I need to know one thing first.");

      // The person answers. That is them taking the task: automation waits for them to hand it back.
      const folder = await s.chat.sessionFolder(s.project, id);
      s.chat.send({ key: "alpha", folder, session: id }, "Use euros. [[write:currency.txt]]", []);
      await s.chat.pauseAutomationForPerson("alpha", id, "You sent the task a message.");
      await s.settle(id);
      expect((await s.row(id)).commits).toBe(2);
      expect((await s.row(id)).automationPaused?.reason).toBe("You sent the task a message.");
      expect(s.transcript(id).some((message) => message.text.startsWith("Automation paused for this task: You sent the task a message."))).toBe(true);
      expect(s.reviewsRun()).toBe(0);

      await s.chat.setTaskAutomationPaused("alpha", id, null);
      await s.settle(id);
      expect(s.reviewsRun()).toBe(1);
      expect(s.transcript(id).some((message) => message.text === "Automation resumed for this task.")).toBe(true);
      expect((await s.row(id)).latestReview).toMatchObject({ verdict: "approve", round: 1 });
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("does not pause a task whose settings are all off when a person sends a message", async () => {
    const s = start(newWorld(), {});
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]]");
      await s.chat.pauseAutomationForPerson("alpha", id, "You sent the task a message.");
      expect((await s.row(id)).automationPaused).toBeUndefined();
      expect(s.transcript(id).some((message) => message.text.includes("Automation"))).toBe(false);
    } finally {
      await s.stop();
    }
  }, 60_000);

  it("acts once across a restart, and pauses with the account named after a usage limit", async () => {
    const world = newWorld();
    const first = start(world, { autoReview: "on" });
    await first.configure();
    first.queue({ verdict: "approve", summary: "Fine.", findings: [] });
    const id = await first.task("Add the totals. [[write:totals.txt]]");
    const other = await first.task("Add shipping. [[write:shipping.txt]]");
    expect(first.reviewsRun()).toBe(2);
    expect(first.saved(id).automationActed).toEqual([expect.stringMatching(/^review:[0-9a-f]{40}$/)]);
    await first.stop();

    // The second task's last turn is rewritten as one that ran into its account's limit, with new work unreviewed.
    const path = join(world.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    rows[`alpha\u0000${other}`]!.lastTurn = { outcome: "failed", at: new Date().toISOString(), usageLimit: "Account “Work” reached its usage limit." };
    writeFileSync(path, JSON.stringify(rows));

    const second = start(world, { autoReview: "on" });
    try {
      // What the Bridge does once after it starts.
      await second.chat.resumeInterruptedTasks();
      await second.settle(id);
      await second.settle(other);
      expect(second.reviewsRun()).toBe(2);
      expect(await second.history(id)).toHaveLength(1);
      expect(second.notices(id)).toHaveLength(1);
      expect((await second.row(other)).automationPaused?.reason).toBe("Account “Work” reached its usage limit.");
      expect(second.transcript(other).filter((message) => message.text.startsWith("Automation paused for this task: Account “Work” reached its usage limit.")))
        .toHaveLength(1);
    } finally {
      await second.stop();
    }
  }, 120_000);
});
