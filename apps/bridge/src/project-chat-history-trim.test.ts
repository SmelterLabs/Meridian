import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectChatStreamEvent } from "../../../shared/contracts/project-chat.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

type EditRead = string | undefined | Promise<string | undefined>;
const editReads = vi.hoisted(() => ({ next: undefined as (() => EditRead) | undefined }));
vi.mock("./project-chat/edit-text.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./project-chat/edit-text.js")>();
  return {
    ...real,
    editedFileText: (...args: Parameters<typeof real.editedFileText>): EditRead =>
      editReads.next ? editReads.next() : real.editedFileText(...args),
  };
});

// A live history over a ceiling is cut back to three quarters of it, so a long chat sends its whole
// transcript to the open pages once per cut, not once per message, and every page still ends up holding
// exactly what the Bridge holds.

const tempDirs: string[] = [];
const chats: ProjectChat[] = [];

afterEach(async () => {
  editReads.next = undefined;
  await Promise.all(chats.splice(0).map((chat) => chat.dispose()));
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type Frame = Record<string, unknown>;
type Row = { id: string; text: string; images?: unknown };

/** A stand-in for the Claude CLI: each message "<count> <chars> <letter>" is answered with that many replies. */
function fakeClaude(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let gone = false;
  child.kill = () => { if (!gone) { gone = true; child.emit("close", null, null); } return true; };
  const emit = (frame: Frame) => { stdout.write(JSON.stringify(frame) + "\n"); };
  let buffer = "";
  let replies = 0;
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const frame = JSON.parse(buffer.slice(0, end)) as { type?: string; message?: { content?: unknown } };
      buffer = buffer.slice(end + 1);
      if (frame.type !== "user") continue;
      const content = frame.message?.content;
      const said = typeof content === "string" ? content
        : (content as Array<{ type: string; text?: string }>).find((block) => block.type === "text")?.text ?? "";
      emit({ type: "system", subtype: "init", session_id: "session-1" });
      if (said.trim() === "tool-across-trim") {
        // Outer Agent and Edit tool calls start near the ceiling, then subagent tool calls push past 2 MiB
        // and cut both outer rows before their results (and a repeated-title update) arrive.
        emit({
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            id: `outer-${++replies}`,
            content: [
              { type: "tool_use", id: "outer-agent", name: "Agent", input: { prompt: "audit 110 files" } },
              { type: "tool_use", id: "outer-edit", name: "Edit", input: { file_path: "tracked.txt" } },
            ],
          },
        });
        emit({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "outer-edit", content: "updated tracked.txt" }] },
        });
        for (let i = 0; i < 110; i++) {
          const id = `sub-read-${i}`;
          emit({
            type: "assistant",
            parent_tool_use_id: "outer-agent",
            message: { id: `sub-a-${++replies}`, content: [{ type: "tool_use", id, name: "Read", input: { file_path: `f-${i}.ts` } }] },
          });
          emit({
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(16_000) }] },
          });
        }
        // A non-empty title update after the cut (as Codex/ACP send on completion) and Claude's tool_result:
        // neither may resurrect the cut outer-agent row in open pages or in the Bridge's history.
        emit({
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            id: `outer-update-${++replies}`,
            content: [{ type: "tool_use", id: "outer-agent", name: "Agent", input: { prompt: "audit 110 files" } }],
          },
        });
        emit({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "outer-agent", content: "OUTER-AGENT-RESULT" }] },
        });
        emit({
          type: "assistant",
          parent_tool_use_id: null,
          message: { id: `done-${++replies}`, content: [{ type: "text", text: "Audit complete." }] },
        });
        emit({ type: "result", session_id: "session-1", is_error: false });
        continue;
      }
      const [count, chars, letter] = /(\d+) (\d+) (\S)\s*$/.exec(said)?.slice(1) ?? ["1", "4", "a"];
      for (let i = 0; i < Number(count); i++) {
        emit({ type: "assistant", parent_tool_use_id: null, message: { id: `reply-${++replies}`, content: [{ type: "text", text: letter!.repeat(Number(chars)) }] } });
      }
      emit({ type: "result", session_id: "session-1", is_error: false });
    }
  });
  return Object.assign(child, { stdin, stdout, stderr }) as unknown as ChildProcessWithoutNullStreams;
}

/** One open page: it keeps the transcript the way the UI does (a snapshot replaces it, a message event adds
 *  a row, replaces it or appends to its text) and counts the snapshots it was sent. */
