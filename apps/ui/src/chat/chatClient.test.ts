import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatEvent, ProjectChatMessage, ProjectChatStreamEvent, TaskPlanStepLog } from "../../../../shared/contracts/project-chat";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeReviewStatus } from "./reviewStatus";
import { fakePage } from "../transport/liveStream.fixture";
import {
  ChatLineReader, ChatSession, ChatSessionError, MAIN_SESSION, closeChatSession, fetchEarlierSession, fetchPlanStep, compareFinishedTasks, createChatSession, isTaskMerged, keepUnchangedRows, listChatSessions,
  openChatPullRequest, resolveChatPullRequestConflicts, setChatSessionDone,
  shipChatPullRequest, startDraftSession, taskFinishedAt, taskProgress, taskReviewState, taskStatus, taskStatusText, taskStatusTone, planStepTone, type ChatSessionSummary, updateDraftSession,
} from "./chatClient";

describe("finished-task ordering", () => {
  const task = (title: string, times: { completedAt?: string | null; lastTurnAt?: string | null; updatedAt?: string | null; createdAt?: string | null }) =>
    ({ title, createdAt: null, updatedAt: null, ...times });
  const order = (rows: Array<ReturnType<typeof task>>) => [...rows].sort(compareFinishedTasks).map((row) => row.title);

  it("puts the most recently finished task first, whatever its last turn says", () => {
    // Merged yesterday but talked to today, against merged today with an older last turn.
    const yesterday = task("Merged yesterday", { completedAt: "2026-12-10T09:00:00.000Z", lastTurnAt: "2026-12-11T15:00:00.000Z", updatedAt: "2026-12-11T16:00:00.000Z" });
    const today = task("Merged today", { completedAt: "2026-12-11T08:00:00.000Z", lastTurnAt: "2026-12-09T12:00:00.000Z", updatedAt: "2026-12-09T12:00:00.000Z" });
    expect(order([yesterday, today])).toEqual(["Merged today", "Merged yesterday"]);
    expect(order([today, yesterday])).toEqual(["Merged today", "Merged yesterday"]);
  });

  it("falls back to the last turn, then the last change, then creation for a task finished before the time was recorded", () => {
    expect(taskFinishedAt(task("a", { completedAt: null, lastTurnAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z" })))
      .toBe(Date.parse("2026-12-03T00:00:00.000Z"));
    expect(taskFinishedAt(task("b", { updatedAt: "2026-12-02T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z" })))
      .toBe(Date.parse("2026-12-02T00:00:00.000Z"));
    expect(taskFinishedAt(task("c", { createdAt: "2026-12-01T00:00:00.000Z" }))).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
    expect(taskFinishedAt(task("d", {}))).toBe(0);
    expect(order([
      task("Legacy, created only", { createdAt: "2026-12-01T00:00:00.000Z" }),
      task("Recorded", { completedAt: "2026-12-04T00:00:00.000Z", lastTurnAt: "2026-12-01T00:00:00.000Z" }),
      task("Legacy, last turn", { lastTurnAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z" }),
      task("Legacy, updated only", { updatedAt: "2026-12-02T00:00:00.000Z", createdAt: "2026-11-01T00:00:00.000Z" }),
      task("Nothing known", {}),
    ])).toEqual(["Legacy, last turn", "Recorded", "Legacy, updated only", "Legacy, created only", "Nothing known"]);
  });

  it("uses the title only to break an exact tie", () => {
    const at = { completedAt: "2026-12-04T00:00:00.000Z" };
    expect(order([task("beta", at), task("Alpha", at), task("Zulu", { completedAt: "2026-12-05T00:00:00.000Z" })]))
      .toEqual(["Zulu", "Alpha", "beta"]);
  });
});

const snapshot: Extract<ProjectChatEvent, { type: "snapshot" }> = {
  type: "snapshot",
  messages: [{ id: "question", role: "user", text: "What does this project do?" }],
  model: "claude-opus",
  models: [{ id: "claude-opus", label: "Anthropic · Opus" }, { id: "nous:hermes", label: "Nous · Hermes" }],
  turnId: null,
  interrupting: false,
  permission: null,
};
const permission: Extract<ProjectChatEvent, { type: "permission" }> = {
  type: "permission",
  permission: {
    id: "approval-7",
    title: "Create notes.txt?",
    details: [{ label: "Files", text: "Add notes.txt" }, { label: "Command", text: "echo", omitted: 3 }],
    options: [
      { id: "allow_once", label: "Allow once", kind: "allow_once" },
      { id: "reject_once", label: "Deny", kind: "reject_once" },
    ],
  },
};

function stream() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; }, cancel });
  const encode = (line: string) => new TextEncoder().encode(line);
  return {
    body, cancel,
    bytes(data: Uint8Array) { writer.enqueue(data); },
    event(event: ProjectChatStreamEvent) { writer.enqueue(encode(JSON.stringify(event) + "\n")); },
    end() { writer.close(); },
  };
}

const sessions: ChatSession[] = [];
function open(project: string, isSelected = () => true) {
  const session = new ChatSession(project, isSelected);
  sessions.push(session);
  session.connect();
  return session;
}

afterEach(() => {
  sessions.splice(0).forEach((session) => session.close());
  vi.unstubAllGlobals();
});

describe("project chat browser session", () => {
  it("publishes one ordered update for a read with a snapshot and multiple message events", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    const listener = vi.fn(() => session.getState());
    session.subscribe(listener);

    const answer = { id: "answer", role: "assistant" } as const;
    const events: ProjectChatEvent[] = [
      { ...snapshot, turnId: "turn-1" },
      { type: "message", mode: "append", message: { ...answer, text: "First" } },
      { type: "message", mode: "append", message: { ...answer, text: " second" } },
      { type: "message", mode: "replace", message: { ...answer, text: "Revised" } },
      { type: "message", mode: "append", message: { ...answer, text: " third" } },
      { type: "message", mode: "append", message: { ...answer, text: " fourth" } },
    ];
    wire.bytes(new TextEncoder().encode(events.map((event) => JSON.stringify(event) + "\n").join("")));

    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    expect(listener.mock.results[0]?.value.messages).toEqual([
      snapshot.messages[0], { ...answer, text: "Revised third fourth" },
    ]);
    const question = session.getState().messages[0];
    wire.event({ type: "message", mode: "append", message: { ...answer, text: " fifth" } });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    expect(session.getState().messages[1]?.text).toBe("Revised third fourth fifth");
    expect(session.getState().messages[0]).toBe(question);
  });

  it("accepts live title events on the stream", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.event(snapshot);
    wire.event({ type: "title", title: "Fix login redirect loop" });
    await vi.waitFor(() => expect(session.getState().title).toBe("Fix login redirect loop"));
  });

  it("reads split UTF-8 lines and replaces the streamed final answer by ID", async () => {
    const wire = stream();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(wire.body));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", { pathname: "/chat/", origin: "https://cockpit.example" });
    const session = open("project-a");
    wire.event(snapshot);
    const first = new TextEncoder().encode(JSON.stringify({
      type: "message", mode: "append", message: { id: "answer", role: "assistant", text: "🙂" },
    }) + "\n");
    const split = first.indexOf(0xf0) + 1;
    wire.bytes(first.slice(0, split));
    wire.bytes(first.slice(split));
    wire.event({ type: "message", mode: "append", message: { id: "answer", role: "assistant", text: " partial" } });
    await vi.waitFor(() => expect(session.getState().messages[1]?.text).toBe("🙂 partial"));
    wire.event({ type: "message", mode: "replace", message: { id: "answer", role: "assistant", text: "🙂 final" } });
    await vi.waitFor(() => expect(session.getState().messages).toEqual([
      snapshot.messages[0], { id: "answer", role: "assistant", text: "🙂 final" },
    ]));
    expect(fetch).toHaveBeenCalledWith("/chat/project-chat/stream?project=project-a&context=1&images=ref",
      expect.objectContaining({ credentials: "same-origin", headers: { Accept: "application/x-ndjson" } }));
  });

  it("accepts image attachments on a message, keeps them across appends, and rejects malformed ones", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    const images = [{ name: "shot.png", mediaType: "image/png", base64: "iVBORw0KGgo=" }];
    const pasted = { id: "pasted", role: "user" } as const;
    // The first append carries the images; the next one in the same read and one in a later read do not.
    wire.bytes(new TextEncoder().encode([
      snapshot,
      { type: "message", mode: "append", message: { ...pasted, text: "", images } },
      { type: "message", mode: "append", message: { ...pasted, text: "See this" } },
    ].map((event) => JSON.stringify(event) + "\n").join("")));
    await vi.waitFor(() => expect(session.getState().messages[1]).toEqual({ ...pasted, text: "See this", images }));
    wire.event({ type: "message", mode: "append", message: { ...pasted, text: " please" } });
    await vi.waitFor(() => expect(session.getState().messages[1]).toEqual({ ...pasted, text: "See this please", images }));

    for (const malformed of [
      [{ ...images[0], mediaType: "application/pdf" }],
      [{ name: "shot.png", mediaType: "image/png" }],
      "shot.png",
    ]) {
      const bad = stream();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(bad.body)));
      const rejecting = open("project-a");
      bad.bytes(new TextEncoder().encode(JSON.stringify(snapshot) + "\n" + JSON.stringify({
        type: "message", mode: "replace", message: { ...pasted, text: "", images: malformed },
      }) + "\n"));
      await vi.waitFor(() => expect(rejecting.getState().connection).toBe("disconnected"));
      expect(rejecting.getState().messages).toEqual(snapshot.messages);
    }
  });

  it("accepts an image sent by reference beside one sent whole, and rejects a reference with a part missing", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    const whole = { name: "old.png", mediaType: "image/png", base64: "iVBORw0KGgo=" };
    const reference = { name: "shot.png", mediaType: "image/png", bytes: 8, id: "a".repeat(64), url: `/project-chat/image?project=project-a&id=${"a".repeat(64)}` };
    const sent: ProjectChatMessage = { id: "sent", role: "user", text: "", images: [reference, whole] };
    wire.event({ ...snapshot, messages: [sent] });
    await vi.waitFor(() => expect(session.getState().messages).toEqual([sent]));

    for (const { url: _url, ...noAddress } of [reference]) {
      for (const malformed of [noAddress, { ...reference, bytes: "8" }, { ...reference, id: undefined }]) {
        const bad = stream();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(bad.body)));
        const rejecting = open("project-a");
        bad.bytes(new TextEncoder().encode(JSON.stringify({ ...snapshot, messages: [{ ...sent, images: [malformed] }] }) + "\n"));
        await vi.waitFor(() => expect(rejecting.getState().connection).toBe("disconnected"));
      }
    }
  });

  it("asks for an earlier session's images by reference", async () => {
    const reference = { name: "shot.png", mediaType: "image/png", bytes: 8, id: "b".repeat(64), url: `/project-chat/image?project=project-a&earlier=e1&id=${"b".repeat(64)}` };
    const messages = [{ id: "sent", role: "user", text: "look", images: [reference] }];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(JSON.stringify({ ok: true, messages })));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchEarlierSession("project-a", MAIN_SESSION, "e1")).toEqual(messages);
    expect(await fetchEarlierSession("project-a", "tab-2", "e1")).toEqual(messages);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "/project-chat/earlier?project=project-a&id=e1&images=ref",
      "/project-chat/earlier?project=project-a&session=tab-2&id=e1&images=ref",
    ]);
  });

  it("preserves valid events before a malformed line in the same read", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.bytes(new TextEncoder().encode(JSON.stringify(snapshot) + "\n{malformed}\n"));
    await vi.waitFor(() => expect(session.getState().connection).toBe("disconnected"));
    expect(session.getState().messages).toEqual(snapshot.messages);
  });

  it("suppresses stale events and actions immediately on selection change and aborts on teardown", async () => {
    const a = stream();
    const b = stream();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(a.body)).mockResolvedValueOnce(new Response(b.body));
    vi.stubGlobal("fetch", fetch);
    let selected = "a";
    const old = open("a", () => selected === "a");
    a.event({ ...snapshot, turnId: "a-turn" });
    await vi.waitFor(() => expect(old.getState().turnId).toBe("a-turn"));

    selected = "b";
    a.event({ type: "message", mode: "append", message: { id: "late", role: "assistant", text: "a-only" } });
    expect(await old.act({ route: "cancel", body: { turnId: "a-turn" } })).toBe(false);
    const current = open("b", () => selected === "b");
    b.event({ ...snapshot, messages: [], turnId: "b-turn" });
    await vi.waitFor(() => expect(current.getState().turnId).toBe("b-turn"));
    expect(current.getState().messages).toEqual([]);
    expect(old.getState().messages).toEqual(snapshot.messages);
    old.close();
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(a.cancel).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url]) => String(url).split("?")[1])).toEqual(["project=a&context=1&images=ref", "project=b&context=1&images=ref"]);
  });

  it("posts the exact turn ID and accepts a follow-up as soon as interruption is confirmed", async () => {
    const wire = stream();
    let cancelReply!: (response: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(wire.body))
      .mockImplementationOnce(() => new Promise((resolve) => { cancelReply = resolve; }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const session = open("project-a");
    wire.event({ ...snapshot, turnId: "turn-1" });
    wire.event({ type: "message", mode: "append", message: { id: "partial", role: "assistant", text: "Here’s a start" } });
    await vi.waitFor(() => expect(session.getState().messages).toHaveLength(2));

    expect(await session.act({ route: "cancel", body: { turnId: "wrong-turn" } })).toBe(false);
    const cancel = session.act({ route: "cancel", body: { turnId: "turn-1" } });
    expect(session.getState().interrupting).toBe(true);
    const send = () => session.act({ route: "send", body: { text: "Continue", attachments: [] } });
    expect(await send()).toBe(false);
    wire.event({ type: "turn", state: "interrupted", turnId: "other-turn" });
    wire.event({ type: "turn", state: "interrupting", turnId: "turn-1" });
    expect(await send()).toBe(false);

    wire.event({ type: "turn", state: "interrupted", turnId: "turn-1" });
    await vi.waitFor(() => expect(session.getState().turnId).toBeNull());
    expect(session.getState().messages[1]?.text).toBe("Here’s a start");
    expect(session.getState().turnNotice).toBe("Stopped.");
    expect(await send()).toBe(true);
    wire.event({ type: "turn", state: "running", turnId: "turn-2" });
    await vi.waitFor(() => expect(session.getState().turnId).toBe("turn-2"));
    cancelReply(Response.json({ error: "stale" }, { status: 409 }));
    await cancel;
    expect(session.getState()).toMatchObject({ turnId: "turn-2", interrupting: false, error: null });
    const posts = fetch.mock.calls.slice(1).map(([url, init]) => [String(url).split("/").pop(), JSON.parse(String(init?.body))]);
    expect(posts).toEqual([
      ["cancel", { project: "project-a", turnId: "turn-1" }],
      ["send", { project: "project-a", text: "Continue", attachments: [] }],
    ]);
  });

  it("sends a message while a turn runs and keeps tool rows in the transcript", async () => {
    const wire = stream();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(wire.body))
      .mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const session = open("project-a");
    wire.event({ ...snapshot, turnId: "turn-1" });
    wire.event({ type: "message", mode: "replace", message: { id: "t", role: "tool", text: "$ ls", title: "terminal: ls", status: "running" } });
    await vi.waitFor(() => expect(session.getState().messages.at(-1)).toMatchObject({ role: "tool", status: "running" }));
    expect(await session.act({ route: "model", body: { model: "nous:hermes" } })).toBe(false);
    expect(await session.act({ route: "send", body: { text: "also this", attachments: [] } })).toBe(true);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ project: "project-a", text: "also this", attachments: [] });
    expect(session.getState().turnId).toBe("turn-1");
    // A mid-turn send starts no new turn, so nothing on the stream releases it: the reply does.
    expect(session.getState().pending).toBeNull();
    expect(await session.act({ route: "send", body: { text: "and this", attachments: [] } })).toBe(true);
    wire.event({ type: "turn", state: "finished", turnId: "turn-1" });
    await vi.waitFor(() => expect(session.getState().turnId).toBeNull());
    expect(session.getState().pending).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("says why the Bridge refused a message, and falls back to its own words when nothing said why", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(wire.body))
      .mockResolvedValueOnce(Response.json({ error: "This task is closing." }, { status: 409 }))
      .mockResolvedValueOnce(new Response("", { status: 502 })));
    const session = open("project-a");
    wire.event({ ...snapshot, turnId: null });
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    const send = () => session.act({ route: "send", body: { text: "Continue", attachments: [] } });
    expect(await send()).toBe(false);
    expect(session.getState()).toMatchObject({ pending: null, error: "This task is closing." });
    expect(await send()).toBe(false);
    expect(session.getState()).toMatchObject({ pending: null, error: "Couldn’t send the message. Try again." });
  });

  it("keeps what a CLI said on screen when the turn ends", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.event({ ...snapshot, turnId: "turn-1" });
    // A CLI refuses a message sent mid-turn; the turn it was sent into then finishes normally.
    wire.event({ type: "error", message: "Could not send mid-turn message." });
    wire.event({ type: "turn", state: "finished", turnId: "turn-1" });
    await vi.waitFor(() => expect(session.getState()).toMatchObject({
      turnId: null, error: "The CLI did not take the message you sent mid-turn. Send it again when this turn ends.",
    }));
    // A turn the CLI refused outright: its own sentence is not replaced by the generic failure line.
    wire.event({ type: "turn", state: "running", turnId: "turn-2" });
    wire.event({ type: "error", message: "Could not complete the turn: Insufficient balance or no resource package" });
    wire.event({ type: "turn", state: "failed", turnId: "turn-2" });
    await vi.waitFor(() => expect(session.getState()).toMatchObject({
      turnId: null, error: "Could not complete the turn: Insufficient balance or no resource package",
    }));
    // The next turn clears it, and a failure with nothing said still gets the generic line.
    wire.event({ type: "turn", state: "running", turnId: "turn-3" });
    await vi.waitFor(() => expect(session.getState()).toMatchObject({ turnId: "turn-3", error: null }));
    wire.event({ type: "error", message: "Could not complete the turn." });
    wire.event({ type: "turn", state: "failed", turnId: "turn-3" });
    await vi.waitFor(() => expect(session.getState()).toMatchObject({
      turnId: null, error: "The turn failed. You can send another message.",
    }));
  });

  it("shows the Bridge's own error sentence instead of a generic reconnect line", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.event(snapshot);
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    // A CLI that died outside a turn: how it ended and what it wrote is what the banner says.
    const exited = "Claude exited with code 1: No conversation found with session ID: 1234";
    wire.event({ type: "error", message: exited });
    await vi.waitFor(() => expect(session.getState().error).toBe(exited));

    // A failed turn keeps the reason it was given: a process exit, a sign-in refusal, a quota message.
    for (const reason of [
      "Could not complete the turn: Claude exited with code 1: Invalid API key · Please run /login",
      "Could not complete the turn: Codex could not be started: spawn codex ENOENT",
      "Could not complete the turn: You have hit your usage limit.",
    ]) {
      wire.event({ type: "turn", state: "running", turnId: reason });
      await vi.waitFor(() => expect(session.getState()).toMatchObject({ turnId: reason, error: null }));
      wire.event({ type: "error", message: "Claude exited with code 1." });
      wire.event({ type: "error", message: reason });
      wire.event({ type: "turn", state: "failed", turnId: reason });
      await vi.waitFor(() => expect(session.getState()).toMatchObject({ turnId: null, error: reason }));
      expect(session.getState().error).not.toContain("Chat encountered an error");
    }
  });

  it("asks the Bridge to recover on Reconnect, and says why a chat could not be opened", async () => {
    const first = stream();
    const second = stream();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(first.body))
      .mockResolvedValueOnce(new Response(second.body))
      .mockResolvedValueOnce(Response.json(
        { error: "Project chat is unavailable: Codex could not be started: spawn codex ENOENT" }, { status: 503 },
      ));
    vi.stubGlobal("fetch", fetch);
    const session = open("project-a");
    first.event(snapshot);
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    // Opening a chat is a plain read; only the Reconnect button asks for the CLI to be started again.
    expect(String(fetch.mock.calls[0]?.[0])).not.toContain("recover");
    first.event({ type: "error", message: "Could not complete the turn: Claude exited with code 1." });
    await vi.waitFor(() => expect(session.getState().error).toContain("exited with code 1"));

    session.reconnect();
    expect(String(fetch.mock.calls[1]?.[0])).toContain("recover=1");
    second.event(snapshot);
    await vi.waitFor(() => expect(session.getState()).toMatchObject({ connection: "connected", error: null }));

    // A stream the Bridge refuses to open carries its reason to the banner.
    session.reconnect();
    await vi.waitFor(() => expect(session.getState()).toMatchObject({
      connection: "disconnected",
      error: "Project chat is unavailable: Codex could not be started: spawn codex ENOENT",
    }));
  });

  it("keeps the exact approval options during interruption and unlocks retry on failure", async () => {
    const wire = stream();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(wire.body))
      .mockResolvedValueOnce(Response.json({ error: "raw backend trace" }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const session = open("project-a");
    wire.event({ ...snapshot, turnId: "turn-1" });
    wire.event(permission);
    await vi.waitFor(() => expect(session.getState().permission).toEqual(permission.permission));
    const stop = () => session.act({ route: "cancel", body: { turnId: "turn-1" } });
    const failed = stop();
    expect(session.getState()).toMatchObject({ interrupting: true, permission: permission.permission });
    await failed;
    expect(session.getState()).toMatchObject({
      turnId: "turn-1", interrupting: false, permission: permission.permission, error: "Couldn’t stop this turn. Try again.",
    });

    await stop();
    expect(session.getState().interrupting).toBe(true);
    expect(await session.act({ route: "permission", body: { id: "approval-7", optionId: "allow_all" } })).toBe(false);
    await session.act({ route: "permission", body: { id: "approval-7", optionId: "reject_once" } });
    expect(JSON.parse(String(fetch.mock.calls[3]?.[1]?.body))).toEqual({
      project: "project-a", id: "approval-7", optionId: "reject_once",
    });
    wire.event({ type: "permission", permission: null });
    wire.event({ type: "error", message: "private backend trace" });
    await vi.waitFor(() => expect(session.getState()).toMatchObject({
      turnId: "turn-1", interrupting: false, permission: null, error: "Couldn’t confirm the stop. Try again.",
    }));
    await stop();
    wire.event({ type: "turn", state: "interrupted", turnId: "turn-1" });
    await vi.waitFor(() => expect(session.getState().turnId).toBeNull());
  });

  it("changes effort without a model change and keeps the acknowledged value on failure", async () => {
    const wire = stream();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(wire.body))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    const session = open("project-a");
    wire.event({ ...snapshot, effort: "medium" });
    await vi.waitFor(() => expect(session.getState().effort).toBe("medium"));
    expect(await session.act({ route: "model", body: { model: snapshot.model, effort: "high" } })).toBe(true);
    expect(session.getState().effort).toBe("medium");
    wire.event({ type: "model", model: snapshot.model, effort: "high" });
    await vi.waitFor(() => expect(session.getState().effort).toBe("high"));
    expect(await session.act({ route: "model", body: { model: snapshot.model, effort: "low" } })).toBe(false);
    expect(session.getState().effort).toBe("high");
    expect(session.getState().error).toBeTruthy();
  });

  it("honors the server's model and snapshot and replays the conversation after reconnect", async () => {
    const wire = stream();
    const replay = stream();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(wire.body))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(new Response(replay.body));
    vi.stubGlobal("fetch", fetch);
    const session = open("project-a");
    wire.event(snapshot);
    await vi.waitFor(() => expect(session.getState().model).toBe(snapshot.model));
    expect(fetch).toHaveBeenCalledOnce();
    await session.act({ route: "model", body: { model: "nous:hermes" } });
    expect(session.getState().model).toBe(snapshot.model);
    wire.event({ type: "model", model: "nous:hermes" });
    await vi.waitFor(() => expect(session.getState().model).toBe("nous:hermes"));
    await session.act({ route: "new" });
    expect(session.getState().messages).toEqual(snapshot.messages);
    wire.event({ ...snapshot, messages: [] });
    await vi.waitFor(() => expect(session.getState().messages).toEqual([]));
    // A stream that ends is reopened without anyone asking, and the Bridge sends the conversation again.
    wire.end();
    await vi.waitFor(() => expect(session.getState().connection).toBe("reconnecting"));
    replay.event({ ...snapshot, model: "nous:hermes", messages: [{ id: "r", role: "assistant", text: "Replay" }] });
    await vi.waitFor(() => expect(session.getState().messages[0]?.text).toBe("Replay"), { timeout: 3000 });
    expect(session.getState().connection).toBe("connected");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("preserves model attribution on streamed messages and model-switch notices", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.event({ ...snapshot, turnId: "t1", messages: [] });
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    wire.event({ type: "message", mode: "append", message: { id: "a1", role: "assistant", model: "claude:opus", text: "Hel" } });
    wire.event({ type: "message", mode: "append", message: { id: "a1", role: "assistant", text: "lo" } });
    wire.event({
      type: "message",
      mode: "replace",
      message: { id: "sw1", role: "notice", status: "model", model: "codex:gpt", text: "Switched to Codex · GPT" },
    });
    await vi.waitFor(() => expect(session.getState().messages).toHaveLength(2));
    expect(session.getState().messages).toEqual([
      { id: "a1", role: "assistant", model: "claude:opus", text: "Hello" },
      { id: "sw1", role: "notice", status: "model", model: "codex:gpt", text: "Switched to Codex · GPT" },
    ]);
  });
});

