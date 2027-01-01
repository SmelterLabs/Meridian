import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitFailureMessage } from "../../../shared/commit-failure.js";
import type { ProjectChatMessage } from "../../../shared/contracts/project-chat.js";
import { RESUME_INTERRUPTED_PROMPT } from "../../../shared/review-recommendation.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { failedChecksMessage } from "./project-chat/failed-checks.js";
import { formatPlanStepPrompt } from "./project-chat/plan-run.js";
import { addRequests, MAX_LATER_REQUESTS_CHARS, type KeptRequests } from "./project-chat/requests.js";
import { TaskReviewRunner } from "./project-chat/review.js";
import { MAX_PERSISTED_MESSAGES, parsePersistedMessages, ProjectChatStore, TRANSCRIPTS_DIR_NAME, transcriptFileName } from "./project-chat/store.js";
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
});
