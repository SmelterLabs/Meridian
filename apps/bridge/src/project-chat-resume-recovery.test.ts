import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatEvent, ProjectChatMessage } from "../../../shared/contracts/project-chat.js";
import { conversationHandoff, ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

const tempDirs: string[] = [];
const chats: ProjectChat[] = [];

afterEach(async () => {
  await Promise.all(chats.splice(0).map((chat) => chat.dispose()));
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type Frame = Record<string, unknown>;
type FakeChild = ChildProcessWithoutNullStreams & { exit(code: number, stderr?: string): void };

/** A stand-in for the Claude CLI's stream-json process: `onUser` answers each message it is sent. */
function fakeClaude(onUser: (text: string, emit: (frame: Frame) => void, child: FakeChild) => void): FakeChild {
  const child = new EventEmitter() as EventEmitter & { kill: () => boolean; exit: FakeChild["exit"] };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let gone = false;
  const close = (code: number | null) => {
    if (gone) return;
    gone = true;
    child.emit("close", code, null);
  };
  child.kill = () => { close(null); return true; };
  // What a real process does: its last words reach stderr, then it reports its exit code.
  child.exit = (code, said) => {
    if (said) stderr.write(said);
    setTimeout(() => close(code), 15);
  };
  const whole = Object.assign(child, { stdin, stdout, stderr }) as unknown as FakeChild;
  let buffer = "";
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
      if (frame.type === "user") {
        onUser(String(frame.message?.content ?? ""), (out) => { stdout.write(JSON.stringify(out) + "\n"); }, whole);
      }
    }
  });
  return whole;
}

function mockStreamRes(chunks: string[]) {
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false,
    writableLength: 0,
    socket: { setNoDelay: () => {} },
    flushHeaders: () => {},
    writeHead: () => res,
    write: (chunk: string) => { chunks.push(chunk); return true; },
    end: () => {},
  });
  return res;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "meridian-chat-resume-"));
  tempDirs.push(root);
  const folder = join(root, "project");
  const dataDir = join(root, "data");
  mkdirSync(folder);
  mkdirSync(dataDir);
  const project = { key: "alpha", folder };
  /** Every start of the CLI: the session id it was asked to resume, and the prompts it was then sent. */
  const starts: Array<{ resumeId: string | undefined; prompts: string[] }> = [];
  let sessions = 0;
  /** How a start behaves; the default is a CLI that works and resumes whatever it is asked to. */
  let behave: (resumeId: string | undefined) => "ok" | "refuse" | "vanish" | "signed-out" | "turn-error" | "unstartable" | "killed" = () => "ok";
  const spawnCli: ChatSpawnFn = (req) => {
    const start = { resumeId: req.resumeId, prompts: [] as string[] };
    starts.push(start);
    const mode = behave(req.resumeId);
    // Only a start that gets as far as a session has one: the id it resumed, or the next new one.
    let sessionId = "";
    const session = () => sessionId ||= req.resumeId ?? `session-${++sessions}`;
    return fakeClaude((text, emit, child) => {
      start.prompts.push(text);
      // A CLI that is not there: Node reports a spawn error and no exit code.
      if (mode === "unstartable") { setTimeout(() => child.emit("error", new Error("spawn claude ENOENT")), 5); return; }
      // Killed from outside before it wrote anything: a signal and no exit code.
      if (mode === "killed") { setTimeout(() => child.emit("close", null, "SIGKILL"), 5); return; }
      if (mode === "refuse") {
        // What the Claude CLI prints for a `--resume` id it has no conversation for, before exiting 1.
        emit({
          type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: req.resumeId,
          errors: [`No conversation found with session ID: ${req.resumeId}`], startup_failure_reason: "resume_target_not_found",
        });
        child.exit(1, `No conversation found with session ID: ${req.resumeId}\n`);
        return;
      }
      if (mode === "vanish") { child.exit(1, "Error: session file is corrupted\n"); return; }
      if (mode === "signed-out") {
        child.exit(1, "\u001b[31mInvalid API key · Please run /login\u001b[0m (key sk-ant-api03-abcdefghijklmnop)\n");
        return;
      }
      emit({ type: "system", subtype: "init", session_id: session() });
      if (mode === "turn-error") {
        emit({ type: "result", session_id: session(), is_error: true, result: "You have hit your usage limit." });
        return;
      }
      emit({ type: "assistant", message: { id: `reply-${start.prompts.length}-${starts.length}`, content: [{ type: "text", text: `answer to: ${text.split("\n").at(-1)}` }] } });
      emit({ type: "result", session_id: session(), is_error: false });
    });
  };
  /** A Bridge process: a new one reads what the last one saved, as after a restart. */
  const bridge = async () => {
    const chat = new ProjectChat(dataDir, { spawnCli });
    chats.push(chat);
    const chunks: string[] = [];
    await chat.stream(project, mockStreamRes(chunks) as never);
    const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
    const turn = async (text: string) => {
      const seen = events().length;
      chat.send(project, text, []);
      for (let attempt = 0; attempt < 500; attempt++) {
        const after = events().slice(seen);
        const end = after.find((event) => event.type === "turn" && event.state !== "running" && event.state !== "interrupting");
        if (end?.type === "turn") return { state: end.state, events: after };
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("The turn did not end.");
    };
    const transcript = async () => {
      const again: string[] = [];
      await chat.stream(project, mockStreamRes(again) as never);
      const first = JSON.parse(again.join("").split("\n")[0]!) as Extract<ProjectChatEvent, { type: "snapshot" }>;
      return first.messages.map(({ role, text }) => `${role}: ${text}`);
    };
    return { chat, events, turn, transcript };
  };
  return { project, starts, bridge, setBehave: (next: typeof behave) => { behave = next; } };
}

