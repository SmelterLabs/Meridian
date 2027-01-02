import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitFailureMessage } from "../../../shared/commit-failure.js";
import type { ProjectChatMessage, TaskPlanRun } from "../../../shared/contracts/project-chat.js";
import { RESUME_INTERRUPTED_PROMPT } from "../../../shared/review-recommendation.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { failedChecksMessage } from "./project-chat/failed-checks.js";
import { formatPlanStepPrompt } from "./project-chat/plan-run.js";
import { addRequests, MAX_LATER_REQUESTS_CHARS, planRequests, type KeptRequests } from "./project-chat/requests.js";
import { TaskReviewRunner } from "./project-chat/review.js";
import { MAX_PERSISTED_MESSAGES, parsePersistedMessages, ProjectChatStore, STEP_LOGS_DIR_NAME, TRANSCRIPTS_DIR_NAME, transcriptFileName } from "./project-chat/store.js";
import { ReviewSettingsStore } from "./review-settings.js";

// A saved conversation keeps its newest 200 messages. What the person asked the task for is kept beside them,
// so a long task is still reviewed against the request it began with. Everything here is invented.

const tempDirs: string[] = [];
const REVIEWER = "claude:claude-opus-4-6";
const OPENING = "Add gift wrap to the basket.\nDone when:\n- the price shows on every line";
const WITHDRAWN = "Do not change checkout after all.";
const FINDINGS = "Please address the findings from the automated PR review (Changes requested, commit abc1234):\n1. Fix the total";

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-requests-"));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "pipe" }).toString().trim();
}

/** A stand-in for both CLIs: every prompt is written down, a review is approved, and `[[replies:N]]` is
 *  answered with that many replies. */
const CLI = `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let n = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message.content;
  const text = typeof content === "string" ? content : content.filter((b) => b.type === "text").map((b) => b.text).join("\\n");
  const review = text.includes("meridian-review");
  appendFileSync(process.argv[2], JSON.stringify({ review, text }) + "\\n");
  send({ type: "system", subtype: "init", session_id: "sess-fake" });
  const count = Number(/\\[\\[replies:(\\d+)\\]\\]$/.exec(text.trim())?.[1] ?? 1);
  for (let i = 0; i < count; i++) {
    const reply = review ? "\`\`\`meridian-review\\n" + JSON.stringify({ verdict: "approve", summary: "Good.", findings: [] }) + "\\n\`\`\`" : "Working on it.";
    send({ type: "assistant", message: { id: "m" + process.pid + "-" + ++n, content: [{ type: "text", text: reply }] } });
  }
  send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: "sess-fake" });
});
`;

