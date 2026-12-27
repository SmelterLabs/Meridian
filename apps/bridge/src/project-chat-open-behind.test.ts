/**
 * Opening a saved chat whose CLI is not running: the conversation is shown as it was saved, at once, and the
 * CLI is started behind it. What must not change is checked here: the conversation shown, that it goes live
 * without a reload, a message sent at once, Stop and mid-turn messages, a CLI that cannot start, the idle
 * limits, a turn that is already running, and Claude chats. The CLI is the fake one the other chat tests
 * use, behind a wrapper that can start late, never answer, or exit during the handshake.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { ProjectChat, type ProjectChatDeps } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
/** The fake CLI after START_MS; with FAULT, a CLI that exits before answering, or reads and never answers. */
const WRAPPER = `
await new Promise((go) => setTimeout(go, Number(process.env.START_MS || 0)));
if (process.env.FAULT === "exit") { process.stderr.write("this CLI is not signed in\\n"); process.exit(7); }
if (process.env.FAULT === "silent") { process.stdin.resume(); await new Promise((end) => process.stdin.once("close", end)); process.exit(0); }
process.argv.splice(2, 1);
await import(${JSON.stringify(pathToFileURL(fixture).href)});
`;

type Cli = { startMs?: number; fault?: "exit" | "silent" };
type Snapshot = Extract<ProjectChatEvent, { type: "snapshot" }>;
type Internals = { projects: Map<string, { conversation?: { driver?: unknown }; opening?: unknown }> };