const errors = (events: ProjectChatEvent[]) =>
  events.flatMap((event) => event.type === "error" ? [event.message] : []);

describe("ProjectChat: a CLI session that will not resume", () => {
  it("lets the stale session go, starts a new one with the transcript handed over, and answers the message", async () => {
    const { starts, bridge, setBehave } = setup();
    const first = await bridge();
    expect((await first.turn("what is the plan?")).state).toBe("finished");
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined]);
    await first.chat.dispose();

    // After a restart the saved session is gone from the CLI's side (deleted, corrupted, another account's).
    setBehave((resumeId) => resumeId === "session-1" ? "refuse" : "ok");
    const second = await bridge();
    const turn = await second.turn("and the next step?");
    expect(turn.state).toBe("finished");
    // One attempt to resume, then one new session: not a failure the person has to retry into forever.
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined, "session-1", undefined]);
    expect(errors(turn.events)).toEqual([]);
    // The new session is given the conversation so far, then the message itself.
    const handed = starts[2]!.prompts[0]!;
    expect(handed).toContain("[Meridian] Continuing this conversation in a new CLI session. Prior messages:");
    expect(handed).toContain("User: what is the plan?");
    expect(handed).toContain("Assistant: answer to: what is the plan?");
    expect(handed.endsWith("and the next step?")).toBe(true);
    // The handoff carries earlier messages only: the one being asked is not repeated inside it.
    expect(handed.match(/and the next step\?/g)).toHaveLength(1);
    // The transcript on screen is intact and says what happened.
    expect(await second.transcript()).toEqual([
      "user: what is the plan?",
      "assistant: answer to: what is the plan?",
      "user: and the next step?",
      expect.stringMatching(/^notice: The CLI could not resume its saved session \(No conversation found with session ID: session-1\)\. Meridian started a new session and handed it this conversation\.$/),
      "assistant: answer to: and the next step?",
    ]);

    // The next message goes to the same live session with no handoff, and a later restart resumes the new id.
    expect((await second.turn("thanks")).state).toBe("finished");
    expect(starts).toHaveLength(3);
    expect(starts[2]!.prompts[1]).toBe("thanks");
    await second.chat.dispose();
    const third = await bridge();
    expect((await third.turn("still there?")).state).toBe("finished");
    expect(starts.at(-1)!.resumeId).toBe("session-2");
    expect(starts.at(-1)!.prompts[0]).toBe("still there?");
  });

  it("recovers the same way when the resumed CLI just exits without a word on stdout", async () => {
    const { starts, bridge, setBehave } = setup();
    const first = await bridge();
    await first.turn("remember this");
    await first.chat.dispose();

    setBehave((resumeId) => resumeId ? "vanish" : "ok");
    const second = await bridge();
    const turn = await second.turn("do you remember?");
    expect(turn.state).toBe("finished");
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined, "session-1", undefined]);
    expect(errors(turn.events)).toEqual([]);
    expect(starts[2]!.prompts[0]).toContain("User: remember this");
    expect((await second.transcript()).at(-2)).toContain("Claude exited with code 1: Error: session file is corrupted");
  });

  it("says why when the new session fails too, and does not go round again", async () => {
    const { starts, bridge, setBehave } = setup();
    const first = await bridge();
    await first.turn("hello");
    await first.chat.dispose();

    setBehave((resumeId) => resumeId ? "refuse" : "signed-out");
    const second = await bridge();
    const turn = await second.turn("anyone?");
    expect(turn.state).toBe("failed");
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined, "session-1", undefined]);
    // The banner gets the CLI's own words: no colour codes, no credential, no generic line.
    expect(errors(turn.events).at(-1)).toBe(
      "Could not complete the turn: Claude exited with code 1: Invalid API key · Please run /login (key [redacted])",
    );
    // The stale id stays forgotten: the next message starts a new session instead of asking for it again.
    setBehave(() => "ok");
    expect((await second.turn("now?")).state).toBe("finished");
    expect(starts.at(-1)!.resumeId).toBeUndefined();
  });
});

