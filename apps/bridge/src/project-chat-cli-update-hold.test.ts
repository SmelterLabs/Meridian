/**
 * What a chat, a task and a plan do while their CLI is held for an update: a running reply is left alone,
 * an idle CLI is closed and resumes, and a new turn waits in view, with its message saved, instead of
 * starting. The CLI is the fake one the other chat tests use.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { CliUseRegistry } from "./cli-use.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { parsePersistedMessages, transcriptFileName, TRANSCRIPTS_DIR_NAME } from "./project-chat/store.js";

const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
const MODEL = "claude:claude-sonnet-5-6";
const HOLD_NOTICE = "cli-update-hold";

const dirs: string[] = [];
const chats: ProjectChat[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-cli-hold-"));
  dirs.push(dir);
  return dir;
}

function gitRepo(dir: string): void {
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "v1\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "initial"]);
}

function streamRes(chunks: string[]) {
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually<T>(read: () => T | undefined | false | Promise<T | undefined | false>, what: string, ms = 15_000): Promise<T> {
  for (const until = Date.now() + ms; Date.now() < until;) {
    const got = await read();
    if (got) return got;
    await pause(10);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.dispose();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A Bridge's chat with one task, its stream open, and the record an update uses to hold its CLI. */
async function taskWithStream(options: { planSteps?: { title: string; prompt: string }[] } = {}) {
  const dataDir = tempDir();
  const repo = tempDir();
  gitRepo(repo);
  const registry = new CliUseRegistry();
  let spawned = 0;
  const spawnCli: ChatSpawnFn = (req) => {
    spawned++;
    return spawn(process.execPath, [fixture, req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });
  };
  const chat = new ProjectChat(dataDir, {
    taskHome: tempDir(), spawnCli, cliUse: registry, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
  });
  chats.push(chat);
  const created = await chat.createSession({ key: "alpha", folder: repo }, {
    title: "Held task", model: MODEL, ...(options.planSteps ? { planSteps: options.planSteps } : {}),
  });
  const project = { key: "alpha", folder: created.folder!, session: created.id };
  const key = `alpha\u0000${created.id}`;
  const chunks: string[] = [];
  const res = streamRes(chunks);
  await chat.stream(project, res as never);
  const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
  const turnEnded = (from: number, state = "finished") =>
    eventually(() => events().slice(from).find((event) => event.type === "turn" && event.state === state), `a turn to be ${state}`);
  /** The transcript as the page would show it now: the last snapshot, with every message event since applied. */
  const shown = () => {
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
  };
  const savedTranscript = () => {
    const file = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName(key));
    return existsSync(file) ? parsePersistedMessages(JSON.parse(readFileSync(file, "utf8"))) : [];
  };
  const savedRow = () =>
    (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, { sessionId?: string; plan?: { state: string; steps: { status: string }[] } }>)[key]!;
  return { chat, registry, project, repo, created, res, chunks, events, turnEnded, shown, savedTranscript, savedRow, spawns: () => spawned };
}