const dirs: string[] = [];
const chats: ProjectChat[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-open-behind-"));
  dirs.push(dir);
  return dir;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually<T>(read: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  for (const until = Date.now() + ms; Date.now() < until;) {
    const got = read();
    if (got) return got;
    await pause(5);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.dispose();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

/** One data folder, and the Bridges started on it one after another: `restart()` is a Bridge restart. */
function world() {
  const dataDir = tempDir();
  const root = tempDir();
  const wrapper = join(root, "wrapper.mjs");
  writeFileSync(wrapper, WRAPPER);
  const spawns: { provider: string; resumeId: string | undefined }[] = [];
  const children: ReturnType<ChatSpawnFn>[] = [];
  let cli: Cli = {};
  const spawnCli: ChatSpawnFn = (req) => {
    spawns.push({ provider: req.provider, resumeId: req.resumeId });
    const child = spawn(process.execPath, [wrapper, "-", req.provider, req.modelId, req.resumeId ?? ""], {
      stdio: "pipe", cwd: req.cwd,
      env: { ...req.env, START_MS: String(cli.startMs ?? 0), FAULT: cli.fault ?? "" },
    });
    children.push(child);
    return child;
  };
  let chat: ProjectChat;
  const start = (deps: ProjectChatDeps = {}) => {
    chat = new ProjectChat(dataDir, { spawnCli, taskHome: join(root, "tasks"), findProcessesInFolder: async () => ({ status: "ok", processes: [] }), ...deps });
    chats.push(chat);
  };
  start();
  const project = (key: string) => {
    const folder = join(root, key);
    mkdirSync(folder, { recursive: true });
    return { key, folder };
  };
  /** A browser tab on a chat. `opened` settles when the Bridge has answered the request. */
  const open = (target: { key: string; folder: string }, opts: { recover?: boolean } = {}) => {
    const chunks: string[] = [];
    const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(res, {
      destroyed: false, writableLength: 0, socket: { setNoDelay: () => {} }, flushHeaders: () => {}, writeHead: () => res, end: () => {},
      write: (chunk: string) => { chunks.push(chunk); return true; },
    });
    const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
    const snapshots = () => events().filter((event): event is Snapshot => event.type === "snapshot");
    return {
      opened: chat.stream(target, res as never, opts),
      events, snapshots,
      turnEnded: (from: number, state = "finished") =>
        eventually(() => events().slice(from).find((event) => event.type === "turn" && event.state === state), `a turn to be ${state}`),
      /** The transcript as the page shows it: the last snapshot, with every message event since applied. */
      shown: () => {
        let rows: { id: string; role: string; text: string }[] = [];
        for (const event of events()) {
          if (event.type === "snapshot") rows = event.messages.map(({ id, role, text }) => ({ id, role, text }));
          else if (event.type === "message") {
            const { id, role, text } = event.message;
            const at = rows.findIndex((row) => row.id === id);
            const next = at >= 0 && event.mode === "append" ? { id, role, text: rows[at]!.text + text } : { id, role, text };
            if (at >= 0) rows[at] = next;
            else rows.push(next);
          }
        }
        return rows;
      },
      leave: () => { res.destroyed = true; res.emit("close"); },
    };
  };
  /** A chat on `provider` with one finished turn, saved. */
  const saved = async (key: string, provider: string) => {
    const target = project(key);
    const tab = open(target);
    await tab.opened;
    const model = tab.snapshots()[0]!.models.find(({ id }) => id.startsWith(`${provider}:`))!.id;
    if (provider !== "claude") await chat.edit(target, model);
    const from = tab.events().length;
    chat.send(target, "the first question", []);
    await tab.turnEnded(from);
    tab.leave();
    return { target, model };
  };
  const live = (key: string) => Boolean((chat as unknown as Internals).projects.get(key)?.conversation?.driver);
  const starting = (key: string) => Boolean((chat as unknown as Internals).projects.get(key)?.opening);
  return {
    get chat() { return chat; },
    spawns, children, open, saved, live, starting,
    cli: (next: Cli) => { cli = next; },
    restart: async (deps?: ProjectChatDeps) => { await chat.dispose(); spawns.length = 0; start(deps); },
    sessionId: (key: string) => (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, { sessionId?: string }>)[key]!.sessionId,
  };
}

describe("opening a saved chat whose CLI is not running", () => {
  for (const provider of ["codex", "antigravity"]) {
    it(`shows a ${provider} chat as it was saved before its CLI is up, then makes it live in place`, async () => {
      const w = world();
      const { target, model } = await w.saved("alpha", provider);
      const session = w.sessionId("alpha")!;
      await w.restart();
      w.cli({ startMs: 400 });

      const tab = w.open(target);
      await tab.opened;
      // On screen while the CLI is still starting.
      expect(w.live("alpha")).toBe(false);
      const [first] = tab.snapshots();
      expect(first!.messages.map(({ role, text }) => [role, text])).toEqual(expect.arrayContaining([["user", "the first question"]]));
      expect(first!.messages.some(({ role }) => role === "assistant")).toBe(true);
      expect(first!.model).toBe(model);
      expect(first!.turnId).toBeNull();

      // The CLI comes up behind it: one start, resuming the saved session.
      await eventually(() => w.live("alpha"), "the CLI to come up");
      expect(w.spawns).toEqual([{ provider, resumeId: session }]);
      // The live conversation is the one already on screen, so the tab is sent nothing more: the
      // transcript does not travel twice.
      expect(tab.events()).toHaveLength(1);
      // What a tab opened now is sent, the live conversation, is what the first tab was shown.
      const later = w.open(target);
      await later.opened;
      const [second] = later.snapshots();
      expect(second!.messages).toEqual(first!.messages);
      expect(second!.models).toEqual(first!.models);
      expect([second!.model, second!.effort, second!.context]).toEqual([first!.model, first!.effort, first!.context]);
      later.leave();

      // Live without a reload: a reply streams into the same tab, from the same process.
      const from = tab.events().length;
      w.chat.send(target, "a second question", []);
      await tab.turnEnded(from);
      expect(tab.shown().slice(-2).map(({ role }) => role)).toEqual(["user", "assistant"]);
      expect(w.spawns).toHaveLength(1);
    });
  }

  it("delivers a message sent before the CLI is up, once, in order, on the one CLI that was started", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    const session = w.sessionId("alpha")!;
    await w.restart();
    w.cli({ startMs: 400 });

    const tab = w.open(target);
    await tab.opened;
    expect(w.live("alpha")).toBe(false);
    w.chat.send(target, "[fake:echo-prompt] sent at once", []);
    await tab.turnEnded(0);

    const rows = tab.shown();
    const sent = rows.findIndex(({ role, text }) => role === "user" && text === "[fake:echo-prompt] sent at once");
    expect(rows.filter(({ text }) => text === "[fake:echo-prompt] sent at once")).toHaveLength(1);
    expect(rows.slice(0, sent).some(({ text }) => text === "the first question")).toBe(true);
    expect(rows[sent + 1]).toMatchObject({ role: "assistant" });
    expect(rows[sent + 1]!.text).toContain("PROMPT=");
    expect(rows[sent + 1]!.text).toContain("sent at once");
    // The session it resumed still knows the conversation: nothing was handed over again.
    expect(rows[sent + 1]!.text).not.toContain("the first question");
    expect(w.spawns).toEqual([{ provider: "codex", resumeId: session }]);
    expect(tab.events().some((event) => event.type === "error")).toBe(false);
    // The turn that began while the CLI was starting is followed without the transcript being sent again.
    expect(tab.snapshots()).toHaveLength(1);
  });

  it("sends the whole live conversation to a tab that was not shown the saved one", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart({ idleDriverTimeoutMs: 150 });
    // An older tab: it saw the chat live, and stays open while the idle CLI is closed under it.
    const older = w.open(target);
    await older.opened;
    await eventually(() => w.live("alpha"), "the CLI to come up");
    await eventually(() => !w.live("alpha"), "the idle CLI to be closed");
    const before = older.snapshots().length;

    w.cli({ startMs: 200 });
    const tab = w.open(target);
    await tab.opened;
    await eventually(() => w.live("alpha"), "the CLI to come up again");
    // The new tab holds the saved conversation and is sent nothing more; the older one, whose view nothing
    // vouches for, is sent the conversation whole, as it always was.
    expect(tab.events()).toHaveLength(1);
    expect(older.snapshots()).toHaveLength(before + 1);
    expect(older.snapshots().at(-1)!.messages).toEqual(tab.snapshots()[0]!.messages);
  });

  it("takes a mid-turn message and Stop on a chat that went live behind its saved conversation", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    w.cli({ startMs: 200 });
    const tab = w.open(target);
    await tab.opened;

    w.chat.send(target, "wait", []);
    await eventually(() => tab.shown().some(({ text }) => text === "codex-partial"), "the reply to start");
    w.chat.send(target, "one more thing", []);
    await eventually(() => tab.shown().some(({ text }) => text.includes("codex-saw:one more thing")), "the mid-turn message to be taken");
    const running = tab.events().find((event) => event.type === "turn" && event.state === "running");
    w.chat.cancel(target, (running as { turnId: string }).turnId);
    await tab.turnEnded(0, "interrupted");
    expect(w.spawns).toHaveLength(1);
  });

  it("says in the conversation why a CLI could not start, and starts it again on the next message", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    w.cli({ fault: "exit", startMs: 100 });

    const tab = w.open(target);
    // The open is answered with the saved conversation, not refused.
    await tab.opened;
    expect(tab.snapshots()[0]!.messages.some(({ text }) => text === "the first question")).toBe(true);
    const error = await eventually(() => tab.events().find((event) => event.type === "error"), "the failure to be said");
    expect(error).toEqual({ type: "error", message: "Project chat is unavailable: Codex exited with code 7: this CLI is not signed in" });
    expect(tab.events().filter((event) => event.type === "error")).toHaveLength(1);
    // The conversation is still the saved one, and nothing is left starting.
    expect(tab.snapshots()).toHaveLength(1);
    expect(w.live("alpha")).toBe(false);

    // Reconnect waits for the CLI, so its failure is still the answer to the request.
    await expect(w.open(target, { recover: true }).opened).rejects.toMatchObject({
      status: 503, message: "Project chat is unavailable: Codex exited with code 7: this CLI is not signed in",
    });

    // Once the CLI can start, the next message starts it and is answered.
    w.cli({});
    const from = tab.events().length;
    w.chat.send(target, "[fake:echo-prompt] after the failure", []);
    await tab.turnEnded(from);
    expect(tab.shown().at(-1)!.text).toContain("after the failure");
  });

  it("reports a shared failed start once to each tab, including on a later retry", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    w.cli({ fault: "exit", startMs: 200 });
    const first = w.open(target);
    await first.opened;
    const second = w.open(target);
    await second.opened;
    expect(w.starting("alpha")).toBe(true);
    const errors = (tab: typeof first) => tab.events().filter((event) => event.type === "error");
    await eventually(() => errors(second).length > 0, "both tabs to see the failed start");
    expect(w.spawns).toHaveLength(1);
    expect(errors(first)).toHaveLength(1);
    expect(errors(second)).toEqual(errors(first));

    const retry = w.open(target);
    await retry.opened;
    await eventually(() => errors(retry).length > 0, "the retry to report its own failure");
    expect(w.spawns).toHaveLength(2);
    expect(errors(retry)).toHaveLength(1);
    expect(errors(first)).toHaveLength(2);
    expect(errors(second)).toEqual(errors(first));
  });

  it("says a failed start once when a message was waiting for it: the turn reports it", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    w.cli({ fault: "exit", startMs: 200 });
    const tab = w.open(target);
    await tab.opened;
    w.chat.send(target, "sent into a CLI that will not start", []);
    await tab.turnEnded(0, "failed");
    await pause(50);
    const errors = tab.events().filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect((errors[0] as { message: string }).message).toContain("this CLI is not signed in");
  });

  it("shows the saved conversation of a chat whose CLI never answers, and says so when that CLI ends", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    w.cli({ fault: "silent" });
    const tab = w.open(target);
    await tab.opened;
    expect(tab.snapshots()[0]!.messages.some(({ text }) => text === "the first question")).toBe(true);
    await pause(300);
    expect(w.live("alpha")).toBe(false);
    expect(tab.snapshots()).toHaveLength(1);
    expect(w.spawns).toHaveLength(1);
    expect(tab.events().some((event) => event.type === "error")).toBe(false);
    // The handshake has its own time limit, after which the CLI is closed. Here the process is ended instead.
    w.children.at(-1)!.kill();
    const error = await eventually(() => tab.events().find((event) => event.type === "error"), "the failure to be said");
    expect((error as { message: string }).message).toMatch(/^Project chat is unavailable/);
    expect(tab.snapshots()).toHaveLength(1);
  });

  it("opens ten chats at once without waiting, and still keeps only the allowed number of idle CLIs", async () => {
    const w = world();
    const keys = Array.from({ length: 10 }, (_, i) => `chat-${i}`);
    const targets = [];
    for (const key of keys) targets.push((await w.saved(key, "codex")).target);
    await w.restart({ maxIdleDrivers: 4 });
    w.cli({ startMs: 300 });

    const tabs = targets.map((target) => w.open(target));
    await Promise.all(tabs.map((tab) => tab.opened));
    // Every conversation is on screen before any CLI is up.
    expect(tabs.every((tab) => tab.snapshots().length === 1)).toBe(true);
    expect(keys.some((key) => w.live(key))).toBe(false);

    await eventually(() => w.spawns.length === 10 && !keys.some((key) => w.starting(key)), "every chat to come up");
    expect(tabs.every((tab) => tab.snapshots().length === 1)).toBe(true);
    await pause(100);
    // As before this change, the chat that came up last is not counted until the next check of the limit,
    // which a tab closing is.
    expect(keys.filter((key) => w.live(key)).length).toBeLessThanOrEqual(5);
    tabs[keys.findIndex((key) => w.live(key))]!.leave();
    expect(keys.filter((key) => w.live(key)).length).toBeLessThanOrEqual(4);
    // A CLI closed for the limit is closed quietly, as an idle one always was.
    expect(tabs.some((tab) => tab.events().some((event) => event.type === "error"))).toBe(false);
  });

  it("closes the CLI it started behind a chat after the idle time, saying nothing", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart({ idleDriverTimeoutMs: 150 });
    const tab = w.open(target);
    await tab.opened;
    await eventually(() => w.live("alpha"), "the CLI to come up");
    await eventually(() => !w.live("alpha"), "the idle CLI to be closed");
    expect(tab.events().some((event) => event.type === "error")).toBe(false);
  });

  it("attaches a second tab to a turn that is already running, as before", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    const first = w.open(target);
    await first.opened;
    w.chat.send(target, "wait", []);
    await eventually(() => first.shown().some(({ text }) => text === "codex-partial"), "the reply to start");

    const second = w.open(target);
    await second.opened;
    const [snapshot] = second.snapshots();
    expect(snapshot!.turnId).toBeTruthy();
    expect(snapshot!.messages.at(-1)!.text).toBe("codex-partial");
    expect(w.spawns).toHaveLength(1);
    const running = first.events().find((event) => event.type === "turn" && event.state === "running");
    w.chat.cancel(target, (running as { turnId: string }).turnId);
    await second.turnEnded(0, "interrupted");
  });

  it("joins a start that is already under way instead of starting a second CLI", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "codex");
    await w.restart();
    w.cli({ startMs: 300 });
    const first = w.open(target);
    await first.opened;
    const second = w.open(target);
    await second.opened;
    expect(second.snapshots()[0]!.messages).toEqual(first.snapshots()[0]!.messages);
    await eventually(() => w.live("alpha"), "the CLI to come up");
    expect(w.spawns).toHaveLength(1);
    // Both hold the saved conversation, so neither is sent it again.
    expect([first.events().length, second.events().length]).toEqual([1, 1]);
  });

  it("opens a Claude chat as before: live when the open returns, with no process started", async () => {
    const w = world();
    const { target } = await w.saved("alpha", "claude");
    await w.restart();
    const tab = w.open(target);
    await tab.opened;
    expect(w.live("alpha")).toBe(true);
    expect(tab.snapshots()).toHaveLength(1);
    expect(tab.snapshots()[0]!.messages.some(({ text }) => text === "the first question")).toBe(true);
    await pause(100);
    expect(tab.snapshots()).toHaveLength(1);
    expect(w.spawns).toHaveLength(0);
  });

  it("waits for the CLI, as before, for a chat that has never been saved", async () => {
    const w = world();
    const tab = w.open({ key: "new", folder: tempDir() });
    await tab.opened;
    expect(w.live("new")).toBe(true);
    expect(tab.snapshots()).toHaveLength(1);
  });
});
