import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProjectChatStreamEvent, TaskPlanStepLog } from "../../../../shared/contracts/project-chat.js";
import { ProjectChat } from "../project-chat.js";
import { allowedMethodsFor, PROJECT_CHAT_PATHS } from "../routes-table.js";
import { runGit } from "../sessions/worktree.js";
import { createPlanRun } from "./plan-run.js";
import {
  composePlanStepLog,
  MAX_STEP_LOG_MESSAGES,
  planStepClosingReply,
  planStepMergedNotice,
  PlanStepRecorder,
  readPersistedPlanStepLog,
  truncateAtWord,
} from "./plan-step-log.js";
import { ProjectChatStore } from "./store.js";

const fixture = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));

function recorder(): PlanStepRecorder {
  return new PlanStepRecorder({ stepId: "step-1", attempt: 1, sentPrompt: "Do it", parallel: false, startedAt: "2026-01-01T00:00:00.000Z" });
}

describe("plan step log helpers", () => {
  it("truncates at a word boundary with a clean ellipsis", () => {
    expect(truncateAtWord("  short text  ", 40)).toBe("short text");
    expect(truncateAtWord("The quick brown fox jumps over the lazy dog", 22)).toBe("The quick brown fox…");
    // A cut that lands exactly at the end of a word keeps that word.
    expect(truncateAtWord("The quick brown fox jumps", 19)).toBe("The quick brown fox…");
    // Trailing punctuation left by the cut is dropped before the ellipsis.
    expect(truncateAtWord("Added the endpoint, then wired the client", 21)).toBe("Added the endpoint…");
    // One unbroken word is cut where it must be.
    expect(truncateAtWord("a".repeat(50), 10)).toBe(`${"a".repeat(10)}…`);
  });

  it("writes the merged notice from the closing reply only, as spaced running text", () => {
    const closing = planStepClosingReply([
      { id: "a", role: "assistant", text: "Looking around." },
      { id: "t", role: "tool", text: "$ echo hi", title: "Bash", status: "completed" },
      { id: "b", role: "assistant", text: "All done   with\nthe step." },
      { id: "c", role: "assistant", text: "   " },
    ]);
    expect(closing).toBe("All done   with\nthe step.");
    expect(planStepMergedNotice(1, 3, "Create file A", closing))
      .toBe("Step 1/3 (Create file A) finished and merged.\nAll done with the step.");
    expect(planStepMergedNotice(2, 3, "Quiet", "")).toBe("Step 2/3 (Quiet) finished and merged.");
    const long = planStepMergedNotice(1, 2, "Long", "word ".repeat(200));
    expect(long.endsWith("word…")).toBe(true);
    expect(long.split("\n")[1]!.length).toBeLessThanOrEqual(281);
  });

  it("records appended and replaced rows and reports what changed", () => {
    const rec = recorder();
    expect(rec.delta("m-1", "", "append", "claude:x")).toBeNull();
    expect(rec.delta("m-1", "Hello ", "append", "claude:x")).toMatchObject({ mode: "replace", message: { text: "Hello " } });
    expect(rec.delta("m-1", "world", "append", "claude:x")).toMatchObject({ mode: "append", message: { text: "world" } });
    expect(rec.delta("m-2", "Second", "replace", "claude:x")?.mode).toBe("replace");
    rec.upsert({ id: "tool-1", role: "tool", text: "$ ls", title: "Bash", status: "running" }, "replace");
    rec.upsert({ id: "tool-1", role: "tool", text: "\nfile", title: "Bash", status: "running" }, "append");
    expect(rec.log.messages.map((m) => m.text)).toEqual(["Hello world", "Second", "$ ls\nfile"]);

    rec.finish("failed", "2026-01-01T00:01:00.000Z", "It broke.");
    expect(rec.log.messages[2]!.status).toBe("interrupted");
    expect(rec.log).toMatchObject({ outcome: "failed", error: "It broke.", summary: "Second", finishedAt: "2026-01-01T00:01:00.000Z" });
  });

  it("keeps a long attempt bounded by dropping its oldest rows", () => {
    const rec = recorder();
    for (let i = 0; i < MAX_STEP_LOG_MESSAGES + 25; i++) {
      rec.upsert({ id: `row-${i}`, role: "assistant", text: `reply ${i}` }, "replace");
    }
    expect(rec.log.messages).toHaveLength(MAX_STEP_LOG_MESSAGES);
    expect(rec.log.messages[0]!.id).toBe("row-25");
    expect(rec.log.truncated).toBe(true);
  });

  it("reads a log cut off mid-step as interrupted, and joins a log to its own step only", () => {
    const rec = recorder();
    rec.upsert({ id: "tool-1", role: "tool", text: "$ sleep 100", title: "Bash", status: "running" }, "replace");
    const read = readPersistedPlanStepLog(JSON.parse(JSON.stringify(rec.log)));
    expect(read?.outcome).toBe("interrupted");
    expect(read?.messages[0]!.status).toBe("interrupted");
    expect(readPersistedPlanStepLog({ stepId: "step-1" })).toBeUndefined();
    expect(readPersistedPlanStepLog(null)).toBeUndefined();

    const plan = createPlanRun([{ title: "One", prompt: "Do one" }, { title: "Two", prompt: "Do two" }]);
    expect(composePlanStepLog(plan, 0, read, false)).toMatchObject({
      stepIndex: 0, stepId: "step-1", title: "One", prompt: "Do one", sentPrompt: "Do it", attempt: 1, live: false, outcome: "interrupted",
    });
    // Another step's log is never shown for this step.
    expect(composePlanStepLog(plan, 1, read, false)).toMatchObject({ stepId: "step-2", attempt: 0, messages: [], live: false });
    expect(composePlanStepLog(plan, 2, read, false)).toBeUndefined();
  });

  it("registers the step read as a GET route", () => {
    expect(PROJECT_CHAT_PATHS).toContain("/project-chat/plan/step");
    expect(allowedMethodsFor("/project-chat/plan/step")).toBe("GET");
  });
});