describe("splitting the stream into lines", () => {
  /** The reader as it was: everything received so far joined and split again on every chunk. */
  function rescan() {
    const decoder = new TextDecoder();
    let tail = "";
    return (chunk: Uint8Array | undefined, done: boolean) => {
      tail += decoder.decode(chunk, { stream: !done });
      const lines = tail.split("\n");
      tail = done ? "" : lines.pop()!;
      return lines;
    };
  }
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("gives each line when its end arrives, however the chunks fall", () => {
    const reader = new ChatLineReader();
    expect(reader.read(bytes('{"a":'), false)).toEqual([]);
    expect(reader.read(bytes("1"), false)).toEqual([]);
    expect(reader.read(bytes('}\n{"b":2}\n\n{"c"'), false)).toEqual(['{"a":1}', '{"b":2}', ""]);
    expect(reader.read(bytes(":3}"), false)).toEqual([]);
    // The end of the stream ends the last line, as it always did.
    expect(reader.read(undefined, true)).toEqual(['{"c":3}']);
  });

  it("reports the Bridge's keep-alive, an empty line, in the chunk that carries it", () => {
    const reader = new ChatLineReader();
    expect(reader.read(bytes("\n"), false)).toEqual([""]);
    expect(reader.read(bytes('{"a":1}'), false)).toEqual([]);
    // A line end that only finishes an event is not a keep-alive.
    expect(reader.read(bytes("\n"), false)).toEqual(['{"a":1}']);
    expect(reader.read(bytes("\n\n"), false)).toEqual(["", ""]);
  });

  it("joins a character split across two chunks", () => {
    const reader = new ChatLineReader();
    const line = bytes("say 🙂 done\n");
    const split = line.indexOf(0xf0) + 2;
    expect(reader.read(line.slice(0, split), false)).toEqual([]);
    expect(reader.read(line.slice(split), false)).toEqual(["say 🙂 done"]);
  });

  it("returns exactly the lines the old reader did, chunk for chunk, for any chunking", () => {
    let seed = 7;
    const random = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below; };
    const parts = ['{"type":"message","text":"héllo 🙂 wörld"}', "", "x".repeat(5000), "\r", '{"n":1}', "日本語のテキスト", " "];
    for (let round = 0; round < 60; round++) {
      let text = "";
      for (let i = random(12); i >= 0; i--) text += parts[random(parts.length)] + (random(5) ? "\n" : "");
      const all = bytes(text);
      const next = new ChatLineReader();
      const old = rescan();
      for (let at = 0; at < all.length;) {
        const size = 1 + random(round % 2 ? 9 : 3000);
        const chunk = all.slice(at, at + size);
        at += size;
        expect(next.read(chunk, false)).toEqual(old(chunk, false));
      }
      expect(next.read(undefined, true)).toEqual(old(undefined, true));
    }
  });

  it("does not slow down with the length of the line it is still receiving", () => {
    // One 6 MB line in 16 KB chunks, the shape of a long conversation's snapshot on a phone link. Searching
    // only the new chunk takes a few milliseconds; rescanning what has arrived took hundreds.
    const line = bytes(JSON.stringify({ type: "snapshot", pad: "A".repeat(6_000_000) }) + "\n");
    const reader = new ChatLineReader();
    const started = performance.now();
    let lines: string[] = [];
    for (let at = 0; at < line.length; at += 16384) lines = lines.concat(reader.read(line.subarray(at, at + 16384), false));
    const spent = performance.now() - started;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveLength(line.length - 1);
    expect(spent).toBeLessThan(150);
  });
});