describe("ProjectChat: a resumed CLI that fails for another reason keeps its session", () => {
  it("does not start a new session, hand anything over or forget the id when the CLI cannot be started or is killed", async () => {
    const { starts, bridge, setBehave } = setup();
    const first = await bridge();
    await first.turn("hello");
    await first.chat.dispose();

    setBehave(() => "unstartable");
    const second = await bridge();
    const turn = await second.turn("anyone?");
    expect(turn.state).toBe("failed");
    // One start, no retry, and no line claiming the session was replaced.
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined, "session-1"]);
    expect(errors(turn.events).at(-1)).toBe("Could not complete the turn: Claude could not be started: its program was not found on this computer. Install Claude again, then retry.");
    expect((await second.transcript()).join("\n")).not.toContain("could not resume");
    // Killed by a signal before a word of output: the same. Nothing was learned about the session.
    setBehave(() => "killed");
    const killed = await second.turn("still?");
    expect(killed.state).toBe("failed");
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined, "session-1", "session-1"]);
    expect(errors(killed.events).at(-1)).toBe("Could not complete the turn: Claude was stopped by SIGKILL.");
    expect((await second.transcript()).join("\n")).not.toContain("could not resume");
    // Once the CLI works again the saved session is still the one resumed, with nothing handed over.
    setBehave(() => "ok");
    expect((await second.turn("now?")).state).toBe("finished");
    expect(starts.at(-1)!.resumeId).toBe("session-1");
    expect(starts.at(-1)!.prompts[0]).not.toContain("Continuing this conversation");
  });
});

describe("ProjectChat: failed turns say why, and Reconnect restarts the CLI", () => {
  it("passes on what the CLI said, keeps the session, and starts a new process only when asked to recover", async () => {
    const { project, starts, bridge, setBehave } = setup();
    setBehave(() => "turn-error");
    const { chat, turn } = await bridge();
    const failed = await turn("go");
    expect(failed.state).toBe("failed");
    expect(errors(failed.events)).toEqual(["Could not complete the turn: You have hit your usage limit."]);
    expect(starts).toHaveLength(1);

    // Opening the chat again (another tab, a page reload) leaves the CLI as it is.
    await chat.stream(project, mockStreamRes([]) as never);
    setBehave(() => "ok");
    expect((await turn("again")).state).toBe("failed");
    expect(starts).toHaveLength(1);

    // Reconnect closes the CLI whose turn failed; the next message starts one that resumes the session.
    await chat.stream(project, mockStreamRes([]) as never, { recover: true });
    expect((await turn("and again")).state).toBe("finished");
    expect(starts.map(({ resumeId }) => resumeId)).toEqual([undefined, "session-1"]);
    // A session that was resumed has the conversation already: nothing is handed over. (The briefing goes
    // again because no turn has finished yet to count it as told.)
    expect(starts[1]!.prompts).toHaveLength(1);
    expect(starts[1]!.prompts[0]).not.toContain("Continuing this conversation");
    expect(starts[1]!.prompts[0]!.endsWith("and again")).toBe(true);

    // A chat whose last turn went through is left alone by Reconnect.
    await chat.stream(project, mockStreamRes([]) as never, { recover: true });
    expect((await turn("once more")).state).toBe("finished");
    expect(starts).toHaveLength(2);
  });
});