describe("ProjectChat plan step logs", () => {
  let root: string;
  let repo: string;
  let chat: ProjectChat;
  const project = () => ({ key: "alpha", folder: repo });

  function newChat(): ProjectChat {
    return new ProjectChat(root, {
      taskHome: join(root, "tasks"),
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      closeRetryDelayMs: 0,
      spawnCli: ({ provider, cwd }) =>
        spawn(process.execPath, [fixture, provider], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
    });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-step-log-"));
    repo = join(root, "repo");
    await runGit(["init", "-b", "main", repo], root);
    await runGit(["config", "user.name", "Test"], repo);
    await runGit(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await runGit(["add", "-A"], repo);
    await runGit(["commit", "-m", "init"], repo);
    chat = newChat();
  });

  afterEach(async () => {
    await chat.dispose();
    await rm(root, { recursive: true, force: true });
  });

  async function waitForPlanState(sessionId: string, expected: string, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = (await chat.listSessions("alpha")).find((s) => s.id === sessionId);
      if (found?.plan?.state === expected && !found.running) return found;
      await new Promise((r) => setTimeout(r, 40));
    }
    const found = (await chat.listSessions("alpha")).find((s) => s.id === sessionId);
    throw new Error(`Timed out waiting for plan state=${expected}; got ${JSON.stringify(found?.plan)}`);
  }

  /** Opens a stream on a task and collects every event it is sent. `onEvent` runs as each line is written. */
  async function openStream(
    sessionId: string,
    opts: { planSteps: boolean; onEvent?: (event: ProjectChatStreamEvent) => void },
  ): Promise<ProjectChatStreamEvent[]> {
    const events: ProjectChatStreamEvent[] = [];
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableLength: 0,
      writeHead: () => res,
      flushHeaders: () => {},
      write: (chunk: string) => {
        for (const line of chunk.split("\n")) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as ProjectChatStreamEvent;
          events.push(event);
          opts.onEvent?.(event);
        }
        return true;
      },
      end: () => {},
      destroy: () => {},
    });
    const sessions = await chat.listSessions("alpha");
    const folder = sessions.find((s) => s.id === sessionId)!.folder!;
    await chat.stream({ key: "alpha", folder, session: sessionId }, res as unknown as ServerResponse, { planSteps: opts.planSteps });
    return events;
  }

  const stepEvents = (events: ProjectChatStreamEvent[], stepIndex: number) => events.filter((event) =>
    (event.type === "plan-step" && event.step.stepIndex === stepIndex) ||
    (event.type === "plan-step-message" && event.stepIndex === stepIndex) ||
    (event.type === "plan-step-settled" && event.step.stepIndex === stepIndex));

  /** Rebuilds a step's rows from its stream events alone, the way a client does. */
  function replay(events: ProjectChatStreamEvent[], stepIndex: number): string[] {
    const rows = new Map<string, string>();
    for (const event of stepEvents(events, stepIndex)) {
      if (event.type === "plan-step") {
        rows.clear();
        for (const message of event.step.messages) rows.set(message.id, message.text);
      } else if (event.type === "plan-step-message") {
        const held = rows.get(event.message.id);
        rows.set(event.message.id, event.mode === "append" && held !== undefined ? held + event.message.text : event.message.text);
      }
    }
    return [...rows.values()];
  }

  it("captures a sequential step's prompt, output and tool calls, streams them live, and keeps them across a restart", async () => {
    const created = await chat.createSession(project(), {
      title: "Sequential plan",
      planSteps: [
        { title: "Explore", prompt: "Explore the repo [fake:step-tools]" },
        { title: "Finish", prompt: "Wrap up" },
      ],
    });

    // A step that has not run answers with its instructions and nothing else.
    expect(chat.planStepLog("alpha", created.id, 1)).toMatchObject({
      stepIndex: 1, stepId: "step-2", title: "Finish", status: "pending", prompt: "Wrap up", messages: [], live: false, attempt: 0,
    });
    expect(() => chat.planStepLog("alpha", created.id, 2)).toThrowError("Invalid plan step index.");
    expect(() => chat.planStepLog("alpha", "missing", 0)).toThrowError("This task does not have a grouped plan.");

    const watching = await openStream(created.id, { planSteps: true });
    const plain = await openStream(created.id, { planSteps: false });
    chat.startPlan(project(), created.id);
    await waitForPlanState(created.id, "completed");

    // The stream that asked for plan steps saw step 1 start, run and settle; the other saw none of it.
    const first = stepEvents(watching, 0);
    expect(first[0]).toMatchObject({ type: "plan-step", step: { stepIndex: 0, live: true, attempt: 1, status: "running", messages: [] } });
    expect(first.at(-1)).toMatchObject({ type: "plan-step-settled", step: { stepIndex: 0, live: false, status: "done", outcome: "done" } });
    expect(first.at(-1)).not.toHaveProperty("step.messages");
    expect(first.filter((event) => event.type === "plan-step-message").length).toBeGreaterThanOrEqual(3);
    expect(plain.some((event) => event.type.startsWith("plan-step"))).toBe(false);
    expect(plain.some((event) => event.type === "message")).toBe(true);

    const check = (log: TaskPlanStepLog) => {
      expect(log).toMatchObject({ status: "done", outcome: "done", live: false, attempt: 1, prompt: "Explore the repo [fake:step-tools]" });
      expect(log.parallel).toBeUndefined();
      expect(log.sentPrompt).toContain("[Plan Step 1/2: Explore]");
      expect(log.sentPrompt).toContain("Explore the repo [fake:step-tools]");
      expect(log.messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
      expect(log.messages[1]).toMatchObject({ role: "tool", status: "completed" });
      expect(log.messages[1]!.title).toContain("Bash");
      expect(log.messages[2]!.text).toBe("All done   with\nthe step.");
      expect(log.summary).toBe("All done   with\nthe step.");
      expect(log.startedAt).toBeTruthy();
      expect(log.finishedAt).toBeTruthy();
    };
    const live = chat.planStepLog("alpha", created.id, 0);
    check(live);
    // What the stream carried rebuilds the same rows the read returns.
    expect(replay(watching, 0)).toEqual(live.messages.map((m) => m.text));
    expect(chat.planStepLog("alpha", created.id, 1)).toMatchObject({ status: "done", attempt: 1 });
    expect(chat.planStepLog("alpha", created.id, 1).messages.at(-1)!.text).toContain("Hello from claude");

    // A new Bridge reads the same step from disk.
    await chat.dispose();
    chat = newChat();
    check(chat.planStepLog("alpha", created.id, 0));

    // Closing the task removes its step logs with its transcript.
    const store = new ProjectChatStore(root);
    const key = `alpha\0${created.id}`;
    expect(existsSync(store.stepLogPath(key, 0))).toBe(true);
    await chat.closeSession(project(), created.id, { discardCommits: undefined });
    expect(existsSync(store.stepLogDir(key))).toBe(false);
  });

  it("keeps a failed step's reason and counts a retry as a new attempt", async () => {
    const created = await chat.createSession(project(), {
      title: "Failing plan",
      planSteps: [
        { title: "Break", prompt: "Break things [fake:step-exit]" },
        { title: "Never", prompt: "Not reached" },
      ],
    });
    chat.startPlan(project(), created.id);
    const failed = await waitForPlanState(created.id, "failed");
    expect(failed.plan?.steps[0]!.error).toMatch(/^The step turn failed/);

    const first = chat.planStepLog("alpha", created.id, 0);
    expect(first).toMatchObject({ status: "failed", outcome: "failed", live: false, attempt: 1 });
    expect(first.error).toMatch(/^The step turn failed/);
    expect(chat.planStepLog("alpha", created.id, 1)).toMatchObject({ status: "pending", attempt: 0 });

    chat.retryPlanStep(project(), created.id, 0);
    expect(chat.planStepLog("alpha", created.id, 0)).toMatchObject({ status: "running", live: true, attempt: 2, messages: [] });
    await waitForPlanState(created.id, "failed");
    expect(chat.planStepLog("alpha", created.id, 0)).toMatchObject({ status: "failed", outcome: "failed", live: false, attempt: 2 });
  });

  it("streams each parallel wave step live under its own index and writes a clean merged notice", async () => {
    const created = await chat.createSession(project(), {
      title: "Parallel plan",
      planSteps: [
        { id: "1a", title: "Create file A", prompt: "Write a.txt [fake:step-slow]", dependsOn: [] },
        { id: "1b", title: "Create file B", prompt: "Write b.txt", dependsOn: [] },
        { id: "2", title: "Finalize", prompt: "Combine A and B", dependsOn: ["1a", "1b"] },
      ],
    });

    // While step 1a is still running: read it, and open a second stream that must be caught up.
    let midRun: TaskPlanStepLog | undefined;
    let late: Promise<ProjectChatStreamEvent[]> | undefined;
    const watching = await openStream(created.id, {
      planSteps: true,
      onEvent: (event) => {
        if (midRun || event.type !== "plan-step-message" || event.stepIndex !== 0 || event.message.role !== "tool") return;
        midRun = chat.planStepLog("alpha", created.id, 0);
        late = openStream(created.id, { planSteps: true });
      },
    });
    chat.startPlan(project(), created.id);
    await waitForPlanState(created.id, "completed");

    expect(midRun).toMatchObject({ stepId: "1a", status: "running", live: true, parallel: true, attempt: 1 });
    expect(midRun!.outcome).toBeUndefined();
    expect(midRun!.sentPrompt).toContain("[Plan Step 1/3: Create file A]");
    expect(midRun!.messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(midRun!.messages[1]!.status).toBe("running");

    // Both wave steps streamed under their own index, interleaved on the one session stream.
    for (const index of [0, 1]) {
      const events = stepEvents(watching, index);
      expect(events[0]).toMatchObject({ type: "plan-step", step: { stepIndex: index, live: true, parallel: true, status: "running" } });
      expect(events.at(-1)).toMatchObject({ type: "plan-step-settled", step: { stepIndex: index, status: "done", outcome: "done" } });
      const log = chat.planStepLog("alpha", created.id, index);
      expect(log).toMatchObject({ status: "done", outcome: "done", live: false, parallel: true });
      expect(replay(watching, index)).toEqual(log.messages.map((m) => m.text));
    }
    expect(chat.planStepLog("alpha", created.id, 0).messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
    expect(chat.planStepLog("alpha", created.id, 0).messages[1]!.status).toBe("completed");
    expect(chat.planStepLog("alpha", created.id, 1).summary).toContain("Hello from claude");
    // The dependent step ran afterwards on the shared branch, as a turn of the task's own chat.
    expect(chat.planStepLog("alpha", created.id, 2)).toMatchObject({ status: "done", attempt: 1 });
    expect(chat.planStepLog("alpha", created.id, 2).parallel).toBeUndefined();

    // The stream opened mid-run began with step 1a's output so far, then followed it to the end.
    const lateEvents = await late!;
    expect(lateEvents[0]!.type).toBe("snapshot");
    const caughtUp = lateEvents.find((event) => event.type === "plan-step" && event.step.stepIndex === 0);
    expect(caughtUp).toMatchObject({ step: { live: true, messages: [{ role: "assistant", text: "Looking around." }, { role: "tool" }] } });
    expect(replay(lateEvents, 0)).toEqual(chat.planStepLog("alpha", created.id, 0).messages.map((m) => m.text));

    // The transcript's notice quotes the closing reply only, spaced, on its own line.
    const noticeRows = new ProjectChatStore(root).getMessages(`alpha\0${created.id}`).filter((m) => m.role === "notice");
    const notices = noticeRows.map((m) => m.text);
    // The line that announces the wave says work has begun; it is not a finished record.
    expect(noticeRows.find((m) => m.text.startsWith("Starting parallel wave")))
      .toMatchObject({ status: "started", text: "Starting parallel wave (2 steps): 1. Create file A · 2. Create file B." });
    expect(notices).toContain("Step 1/3 (Create file A) finished and merged.\nAll done with the step.");
    expect(notices.some((text) => text.includes("Looking around.All done"))).toBe(false);
  });
});