describe("keeping the chat connected", () => {
  const offline = () => Promise.reject(new TypeError("Failed to fetch"));
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** Lets a stream's reads and a fetch's promise chain run; only timers and the clock are faked. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    await tick(0);
  };
  const keepAlive = new TextEncoder().encode("\n");

  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
  afterEach(() => {
    sessions.splice(0).forEach((session) => session.close());
    vi.useRealTimers();
  });

  /** A chat that is connected and showing `snapshot`, on a page the test can hide and show. */
  async function connected(...later: Array<() => Promise<Response>>) {
    const wire = stream();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(wire.body));
    for (const answer of later) fetch.mockImplementationOnce(answer);
    fetch.mockImplementation(offline);
    vi.stubGlobal("fetch", fetch);
    const page = fakePage();
    const session = new ChatSession("project-a", () => true, MAIN_SESSION, page.env);
    sessions.push(session);
    session.connect();
    wire.event(snapshot);
    await settle();
    expect(session.getState().connection).toBe("connected");
    return { wire, fetch, page, session, state: () => session.getState() };
  }

  it("reconnects by itself with capped backoff after a drop, keeping the transcript and never asking to recover", async () => {
    const chat = await connected();
    chat.wire.end();
    await settle();
    // Quiet: no bar, and the conversation stays exactly as it was.
    expect(chat.state()).toMatchObject({ connection: "reconnecting", error: null, messages: snapshot.messages });
    expect(chat.fetch).toHaveBeenCalledTimes(1);

    // 0.5 s, 1 s, 2 s, 5 s, then every 10 s.
    let calls = 1;
    for (const wait of [500, 1_000, 2_000, 5_000, 10_000, 10_000]) {
      await tick(wait - 1);
      await settle();
      expect(chat.fetch).toHaveBeenCalledTimes(calls);
      await tick(1);
      await settle();
      expect(chat.fetch).toHaveBeenCalledTimes(++calls);
    }
    // The automatic reopen is the plain read. Restarting a failed CLI is the Reconnect button's alone.
    for (const [url] of chat.fetch.mock.calls) expect(String(url)).not.toContain("recover");
    expect(chat.state().messages).toEqual(snapshot.messages);
  });

  it("shows the disconnected bar only after about 15 seconds without a stream, and clears it when one opens", async () => {
    const replay = stream();
    const chat = await connected(offline, offline, offline, offline, offline, async () => new Response(replay.body));
    chat.wire.end();
    await settle();
    await tick(14_900);
    await settle();
    expect(chat.state()).toMatchObject({ connection: "reconnecting", error: null });
    await tick(100);
    await settle();
    // `disconnected` with no reason is the bar: "Chat disconnected. Reconnect to check the conversation."
    expect(chat.state()).toMatchObject({ connection: "disconnected", error: null, messages: snapshot.messages });

    // It keeps trying behind the bar: the next attempts are at 18.5 s and 28.5 s after the drop.
    await tick(14_000);
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(7);
    replay.event({ ...snapshot, messages: [...snapshot.messages, { id: "late", role: "assistant", text: "Caught up" }] });
    await settle();
    expect(chat.state()).toMatchObject({ connection: "connected", error: null });
    expect(chat.state().messages.at(-1)?.text).toBe("Caught up");
  });

  it("does not loop on a stream the Bridge refused with a reason, but keeps trying through a gateway error", async () => {
    const reason = "Project chat is unavailable: Codex could not be started: spawn codex ENOENT";
    const chat = await connected(
      // A proxy in front of a Bridge that is restarting: not the Bridge speaking, so the network.
      async () => new Response("Bad Gateway", { status: 502 }),
      async () => Response.json({ error: reason }, { status: 503 }),
    );
    chat.wire.end();
    await settle();
    await tick(500);
    await settle();
    expect(chat.state()).toMatchObject({ connection: "reconnecting", error: null });
    await tick(1_000);
    await settle();
    // The Bridge said why: the bar shows its sentence at once, with no quiet period.
    expect(chat.state()).toMatchObject({ connection: "disconnected", error: reason });
    expect(chat.fetch).toHaveBeenCalledTimes(3);
    await tick(10 * 60_000);
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(3);
    expect(chat.state()).toMatchObject({ connection: "disconnected", error: reason, messages: snapshot.messages });
  });

  it.each(["show", "pageshow", "online"] as const)("reconnects at once on %s and starts the backoff over", async (comeBack) => {
    const replay = stream();
    const chat = await connected(offline, offline, offline, offline, async () => new Response(replay.body));
    chat.wire.end();
    await settle();
    await tick(3_500);
    await settle();
    // Four failed reopens so far; the next would be five seconds away.
    expect(chat.fetch).toHaveBeenCalledTimes(4);
    chat.page[comeBack]();
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(5);
    expect(chat.state().connection).toBe("reconnecting");
    // That one failed too: the wait is back to half a second.
    await tick(500);
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(6);
    replay.event(snapshot);
    await settle();
    expect(chat.state().connection).toBe("connected");
  });

  it("makes no attempt while the page is hidden, then catches up on return with no button pressed", async () => {
    const replay = stream();
    const chat = await connected(async () => new Response(replay.body));
    chat.page.hide();
    chat.wire.end();
    await settle();
    await tick(10 * 60_000);
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(1);
    // Nobody saw it, so the quiet period has not been spent: no bar is waiting for the person.
    expect(chat.state().connection).toBe("reconnecting");

    chat.page.show();
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(2);
    expect(chat.state().connection).toBe("reconnecting");
    // The turn ran on while the page was away; the Bridge sends the whole conversation.
    replay.event({ ...snapshot, messages: [...snapshot.messages, { id: "answer", role: "assistant", text: "Done while you were away" }] });
    await settle();
    expect(chat.state()).toMatchObject({ connection: "connected", error: null, turnNotice: null });
    expect(chat.state().messages.map((row) => row.text)).toEqual(["What does this project do?", "Done while you were away"]);
  });

  it("replaces a stream that looks open but went silent, when the page is seen again", async () => {
    const replay = stream();
    const chat = await connected(async () => new Response(replay.body));
    chat.wire.bytes(keepAlive);
    await settle();
    // A keep-alive is not an event: nothing changes on screen.
    expect(chat.state()).toMatchObject({ connection: "connected", messages: snapshot.messages });
    chat.page.hide();
    await tick(2 * 60_000);
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(1);

    chat.page.show();
    await settle();
    // The frozen stream never ended or failed; it is dropped and a new one opened.
    expect(chat.fetch).toHaveBeenCalledTimes(2);
    expect(chat.wire.cancel).toHaveBeenCalled();
    expect(chat.state()).toMatchObject({ connection: "reconnecting", messages: snapshot.messages });
    replay.event({ ...snapshot, turnId: "turn-9" });
    await settle();
    expect(chat.state()).toMatchObject({ connection: "connected", turnId: "turn-9" });
  });

  it("replaces a visible stream once the Bridge's keep-alives stop, and leaves a healthy one alone", async () => {
    const replay = stream();
    const chat = await connected(async () => new Response(replay.body));
    for (let i = 0; i < 6; i++) {
      chat.wire.bytes(keepAlive);
      await settle();
      await tick(5_000);
    }
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(1);
    expect(chat.state().connection).toBe("connected");
    // The wifi-to-mobile handover: the connection is gone and nothing says so.
    await tick(12_000);
    await settle();
    expect(chat.fetch).toHaveBeenCalledTimes(2);
    replay.event(snapshot);
    await settle();
    expect(chat.state().connection).toBe("connected");
  });

  it("keeps what the CLI said about a failed turn across a quiet reconnect", async () => {
    const replay = stream();
    const chat = await connected(async () => new Response(replay.body));
    const reason = "Could not complete the turn: You have hit your usage limit.";
    chat.wire.event({ type: "turn", state: "running", turnId: "turn-1" });
    chat.wire.event({ type: "error", message: reason });
    chat.wire.event({ type: "turn", state: "failed", turnId: "turn-1" });
    await settle();
    expect(chat.state().error).toBe(reason);
    chat.wire.end();
    await settle();
    await tick(500);
    replay.event(snapshot);
    await settle();
    expect(chat.state()).toMatchObject({ connection: "connected", error: reason });
  });

  it("lets a command in flight finish when the stream is replaced under it", async () => {
    const replay = stream();
    let answer!: (response: Response) => void;
    const chat = await connected(
      () => new Promise<Response>((resolve) => { answer = resolve; }),
      async () => new Response(replay.body),
    );
    const sent = chat.session.act({ route: "send", body: { text: "hello", attachments: [] } });
    await settle();
    chat.wire.end();
    await settle();
    await tick(500);
    replay.event(snapshot);
    await settle();
    answer(Response.json({ ok: true }));
    await expect(sent).resolves.toBe(true);
    expect(chat.state()).toMatchObject({ connection: "connected", error: null, pending: null });
  });
});