function openPage() {
  const page = { rows: [] as Row[], snapshots: 0, events: 0, turnsEnded: 0, backlog: false, cutOff: false, res: undefined as never };
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false,
    writableLength: 0,
    socket: { setNoDelay: () => {} },
    flushHeaders: () => {},
    writeHead: () => res,
    end: () => {},
    destroy: () => { res.destroyed = true; page.cutOff = true; res.emit("close"); },
    write: (chunk: string) => {
      // A page that reads nothing: everything written stays queued.
      if (page.backlog) res.writableLength = (res.writableLength as number) + Buffer.byteLength(chunk);
      if (!chunk.trim()) return true;
      const event = JSON.parse(chunk) as ProjectChatStreamEvent;
      page.events++;
      if (event.type === "snapshot") {
        page.snapshots++;
        page.rows = event.messages.map(({ id, text, images }) => ({ id, text, ...(images ? { images } : {}) }));
      } else if (event.type === "message") {
        const row = page.rows.find((item) => item.id === event.message.id);
        if (!row) page.rows.push({ id: event.message.id, text: event.message.text, ...(event.message.images ? { images: event.message.images } : {}) });
        else row.text = event.mode === "append" ? row.text + event.message.text : event.message.text;
      } else if (event.type === "turn" && event.state !== "running" && event.state !== "interrupting") {
        page.turnsEnded++;
      }
      return true;
    },
  });
  page.res = res as never;
  return page;
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "meridian-chat-trim-"));
  tempDirs.push(root);
  const folder = join(root, "project");
  const dataDir = join(root, "data");
  mkdirSync(folder);
  mkdirSync(dataDir);
  const project = { key: "alpha", folder };
  const spawnCli: ChatSpawnFn = () => fakeClaude();
  const start = async () => {
    const chat = new ProjectChat(dataDir, { spawnCli });
    chats.push(chat);
    return chat;
  };
  const chat = await start();
  const attach = async (to = chat) => { const page = openPage(); await to.stream(project, page.res); return page; };
  const first = await attach();
  /** One turn; `during` runs each time the first page has been sent another event. */
  const turn = async (text: string, attachments: never[] = [], during?: (events: number) => void) => {
    const ended = first.turnsEnded;
    let seen = first.events;
    chat.send(project, text, attachments);
    for (let attempt = 0; attempt < 3000; attempt++) {
      for (; seen < first.events; seen++) during?.(seen);
      if (first.turnsEnded > ended) return;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error("The turn did not end.");
  };
  /** What the Bridge holds now: what a page that opens the chat is sent first. */
  const held = async (from = chat) => (await attach(from)).rows;
  return { chat, project, first, attach, turn, held, start, dataDir };
}

it("cuts a history over the message ceiling to three quarters of it and sends the transcript once", async () => {
  const { first, turn, held } = await setup();
  await turn("300 4 a");
  await turn("300 4 b");
  expect(first.snapshots).toBe(1);
  expect((await held()).length).toBe(602);

  // The 199th message of this turn is the 801st: the history is cut to 600 there and grows again from it.
  await turn("300 4 c");
  expect(first.snapshots).toBe(2);
  const now = await held();
  expect(now.length).toBe(600 + 102);
  expect(first.rows).toEqual(now);
  expect(now.at(-1)!.text).toBe("cccc");

  // Under the ceiling again: a turn that stays under it sends single events only.
  await turn("90 4 d");
  expect(first.snapshots).toBe(2);
  expect(first.rows).toEqual(await held());
}, 30_000);

it("cuts a history over the text ceiling to three quarters of it, counted in characters", async () => {
  const { first, turn, held } = await setup();
  // 20,000 characters of three bytes each: 104 such messages fit under 2 MiB of characters, 78 under 1.5 MiB.
  await turn("100 20000 語");
  expect(first.snapshots).toBe(1);
  // The fifth reply of this turn is the 105th long message: the history is cut there, once.
  await turn("20 20000 語");
  expect(first.snapshots).toBe(2);
  const now = await held();
  // 78 long messages and this turn's own short one were kept, then 15 more replies arrived.
  expect(now.length).toBe(79 + 15);
  expect(now.reduce((total, row) => total + row.text.length, 0)).toBeLessThan(2 * 1024 * 1024);
  expect(first.rows).toEqual(now);
}, 30_000);

