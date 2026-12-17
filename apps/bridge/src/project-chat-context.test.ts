import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatContextUsage, ProjectChatStreamEvent } from "../../../shared/contracts/project-chat.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

// A session's context reading from the CLI to the page: sent on the stream, saved with the session, shown
// again after a restart, and dropped when the CLI session it measured is replaced.

const tempDirs: string[] = [];
const chats: ProjectChat[] = [];

afterEach(async () => {
  await Promise.all(chats.splice(0).map((chat) => chat.dispose()));
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type Frame = Record<string, unknown>;
type FakeChild = ChildProcessWithoutNullStreams & { exit(code: number, stderr?: string): void };

/** A stand-in for the Claude CLI's stream-json process: `onUser` answers each message it is sent. */
function fakeClaude(onUser: (emit: (frame: Frame) => void, child: FakeChild) => void): FakeChild {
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
      if (line.trim() && (JSON.parse(line) as { type?: string }).type === "user") {
        onUser((out) => { stdout.write(JSON.stringify(out) + "\n"); }, whole);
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

type Snapshot = Extract<ProjectChatStreamEvent, { type: "snapshot" }>;

function setup() {
  const root = mkdtempSync(join(tmpdir(), "meridian-chat-context-"));
  tempDirs.push(root);
  const folder = join(root, "project");
  const dataDir = join(root, "data");
  mkdirSync(folder);
  mkdirSync(dataDir);
  const project = { key: "alpha", folder };
  const resumed: Array<string | undefined> = [];
  let sessions = 0;
  let replies = 0;
  /** What the next reply's request holds, whether the CLI reports usage at all, and whether it resumes. */
  const cli = { cacheRead: 20_000, window: 200_000 as number | null, reports: true, refuseResume: false };
  const spawnCli: ChatSpawnFn = (req) => {
    resumed.push(req.resumeId);
    let sessionId = "";
    return fakeClaude((emit, child) => {
      if (req.resumeId && cli.refuseResume) {
        emit({
          type: "result", subtype: "error_during_execution", is_error: true, session_id: req.resumeId,
          errors: [`No conversation found with session ID: ${req.resumeId}`], startup_failure_reason: "resume_target_not_found",
        });
        child.exit(1);
        return;
      }
      sessionId ||= req.resumeId ?? `session-${++sessions}`;
      emit({ type: "system", subtype: "init", session_id: sessionId });
      emit({
        type: "assistant", parent_tool_use_id: null,
        message: {
          id: `reply-${++replies}`, model: "model-main", content: [{ type: "text", text: "done" }],
          ...(cli.reports ? { usage: { input_tokens: 10, cache_read_input_tokens: cli.cacheRead, cache_creation_input_tokens: 500, output_tokens: 3 } } : {}),
        },
      });
      emit({
        type: "result", session_id: sessionId, is_error: false,
        ...(cli.reports && cli.window ? { modelUsage: { "model-main": { contextWindow: cli.window } } } : {}),
      });
    });
  };
  /** A Bridge process: a new one reads what the last one saved, as after a restart. */
  const bridge = async (opts: { context?: boolean } = { context: true }) => {
    const chat = new ProjectChat(dataDir, { spawnCli });
    chats.push(chat);
    const chunks: string[] = [];
    await chat.stream(project, mockStreamRes(chunks) as never, opts);
    const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatStreamEvent);
    const turn = async (text = "go") => {
      const seen = events().length;
      chat.send(project, text, []);
      for (let attempt = 0; attempt < 500; attempt++) {
        const after = events().slice(seen);
        if (after.some((event) => event.type === "turn" && event.state !== "running" && event.state !== "interrupting")) return after;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("The turn did not end.");
    };
    /** What a page that opens the session now is shown first. */
    const reopen = async () => {
      const again: string[] = [];
      await chat.stream(project, mockStreamRes(again) as never, { context: true });
      return JSON.parse(again.join("").split("\n")[0]!) as Snapshot;
    };
    return { chat, events, turn, reopen, first: () => events()[0] as Snapshot };
  };
  return { project, cli, resumed, bridge };
}

const readings = (events: ProjectChatStreamEvent[]) =>
  events.flatMap((event) => event.type === "context" ? [event.context] : []);
const figures = (context: ProjectChatContextUsage | null | undefined) =>
  context ? { used: context.used, window: context.window, assumed: context.windowAssumed ?? false } : context;

describe("ProjectChat: a session's context reading", () => {
  it("is null before the CLI has reported anything, never a zero", async () => {
    const { bridge } = setup();
    const first = await bridge();
    expect(first.first().context).toBeNull();
  });

  it("is sent as each request reports it and again with the window, stamped with the session's model", async () => {
    const { bridge } = setup();
    const first = await bridge();
    const model = first.first().model;
    const sent = readings(await first.turn());
    expect(sent.map(figures)).toEqual([
      { used: 20_510, window: null, assumed: false },
      { used: 20_510, window: 200_000, assumed: false },
    ]);
    expect(sent.at(-1)).toMatchObject({ basis: "request", input: 10, cacheRead: 20_000, cacheWrite: 500, model });
    expect(Number.isFinite(Date.parse(sent.at(-1)!.at))).toBe(true);
    // A page that opens the session afterwards is shown the same reading at once.
    expect(figures((await first.reopen()).context)).toEqual({ used: 20_510, window: 200_000, assumed: false });
  });

  it("sends readings only to a stream that asked for them: an older page must not get a line it rejects", async () => {
    const { bridge } = setup();
    const old = await bridge({});
    const events = await old.turn();
    expect(readings(events)).toEqual([]);
    expect(events.some((event) => event.type === "turn" && event.state === "finished")).toBe(true);
  });

  it("is saved with the session and shown again after a Bridge restart", async () => {
    const { bridge, resumed } = setup();
    const first = await bridge();
    await first.turn();
    await first.chat.dispose();

    const second = await bridge();
    // Shown before the CLI is even started again: the figure comes from the saved session.
    expect(resumed).toEqual([undefined]);
    expect(figures(second.first().context)).toEqual({ used: 20_510, window: 200_000, assumed: false });
    await second.turn();
    expect(resumed).toEqual([undefined, "session-1"]);
  });

  it("follows the latest request, down as well as up (a compacted conversation)", async () => {
    const { bridge, cli } = setup();
    const first = await bridge();
    await first.turn();
    cli.cacheRead = 150_000;
    expect(figures(readings(await first.turn()).at(-1))).toEqual({ used: 150_510, window: 200_000, assumed: false });
    cli.cacheRead = 9_000;
    expect(figures(readings(await first.turn()).at(-1))).toEqual({ used: 9_510, window: 200_000, assumed: false });
  });

  it("stays unknown for a CLI that reports no usage", async () => {
    const { bridge, cli } = setup();
    cli.reports = false;
    const first = await bridge();
    expect(readings(await first.turn())).toEqual([]);
    expect((await first.reopen()).context).toBeNull();
  });

  it("keeps the tokens and no window when the CLI never names the window", async () => {
    const { bridge, cli } = setup();
    cli.window = null;
    const first = await bridge();
    expect(readings(await first.turn()).map(figures)).toEqual([{ used: 20_510, window: null, assumed: false }]);
  });

  it("is dropped when the CLI will not resume the session it measured", async () => {
    const { bridge, cli, resumed } = setup();
    const first = await bridge();
    await first.turn();
    await first.chat.dispose();

    cli.refuseResume = true;
    cli.cacheRead = 3_000;
    const second = await bridge();
    // Until the new session speaks, the saved reading is still the best there is.
    expect(figures(second.first().context)?.used).toBe(20_510);
    const sent = readings(await second.turn());
    expect(resumed).toEqual([undefined, "session-1", undefined]);
    // The replacement session's first request is read against the window this model was last reported with.
    expect(sent.map(figures)).toEqual([
      { used: 3_510, window: 200_000, assumed: true },
      { used: 3_510, window: 200_000, assumed: false },
    ]);
  });

  it("is cleared by New conversation", async () => {
    const { project, bridge } = setup();
    const first = await bridge();
    await first.turn();
    await first.chat.edit(project);
    expect((await first.reopen()).context).toBeNull();
  });
});