describe("closing a task", () => {
  it("carries what a close would lose from the refusal, and what was agreed to in the retry", async () => {
    const stamp = "a".repeat(64);
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: "Closing deletes commits.", commits: ["second", "first"], commitCount: 2, commitStamp: stamp }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const refused = await closeChatSession("project-a", "task-1").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ChatSessionError);
    expect(refused).toMatchObject({ message: "Closing deletes commits.", commits: { subjects: ["second", "first"], count: 2, stamp } });
    await closeChatSession("project-a", "task-1", { commits: stamp, ignored: [{ path: "dist", stamp: "b".repeat(64) }] });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      project: "project-a", session: "task-1", discardCommits: stamp, discardIgnored: [{ path: "dist", stamp: "b".repeat(64) }],
    });
  });
});

describe("a task's pull request", () => {
  const row = { id: "task-1", title: "Rail", model: "claude:opus", provider: "claude", branch: "task/rail", folder: "C:/tasks/rail", running: false, landed: false, createdAt: null, updatedAt: null };

  it("says where a task's work stands and what can be done about it", () => {
    expect(taskProgress({ commits: 0, pr: null })).toEqual({ label: "", sentence: "", action: null });
    expect(taskProgress({ commits: 1, pr: null })).toMatchObject({ label: "1 commit", action: "ship" });
    expect(taskProgress({ commits: 3, pr: null })).toMatchObject({ label: "3 commits", sentence: "3 commits ready to ship.", action: "ship" });
    const pr = { number: 12, url: "https://example.test/o/r/pull/12" };
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "open" } })).toMatchObject({ label: "PR #12 open", action: "merge" });
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "merged" } })).toMatchObject({ label: "PR #12 merged", sentence: "Pull request #12 was merged.", action: "view" });
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "merged" }, landed: true }).sentence).toBe("Pull request #12 was merged. This task's copy is deleted.");
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "merged" }, landed: true }).label).toBe("PR #12 merged");
    // One that was closed without merging counts as none: another can be shipped.
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "closed" } })).toMatchObject({ label: "3 commits", action: "ship" });
    // A conflicting open PR offers to resolve its conflicts instead of merging.
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "open", base: "main", conflicted: true } })).toEqual({
      label: "PR #12 · conflict", sentence: "Pull request #12 has merge conflicts with main.", action: "resolve",
    });
    expect(taskProgress({ commits: 3, pr: { ...pr, state: "open", conflicted: false } }).action).toBe("merge");
    // Lane and review state keep the Pull Request sentence aligned with review status.
    expect(taskProgress({ commits: 2, pr: null, lane: "fast" }).sentence).toBe("2 commits ready to ship (Fast lane).");
    expect(taskProgress({ commits: 2, pr: null, lane: "standard" }).sentence).toBe("2 commits waiting for review.");
    expect(taskProgress({
      commits: 2,
      pr: null,
      lane: "standard",
      latestReview: {
        id: "r1", commitSha: "abc1234", model: "codex:gpt-6.2-sol", status: "completed",
        verdict: "changes_requested", findingCount: 1, blockerCount: 1, warningCount: 0, stale: false, finishedAt: "2026-12-12T10:00:00Z",
      },
    }).sentence).toBe("2 commits — changes requested in review.");
    expect(taskProgress({
      commits: 2,
      pr: null,
      lane: "standard",
      latestReview: {
        id: "r1", commitSha: "abc1234", model: "codex:gpt-6.2-sol", status: "completed",
        verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, stale: false, finishedAt: "2026-12-12T10:00:00Z",
      },
    }).sentence).toBe("2 commits approved and ready to ship.");
  });

  it("gives a task one status: merging, needs approval, working, merged/done, open/conflicted PR, unshipped commits, replied, or idle", () => {
    const pr = { number: 12, url: "https://example.test/o/r/pull/12" };
    const task = { id: "task-1", running: false, landed: false, pr: null, commits: 0 };
    expect(taskStatus(task)).toEqual({ kind: "idle", label: "Idle" });
    expect(taskStatus(task, { unread: true })).toEqual({ kind: "replied", label: "Replied" });
    expect(taskStatus({ ...task, commits: 2 })).toEqual({ kind: "waiting", label: "Not reviewed", review: "none" });
    expect(taskStatus({ ...task, commits: 2 }, { unread: false })).toEqual({ kind: "waiting", label: "Not reviewed", review: "none" });
    expect(taskStatus({ ...task, running: true, needsAttention: true })).toEqual({ kind: "waiting", label: "Needs approval" });
    expect(taskStatus({ ...task, running: true, pr: { ...pr, state: "open" } })).toEqual({ kind: "working", label: "Working" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "open" } })).toMatchObject({ kind: "pr", label: "PR #12 · check PR", review: "check" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "open", conflicted: true } })).toEqual({ kind: "pr", label: "PR #12 · conflict" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "merged" } }).kind).toBe("done");
    expect(taskStatus({ ...task, landed: true }).kind).toBe("done");
    expect(taskStatus({ ...task, done: true })).toEqual({ kind: "done", label: "Done" });
    expect(taskStatus({ ...task, done: true, running: true })).toEqual({ kind: "working", label: "Working" });
    expect(taskStatus({ ...task, done: true, landed: true })).toEqual({ kind: "done", label: "Merged" });
    // A pull request closed without merging falls back to unshipped commits or unread/idle.
    expect(taskStatus({ ...task, pr: { ...pr, state: "closed" } })).toEqual({ kind: "idle", label: "Idle" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "closed" } }, { unread: true })).toEqual({ kind: "replied", label: "Replied" });
    expect(taskStatus({ ...task, commits: 1, pr: { ...pr, state: "closed" } })).toEqual({ kind: "waiting", label: "Not reviewed", review: "none" });
    expect(taskStatus({ ...task, id: MAIN_SESSION })).toEqual({ kind: "idle", label: "Idle" });
    expect(taskStatus({ ...task, id: MAIN_SESSION, running: true }).kind).toBe("working");
    // Merging takes precedence over regular working and resting states, including the active PR number when known.
    expect(taskStatus({ ...task, merging: true })).toEqual({ kind: "merging", label: "Merging…" });
    expect(taskStatus({ ...task, running: true, merging: true })).toEqual({ kind: "merging", label: "Merging…" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "closed" }, merging: true })).toEqual({ kind: "merging", label: "Merging…" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "open" }, merging: true })).toEqual({ kind: "merging", label: "Merging PR #12…" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "merged" }, merging: true })).toEqual({ kind: "merging", label: "Merging PR #12…" });
    // Automated review in flight surfaces `reviewing` over resting states, with precedence merging > needsAttention > running > reviewing.
    const runningReview = {
      id: "rev-1", commitSha: "abc1234", model: "claude:claude-opus-4-6",
      status: "running" as const, verdict: null, findingCount: 0, stale: false, finishedAt: null,
    };
    const completedReview = {
      ...runningReview, status: "completed" as const, verdict: "approve" as const, finishedAt: "2026-12-08T10:00:00.000Z",
    };
    expect(taskStatus({ ...task, latestReview: runningReview })).toEqual({ kind: "reviewing", label: "Reviewing…" });
    expect(taskStatus({ ...task, commits: 2, latestReview: runningReview })).toEqual({ kind: "reviewing", label: "Reviewing…" });
    expect(taskStatus({ ...task, pr: { ...pr, state: "open", conflicted: true }, latestReview: runningReview })).toEqual({ kind: "reviewing", label: "Reviewing…" });
    expect(taskStatus({ ...task, latestReview: runningReview }, { unread: true })).toEqual({ kind: "reviewing", label: "Reviewing…" });
    expect(taskStatus({ ...task, running: true, latestReview: runningReview })).toEqual({ kind: "working", label: "Working" });
    expect(taskStatus({ ...task, needsAttention: true, latestReview: runningReview })).toEqual({ kind: "waiting", label: "Needs approval" });
    expect(taskStatus({ ...task, merging: true, latestReview: runningReview })).toEqual({ kind: "merging", label: "Merging…" });
    expect(taskStatus({ ...task, commits: 2, latestReview: completedReview })).toEqual({ kind: "waiting", label: "Approved · ready to merge", review: "approved" });
    expect(taskStatus({ ...task, latestReview: { ...completedReview, status: "failed" as const, verdict: null } })).toEqual({ kind: "idle", label: "Idle" });
    expect(taskStatus({ ...task, latestReview: { ...completedReview, status: "canceled" as const, verdict: null } })).toEqual({ kind: "idle", label: "Idle" });
  });

  describe("says where the review stands on a task waiting to be shipped or merged", () => {
    const pr = { number: 101, mergeableHead: "abc1234", url: "https://example.test/o/r/pull/101", state: "open" as const };
    const task = { id: "task-1", running: false, landed: false, pr: null, commits: 1 };
    const approved = {
      id: "rev-1", commitSha: "abc1234", model: "claude:claude-opus-4-6", status: "completed" as const,
      verdict: "approve" as const, findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1,
      stale: false, finishedAt: "2026-12-08T10:00:00.000Z",
    };
    const changesRequested = { ...approved, verdict: "changes_requested" as const, findingCount: 2, blockerCount: 1, warningCount: 1 };
    const states = [
      { name: "not reviewed", latestReview: null, review: "none", label: "Not reviewed", prWord: "not reviewed" },
      { name: "approved", latestReview: approved, review: "approved", label: "Approved · ready to merge", prWord: "approved" },
      { name: "changes requested", latestReview: changesRequested, review: "changes", label: "Changes requested", prWord: "changes requested", severity: "blocker" },
      { name: "a stale approval", latestReview: { ...approved, stale: true }, review: "stale", label: "Review out of date · re-review", prWord: "review out of date · re-review" },
    ] as const;

    for (const state of states) {
      it(`${state.name}: on unshipped commits and on an open pull request`, () => {
        expect(taskStatus({ ...task, latestReview: state.latestReview })).toEqual({ kind: "waiting", label: state.label, review: state.review, ...("severity" in state ? { severity: state.severity } : {}) });
        expect(taskStatus({ ...task, pr, latestReview: state.latestReview })).toEqual({ kind: "pr", label: `PR #101 · ${state.prWord}`, review: state.review, ...("severity" in state ? { severity: state.severity } : {}) });
      });
    }

    it("never reads a review of older commits as approved, whatever else it carries", () => {
      for (const latestReview of [
        { ...approved, stale: true },
        { ...approved, stale: true, sentBackAt: "2026-12-08T10:01:00.000Z" },
        { ...approved, stale: true, syncedWithBase: false, round: 3 },
      ]) {
        expect(taskStatus({ ...task, latestReview }).review).toBe("stale");
        expect(taskStatus({ ...task, pr, latestReview }).label).toBe("sentBackAt" in latestReview ? "PR #101 · fixes ready · re-review" : "PR #101 · review out of date · re-review");
      }
      // A base-branch merge that left the reviewed diff unchanged is not stale: the Bridge reports it so.
      expect(taskStatus({ ...task, latestReview: { ...approved, stale: false, syncedWithBase: true } }).review).toBe("approved");
    });

    it("counts blockers, sent-back findings and a changes-requested verdict as changes requested", () => {
      // An approve verdict that still carries a blocker is not an approval.
      expect(taskReviewState({ ...approved, findingCount: 1, blockerCount: 1 })).toEqual({ state: "changes", label: "Changes requested", severity: "blocker" });
      expect(taskReviewState({ ...changesRequested, sentBackAt: "2026-12-08T10:01:00.000Z" })).toEqual({ state: "sent", label: "Sent back to task" });
      expect(taskReviewState({ ...changesRequested, findingCount: 1, blockerCount: 0, warningCount: 1 })).toEqual({ state: "changes", label: "Changes requested" });
      expect(taskReviewState({ ...changesRequested, findingCount: 0, blockerCount: 0, warningCount: 0 })).toEqual({ state: "changes", label: "Changes requested" });
    });

    it("names the other finished reviews without calling them approved", () => {
      const comment = { ...approved, verdict: "comment" as const };
      expect(taskReviewState(comment)).toEqual({ state: "reviewed", label: "Comment · re-review" });
      expect(taskReviewState({ ...comment, findingCount: 2, warningCount: 2 })).toEqual({ state: "warnings", label: "2 warnings" });
      expect(taskReviewState({ ...approved, status: "failed" as const, verdict: null })).toEqual({ state: "failed", label: "Review failed" });
      expect(taskReviewState({ ...approved, status: "canceled" as const, verdict: null })).toEqual({ state: "canceled", label: "Review canceled · retry" });
      expect(taskReviewState(undefined)).toEqual({ state: "none", label: "Not reviewed" });
    });

    const plan = (state: NonNullable<ChatSessionSummary["plan"]>["state"]) => ({ state, currentStepIndex: 0, steps: [] });
    const warnings = { ...approved, findingCount: 2, warningCount: 2 };
    it.each([
      ["running", "active"], ["failed", "failed"], ["pending", "rest"], ["skipped", "rest"], ["done", "rest"], ["waiting", "attention"],
    ] as const)("colours a %s plan step independently of its parent", (step, tone) => {
      expect(planStepTone(step)).toBe(tone);
    });
    const heldPlan = (state: "failed" | "paused"): NonNullable<ChatSessionSummary["plan"]> => ({
      state, currentStepIndex: 0, steps: [
        { id: "a", title: "Schema", prompt: "Do it.", status: "failed", commitWaiting: true }, { id: "b", title: "Docs", prompt: "Do it.", status: "pending" },
      ],
    });
    const refused = { at: "2026-01-01T00:00:00Z", step: "pre-commit", reason: "no", files: 3 } as const;
    const table: [string, Partial<ChatSessionSummary>, string, string | null, boolean?][] = [
      ["Idle", { commits: 0 }, "rest", null],
      ["Replied", { commits: 0 }, "attention", null, true],
      ["Idle", { id: MAIN_SESSION }, "rest", null],
      ["Needs approval", { id: MAIN_SESSION, needsAttention: true }, "attention", null],
      ["Working", { running: true }, "active", null],
      ["Waiting for a test slot", { running: true, waitingForTests: true }, "active", null],
      ["Waiting for a test slot (3 of 3 in use)", { running: true, waitingForTests: true, testSlots: { inUse: 3, limit: 3 } }, "active", null],
      ["Running tests", { running: true, runningTests: true }, "active", null],
      ["Running tests", { runningTests: true, waitingForTests: true, testSlots: { inUse: 3, limit: 3 } }, "active", null],
      ["Needs approval", { needsAttention: true, runningTests: true }, "attention", null],
      ["Merging…", { merging: true }, "active", null],
      ["Merging PR #101…", { merging: true, pr }, "active", null],
      ["Draft", { draft: true, draftDependency: "Waiting for step 1" }, "rest", null],
      ["Done", { done: true }, "rest", null],
      ["Merged", { landed: true }, "rest", null],
      ["Reverted", { pr: { ...pr, state: "merged", revertedAt: "time" } }, "rest", null],
      ["Merged", { landed: true, cleanupError: "Files retained for review. Cleanup retries automatically." }, "rest", null],
      ["Merged · cleanup failed", { landed: true, cleanupError: "Remove failed" }, "failed", null],
      ["PR #101 · conflict", { pr: { ...pr, conflicted: true } }, "failed", null],
      ["PR #101 · merge refused · see Details", { pr: { ...pr, mergeError: "Refused" } }, "failed", null],
      ["PR #101 · not merged · try again", { pr: { ...pr, mergeError: "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)" } }, "attention", null],
      ["Merge conflict", { hasLocalConflicts: true }, "failed", null],
      ["Uncommitted edits · ask to finish", { hasUncommitted: true }, "attention", null],
      ["Uncommitted edits · ask to finish", { commits: 0, hasUncommitted: true }, "attention", null],
      ["Uncommitted edits · ask to finish", { commits: 0, hasUncommitted: true, pr }, "attention", null],
      ["Check task changes", { hasUncommitted: true, workUnknown: true }, "attention", null],
      ["Check task changes", { workUnknown: true }, "attention", null],
      ["Start plan", { plan: plan("idle") }, "attention", null],
      ["Plan paused · resume", { plan: plan("paused") }, "attention", null],
      ["Plan step failed", { plan: plan("failed") }, "failed", null],
      ["Commit blocked", { commits: 0, commitFailure: refused }, "failed", null],
      ["Commit blocked", { commitFailure: refused, plan: plan("failed") }, "failed", null],
      ["Commit blocked", { commitFailure: refused, latestReview: approved }, "failed", "approved"],
      // A commit that waits for the person's OK is a question: amber, and never worded as blocked.
      ["Needs your OK", { commits: 0, commitFailure: { ...refused, step: "checks-changed" } }, "attention", null],
      ["Needs your OK", { commitFailure: { ...refused, step: "checks-changed" }, plan: plan("failed") }, "attention", null],
      // So is a plan step that waits for it, also in the moment before the list has the question itself.
      ["Needs your OK", { commitFailure: { ...refused, step: "checks-changed" }, plan: heldPlan("failed") }, "attention", null],
      ["Needs your OK", { commitFailure: { ...refused, step: "checks-changed" }, plan: heldPlan("paused") }, "attention", null],
      ["Needs your OK", { plan: heldPlan("failed") }, "attention", null],
      ["Commit blocked", { commitFailure: refused, plan: heldPlan("failed") }, "failed", null],
      ["Merge conflict", { commitFailure: refused, hasLocalConflicts: true }, "failed", null],
      ["Working", { commitFailure: refused, running: true }, "active", null],
      ["Merged", { commitFailure: refused, landed: true }, "rest", null],
      ["Running plan", { plan: plan("running") }, "active", null],
      ["Not reviewed · 1 commit", { suggestedLane: "standard" }, "attention", null],
      ["Not reviewed · 1 commit", { suggestedLane: "fast", reviewLaneOverride: "deep" }, "attention", null],
      ["Fast · ready to ship", { suggestedLane: "fast" }, "ready", null],
      ["PR #101 · Fast · check PR", { pr, reviewLaneOverride: "fast" }, "attention", null],
      ["Reviewing…", { latestReview: { ...approved, status: "running", verdict: null } }, "active", "running"],
      ["Approved · ready to merge", { latestReview: { ...approved, followUpRunning: true } }, "ready", "approved"],
      ["Approved · ready to merge", { latestReview: { ...approved, round: 2 } }, "ready", "approved"],
      ["Approved · 2 warnings", { latestReview: warnings }, "attention", "advisory"],
      ["Approved · 2 warnings", { latestReview: warnings, plan: plan("completed") }, "attention", "advisory"],
      ["PR #101 · approved · 2 warnings", { latestReview: warnings, pr }, "attention", "advisory"],
      ["Approved · ready to merge", { latestReview: { ...warnings, sentBackAt: "time" } }, "ready", "approved"],
      ["PR #101 · approved", { latestReview: approved, pr }, "ready", "approved"],
      ["PR #101 · approved · check PR", { latestReview: approved, pr: { ...pr, mergeableHead: "other" } }, "attention", "approved"],
      ["PR #101 · review out of date · re-review", { pr, latestReview: { ...approved, round: 2, stale: true } }, "attention", "stale"],
      ["Changes requested", { latestReview: changesRequested }, "failed", "issues"],
      // The decision card waits for the third round: a second round still sends its findings back.
      ["Changes requested", { latestReview: { ...changesRequested, round: 2 } }, "failed", "issues"],
      ["Blocker · decide", { latestReview: { ...changesRequested, round: 3 } }, "failed", "issues"],
      ["2 blockers · decide", { latestReview: { ...changesRequested, round: 3, findingCount: 2, blockerCount: 2, warningCount: 0 } }, "failed", "issues"],
      ["PR #101 · blocker · decide", { pr, latestReview: { ...changesRequested, round: 3 } }, "failed", "issues"],
      ["Changes requested", { latestReview: { ...changesRequested, findingCount: 1, blockerCount: 0 } }, "attention", "warnings"],
      ["Changes requested", { latestReview: { ...changesRequested, round: 3, sameCommitRereview: true } }, "failed", "issues"],
      // A conflict check keeps the number of the round it follows and is never the round that reaches the cap.
      ["Changes requested", { latestReview: { ...changesRequested, round: 3, kind: "conflict_check" } }, "failed", "issues"],
      ["Approved · ready to merge", { latestReview: { ...approved, round: 3, kind: "conflict_check" } }, "ready", "approved"],
      ["Sent back to task", { latestReview: { ...changesRequested, sentBackAt: "time" } }, "rest", "sent_back"],
      ["Task replied · re-review", { latestReview: { ...changesRequested, sentBackAt: "time", repliedAfterSendBack: true } }, "attention", "sent_back"],
      ["Fixes ready · re-review", { latestReview: { ...changesRequested, sentBackAt: "time", stale: true } }, "attention", "fixes_ready"],
      ["Comment · re-review", { latestReview: { ...approved, verdict: "comment" } }, "attention", "comment"],
      ["2 warnings", { latestReview: { ...warnings, verdict: "comment" } }, "attention", "warnings"],
      ["Review failed", { latestReview: { ...approved, status: "failed", verdict: null } }, "failed", "failed"],
      ["Review canceled · retry", { latestReview: { ...approved, status: "canceled", verdict: null } }, "attention", "canceled"],
    ];
    it.each(table)("%s agrees with its tone and Details chip", (words, input, tone, chip, unread) => {
      const row = { ...task, ...input };
      const status = taskStatus(row, { unread: Boolean(unread) });
      expect(taskStatusText(status, row.commits)).toBe(words);
      expect(taskStatusTone(status)).toBe(tone);
      expect(describeReviewStatus(row.latestReview)?.kind ?? null).toBe(chip);
    });

    it("after a restart, a pull request whose head moved needs a check, and one still at the reviewed commit is ready", async () => {
      // The Bridge's own store, loaded at run time: its file is Node's, outside what the page's types cover.
      const bridgeStore: string = new URL("../../../bridge/src/project-chat/store.ts", import.meta.url).href;
      const { ProjectChatStore } = await import(/* @vite-ignore */ bridgeStore) as { ProjectChatStore: new (dir: string) => { load(): Map<string, { pr?: typeof pr }> } };
      // From what the Bridge saved to what the task's row says: the store reads the file as a restarted
      // Bridge does, and the row's words come from what it read.
      const dir = mkdtempSync(join(tmpdir(), "meridian-ready-mark-"));
      try {
        const saved = (id: string, extra: Record<string, unknown>) => ({
          provider: "claude", model: "claude:claude-sonnet-5-5", sessionId: "s", messageCount: 0, lastAssistantMessageId: null,
          project: "alpha", session: id, kind: "task", root: "/r", folder: `/t/${id}`, branch: `task/${id}`,
          pr: { number: 101, url: "https://example.test/o/r/pull/101", state: "open", ...extra },
        });
        writeFileSync(join(dir, "project-chat.json"), JSON.stringify({
          ready: saved("ready", { headSha: "abc1234", mergeableHead: "abc1234" }),
          moved: saved("moved", { headSha: "def5678", mergeableHead: "abc1234" }),
        }));
        const index = new ProjectChatStore(dir).load();
        const words = (id: string) => {
          const row = { ...task, pr: index.get(id)!.pr!, latestReview: approved };
          return taskStatusText(taskStatus(row), row.commits);
        };
        // The approval is of abc1234 in both. Only the pull request that is still at that commit is ready.
        expect(words("ready")).toBe("PR #101 · approved");
        expect(words("moved")).toBe("PR #101 · approved · check PR");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps the states that outrank a resting review, and gives them no review state", () => {
      const conflicted = { ...pr, conflicted: true };
      expect(taskStatus({ ...task, pr: conflicted, latestReview: approved })).toEqual({ kind: "pr", label: "PR #101 · conflict" });
      expect(taskStatus({ ...task, merging: true, latestReview: approved })).toEqual({ kind: "merging", label: "Merging…" });
      expect(taskStatus({ ...task, needsAttention: true, latestReview: approved })).toEqual({ kind: "waiting", label: "Needs approval" });
      expect(taskStatus({ ...task, running: true, latestReview: approved })).toEqual({ kind: "working", label: "Working" });
      expect(taskStatus({ ...task, draft: true, latestReview: approved })).toEqual({ kind: "draft", label: "Draft" });
      expect(taskStatus({ ...task, done: true, latestReview: approved })).toEqual({ kind: "done", label: "Done" });
      expect(taskStatus({ ...task, pr: { ...pr, state: "merged" }, latestReview: approved })).toEqual({ kind: "done", label: "Merged" });
      expect(taskStatus({ ...task, commits: 0, latestReview: approved })).toEqual({ kind: "idle", label: "Idle" });
    });

    it("puts the commit count after the status except where the status already says it all", () => {
      expect(taskStatusText(taskStatus({ ...task, latestReview: null }), 1)).toBe("Not reviewed · 1 commit");
      expect(taskStatusText(taskStatus({ ...task, latestReview: changesRequested }), 1)).toBe("Changes requested");
      expect(taskStatusText(taskStatus({ ...task, latestReview: approved }), 1)).toBe("Approved · ready to merge");
      expect(taskStatusText(taskStatus({ ...task, pr, latestReview: approved }), 1)).toBe("PR #101 · approved");
      expect(taskStatusText(taskStatus({ ...task, needsAttention: true }), 1)).toBe("Needs approval");
    });
  });

  it("reads a task's commits, pull request, and latestReview from the list, and normalizes unrecognized advisory review shapes", async () => {
    const pr = { number: 12, url: "https://example.test/o/r/pull/12", state: "open" };
    const latestReview = {
      id: "rev-1", commitSha: "abc1234", model: "claude:claude-opus-4-6",
      status: "running", verdict: null, findingCount: 0, stale: false, finishedAt: null,
    };
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr, latestReview }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr, latestReview: null }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr, latestReview: { ...latestReview, status: "queued" } }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr: { ...pr, url: "javascript:alert(1)" } }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr, landed: undefined }] })));
    expect(await listChatSessions("project-a")).toEqual([{ ...row, commits: 2, pr, latestReview }]);
    expect(await listChatSessions("project-a")).toEqual([{ ...row, commits: 2, pr, latestReview: null }]);
    // Unrecognized advisory latestReview status normalizes to null without rejecting the whole sidebar list.
    expect(await listChatSessions("project-a")).toEqual([{ ...row, commits: 2, pr, latestReview: null }]);
    await expect(listChatSessions("project-a")).rejects.toThrow("Invalid session list");
    await expect(listChatSessions("project-a")).rejects.toThrow("Invalid session list");
  });

  it("ships and merges a task's pull request, and passes on the Bridge's own refusal", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ error: "This task has no commits to open a pull request for." }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await shipChatPullRequest("project-a", "task-1");
    expect(String(fetch.mock.calls[0]?.[0])).toContain("/project-chat/pr");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ project: "project-a", session: "task-1", merge: true });
    await expect(shipChatPullRequest("project-a", "task-1")).rejects.toThrow("This task has no commits to open a pull request for.");
  });

  it("opens a PR without merging, and asks the task to resolve its PR's conflicts", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ error: "This task has no open pull request." }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await openChatPullRequest("project-a", "task-1");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ project: "project-a", session: "task-1", merge: false });
    await resolveChatPullRequestConflicts("project-a", "task-1");
    expect(String(fetch.mock.calls[1]?.[0])).toContain("/project-chat/pr");
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ project: "project-a", session: "task-1", resolveConflicts: true });
    await expect(resolveChatPullRequestConflicts("project-a", "task-1")).rejects.toThrow("This task has no open pull request.");
  });

  it("reads a PR's conflict mark from the session list", async () => {
    const pr = { number: 12, url: "https://example.test/o/r/pull/12", state: "open", base: "main", conflicted: true, mergeError: "not mergeable" };
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 2, pr: { ...pr, conflicted: "yes" } }] })));
    expect((await listChatSessions("project-a"))[0]?.pr).toEqual(pr);
    await expect(listChatSessions("project-a")).rejects.toThrow("Invalid session list");
  });

  it("marks a task done or not done via POST /project-chat/session/done and validates done on session summaries", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 0, pr: null, done: true }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 0, pr: null, done: "yes" }] }));
    vi.stubGlobal("fetch", fetch);
    await setChatSessionDone("project-a", "task-1", true);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("/project-chat/session/done");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ project: "project-a", session: "task-1", done: true });
    await setChatSessionDone("project-a", "task-1", false);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ project: "project-a", session: "task-1", done: false });
    expect(await listChatSessions("project-a")).toEqual([{ ...row, commits: 0, pr: null, done: true }]);
    await expect(listChatSessions("project-a")).rejects.toThrow("Invalid session list");
  });

  it("validates optional merging flag on session summaries", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 1, pr: null, running: true, merging: true }] }))
      .mockResolvedValueOnce(Response.json({ sessions: [{ ...row, commits: 1, pr: null, merging: "yes" }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await listChatSessions("project-a")).toEqual([{ ...row, commits: 1, pr: null, running: true, merging: true }]);
    await expect(listChatSessions("project-a")).rejects.toThrow("Invalid session list");
  });

  it("supports draft task status, creation, update, and start routes", async () => {
    const draftRow = { ...row, id: "draft-1", branch: null, folder: null, commits: 0, pr: null, draft: true, draftPrompt: "Follow-up prompt" };
    const startedRow = { ...row, id: "draft-1", branch: "task/follow-up-1", folder: "/tasks/a/follow-up-1", commits: 0, pr: null, running: true };
    expect(taskStatus(draftRow)).toEqual({ kind: "draft", label: "Draft" });

    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, session: draftRow }))
      .mockResolvedValueOnce(Response.json({ ok: true, session: { ...draftRow, title: "Updated", draftPrompt: "New prompt" } }))
      .mockResolvedValueOnce(Response.json({ ok: true, session: startedRow }));
    vi.stubGlobal("fetch", fetch);

    const created = await createChatSession("project-a", "Follow-up", "claude:opus", { draft: true, prompt: "Follow-up prompt", effort: "medium" });
    expect(created.draft).toBe(true);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      project: "project-a", title: "Follow-up", model: "claude:opus", draft: true, prompt: "Follow-up prompt", effort: "medium",
    });

    const updated = await updateDraftSession("project-a", "draft-1", { title: "Updated", prompt: "New prompt", effort: "high" });
    expect(updated.title).toBe("Updated");
    expect(String(fetch.mock.calls[1]?.[0])).toContain("/project-chat/session/draft");
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      project: "project-a", session: "draft-1", title: "Updated", prompt: "New prompt", effort: "high",
    });

    const started = await startDraftSession("project-a", "draft-1", { title: "Updated", prompt: "New prompt", effort: "high" });
    expect(started.draft).toBeUndefined();
    expect(started.branch).toBe("task/follow-up-1");
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).effort).toBe("high");
    expect(String(fetch.mock.calls[2]?.[0])).toContain("/project-chat/session/start");
  });

  it("treats both landed tasks and merged-but-unlanded PRs as merged in isTaskMerged and taskStatus", () => {
    expect(isTaskMerged(null)).toBe(false);
    expect(isTaskMerged(undefined)).toBe(false);
    expect(isTaskMerged({ landed: false, pr: null })).toBe(false);
    expect(isTaskMerged({ landed: false, pr: { number: 5, url: "https://example.test/o/r/pull/5", state: "open" } })).toBe(false);
    expect(isTaskMerged({ landed: false, pr: { number: 5, url: "https://example.test/o/r/pull/5", state: "closed" } })).toBe(false);
    expect(isTaskMerged({ landed: true, pr: null })).toBe(true);
    const mergedUnlanded = {
      ...row,
      commits: 2,
      landed: false,
      done: false,
      pr: { number: 19, url: "https://example.test/o/r/pull/19", state: "merged" as const },
    };
    expect(isTaskMerged(mergedUnlanded)).toBe(true);
    expect(taskStatus(mergedUnlanded)).toEqual({ kind: "done", label: "Merged" });
    expect(taskProgress(mergedUnlanded)).toEqual({
      label: "PR #19 merged",
      sentence: "Pull request #19 was merged.",
      action: "view",
    });
  });
});