it("leaves every page with the Bridge's history: one open throughout, one that opens mid-turn, one that reopens", async () => {
  const { chat, project, first, attach, turn, held } = await setup();
  await turn("300 4 a");
  await turn("300 4 b");
  const leaving = await attach();
  const opening: Array<Promise<unknown>> = [];
  const late = openPage();
  const reopened = openPage();
  const base = first.events;
  await turn("300 4 c", [], (events) => {
    // The cut comes near the 200th message of this turn: one page opens before it, one after it.
    if (events === base + 80) opening.push(chat.stream(project, late.res));
    if (events === base + 120) (leaving.res as unknown as EventEmitter).emit("close");
    if (events === base + 260) opening.push(chat.stream(project, reopened.res));
  });
  expect(opening.length).toBe(2);
  await Promise.all(opening);
  await turn("300 4 d");
  const now = await held();
  expect(now.length).toBeLessThanOrEqual(800);
  for (const page of [first, late, reopened]) {
    expect(page.snapshots).toBeGreaterThan(0);
    expect(page.rows).toEqual(now);
  }
  expect(new Set(now.map((row) => row.id)).size).toBe(now.length);
}, 30_000);

it("does not cut off a page that reads nothing during a long chat's turn", async () => {
  const { attach, turn } = await setup();
  await turn("100 20000 a");
  const slow = await attach();
  slow.backlog = true;
  // Sent once per message, the 2 MiB transcript would pass the 16 MiB a page may leave unread.
  await turn("20 20000 b");
  expect(slow.cutOff).toBe(false);
  expect(slow.snapshots).toBe(2);
}, 30_000);

it("saves the last 200 messages of the history and shows them when the chat is opened again", async () => {
  const { chat, first, turn, held, start, attach } = await setup();
  await turn("300 4 a");
  await turn("300 4 b");
  await turn("300 4 c");
  const live = await held();
  expect(first.snapshots).toBe(2);
  await chat.dispose();
  const again = await start();
  const shown = (await attach(again)).rows;
  expect(shown.length).toBe(200);
  expect(shown).toEqual(live.slice(-200));
}, 30_000);

it("keeps a full 200-message saved transcript even when large messages cut live history below 200", async () => {
  const { chat, first, turn, held, start, attach } = await setup();
  // At 10,000 characters per reply, ~209 fit under 2 MiB and ~157 fit under the 1.5 MiB low-water mark.
  await turn("110 10000 a");
  await turn("110 10000 b");
  const live = await held();
  expect(first.snapshots).toBe(2);
  expect(live.length).toBeLessThan(200);
  await chat.dispose();
  const again = await start();
  const shown = (await attach(again)).rows;
  expect(shown.length).toBe(200);
  expect(shown.slice(-live.length)).toEqual(live);
}, 30_000);

it("does not resurrect a tool row cut by a trim when its result or background diff finishes later", async () => {
  const { first, turn, held } = await setup();
  await turn("30 16000 a");
  let resolveAfterEdit!: (text: string) => void;
  let calls = 0;
  editReads.next = () => {
    calls++;
    // First read is `takeBefore` ("before\n"); second read is `after` when `outer-edit` completes,
    // held as a Promise until after subagent tool calls have trimmed `outer-edit` out of live history.
    if (calls === 1) return "before\n";
    return new Promise<string>((resolve) => { resolveAfterEdit = resolve; });
  };

  await turn("tool-across-trim");
  resolveAfterEdit("after\n");
  await new Promise((resolve) => setTimeout(resolve, 30));

  const now = await held();
  expect(first.snapshots).toBeGreaterThanOrEqual(2);
  expect(now.some((row) => row.text.includes("OUTER-AGENT-RESULT"))).toBe(false);
  expect(now.some((row) => row.text.includes("-before") || row.text.includes("+after"))).toBe(false);
  expect(first.rows).toEqual(now);
}, 30_000);

it("still drops the oldest images past the image budget without dropping their messages", async () => {
  const { first, turn, held } = await setup();
  // 3 MiB of image is 4 Mi characters of base64: two fit in the 8 Mi budget, the third pushes the first out.
  const image = { name: "shot.png", mediaType: "image/png", base64: Buffer.alloc(3 * 1024 * 1024, 7).toString("base64") };
  for (const letter of ["a", "b", "c"]) await turn(`1 4 ${letter}`, [image] as never[]);
  const now = await held();
  expect(now.length).toBe(6);
  expect(now.map((row) => Boolean(row.images))).toEqual([false, false, true, false, true, false]);
  expect(first.rows.length).toBe(6);
}, 60_000);