describe("ProjectChat while its CLI is held for an update", () => {
  it("closes an idle chat's CLI for the update, and the chat resumes its saved session on the next message", async () => {
    const t = await taskWithStream();
    t.chat.send(t.project, "env", []);
    await t.turnEnded(0);
    const session = t.savedRow().sessionId!;
    expect(session).toBeTruthy();
    expect(t.registry.usage("claude")).toEqual({ replying: 0, idle: 1, reviews: 0, planSteps: 0 });

    // The update closes it the way an idle chat is closed after ten minutes: nothing is said in the chat.
    const before = t.events().length;
    expect(t.registry.closeIdle("claude")).toBe(1);
    await eventually(() => t.registry.open("claude") === 0, "the idle CLI to end");
    expect(t.events().slice(before).some((event) => event.type === "error")).toBe(false);

    const from = t.events().length;
    t.chat.send(t.project, "env", []);
    await t.turnEnded(from);
    // The fake CLI answers with the session it was asked to resume.
    expect(t.shown().at(-1)!.text.split("|").at(-1)).toBe(session);
  });

  it("accepts a message sent while the CLI is held: shown and saved at once, sent when the update is done", async () => {
    const t = await taskWithStream();
    t.chat.send(t.project, "env", []);
    await t.turnEnded(0);
    const session = t.savedRow().sessionId!;

    t.registry.hold("claude", "updating");
    t.registry.closeIdle("claude");
    await eventually(() => t.registry.open("claude") === 0, "the idle CLI to end");
    const spawnsBefore = t.spawns();

    const from = t.events().length;
    t.chat.send(t.project, "the held message", []);
    await eventually(() => t.registry.waitingStarts("claude") === 1, "the turn to wait");
    await pause(150);

    // Accepted and visibly waiting: the message and one line saying why, no error, no reply, no CLI started.
    const since = t.events().slice(from);
    expect(since.some((event) => event.type === "error")).toBe(false);
    expect(since.some((event) => event.type === "turn" && event.state === "running")).toBe(true);
    expect(since.some((event) => event.type === "turn" && event.state !== "running")).toBe(false);
    const waiting = t.shown();
    expect(waiting.at(-2)).toMatchObject({ role: "user", text: "the held message" });
    expect(waiting.at(-1)).toMatchObject({
      id: HOLD_NOTICE, role: "notice",
      text: "Claude is being updated. Anything you send is kept and goes to it when the update is done.",
    });
    expect(t.spawns()).toBe(spawnsBefore);
    // Saved, so it is not lost if the Bridge stops while it waits; the session to resume is untouched.
    expect(t.savedTranscript().filter((message) => message.text === "the held message")).toHaveLength(1);
    expect(t.savedRow().sessionId).toBe(session);

    t.registry.release("claude");
    await t.turnEnded(from);
    const after = t.shown();
    // The line about the update is gone, the message is there once, and it was answered.
    expect(after.some((row) => row.id === HOLD_NOTICE)).toBe(false);
    expect(after.filter((row) => row.text === "the held message")).toHaveLength(1);
    expect(after.at(-1)).toMatchObject({ role: "assistant" });
    expect(t.savedTranscript().filter((message) => message.text === "the held message")).toHaveLength(1);
    expect(t.savedTranscript().some((message) => message.id === HOLD_NOTICE)).toBe(false);
  });

  it("serves a chat's images by reference while its CLI is held, before and after a message is sent into the hold", async () => {
    const t = await taskWithStream();
    const bytes = Buffer.alloc(1500, 6);
    const id = createHash("sha256").update(bytes).digest("hex");
    t.chat.send(t.project, "look", [{ name: "held.png", mediaType: "image/png", base64: bytes.toString("base64") }]);
    await t.turnEnded(0);
    t.registry.hold("claude", "updating");
    t.registry.closeIdle("claude");
    await eventually(() => t.registry.open("claude") === 0, "the idle CLI to end");

    const opened = async () => {
      const chunks: string[] = [];
      await t.chat.stream(t.project, streamRes(chunks) as never, { imageRefs: true });
      const snapshot = JSON.parse(chunks.join("").split("\n")[0]!) as Extract<ProjectChatEvent, { type: "snapshot" }>;
      return snapshot.messages.flatMap((message) => message.images ?? []);
    };
    const reference = { name: "held.png", mediaType: "image/png", bytes: 1500, id, url: `/project-chat/image?project=alpha&session=${t.created.id}&id=${id}` };
    expect(await opened()).toEqual([reference]);
    expect(t.chat.image("alpha", t.created.id, id)?.bytes.equals(bytes)).toBe(true);

    const from = t.events().length;
    t.chat.send(t.project, "the held message", []);
    await eventually(() => t.registry.waitingStarts("claude") === 1, "the turn to wait");
    expect(await opened()).toEqual([reference]);
    expect(t.chat.image("alpha", t.created.id, id)?.bytes.equals(bytes)).toBe(true);

    t.registry.release("claude");
    await t.turnEnded(from);
    expect(t.chat.image("alpha", t.created.id, id)?.bytes.equals(bytes)).toBe(true);
  });

  it("never cuts off a running reply, and holds the turn that follows it on the same live CLI", async () => {
    const t = await taskWithStream();
    t.chat.send(t.project, "[fake:step-slow] first", []);
    await eventually(() => t.registry.usage("claude").replying === 1 && t.spawns() === 1, "the reply to be running");

    // An update is armed mid-reply. The reply is not closed, and is not an idle chat to close.
    t.registry.hold("claude", "waiting");
    expect(t.registry.closeIdle("claude")).toBe(0);
    await t.turnEnded(0);
    expect(t.shown().some((row) => row.role === "assistant" && row.text.includes("the step."))).toBe(true);
    expect(t.events().some((event) => event.type === "error")).toBe(false);

    // The next turn would run on the same, still open, process. It waits instead, and that process is closed.
    const from = t.events().length;
    t.chat.send(t.project, "env", []);
    await eventually(() => t.registry.waitingStarts("claude") === 1, "the next turn to wait");
    await eventually(() => t.registry.open("claude") === 0, "the finished chat's CLI to end");
    expect(t.shown().at(-1)).toMatchObject({ id: HOLD_NOTICE, text: expect.stringContaining("Claude is waiting to update") });
    expect(t.spawns()).toBe(1);

    t.registry.release("claude");
    await t.turnEnded(from);
    expect(t.spawns()).toBe(2);
    expect(t.shown().at(-1)!.role).toBe("assistant");
  });

  it("holds a plan's next step, so an armed update gets its turn between two steps", async () => {
    const t = await taskWithStream({
      planSteps: [{ title: "One", prompt: "[fake:step-slow] one" }, { title: "Two", prompt: "[fake:step-tools] two" }],
    });
    t.chat.startPlan({ key: "alpha", folder: t.repo }, t.created.id);
    await eventually(() => t.registry.usage("claude").replying === 1 && t.spawns() === 1, "step one to be running");
    t.registry.hold("claude", "waiting");

    // Step one finishes by itself; step two is started by the plan and waits.
    await eventually(() => t.savedRow().plan?.steps[0]?.status === "done", "step one to finish");
    await eventually(() => t.registry.waitingStarts("claude") === 1, "step two to wait");
    await eventually(() => t.registry.open("claude") === 0, "the CLI to be free for the update");
    await pause(150);
    expect(t.savedRow().plan!.steps[1]!.status).toBe("running");
    expect(t.spawns()).toBe(1);

    t.registry.release("claude");
    await eventually(() => t.savedRow().plan?.state === "completed", "the plan to complete");
    expect(t.savedRow().plan!.steps.map((step) => step.status)).toEqual(["done", "done"]);
  });

  it("Stop ends a turn that is waiting for the update, and leaves the hold in place", async () => {
    const t = await taskWithStream();
    t.registry.hold("claude", "waiting");
    const from = t.events().length;
    t.chat.send(t.project, "never sent", []);
    const running = await eventually(
      () => t.events().slice(from).find((event) => event.type === "turn" && event.state === "running"), "the turn to start");
    await eventually(() => t.registry.waitingStarts("claude") === 1, "the turn to wait");

    t.chat.cancel(t.project, (running as { turnId: string }).turnId);
    await t.turnEnded(from, "interrupted");
    expect(t.registry.waitingStarts("claude")).toBe(0);
    expect(t.registry.held("claude")).toBe("waiting");
    expect(t.spawns()).toBe(0);
    t.registry.release("claude");
  });

  it("opens a chat whose CLI is held without waiting, says so, and brings it live when the update is done", async () => {
    const t = await taskWithStream();
    t.chat.send(t.project, "env", []);
    await t.turnEnded(0);
    t.registry.hold("claude", "updating");
    t.registry.closeIdle("claude");
    await eventually(() => t.registry.open("claude") === 0, "the idle CLI to end");
    t.res.emit("close");

    // The page is opened again during the update.
    const chunks: string[] = [];
    const opened = await Promise.race([
      t.chat.stream(t.project, streamRes(chunks) as never).then(() => "open" as const),
      pause(3000).then(() => "stuck" as const),
    ]);
    expect(opened).toBe("open");
    const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
    const first = events()[0] as Extract<ProjectChatEvent, { type: "snapshot" }>;
    expect(first.type).toBe("snapshot");
    expect(first.messages.at(-1)).toMatchObject({ id: HOLD_NOTICE, role: "notice" });
    expect(first.messages.some((message) => message.role === "assistant")).toBe(true);
    expect(first.model).toBe(MODEL);
    expect(t.registry.open("claude")).toBe(0);

    t.registry.release("claude");
    const live = await eventually(
      () => events().slice(1).find((event) => event.type === "snapshot") as Extract<ProjectChatEvent, { type: "snapshot" }> | undefined,
      "the chat to come live");
    expect(live.messages.some((message) => message.id === HOLD_NOTICE)).toBe(false);
    expect(live.messages.some((message) => message.role === "assistant")).toBe(true);
  });

  it("stops cleanly with a turn still waiting, keeping its message in the saved transcript", async () => {
    const t = await taskWithStream();
    t.chat.send(t.project, "env", []);
    await t.turnEnded(0);
    t.registry.hold("claude", "waiting");
    t.registry.closeIdle("claude");
    await eventually(() => t.registry.open("claude") === 0, "the idle CLI to end");
    t.chat.send(t.project, "kept across the stop", []);
    await eventually(() => t.registry.waitingStarts("claude") === 1, "the turn to wait");

    // The hold is never released: a Bridge that stops must not wait for it.
    const stopped = await Promise.race([t.chat.dispose().then(() => "stopped" as const), pause(8000).then(() => "stuck" as const)]);
    expect(stopped).toBe("stopped");
    expect(t.registry.waitingStarts("claude")).toBe(0);
    expect(t.savedTranscript().filter((message) => message.text === "kept across the stop")).toHaveLength(1);
  });
});