describe("plan step events on a task's stream", () => {
  const step = (over: Partial<TaskPlanStepLog> = {}): TaskPlanStepLog => ({
    stepIndex: 1, stepId: "1b", title: "Part B", status: "running", prompt: "Do B", messages: [], live: true, attempt: 1, ...over,
  });
  function openTask() {
    const session = new ChatSession("project-a", () => true, "task-1");
    sessions.push(session);
    session.connect();
    return session;
  }

  it("asks a task's stream for plan steps, and never the project chat's", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(stream().body));
    vi.stubGlobal("fetch", fetch);
    openTask();
    open("project-a");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls.map(([url]) => String(url).split("?")[1])).toEqual([
      "project=project-a&session=task-1&planSteps=1&context=1&images=ref", "project=project-a&context=1&images=ref",
    ]);
  });

  it("keeps each running step's output apart, and its rows when the step settles", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = openTask();
    wire.event(snapshot);
    wire.event({ type: "plan-step", step: step({ stepIndex: 0, stepId: "1a", title: "Part A" }) });
    wire.event({ type: "plan-step", step: step({ messages: [{ id: "b1", role: "assistant", text: "Caught" }] }) });
    wire.event({ type: "plan-step-message", stepIndex: 1, stepId: "1b", mode: "append", message: { id: "b1", role: "assistant", text: " up" } });
    wire.event({ type: "plan-step-message", stepIndex: 0, stepId: "1a", mode: "replace", message: { id: "a1", role: "tool", text: "$ ls", title: "Bash", status: "running" } });
    // A row for a step this stream never saw start is not invented.
    wire.event({ type: "plan-step-message", stepIndex: 2, stepId: "2", mode: "replace", message: { id: "c1", role: "assistant", text: "?" } });
    await vi.waitFor(() => expect(session.getState().planSteps[0]?.messages).toHaveLength(1));
    expect(session.getState().planSteps[1]!.messages).toEqual([{ id: "b1", role: "assistant", text: "Caught up" }]);
    expect(session.getState().planSteps[2]).toBeUndefined();
    // Step events leave the transcript alone.
    expect(session.getState().messages).toEqual(snapshot.messages);
    expect(session.getState().connection).toBe("connected");

    const { messages: _messages, ...settled } = step({ status: "done", live: false, outcome: "done", commitSha: "abc1234", summary: "Caught up" });
    wire.event({ type: "plan-step-settled", step: settled });
    await vi.waitFor(() => expect(session.getState().planSteps[1]?.live).toBe(false));
    expect(session.getState().planSteps[1]).toMatchObject({
      status: "done", outcome: "done", commitSha: "abc1234", messages: [{ id: "b1", text: "Caught up" }],
    });
    expect(session.getState().planSteps[0]!.live).toBe(true);

    // A step that ends with a tool call still running shows that call as interrupted, as its saved log does.
    const { messages: _rows, ...failed } = step({ stepIndex: 0, stepId: "1a", title: "Part A", status: "failed", live: false, outcome: "failed" });
    wire.event({ type: "plan-step-settled", step: failed });
    await vi.waitFor(() => expect(session.getState().planSteps[0]?.live).toBe(false));
    expect(session.getState().planSteps[0]!.messages).toEqual([{ id: "a1", role: "tool", text: "$ ls", title: "Bash", status: "interrupted" }]);

    // A new snapshot starts over: the Bridge sends every step still running again after it.
    wire.event(snapshot);
    await vi.waitFor(() => expect(session.getState().planSteps).toEqual({}));
  });

  it("reads one step in full, and refuses an answer that is not a step", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, step: step({ status: "done", live: false }) }))
      .mockResolvedValueOnce(Response.json({ ok: true, step: { stepIndex: 1 } }));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchPlanStep("project-a", "task-1", 1)).resolves.toMatchObject({ stepId: "1b", status: "done" });
    expect(String(fetch.mock.calls[0]![0])).toContain("/project-chat/plan/step?project=project-a&session=task-1&step=1");
    await expect(fetchPlanStep("project-a", "task-1", 1)).rejects.toThrow("Couldn’t load this step.");
  });
});