describe("conversationHandoff structured task brief", () => {
  const baseMessages: ProjectChatMessage[] = [
    { id: "m1", role: "user", text: "Implement the new retry limiter for API calls" },
    { id: "m2", role: "assistant", text: "Added retryLimiter.ts with exponential backoff and unit tests." },
    { id: "m3", role: "tool", text: "ignored tool output" },
    { id: "m4", role: "notice", status: "model", text: "Switched to GPT-5.4" },
  ];

  it("prepends a structured Handoff Brief with git state, PR status, open review blockers, and recent decisions for tasks", () => {
    const out = conversationHandoff(baseMessages, {
      requests: { opening: { id: "m1", text: "Implement the new retry limiter for API calls" }, later: [] },
      title: "Retry limiter",
      branch: "task/retry-limiter",
      base: "main",
      pr: { number: 19, url: "https://example.test/pr/19", state: "open", base: "main" },
      git: {
        commits: [{ sha: "abc1234", subject: "Add retry limiter" }],
        changedFiles: [{ status: "A", path: "src/retryLimiter.ts" }],
        uncommitted: [" M src/retryLimiter.test.ts"],
      },
      review: {
        round: 2,
        verdict: "changes_requested",
        summary: "One blocker remains on max delay cap.",
        blockers: [{
          title: "Unbounded backoff delay",
          file: "src/retryLimiter.ts",
          line: 42,
          detail: "Cap the delay at 30s so retries cannot stall indefinitely.",
        }],
        warningCount: 1,
        nitCount: 2,
      },
    });

    expect(out).toContain("[Meridian] Continuing this conversation in a new CLI session.");
    expect(out).toContain("## Handoff Brief");
    expect(out).toContain("- Task: Retry limiter · branch `task/retry-limiter` (base `main`)");
    expect(out).toContain("- Goal: Implement the new retry limiter for API calls");
    expect(out).toContain("- PR: #19 (open)");
    expect(out).toContain("- Commits (1):");
    expect(out).toContain("abc1234 Add retry limiter");
    expect(out).toContain("- Changed files (1): A src/retryLimiter.ts");
    expect(out).toContain("- Uncommitted (1):  M src/retryLimiter.test.ts");
    expect(out).toContain("- Open review blockers (Round 2):");
    expect(out).toContain("[src/retryLimiter.ts:42] Unbounded backoff delay: Cap the delay at 30s");
    expect(out).toContain("- Key decisions & progress:");
    expect(out).toContain("Added retryLimiter.ts with exponential backoff");
    expect(out).toContain("Prior messages:");
    expect(out).not.toContain("ignored tool output");
    expect(out).not.toContain("Switched to GPT-5.4");
    expect(out.length).toBeLessThanOrEqual(16_500);
  });

  it("summarizes the latest completed review when no blockers remain and keeps project chat handoffs plain", () => {
    const withCleanReview = conversationHandoff(baseMessages, {
      title: "Retry limiter",
      branch: "task/retry-limiter",
      review: {
        round: 1,
        verdict: "approve",
        summary: "Clean implementation and tests.",
        blockers: [],
        warningCount: 1,
        nitCount: 0,
      },
    });
    expect(withCleanReview).toContain("- Latest review (Round 1, approve (1 warnings, 0 nits)): Clean implementation and tests.");
    expect(withCleanReview).not.toContain("Open review blockers");

    const plain = conversationHandoff(baseMessages);
    expect(plain).toContain("[Meridian] Continuing this conversation in a new CLI session. Prior messages:");
    expect(plain).not.toContain("## Handoff Brief");
  });
});
