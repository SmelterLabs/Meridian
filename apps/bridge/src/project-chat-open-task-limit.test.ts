import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isOpenTaskRow, MAX_OPEN_TASKS_PER_PROJECT, MAX_PROJECT_CHAT_TABS, ProjectChat,
} from "./project-chat.js";

const MODEL = "claude:claude-sonnet-5-5";
const PROJECT = "proj";
const dirs: string[] = [];
const chats: ProjectChat[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "v1\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-m", "initial"]);
}

type Row = Record<string, unknown>;

function row(session: string, extra: Row): Row {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    provider: "claude", model: MODEL, sessionId: "", messageCount: 0, lastAssistantMessageId: null,
    project: PROJECT, session, title: session, createdAt: at, updatedAt: at, lastTurnAt: at, ...extra,
  };
}

/** A task with a copy on disk (the folder is never touched by a create). */
const task = (session: string, extra: Row = {}): Row => row(session, {
  root: "/gone/root", folder: `/gone/tasks/${session}`, branch: `task/${session}`, base: "abc", commits: 1, ...extra,
});
const draft = (session: string): Row => row(session, { kind: "task", draft: true, draftPrompt: "Later.", commits: 0 });
const chatTab = (session: string): Row => row(session, { kind: "project-chat" });
const doneTask = (session: string): Row => task(session, { done: true });
const landedTask = (session: string): Row =>
  task(session, { landed: true, done: false, pr: { number: 7, url: "https://example.test/pr/7", state: "merged" } });

function many(count: number, make: (session: string) => Row, prefix: string): Row[] {
  return Array.from({ length: count }, (_, i) => make(`${prefix}-${i}`));
}

/** A ProjectChat over a store seeded with `rows`, and the project (a real git repository) they belong to. */
function seeded(rows: Row[]): { chat: ProjectChat; project: { key: string; folder: string }; dataDir: string } {
  const dataDir = tempDir("meridian-limit-data-");
  const folder = tempDir("meridian-limit-proj-");
  initGitRepo(folder);
  writeFileSync(
    join(dataDir, "project-chat.json"),
    JSON.stringify(Object.fromEntries(rows.map((r) => [`${PROJECT}\u0000${String(r.session)}`, r]))),
    "utf8",
  );
  const chat = new ProjectChat(dataDir, { taskHome: tempDir("meridian-limit-home-") });
  chats.push(chat);
  return { chat, project: { key: PROJECT, folder }, dataDir };
}

afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("open-task limit", () => {
  it("counts drafts and unfinished tasks, and nothing finished or of another kind", () => {
    const open = (r: Row) => isOpenTaskRow(r as Parameters<typeof isOpenTaskRow>[0], PROJECT);
    expect(open(draft("d"))).toBe(true);
    expect(open(task("idle"))).toBe(true);
    expect(open(task("being-made", { creating: true }))).toBe(true);
    // Merged but its copy could not be removed yet: still holds a copy, so still open.
    expect(open(task("merged-unlanded", { pr: { number: 1, url: "u", state: "merged" } }))).toBe(true);
    expect(open(doneTask("done"))).toBe(false);
    expect(open(landedTask("landed"))).toBe(false);
    expect(open(task("landed-legacy", { landed: true }))).toBe(false);
    expect(open(chatTab("tab"))).toBe(false);
    expect(open(row("main", {}))).toBe(false);
    expect(isOpenTaskRow(task("elsewhere") as Parameters<typeof isOpenTaskRow>[0], "other")).toBe(false);
  });

  it("creates a task and a draft in a project with more than the limit of finished tasks", async () => {
    const { chat, project } = seeded([
      ...many(MAX_OPEN_TASKS_PER_PROJECT + 6, doneTask, "done"),
      ...many(MAX_OPEN_TASKS_PER_PROJECT + 6, landedTask, "landed"),
      ...many(2, chatTab, "chat"),
    ]);
    const made = await chat.createSession(project, { title: "Fresh draft", draft: true, prompt: "Do it." });
    expect(made.draft).toBe(true);
    const created = await chat.createSession(project, { title: "Fresh task" });
    expect(created.kind).toBe("task");
    expect(created.branch).toBeTruthy();
    // Nothing finished was removed to make room.
    const listed = await chat.listSessions(PROJECT);
    expect(listed.filter((s) => s.done === true)).toHaveLength(MAX_OPEN_TASKS_PER_PROJECT + 6);
    expect(listed.filter((s) => s.landed)).toHaveLength(MAX_OPEN_TASKS_PER_PROJECT + 6);
  }, 60_000);

  it("refuses a task and a draft at the limit of open tasks, saying how many and what frees a slot", async () => {
    const half = MAX_OPEN_TASKS_PER_PROJECT / 2;
    const { chat, project } = seeded([...many(half, draft, "draft"), ...many(half, task, "open"), ...many(80, doneTask, "done")]);
    const refusal = {
      status: 409,
      message: expect.stringMatching(new RegExp(`has ${MAX_OPEN_TASKS_PER_PROJECT} open tasks.*Mark a task done.*close a task or draft`)),
    };
    await expect(chat.createSession(project, { title: "One too many", draft: true })).rejects.toMatchObject(refusal);
    await expect(chat.createSession(project, { title: "One too many" })).rejects.toMatchObject(refusal);

    // Marking one done frees a slot, without deleting it.
    chat.setSessionDone(project, "open-0", true);
    const made = await chat.createSession(project, { title: "Now it fits", draft: true });
    expect(made.draft).toBe(true);
    await expect(chat.createSession(project, { title: "Full again" })).rejects.toMatchObject(refusal);
    // Deleting a draft frees one too.
    await chat.closeSession(project, "draft-0");
    expect((await chat.createSession(project, { title: "Fits again" })).kind).toBe("task");
  }, 60_000);

  it("keeps extra Project Chat tabs on their own limit, apart from tasks", async () => {
    const { chat, project, dataDir } = seeded(many(MAX_PROJECT_CHAT_TABS, chatTab, "chat"));
    // A full set of tabs does not block a task or a draft ...
    expect((await chat.createSession(project, { title: "Draft beside tabs", draft: true })).draft).toBe(true);
    // ... and only another tab is refused.
    await expect(chat.createSession(project, { title: "One tab too many", projectChat: true })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(`${MAX_PROJECT_CHAT_TABS} extra Project Chat tabs`),
    });
    await chat.closeSession(project, "chat-0");
    expect((await chat.createSession(project, { title: "Tab", projectChat: true })).kind).toBe("project-chat");
    expect(Object.keys(JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as object)).toHaveLength(MAX_PROJECT_CHAT_TABS + 1);
  });

  it("is not blocked by a full set of open tasks when opening a tab", async () => {
    const { chat, project } = seeded(many(MAX_OPEN_TASKS_PER_PROJECT, draft, "draft"));
    expect((await chat.createSession(project, { title: "Tab", projectChat: true })).kind).toBe("project-chat");
  });
});