describe("context readings on a session's stream", () => {
  const reading = {
    used: 76_800, window: 200_000, basis: "request" as const, input: 800, cacheRead: 70_000, cacheWrite: 6_000,
    model: "claude-opus", at: "2026-01-01T00:00:00.000Z",
  };

  it("holds the snapshot's reading, follows each new one, and clears on a null", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    // Before any snapshot nothing is known about the session at all.
    expect(session.getState().context).toBeUndefined();
    wire.event({ ...snapshot, context: reading });
    await vi.waitFor(() => expect(session.getState().context).toEqual(reading));

    wire.event({ type: "context", context: { ...reading, used: 164_000 } });
    await vi.waitFor(() => expect(session.getState().context?.used).toBe(164_000));
    // A reading leaves the transcript and the turn alone.
    expect(session.getState().messages).toEqual(snapshot.messages);
    expect(session.getState().connection).toBe("connected");

    wire.event({ type: "context", context: null });
    await vi.waitFor(() => expect(session.getState().context).toBeNull());

    // A reopened stream starts from what its snapshot says, not from what was held.
    wire.event({ ...snapshot, context: { ...reading, window: null } });
    await vi.waitFor(() => expect(session.getState().context).toEqual({ ...reading, window: null }));
  });

  it("tells a Bridge that sends no reading field apart from a session with no reading", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.event(snapshot);
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    expect(session.getState().context).toBeUndefined();
    wire.event({ ...snapshot, context: null });
    await vi.waitFor(() => expect(session.getState().context).toBeNull());
  });

  it("refuses a reading that is not one, as it does any malformed line", async () => {
    const wire = stream();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(wire.body)));
    const session = open("project-a");
    wire.event(snapshot);
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    wire.event({ type: "context", context: { ...reading, used: -5 } } as ProjectChatStreamEvent);
    await vi.waitFor(() => expect(session.getState().connection).toBe("disconnected"));
    expect(session.getState().context).toBeUndefined();
  });

  it("asks for list=1 only when given an onListChanged callback, and forwards list-changed hints without touching transcript state", async () => {
    const wire = stream();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(wire.body));
    vi.stubGlobal("fetch", fetch);
    const seen: Array<string | undefined> = [];
    const session = new ChatSession("project-a", () => true, MAIN_SESSION, undefined, (project) => seen.push(project));
    sessions.push(session);
    const notifications = vi.fn();
    session.subscribe(notifications);
    session.connect();

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(String(fetch.mock.calls[0]![0]).split("?")[1]).toBe("project=project-a&context=1&list=1&images=ref");
    wire.event(snapshot);
    await vi.waitFor(() => expect(session.getState().connection).toBe("connected"));
    const stateAfterSnapshot = session.getState();
    notifications.mockClear();

    wire.event({ type: "list-changed", project: "project-b" });
    wire.event({ type: "list-changed" });
    await vi.waitFor(() => expect(seen).toEqual(["project-b", undefined]));
    expect(session.getState()).toBe(stateAfterSnapshot);
    expect(notifications).not.toHaveBeenCalled();
  });
});