/** A project with one task that has a commit to review, and Bridges that can be stopped and started on it. */
async function scene() {
  const root = makeTempDir();
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  const log = join(root, "prompts.jsonl");
  const script = join(root, "cli.mjs");
  for (const dir of [dataDir, repo]) mkdirSync(dir);
  writeFileSync(script, CLI);
  writeFileSync(log, "");
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@example.test"], repo);
  writeFileSync(join(repo, "readme.txt"), "base\n");
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "initial"], repo);

  const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script, log], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const start = () => new ProjectChat(dataDir, { spawnCli, findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }), closeRetryDelayMs: 0 });
  let chat = start();
  const task = await chat.createSession({ key: "shop", folder: repo }, { title: "Gift wrap" });
  writeFileSync(join(task.folder!, "wrap.txt"), "1\n");
  git(["add", "-A"], task.folder!);
  git(["commit", "-q", "-m", "Wrap"], task.folder!);

  const key = `shop\u0000${task.id}`;
  const file = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName(key));
  const index = join(dataDir, "project-chat.json");
  const wait = async (done: () => boolean | Promise<boolean>, what: string) => {
    for (let attempt = 0; !(await done()); attempt++) {
      if (attempt > 800) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const prompts = (review: boolean) => readFileSync(log, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { review: boolean; text: string }).filter((prompt) => prompt.review === review).map(({ text }) => text);
  return {
    file,
    info: () => chat.getTaskForReview("shop", task.id)!,
    stop: () => chat.dispose(),
    /** Stops the Bridge, changes what it left on disk if asked, and starts another on it. */
    async restart(change?: () => void) {
      await chat.dispose();
      change?.();
      chat = start();
    },
    editRow(edit: (row: Record<string, unknown>) => void) {
      const rows = JSON.parse(readFileSync(index, "utf8")) as Record<string, Record<string, unknown>>;
      edit(rows[key]!);
      writeFileSync(index, JSON.stringify(rows));
    },
    /** Sends a message, waits for its turn to end and returns what the CLI was given. */
    async say(text: string): Promise<string> {
      chat.send({ key: "shop", folder: task.folder!, session: task.id }, text, []);
      await wait(() => !chat.getTaskForReview("shop", task.id)!.running, "the turn to end");
      return prompts(false).at(-1)!;
    },
    /** Runs a real review and returns the prompt its reviewer was given. */
    async review(): Promise<string> {
      const settings = new ReviewSettingsStore(dataDir);
      settings.save({ rankedModels: [REVIEWER], excludeAuthorProvider: false, verifyUiByDefault: false, instructions: "" });
      const runner = new TaskReviewRunner(dataDir, settings, {
        getTask: (projectKey, sessionId) => chat.getTaskForReview(projectKey, sessionId),
        getAvailableModels: async () => [{ id: REVIEWER, label: "Claude" }],
        resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
        spawnCli,
      });
      try {
        await runner.start("shop", task.id);
        await wait(async () => (await runner.snapshot("shop", task.id)).latest?.status === "completed", "the review to end");
        return prompts(true).at(-1)!;
      } finally {
        await runner.dispose();
      }
    },
  };
}

/** What stands under "#### Original request" and the other headings of the section about the request. */
const section = (prompt: string) => prompt.slice(prompt.indexOf("### What the task was asked to do"), prompt.indexOf("### Latest coder reply"));

describe("a task past the saved limit", () => {
  it("is reviewed and handed over with the request it began with, and what was asked since, after restarts", async () => {
    const s = await scene();
    try {
      await s.say(OPENING);
      await s.say(`${WITHDRAWN} [[replies:150]]`);
      await s.say("Now the tests. [[replies:150]]");
      // Both are out of the saved conversation, which still holds its newest messages and no more.
      await s.restart();
      const saved = parsePersistedMessages(JSON.parse(readFileSync(s.file, "utf8")));
      expect(saved).toHaveLength(MAX_PERSISTED_MESSAGES);
      expect(JSON.stringify(saved)).not.toContain("gift wrap");
      expect(JSON.stringify(saved)).not.toContain("checkout");
      expect(s.info().reviewMessages).toHaveLength(MAX_PERSISTED_MESSAGES);

      const asked = section(await s.review());
      expect(asked).toContain(`#### Original request\n\`\`\`\n${OPENING}\n\`\`\``);
      expect(asked).toContain(`1. ${WITHDRAWN}`);
      expect(asked).toContain("2. Now the tests.");
      expect(asked).not.toContain("no longer available");

      // Once more round, with a CLI session that has not seen the conversation.
      await s.restart(() => s.editRow((row) => { row.needsHandoff = true; }));
      const handed = await s.say("And the docs. [[replies:210]]");
      expect(handed).toContain("- Goal: Add gift wrap to the basket. Done when: - the price shows on every line");
      await s.restart();
      expect(s.info()).toMatchObject({ originalRequestLost: false, laterRequestsDropped: 0 });
      expect(s.info().requests.map((text) => text.split(" [[")[0])).toEqual([OPENING, WITHDRAWN, "Now the tests.", "And the docs."]);
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("whose beginning was lost before requests were kept says so, and calls nothing else the original", async () => {
    const s = await scene();
    try {
      await s.say(OPENING);
      await s.restart(() => {
        const old: ProjectChatMessage[] = [
          { id: "f", role: "user", text: FINDINGS },
          { id: "u", role: "user", text: "Use the small font." },
          ...Array.from({ length: MAX_PERSISTED_MESSAGES - 2 }, (_, i) => ({ id: `a${i}`, role: "assistant" as const, text: "Working on it." })),
        ];
        writeFileSync(s.file, JSON.stringify(old));
        s.editRow((row) => { row.needsHandoff = true; });
      });
      expect(s.info()).toMatchObject({ requests: ["Use the small font."], originalRequestLost: true });

      const asked = section(await s.review());
      expect(asked).toContain("The task's original request is no longer available.");
      expect(asked).toContain("#### Earliest message still held\n```\nUse the small font.\n```");
      expect(asked).not.toContain("#### Original request");
      expect(asked).not.toContain("address the findings");

      const handed = await s.say("Now the tests. [[replies:210]]");
      expect(handed).toContain("- Goal: the task's original request is no longer available. The earliest message from the person that is still held, which is not that request: Use the small font.");
      // It stays lost: a later message never moves up to take its place.
      await s.restart();
      expect(s.info()).toMatchObject({ requests: ["Use the small font.", "Now the tests. [[replies:210]]"], originalRequestLost: true });
    } finally {
      await s.stop();
    }
  }, 90_000);

  it("loads an older, shorter conversation as it is, and one that cannot be read as having lost its beginning", async () => {
    const s = await scene();
    try {
      await s.say(OPENING);
      await s.restart();
      // A conversation that still says it all is saved as its messages alone, as it always was.
      expect((JSON.parse(readFileSync(s.file, "utf8")) as Array<{ role: string }>)[0]).toMatchObject({ role: "user", text: OPENING });
      expect(s.info()).toMatchObject({ requests: [OPENING], originalRequestLost: false });
      await s.restart(() => writeFileSync(s.file, "{not json"));
      await s.say("Carry on.");
      expect(s.info()).toMatchObject({ requests: ["Carry on."], originalRequestLost: true });
      await s.restart(() => rmSync(s.file));
      expect(s.info()).toMatchObject({ requests: [], originalRequestLost: true });
      const asked = section(await s.review());
      expect(asked).toContain("No other message from the user is held either.");
    } finally {
      await s.stop();
    }
  }, 90_000);
});

describe("the record of a task's requests", () => {
  const none: KeptRequests = { later: [] };
  const user = (id: string, text: string, more: Partial<ProjectChatMessage> = {}): ProjectChatMessage => ({ id, role: "user", text, ...more });

  it("never takes what Meridian wrote for the person's request, marked or known by its words", () => {
    const failed = failedChecksMessage({ number: 7, url: "https://example.test/o/r/pull/7", head: "abc1234", fixable: [], other: [] });
    const refused = commitFailureMessage({ step: "pre-commit", files: 1, reason: "lint failed" });
    const kept = addRequests(none, [
      user("1", FINDINGS), user("2", failed), user("3", refused), user("4", "Open a pull request."), user("5", "Ship and merge this task."),
      user("6", RESUME_INTERRUPTED_PROMPT), user("7", "Words of a later version.", { automatic: true }), user("8", "Notes", { reviewId: "r1" }),
      { id: "9", role: "notice", text: "Automation sent the findings back." },
      user("10", OPENING), user("11", WITHDRAWN),
    ]);
    expect(kept).toEqual({ opening: { id: "10", text: OPENING }, later: [{ id: "11", text: WITHDRAWN }] });
  });

  it("keeps a first message that was only a screenshot as the opening request", () => {
    const kept = addRequests(none, [user("1", " ", { files: [{ name: "basket.pdf", mediaType: "application/pdf" }] }), user("2", "Fix that.")]);
    expect(kept.opening?.text).toBe("(No text, only attachments: basket.pdf)");
    expect(kept.later.map(({ text }) => text)).toEqual(["Fix that."]);
  });

  it("keeps what a plan step asks for without the rules Meridian puts around it", () => {
    const plan = { state: "running", currentStepIndex: 0, steps: [{ id: "a", title: "Price", prompt: "Show it.\n\nDone when it shows.", status: "running" }] } as Parameters<typeof formatPlanStepPrompt>[0];
    expect(addRequests(none, [user("1", formatPlanStepPrompt(plan, 0))]).opening?.text).toBe("[Plan Step 1/1: Price]\nShow it.\n\nDone when it shows.");
  });

  it("stays within its size limit by letting the oldest later requests go, counted once, never the opening one", () => {
    const messages = [user("first", OPENING), ...Array.from({ length: 40 }, (_, i) => user(`m${i}`, `${i} ${"x".repeat(900)}`))];
    const once = addRequests(none, messages);
    expect(once.opening?.text).toBe(OPENING);
    expect(once.later.reduce((total, { text }) => total + text.length, 0)).toBeLessThanOrEqual(MAX_LATER_REQUESTS_CHARS);
    expect(once.later.at(-1)!.id).toBe("m39");
    expect(once.dropped).toBe(40 - once.later.length);
    // Saved again with the same messages, as happens many times in a turn, nothing is counted or added twice.
    expect(addRequests(once, messages)).toEqual(once);
  });

  it("is written for a task only, and goes with its transcript", () => {
    const dataDir = makeTempDir();
    const store = new ProjectChatStore(dataDir);
    const row = { provider: "claude" as const, model: REVIEWER, sessionId: "", messageCount: 0, lastAssistantMessageId: null };
    store.load().set("shop\u0000t1", { ...row, project: "shop", session: "t1" });
    store.load().set("shop\u0000c1", { ...row, project: "shop", session: "c1", kind: "project-chat" });
    const long = [user("1", OPENING), ...Array.from({ length: 250 }, (_, i) => ({ id: `a${i}`, role: "assistant" as const, text: "ok" }))];
    for (const key of ["shop\u0000t1", "shop\u0000c1"]) {
      store.saveMessages(key, long.slice(0, 100));
      store.saveMessages(key, long);
    }
    store.saveIndex();
    expect(readFileSync(store.transcriptPath("shop\u0000c1"), "utf8")).not.toContain("gift wrap");
    const fresh = new ProjectChatStore(dataDir);
    expect(fresh.requests("shop\u0000t1").opening?.text).toBe(OPENING);
    expect(fresh.getMessages("shop\u0000t1")).toHaveLength(MAX_PERSISTED_MESSAGES);
    fresh.deleteSession("shop\u0000t1");
    expect(existsSync(fresh.transcriptPath("shop\u0000t1"))).toBe(false);
    expect(fresh.requests("shop\u0000t1")).toEqual({ later: [] });
  });

  it("does not duplicate a retried sequential plan step in addRequests", () => {
    const plan = {
      state: "running",
      currentStepIndex: 0,
      steps: [
        { id: "s1", title: "Price", prompt: "Show the unit price.", status: "running" },
        { id: "s2", title: "Tax", prompt: "Show the tax line.", status: "pending" },
      ],
    } as Parameters<typeof formatPlanStepPrompt>[0];
    const step1 = formatPlanStepPrompt(plan, 0);
    const step2 = formatPlanStepPrompt(plan, 1);
    const kept = addRequests(none, [
      user("u1", step1),
      user("u2", step1),
      user("u3", step2),
      user("u4", "Also round to cents."),
    ]);
    expect(kept.opening?.text).toBe("[Plan Step 1/2: Price]\nShow the unit price.");
    expect(kept.later.map(({ text }) => text)).toEqual([
      "[Plan Step 2/2: Tax]\nShow the tax line.",
      "Also round to cents.",
    ]);
  });

  it("orders ran plan steps by step index even when dependencies ran later steps first, and omits unrun steps", () => {
    const plan = {
      state: "paused",
      currentStepIndex: 2,
      steps: [
        { id: "a", title: "Consumer", prompt: "Use the helper.", status: "done", dependsOn: ["b"] },
        { id: "b", title: "Helper", prompt: "Add the helper.", status: "done", dependsOn: [] },
        { id: "c", title: "Skipped", prompt: "Never ran.", status: "skipped", dependsOn: [] },
        { id: "d", title: "Pending", prompt: "Not yet.", status: "pending", dependsOn: ["a"] },
      ],
    } as Parameters<typeof formatPlanStepPrompt>[0];
    // Transcript has Step 2 before Step 1 (because Step 1 depended on Step 2), plus a follow-up.
    const transcriptKept = addRequests(none, [
      user("u1", formatPlanStepPrompt(plan, 1)),
      user("u2", formatPlanStepPrompt(plan, 0)),
      user("u3", "Keep the helper pure."),
    ]);
    const merged = planRequests(transcriptKept, plan);
    expect(merged.opening?.text).toBe("[Plan Step 1/4: Consumer]\nUse the helper.");
    expect(merged.later.map(({ text }) => text)).toEqual([
      "[Plan Step 2/4: Helper]\nAdd the helper.",
      "Keep the helper pure.",
    ]);
    expect(merged.dropped).toBeUndefined();
  });

  it("reports a dropped mid-plan user message even when no follow-up survives and all step briefs fit", () => {
    const body = "x".repeat(2_000);
    const plan: TaskPlanRun = {
      state: "completed",
      currentStepIndex: 5,
      steps: Array.from({ length: 6 }, (_, i) => ({
        id: `s${i + 1}`,
        title: `Step ${i + 1}`,
        prompt: `${body} #${i + 1}`,
        status: "done" as const,
      })),
    };
    const transcriptKept = addRequests({ later: [] }, [
      user("s1", `[Plan Step 1/6: Step 1]\n${body} #1`),
      user("u-mid", "Please also preserve backwards compatibility. " + "y".repeat(1_900)),
      user("s2", `[Plan Step 2/6: Step 2]\n${body} #2`),
      user("s3", `[Plan Step 3/6: Step 3]\n${body} #3`),
      user("s4", `[Plan Step 4/6: Step 4]\n${body} #4`),
      user("s5", `[Plan Step 5/6: Step 5]\n${body} #5`),
      user("s6", `[Plan Step 6/6: Step 6]\n${body} #6`),
    ]);
    // The 6 later entries exceed 12,000 chars so addRequests drops only the oldest one: the user message.
    expect(transcriptKept.dropped).toBe(1);
    expect(transcriptKept.droppedPlanSteps).toBe(0);

    // Even though no follow-up survived and the 6 step briefs alone fit within 12,000 chars,
    // planRequests must still report dropped: 1 so the reviewer knows a user message was omitted.
    const merged = planRequests(transcriptKept, plan);
    expect(merged.opening?.text).toContain("[Plan Step 1/6: Step 1]");
    expect(merged.later).toHaveLength(5);
    expect(merged.dropped).toBe(1);
  });

  it("never subtracts parallel step briefs (which were never in kept.later) from dropped user messages, and does not double-count dropped sequential briefs", () => {
    const body = "z".repeat(2_000);
    // Parallel steps 2..4 were never recorded in kept.later, while 1 user message WAS dropped from kept.later.
    const parallelPlan: TaskPlanRun = {
      state: "completed",
      currentStepIndex: 4,
      steps: [
        { id: "s1", title: "One", prompt: "Step 1", status: "done" },
        { id: "s2", title: "Two", prompt: "Step 2", status: "done", dependsOn: [] },
        { id: "s3", title: "Three", prompt: "Step 3", status: "done", dependsOn: [] },
        { id: "s4", title: "Four", prompt: "Step 4", status: "done", dependsOn: [] },
        { id: "s5", title: "Five", prompt: "Step 5", status: "done", dependsOn: ["s2", "s3", "s4"] },
      ],
    };
    const withDroppedUser = addRequests({ later: [] }, [
      user("s1", "[Plan Step 1/5: One]\nStep 1"),
      ...Array.from({ length: 7 }, (_, i) => user(`u${i}`, `User note ${i} ${body}`)),
    ]);
    expect(withDroppedUser.dropped).toBe(2);
    const mergedParallel = planRequests(withDroppedUser, parallelPlan);
    // 4 later steps (short) + 5 surviving long user notes (~10,050 chars) -> total fits, and the 2 dropped
    // user messages remain counted (parallel steps 2..4 must not reduce dropped).
    expect(mergedParallel.dropped).toBe(2);

    // 9 sequential steps of 2,000 chars each, no user messages: addRequests drops 3 sequential briefs
    // (recorded in droppedPlanSteps), and planRequests drops those same 3 when re-bounding — count is 3, not 6.
    const seqPlan: TaskPlanRun = {
      state: "completed",
      currentStepIndex: 8,
      steps: Array.from({ length: 9 }, (_, i) => ({
        id: `q${i + 1}`,
        title: `Seq ${i + 1}`,
        prompt: `${body} #${i + 1}`,
        status: "done" as const,
      })),
    };
    const seqKept = addRequests(
      { later: [] },
      Array.from({ length: 9 }, (_, i) => user(`q${i + 1}`, `[Plan Step ${i + 1}/9: Seq ${i + 1}]\n${body} #${i + 1}`)),
    );
    expect(seqKept.dropped).toBe(3);
    expect(seqKept.droppedPlanSteps).toBe(3);
    const mergedSeq = planRequests(seqKept, seqPlan);
    expect(mergedSeq.dropped).toBe(3);

    // An older saved record (from before `droppedPlanSteps` existed) has `dropped: 3` and no `droppedPlanSteps`.
    // Rebuilding the 9 sequential briefs must not double-count those 3 dropped briefs as 6.
    const legacySeqKept: KeptRequests = { ...(seqKept.opening ? { opening: seqKept.opening } : {}), later: seqKept.later, dropped: 3 };
    expect(planRequests(legacySeqKept, seqPlan).dropped).toBe(3);
    // And if an older saved record also dropped a user message (dropped: 4 = 3 steps + 1 user message),
    // the user message stays counted alongside the 3 re-dropped briefs.
    const legacySeqWithUser: KeptRequests = { ...(seqKept.opening ? { opening: seqKept.opening } : {}), later: seqKept.later, dropped: 4 };
    expect(planRequests(legacySeqWithUser, seqPlan).dropped).toBe(4);
  });
});

describe("a grouped plan's step briefs in review", () => {
  it("includes every parallel and sequential step that ran in step order, never duplicates a retry, and recovers briefs from a saved plan", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const repo = join(root, "repo");
    const log = join(root, "prompts.jsonl");
    const script = join(root, "cli.mjs");
    for (const dir of [dataDir, repo]) mkdirSync(dir);
    writeFileSync(script, CLI);
    writeFileSync(log, "");
    git(["init", "-q", "-b", "main"], repo);
    git(["config", "user.name", "t"], repo);
    git(["config", "user.email", "t@example.test"], repo);
    writeFileSync(join(repo, "readme.txt"), "base\n");
    git(["add", "-A"], repo);
    git(["commit", "-q", "-m", "initial"], repo);

    const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script, log], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const start = () => new ProjectChat(dataDir, { spawnCli, findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }), closeRetryDelayMs: 0 });
    let chat = start();
    const wait = async (done: () => boolean | Promise<boolean>, what: string) => {
      for (let attempt = 0; !(await done()); attempt++) {
        if (attempt > 800) throw new Error(`Timed out waiting for ${what}.`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const prompts = (review: boolean) => readFileSync(log, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { review: boolean; text: string }).filter((prompt) => prompt.review === review).map(({ text }) => text);

    const runReview = async (sessionId: string) => {
      const settings = new ReviewSettingsStore(dataDir);
      settings.save({ rankedModels: [REVIEWER], excludeAuthorProvider: false, verifyUiByDefault: false, instructions: "" });
      const runner = new TaskReviewRunner(dataDir, settings, {
        getTask: (projectKey, id) => chat.getTaskForReview(projectKey, id),
        getAvailableModels: async () => [{ id: REVIEWER, label: "Claude" }],
        resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
        spawnCli,
      });
      try {
        await runner.start("shop", sessionId);
        await wait(async () => (await runner.snapshot("shop", sessionId)).latest?.status === "completed", "the review to end");
        return prompts(true).at(-1)!;
      } finally {
        await runner.dispose();
      }
    };

    try {
      // Steps 1 and 2 run side by side (no dependencies), Step 3 runs alone after both, Step 4 is skipped without running.
      const task = await chat.createSession({ key: "shop", folder: repo }, {
        title: "Parallel plan",
        planSteps: [
          { id: "api", title: "Build API", prompt: "Add GET /totals.\nDone when /totals returns JSON.", dependsOn: [] },
          { id: "ui", title: "Build UI", prompt: "Render the totals card.\nDone when the card shows totals.", dependsOn: [] },
          { id: "docs", title: "Update docs", prompt: "Document the totals card.", dependsOn: ["api", "ui"] },
          { id: "extra", title: "Optional cleanup", prompt: "Only if needed.", dependsOn: ["docs"] },
        ],
      });
      writeFileSync(join(task.folder!, "totals.txt"), "totals\n");
      git(["add", "-A"], task.folder!);
      git(["commit", "-q", "-m", "Totals"], task.folder!);

      // Start the plan: Steps 1 and 2 run in parallel, then Step 3 runs sequentially, then Step 4 runs too;
      // pause before Step 4 or skip Step 4 to check unrun steps are omitted.
      chat.startPlan({ key: "shop", folder: repo }, task.id);
      await wait(async () => {
        const current = (await chat.listSessions("shop")).find((s) => s.id === task.id);
        return current?.plan?.state === "completed";
      }, "the parallel plan to finish");

      // Retry Step 2 sequentially and send a follow-up user message after the plan.
      chat.retryPlanStep({ key: "shop", folder: repo }, task.id, 1);
      await wait(() => !chat.getTaskForReview("shop", task.id)!.running, "the retried step to finish");
      chat.send({ key: "shop", folder: task.folder!, session: task.id }, "Also format currencies.", []);
      await wait(() => !chat.getTaskForReview("shop", task.id)!.running, "the follow-up to finish");

      const info = chat.getTaskForReview("shop", task.id)!;
      expect(info.originalRequestLost).toBe(false);
      expect(info.requests).toEqual([
        "[Plan Step 1/4: Build API]\nAdd GET /totals.\nDone when /totals returns JSON.",
        "[Plan Step 2/4: Build UI]\nRender the totals card.\nDone when the card shows totals.",
        "[Plan Step 3/4: Update docs]\nDocument the totals card.",
        "[Plan Step 4/4: Optional cleanup]\nOnly if needed.",
        "Also format currencies.",
      ]);

      const asked = section(await runReview(task.id));
      expect(asked).toContain("[Plan Step 1/4: Build API]");
      expect(asked).toContain("Add GET /totals.");
      expect(asked).toContain("[Plan Step 2/4: Build UI]");
      expect(asked).toContain("Render the totals card.");
      expect(asked).toContain("[Plan Step 3/4: Update docs]");
      expect(asked).toContain("Also format currencies.");
      // Step 2 was retried sequentially: its brief must appear only once.
      expect(asked.match(/\[Plan Step 2\/4: Build UI\]/g)).toHaveLength(1);
      expect(asked.indexOf("[Plan Step 1/4: Build API]")).toBeLessThan(asked.indexOf("[Plan Step 2/4: Build UI]"));
      expect(asked.indexOf("[Plan Step 2/4: Build UI]")).toBeLessThan(asked.indexOf("[Plan Step 3/4: Update docs]"));
      expect(asked.indexOf("[Plan Step 3/4: Update docs]")).toBeLessThan(asked.indexOf("Also format currencies."));

      // A plan saved before this change: transcript holds only notices and Step 3 (no step logs, no requests entry),
      // and Step 4 was skipped without ever running. Briefs for Steps 1, 2, 3 still come from the saved plan in step order.
      const key = `shop\u0000${task.id}`;
      const transcriptPath = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName(key));
      const indexPath = join(dataDir, "project-chat.json");
      await chat.dispose();
      writeFileSync(transcriptPath, JSON.stringify([
        { id: "n1", role: "notice", text: "Starting parallel wave (2 steps): 1. Build API · 2. Build UI." },
        { id: "n2", role: "notice", text: "Parallel Step 2/4 (Build UI) merged." },
        { id: "n3", role: "notice", text: "Parallel Step 1/4 (Build API) merged." },
        { id: "u3", role: "user", text: "[Plan Step 3/4: Update docs]\nWork on this step.\n\nDocument the totals card." },
        { id: "a3", role: "assistant", text: "Updated." },
      ]));
      // Remove step log files to simulate a pre-change plan saved without step logs.
      rmSync(join(dataDir, STEP_LOGS_DIR_NAME), { recursive: true, force: true });
      const rows = JSON.parse(readFileSync(indexPath, "utf8")) as Record<string, { plan?: { steps: Array<{ status: string; commitSha?: string }> } }>;
      rows[key]!.plan!.steps[3]!.status = "skipped";
      delete rows[key]!.plan!.steps[3]!.commitSha;
      writeFileSync(indexPath, JSON.stringify(rows));

      chat = start();
      const legacyInfo = chat.getTaskForReview("shop", task.id)!;
      expect(legacyInfo.originalRequestLost).toBe(false);
      expect(legacyInfo.requests).toEqual([
        "[Plan Step 1/4: Build API]\nAdd GET /totals.\nDone when /totals returns JSON.",
        "[Plan Step 2/4: Build UI]\nRender the totals card.\nDone when the card shows totals.",
        "[Plan Step 3/4: Update docs]\nDocument the totals card.",
      ]);
      // Sibling check: a model handoff on that parallel plan also receives Step 1's brief as its Goal.
      await chat.dispose();
      const handoffRows = JSON.parse(readFileSync(indexPath, "utf8")) as Record<string, Record<string, unknown>>;
      handoffRows[key]!.needsHandoff = true;
      writeFileSync(indexPath, JSON.stringify(handoffRows));
      chat = start();
      chat.send({ key: "shop", folder: task.folder!, session: task.id }, "Verify the totals.", []);
      await wait(() => !chat.getTaskForReview("shop", task.id)!.running, "the handoff turn to end");
      expect(prompts(false).at(-1)).toContain("- Goal: [Plan Step 1/4: Build API] Add GET /totals.");

      // Size limits: a large plan whose later step briefs exceed MAX_LATER_REQUESTS_CHARS stays within the limit
      // and reports how many briefs were left out.
      const bigSteps = Array.from({ length: 12 }, (_, i) => ({
        id: `s${i + 1}`,
        title: `Step ${i + 1}`,
        prompt: `Requirement ${i + 1}: ${"x".repeat(1800)}`,
        status: "done",
        dependsOn: [],
      }));
      await chat.dispose();
      const bigRows = JSON.parse(readFileSync(indexPath, "utf8")) as Record<string, { plan?: unknown }>;
      bigRows[key]!.plan = { state: "completed", currentStepIndex: 12, steps: bigSteps };
      writeFileSync(transcriptPath, JSON.stringify([{ id: "n1", role: "notice", text: "Plan complete." }]));
      writeFileSync(indexPath, JSON.stringify(bigRows));

      chat = start();
      const bigInfo = chat.getTaskForReview("shop", task.id)!;
      expect(bigInfo.originalRequestLost).toBe(false);
      expect(bigInfo.requests[0]).toContain("[Plan Step 1/12: Step 1]");
      expect(bigInfo.laterRequestsDropped).toBeGreaterThan(0);
      expect(bigInfo.requests.slice(1).reduce((total, text) => total + text.length, 0)).toBeLessThanOrEqual(MAX_LATER_REQUESTS_CHARS);
      const bigAsked = section(await runReview(task.id));
      expect(bigAsked).toContain("left out here to stay within a size limit");
    } finally {
      await chat.dispose();
    }
  }, 120_000);
});
