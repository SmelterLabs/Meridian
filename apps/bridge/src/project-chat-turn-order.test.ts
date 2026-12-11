import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { MAIN_SESSION, ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
const spawnCli: ChatSpawnFn = (req) =>
  spawn(process.execPath, [fixture, req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-turn-order-"));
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
async function eventually<T>(read: () => T | undefined | false | Promise<T | undefined | false>, what: string, ms = 8000): Promise<T> {
  for (const until = Date.now() + ms; Date.now() < until;) {
    const got = await read();
    if (got) return got;
    await pause(10);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** The parts of ProjectChat that write a row from outside a turn and have no cheap public route in a test. */
type Internals = {
  loadStore(): Map<string, { pr?: unknown }>;
  markPullRequest(key: string, seen: { conflicted: boolean }): boolean;
  note(key: string, text: string): Promise<void>;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("ProjectChat: the task list's ordering stamp", () => {
  it("moves when a turn starts and when it ends (finished, stopped or failed), and for nothing else", async () => {
    const dataDir = tempDir();
    const repo = tempDir();
    gitRepo(repo);
    const chat = new ProjectChat(dataDir, {
      taskHome: tempDir(), spawnCli, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    });
    try {
      const created = await chat.createSession({ key: "alpha", folder: repo }, { title: "Order me", model: "claude:claude-sonnet-5-5" });
      const project = { key: "alpha", folder: created.folder!, session: created.id };
      const key = `alpha\u0000${created.id}`;
      const row = async () => (await chat.listSessions("alpha")).find(({ id }) => id === created.id)!;
      const saved = () =>
        (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, { lastTurnAt?: string; updatedAt?: string }>)[key]!;
      /** Asserts the stamp is still `at` in the summary and on disk, and that `updatedAt` did move past `since`. */
      const unmoved = async (at: string, since: string) => {
        const now = await row();
        expect(now.lastTurnAt).toBe(at);
        expect(saved().lastTurnAt).toBe(at);
        expect(now.updatedAt! > since).toBe(true);
        return now.updatedAt!;
      };

      const chunks: string[] = [];
      await chat.stream(project, streamRes(chunks) as never);
      const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
      const seen = (from: number, match: (event: ProjectChatEvent) => boolean, what: string) =>
        eventually(() => events().slice(from).find(match), what);
      const turnState = (from: number, state: string) =>
        seen(from, (event) => event.type === "turn" && event.state === state, `a turn to be ${state}`);
      const models = (events()[0] as Extract<ProjectChatEvent, { type: "snapshot" }>).models;

      // A task that has not run a turn yet is ordered by when it was created.
      expect(created.lastTurnAt).toBe(created.createdAt);
      expect(saved().lastTurnAt).toBe(created.createdAt);

      // Renaming it and checking it off change the row, not its place.
      await pause(5);
      chat.renameSession({ key: "alpha" }, created.id, "Order me, renamed");
      let touched = await unmoved(created.createdAt!, created.updatedAt!);
      await pause(5);
      chat.setSessionDone({ key: "alpha" }, created.id, true);
      chat.setSessionDone({ key: "alpha" }, created.id, false);
      touched = await unmoved(created.createdAt!, touched);

      // First turn: the stamp moves as the turn starts, before the CLI has answered anything, and once more
      // when the turn finishes.
      await pause(5);
      let from = events().length;
      chat.send(project, "hello", []);
      const firstStart = (await row()).lastTurnAt!;
      expect(firstStart > created.createdAt!).toBe(true);
      expect(saved().lastTurnAt).toBe(firstStart);
      await turnState(from, "finished");
      const firstEnd = (await row()).lastTurnAt!;
      expect(firstEnd >= firstStart).toBe(true);
      expect(saved().lastTurnAt).toBe(firstEnd);

      // Second turn, left running: streamed text, a message sent mid-turn, the reply to it and the saves a
      // running turn makes every couple of seconds all rewrite `updatedAt` and leave the stamp alone.
      await pause(5);
      from = events().length;
      chat.send(project, "wait", []);
      const running = await turnState(from, "running") as Extract<ProjectChatEvent, { type: "turn" }>;
      const secondStart = (await row()).lastTurnAt!;
      expect(secondStart > firstEnd).toBe(true);
      expect((await row()).running).toBe(true);
      await seen(from, (event) => event.type === "message" && event.message.text.startsWith("partial:"), "streamed text");
      touched = (await row()).updatedAt!;
      await pause(5);
      chat.send(project, "also this", []);
      touched = await unmoved(secondStart, touched);
      await seen(from, (event) => event.type === "message" && event.message.text === "saw:also this", "the mid-turn reply");
      await eventually(async () => (await row()).updatedAt! > touched, "the running turn's own save");
      touched = await unmoved(secondStart, touched);

      // Reads change nothing: the task list poll, the status poll, and a review's progress on the row.
      await chat.projectStatus({ key: "alpha", folder: repo }, created.id);
      let reviewStep = 0;
      chat.setLatestReviewProvider(() => ({ status: "running", step: ++reviewStep }) as never);
      for (let poll = 0; poll < 5; poll++) expect((await row()).lastTurnAt).toBe(secondStart);
      expect(reviewStep).toBeGreaterThan(0);
      chat.setLatestReviewProvider(undefined);
      expect(saved().lastTurnAt).toBe(secondStart);

      // Stopping the turn ends it: the stamp moves once.
      chat.cancel(project, running.turnId);
      await turnState(from, "interrupted");
      const secondEnd = (await row()).lastTurnAt!;
      expect(secondEnd > secondStart).toBe(true);
      expect(saved().lastTurnAt).toBe(secondEnd);

      // Between turns: a model change, a pull request's refreshed state and a line Meridian adds about it.
      touched = (await row()).updatedAt!;
      await pause(5);
      const other = models.find(({ id }) => id.startsWith("claude:") && id !== created.model)!;
      await chat.edit(project, other.id);
      expect((await row()).model).toBe(other.id);
      touched = await unmoved(secondEnd, touched);
      const inner = chat as unknown as Internals;
      inner.loadStore().get(key)!.pr = { number: 7, url: "https://example.test/o/r/pull/7", state: "open" };
      expect(inner.markPullRequest(key, { conflicted: true })).toBe(true);
      expect((await row()).pr).toMatchObject({ number: 7, conflicted: true });
      expect((await row()).lastTurnAt).toBe(secondEnd);
      delete inner.loadStore().get(key)!.pr;
      await pause(5);
      await inner.note(key, "Pull request #7 was closed without being merged.");
      touched = await unmoved(secondEnd, touched);

      // Third turn: tool calls and their results, then a commit when it ends.
      const edited = join(created.folder!, "edited.txt");
      writeFileSync(edited, "one\ntwo\nthree\n", "utf8");
      await pause(5);
      from = events().length;
      chat.send(project, `tools ${edited}`, []);
      const thirdStart = (await row()).lastTurnAt!;
      expect(thirdStart > secondEnd).toBe(true);
      await seen(from, (event) => event.type === "message" && event.message.role === "tool" && event.message.status === "completed", "a tool result");
      expect((await row()).lastTurnAt).toBe(thirdStart);
      await turnState(from, "finished");
      const thirdEnd = (await row()).lastTurnAt!;
      expect(thirdEnd > thirdStart).toBe(true);
      expect((await row()).commits).toBe(1);
      expect(saved().lastTurnAt).toBe(thirdEnd);

      // Fourth turn: the CLI dies. A failed turn has ended too.
      await pause(5);
      from = events().length;
      chat.send(project, "exit", []);
      const fourthStart = (await row()).lastTurnAt!;
      expect(fourthStart > thirdEnd).toBe(true);
      await turnState(from, "failed");
      const fourthEnd = (await row()).lastTurnAt!;
      expect(fourthEnd > fourthStart).toBe(true);
      expect(saved().lastTurnAt).toBe(fourthEnd);
      await eventually(() => chat.activeTurns === 0, "the turn to be over");
    } finally {
      await chat.dispose();
    }
  }, 30_000);

  it("stamps the project's own chat from its first turn, before that chat has a saved row", async () => {
    const dataDir = tempDir();
    const folder = tempDir();
    const chat = new ProjectChat(dataDir, { taskHome: tempDir(), spawnCli });
    try {
      const main = async () => (await chat.listSessions("alpha")).find(({ id }) => id === MAIN_SESSION)!;
      expect((await main()).lastTurnAt).toBeNull();
      const chunks: string[] = [];
      await chat.stream({ key: "alpha", folder }, streamRes(chunks) as never);
      chat.send({ key: "alpha", folder }, "wait", []);
      const started = (await main()).lastTurnAt!;
      expect(started).toBeTruthy();
      await eventually(() => chunks.join("").includes("partial:"), "streamed text");
      expect((await main()).lastTurnAt).toBe(started);
      const saved = (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, { lastTurnAt?: string }>).alpha!;
      expect(saved.lastTurnAt).toBe(started);
    } finally {
      await chat.dispose();
    }
  });

  it("leaves a session saved before the stamp existed without one, and lists it by its last update", async () => {
    const dataDir = tempDir();
    const task = (session: string, extra: Record<string, unknown>) => ({
      provider: "claude", model: "claude:claude-opus-5-5", sessionId: "", messageCount: 0, lastAssistantMessageId: null,
      project: "alpha", session, kind: "task", title: session, draft: true, draftPrompt: "", commits: 0, ...extra,
    });
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify({
      "alpha\u0000old-early": task("old-early", { createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z" }),
      "alpha\u0000old-late": task("old-late", { createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z" }),
      // Updated most recently of all, but its last turn is the oldest thing here.
      "alpha\u0000stamped": task("stamped", {
        createdAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z", lastTurnAt: "2026-12-01T12:00:00.000Z",
      }),
    }), "utf8");
    const chat = new ProjectChat(dataDir, { taskHome: tempDir() });
    try {
      const sessions = (await chat.listSessions("alpha")).filter(({ id }) => id !== MAIN_SESSION);
      expect(sessions.map(({ id, lastTurnAt, updatedAt }) => [id, lastTurnAt, updatedAt])).toEqual([
        ["old-late", null, "2026-12-06T00:00:00.000Z"],
        ["old-early", null, "2026-12-02T00:00:00.000Z"],
        ["stamped", "2026-12-01T12:00:00.000Z", "2026-12-09T00:00:00.000Z"],
      ]);
    } finally {
      await chat.dispose();
    }
  });
});