describe("a task list that is asked for again and again", () => {
  const row = { id: "task-1", title: "Rail", model: "claude:opus", provider: "claude", branch: "task/rail", folder: "C:/tasks/rail", running: false, landed: false, createdAt: null, updatedAt: null, commits: 1, pr: null };
  const other = { ...row, id: "task-2", title: "Sidebar" };
  const list = (sessions: unknown[], etag: string) => Response.json({ sessions }, { headers: { ETag: etag } });

  it("names the answer it holds, and keeps that answer when the Bridge says it has not changed", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(list([row, other], 'W/"one"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(list([row, { ...other, title: "Sidebar, renamed" }], 'W/"two"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetch);
    const first = await listChatSessions("project-etag");
    expect(fetch.mock.calls[0]![1]?.headers).not.toHaveProperty("If-None-Match");
    // Not changed: the very same rows, so nothing that holds them re-renders.
    expect(await listChatSessions("project-etag", undefined, { timeoutMs: 15_000 })).toBe(first);
    expect(fetch.mock.calls[1]![1]?.headers).toMatchObject({ "If-None-Match": 'W/"one"' });
    // Changed: the row that reads the same keeps its object, the other is new.
    const changed = await listChatSessions("project-etag");
    expect(changed).not.toBe(first);
    expect(changed[0]).toBe(first[0]);
    expect(changed[1]).toMatchObject({ title: "Sidebar, renamed" });
    expect(await listChatSessions("project-etag")).toBe(changed);
    expect(fetch.mock.calls[3]![1]?.headers).toMatchObject({ "If-None-Match": 'W/"two"' });
    // Another project holds nothing yet.
    fetch.mockResolvedValueOnce(list([row], 'W/"three"'));
    await listChatSessions("project-etag-other");
    expect(fetch.mock.calls[4]![1]?.headers).not.toHaveProperty("If-None-Match");
  });

  it("asks plainly when the Bridge gave no validator, and after a failed read still holds the last answer", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ sessions: [row] }))
      .mockResolvedValueOnce(list([row], 'W/"one"'))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetch);
    await listChatSessions("project-plain");
    const held = await listChatSessions("project-plain");
    expect(fetch.mock.calls[1]![1]?.headers).not.toHaveProperty("If-None-Match");
    await expect(listChatSessions("project-plain")).rejects.toThrow("Failed to fetch");
    expect(await listChatSessions("project-plain")).toBe(held);
  });

  it("keeps the list itself when every row reads the same, whatever objects arrived", () => {
    const a = { ...row } as ChatSessionSummary, b = { ...other } as ChatSessionSummary;
    const prev = [a, b];
    expect(keepUnchangedRows(prev, [{ ...a }, { ...b }])).toBe(prev);
    expect(keepUnchangedRows(undefined, prev)).toBe(prev);
    const reordered = keepUnchangedRows(prev, [{ ...b }, { ...a }]);
    expect(reordered).not.toBe(prev);
    expect(reordered[0]).toBe(b);
    const shorter = keepUnchangedRows(prev, [{ ...a }]);
    expect(shorter).toEqual([a]);
    expect(shorter).not.toBe(prev);
  });

  it("freezes held lists and row objects so a caller cannot mutate cached 304 answers in place", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(list([row], 'W/"frozen-1"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetch);
    const first = await listChatSessions("project-frozen");
    expect(() => { (first as unknown as unknown[]).push(other); }).toThrow(TypeError);
    expect(() => { (first[0] as { title: string }).title = "Mutated"; }).toThrow(TypeError);
    const revalidated = await listChatSessions("project-frozen");
    expect(revalidated).toBe(first);
    expect(revalidated[0]?.title).toBe("Rail");
  });
});
