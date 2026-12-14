import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatMessage } from "../../../shared/contracts/project-chat.js";
import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { ProjectChat, conversationHandoff } from "./project-chat.js";
import type { ProcessRunner } from "./bounded-spawn.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import {
  PROJECT_CONTEXT_MAX_BYTES, clampUtf8, projectContextBrief, withProjectContext,
} from "./project-chat/context-brief.js";
import { PROJECT_CHAT_PATHS, allowedMethodsFor } from "./routes-table.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import type { GitRunner } from "./sessions/worktree.js";
import { UsageRosterService } from "./usage/roster.js";

const CONTEXT_MARK = "[Meridian] Project context:";
const dirs: string[] = [];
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
  writeFileSync(join(dir, "TECHNICAL-GUIDE.md"), "# Guide\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "initial"]);
}

/** A Claude CLI stand-in: answers every prompt at once and records the text it was given. */
function recordingSpawn(received: string[], delivered?: string[]): ChatSpawnFn {
  return () => {
    const child = new EventEmitter() as ReturnType<ChatSpawnFn>;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    Object.assign(child, {
      stdin, stdout, stderr: new PassThrough(), pid: 42424, killed: false,
      kill() {
        (child as { killed: boolean }).killed = true;
        queueMicrotask(() => child.emit("close", 0, null));
        return true;
      },
    });
    let buf = "";
    stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        let parsed: { type?: string; message?: { content?: string | Array<{ text?: string; source?: { data: string } }> } };
        try { parsed = JSON.parse(line) as typeof parsed; } catch { continue; }
        if (parsed.type !== "user") continue;
        const content = parsed.message?.content;
        if (delivered && Array.isArray(content)) {
          for (const part of content) {
            if (part.source) delivered.push(part.source.data);
            if (part.text?.startsWith("Attached file ")) {
              delivered.push(readFileSync(part.text.slice(part.text.indexOf("): ") + 3)).toString("base64"));
            }
          }
        }
        received.push(typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));
        stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cli-sess-1" }) + "\n");
        stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "The export button lives in the toolbar." }] } }) + "\n");
        stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "cli-sess-1" }) + "\n");
      }
    });
    return child;
  };
}

const refuseGit = () => vi.fn<GitRunner>(async () => { throw new Error("git must not run"); });
const refuseSpawn = () => vi.fn<ChatSpawnFn>(() => { throw new Error("no CLI process may start"); });

/** Gives the project's main Project Chat one finished exchange, then lets go of the store. */
async function seedProjectChat(dataDir: string, taskHome: string, folder: string, key: string, text: string): Promise<void> {
  const chat = new ProjectChat(dataDir, { taskHome, spawnCli: recordingSpawn([]) });
  try {
    chat.send({ key, folder }, text, []);
    await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 5000 });
    expect(chat.projectContext({ key, folder })).toContain(text);
  } finally {
    await chat.dispose();
  }
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("project context brief", () => {
  const message = (role: ProjectChatMessage["role"], text: string, extra: Partial<ProjectChatMessage> = {}): ProjectChatMessage =>
    ({ id: `${role}-${Math.random()}`, role, text, ...extra });

  it("points at the guides that exist and quotes the tail of Project Chat, without tool rows", () => {
    const root = tempDir("meridian-context-");
    writeFileSync(join(root, "AGENTS.md"), "rules\n");
    writeFileSync(join(root, "FEATURE-MAP.md"), "map\n");
    const brief = projectContextBrief(root, [
      message("user", "Where does the export button live?"),
      message("tool", "grep output that must not be copied", { title: "Grep" }),
      message("notice", "Switched to another model", { status: "model" }),
      message("assistant", "In   the toolbar,\nnext to Share."),
    ]);
    expect(brief.startsWith(CONTEXT_MARK)).toBe(true);
    expect(brief).toContain(join(root, "AGENTS.md"));
    expect(brief).toContain(join(root, "FEATURE-MAP.md"));
    expect(brief).not.toContain("TECHNICAL-GUIDE.md");
    expect(brief).toContain("User: Where does the export button live?");
    expect(brief).toContain("Assistant: In the toolbar, next to Share.");
    expect(brief).not.toContain("grep output");
    expect(brief).not.toContain("Switched to");
  });

  it("is empty for a project with no guides and no conversation", () => {
    expect(projectContextBrief(tempDir("meridian-context-"), [])).toBe("");
    expect(withProjectContext("Fix it.", "")).toBe("Fix it.");
  });

  it("never passes the cap, counted in bytes, however long or wide the conversation is", () => {
    const root = tempDir("meridian-context-");
    for (const name of ["AGENTS.md", "TECHNICAL-GUIDE.md", "current-work.md", "FEATURE-MAP.md", "README.md"]) {
      writeFileSync(join(root, name), "x\n");
    }
    // Three bytes a character: a cap counted in characters would let this through at three times the size.
    const wide = Array.from({ length: 400 }, (_, i) => message(i % 2 ? "assistant" : "user", `${i} ${"漢字".repeat(4000)}`));
    const brief = projectContextBrief(root, wide);
    expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(PROJECT_CONTEXT_MAX_BYTES);
    expect(Buffer.byteLength(brief)).toBeGreaterThan(PROJECT_CONTEXT_MAX_BYTES / 2);
    expect(brief).toContain("399 ");
    expect(brief).toContain(join(root, "AGENTS.md"));
    expect(brief).not.toContain("�");

    const ascii = projectContextBrief(root, Array.from({ length: 400 }, (_, i) => message("user", `${i} ${"word ".repeat(20_000)}`)));
    expect(Buffer.byteLength(ascii)).toBeLessThanOrEqual(PROJECT_CONTEXT_MAX_BYTES);
  });

  it("clamps text to a byte length without splitting a character", () => {
    expect(clampUtf8("short", 64)).toBe("short");
    const clamped = clampUtf8("漢".repeat(100), 32);
    expect(Buffer.byteLength(clamped)).toBeLessThanOrEqual(32);
    expect(clamped.endsWith("…")).toBe(true);
    expect(Buffer.from(clamped).toString("utf8")).toBe(clamped);
    expect(clampUtf8("😀😀😀", 8)).toBe("😀…");
  });

  it("leaves the model handoff's transcript section as it was", () => {
    const handoff = conversationHandoff([
      message("user", "First request"),
      message("tool", "tool noise"),
      message("assistant", "First answer"),
      message("notice", "Committed 1 file"),
    ]);
    expect(handoff).toBe(
      "[Meridian] Continuing this conversation in a new CLI session. Prior messages:\n\n" +
      "User: First request\n\nAssistant: First answer\n\nNote: Committed 1 file\n\n[Meridian] New message follows.\n\n",
    );
  });
});

describe("quick task create", () => {
  const image = { name: "issue.png", mediaType: "image/png", base64: "iVBORw0KGgo=" };
  const file = { name: "notes.txt", mediaType: "text/plain", base64: "bm90ZXM=" };

  const named = { exitCode: 0, signal: null, stdout: '[TITLE: "Add CSV export to reports."]', stderr: "", timedOut: false, aborted: false };
  const prompt = "While reviewing the current design, I noticed a few things about reporting.\nAdd CSV export to reports.";
  const quick = { title: "", context: true, draft: true, prompt };

  it("names the whole draft without a task turn, then reloads and starts with that title", async () => {
    const data = tempDir("quick-title-");
    const project = { key: "shop", folder: tempDir("quick-project-") };
    initGitRepo(project.folder);
    const received: string[] = [];
    const delivered: string[] = [];
    const runner = vi.fn<ProcessRunner>(async () => named);
    const deps = { taskHome: tempDir("quick-home-"), draftTitleRunner: runner,
      spawnCli: recordingSpawn(received, delivered), prepare: async () => ({ copied: [], linked: [] }) };
    let chat = new ProjectChat(data, deps);
    try {
      const saved = await chat.createSession(project, { ...quick, attachments: [file] });
      const read = async () => (await chat.listSessions(project.key)).find(row => row.id === saved.id);
      const expected = { title: "Add CSV export to reports", draft: true, draftPrompt: prompt, model: saved.model,
        draftFiles: saved.draftFiles, folder: null, branch: null, running: false, messageCount: 0 };
      await vi.waitFor(async () => expect(await read()).toMatchObject(expected));
      expect(received).toEqual([]);
      expect(readdirSync(deps.taskHome)).toEqual([]);
      const [, args, options] = runner.mock.calls[0]!;
      expect(args).toEqual(expect.arrayContaining(["--tools", "", "--strict-mcp-config"]));
      expect(options?.cwd).not.toBe(project.folder);
      expect(options?.stdin).toContain(JSON.stringify(prompt));
      expect(options?.stdin).not.toContain(file.base64);
      await chat.dispose();
      chat = new ProjectChat(data, deps);
      expect(await read()).toMatchObject(expected);
      expect((await chat.startDraft(project, saved.id)).title).toBe(expected.title);
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 8000 });
      expect(received).toHaveLength(1);
      expect(received[0]).toContain(prompt);
      expect(delivered).toEqual([file.base64]);
      expect((await read())?.title).toBe(expected.title);
    } finally {
      await chat.dispose();
    }
  }, 15000);

  it.each(["failure", "invalid", "edit", "rename", "delete", "prompt"])("keeps the saved draft authoritative on %s", async (action) => {
    const project = { key: "shop", folder: tempDir("quick-project-") };
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const runner = vi.fn<ProcessRunner>(async () => {
      await delayed;
      if (action === "failure") throw new Error("unavailable");
      return action === "invalid" ? { ...named, stdout: "Not a title" } : named;
    });
    const git = refuseGit();
    const spawnCli = refuseSpawn();
    const chat = new ProjectChat(tempDir("quick-title-"), { git, spawnCli, draftTitleRunner: runner });
    try {
      await chat.createSession(project, { ...quick, title: "Explicit" });
      const saved = await chat.createSession(project, quick);
      await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
      if (action === "edit") await chat.updateDraft(project, saved.id, { title: "Manual" });
      if (action === "rename") chat.renameSession(project, saved.id, "Manual");
      if (action === "delete") await chat.closeSession(project, saved.id);
      if (action === "prompt") await chat.updateDraft(project, saved.id, { prompt: "New request" });
      finish();
      await vi.waitFor(() => expect(existsSync(runner.mock.calls[0]![2]!.cwd!)).toBe(false));
      const rows = await chat.listSessions(project.key);
      expect(rows.some(row => row.title === "Explicit")).toBe(true);
      const row = rows.find(item => item.id === saved.id);
      if (action === "delete") expect(row).toBeUndefined();
      else {
        expect(row?.title).toBe(["edit", "rename"].includes(action) ? "Manual" : saved.title);
        expect((await chat.updateDraft(project, saved.id, { title: "Still usable" })).title).toBe("Still usable");
      }
      expect(git).not.toHaveBeenCalled();
      expect(spawnCli).not.toHaveBeenCalled();
    } finally {
      finish();
      await chat.dispose();
    }
  });

  it.each([false, true])("delivers the image and actual file bytes once, including after reload (draft %s)", async (draft) => {
    const data = tempDir("quick-files-");
    const project = { key: "shop", folder: tempDir("quick-repo-") };
    initGitRepo(project.folder);
    const received: string[] = [];
    const delivered: string[] = [];
    const deps = { taskHome: tempDir("quick-home-"), spawnCli: recordingSpawn(received, delivered),
      prepare: async () => ({ copied: [], linked: [] }) };
    let chat = new ProjectChat(data, deps);
    try {
      const request = {
        title: "Inspect", draft, start: !draft, context: true, requestId: "a".repeat(32),
        attachments: draft ? [image, { ...file, name: "remove.txt" }, file] : [image, file],
      };
      const task = await chat.createSession(project, request);
      expect((await chat.createSession(project, request)).id).toBe(task.id);
      if (draft) {
        expect(delivered).toEqual([]);
        expect(JSON.stringify(task)).not.toContain(image.base64);
        expect(readFileSync(join(data, "project-chat.json"), "utf8")).not.toContain(file.base64);
        await chat.dispose();
        chat = new ProjectChat(data, deps);
        const edited = await chat.updateDraft(project, task.id, { prompt: "Inspect both", removeAttachment: 1 });
        expect(edited.draftFiles?.map(item => item.name)).toEqual([image.name, file.name]);
        await chat.dispose();
        chat = new ProjectChat(data, deps);
        await expect(chat.startDraft({ ...project, key: "other" }, task.id)).rejects.toThrow();
        const folder = join(data, "project-chat-draft-files");
        const path = join(folder, readdirSync(folder)[0]!);
        const bytes = readFileSync(path);
        writeFileSync(path, "[]");
        await expect(chat.startDraft(project, task.id)).rejects.toThrow(/missing or damaged/);
        expect(received).toEqual([]);
        writeFileSync(path, bytes);
        const started = await chat.startDraft(project, task.id);
        expect(started.draftFiles).toBeUndefined();
        await expect(chat.startDraft(project, task.id)).rejects.toThrow();
        expect(existsSync(path)).toBe(false);
      }
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 8000 });
      expect(received).toHaveLength(1);
      expect(received[0]).toContain(CONTEXT_MARK);
      if (draft) expect(received[0]).toContain("Inspect both");
      expect(delivered).toEqual([image.base64, file.base64]);
    } finally {
      await chat.dispose();
    }
  }, 15000);

  it("Go creates the worktree task and starts its opening turn with the bounded brief, in one call", async () => {
    const dataDir = tempDir("meridian-quick-data-");
    const taskHome = tempDir("meridian-quick-home-");
    const repo = tempDir("meridian-quick-repo-");
    initGitRepo(repo);
    await seedProjectChat(dataDir, taskHome, repo, "proj", "Where does the export button live?");

    const received: string[] = [];
    const spawnSpy = vi.fn<ChatSpawnFn>(recordingSpawn(received));
    const chat = new ProjectChat(dataDir, { taskHome, spawnCli: spawnSpy, prepare: async () => ({ copied: [], linked: [] }) });
    try {
      const project = { key: "proj", folder: repo };
      const created = await chat.createSession(project, {
        title: "", prompt: "  Make the export button blue.  ", context: true, start: true,
      });
      expect(created.draft).toBeUndefined();
      expect(created.branch).toMatch(/^task\//);
      expect(existsSync(created.folder!)).toBe(true);
      // Returned already running: the opening turn was dispatched by the create call itself.
      expect(created.running).toBe(true);

      await vi.waitFor(() => expect(received.length).toBe(1), { timeout: 5000 });
      const opening = received[0]!;
      expect(opening).toContain("[Meridian] You are a task session");
      const prompt = opening.indexOf("Make the export button blue.");
      const brief = opening.indexOf(CONTEXT_MARK);
      expect(prompt).toBeGreaterThan(-1);
      expect(brief).toBeGreaterThan(prompt);
      expect(Buffer.byteLength(opening.slice(brief))).toBeLessThanOrEqual(PROJECT_CONTEXT_MAX_BYTES);
      expect(opening).toContain("User: Where does the export button live?");
      expect(opening).toContain("Assistant: The export button lives in the toolbar.");
      expect(opening).toContain(join(repo, "TECHNICAL-GUIDE.md"));
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 5000 });

      // The brief is in the task's own transcript, and nowhere in the index.
      const index = readFileSync(join(dataDir, "project-chat.json"), "utf8");
      expect(index).not.toContain(CONTEXT_MARK);
      expect((await chat.listSessions("proj")).find(({ id }) => id === created.id)?.draftContext).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  });

  it("Save as Draft keeps the prompt and the brief with no worktree and no CLI process, then sends both on start", async () => {
    const dataDir = tempDir("meridian-quick-data-");
    const taskHome = tempDir("meridian-quick-home-");
    const repo = tempDir("meridian-quick-repo-");
    initGitRepo(repo);
    await seedProjectChat(dataDir, taskHome, repo, "proj", "Where does the export button live?");

    const project = { key: "proj", folder: repo };
    const gitSpy = refuseGit();
    const spawnSpy = refuseSpawn();
    const prepareSpy = vi.fn(async () => ({ copied: [], linked: [] }));
    const saving = new ProjectChat(dataDir, { taskHome, git: gitSpy, spawnCli: spawnSpy, prepare: prepareSpy });
    let draftId: string;
    let savedContext: string;
    try {
      const draft = await saving.createSession(project, {
        title: "Blue export button", prompt: "Make the export button blue.", draft: true, context: true,
      });
      draftId = draft.id;
      savedContext = draft.draftContext!;
      expect(draft.draft).toBe(true);
      expect(draft.draftPrompt).toBe("Make the export button blue.");
      expect(savedContext.startsWith(CONTEXT_MARK)).toBe(true);
      expect(savedContext).toContain("User: Where does the export button live?");
      expect(Buffer.byteLength(savedContext)).toBeLessThanOrEqual(PROJECT_CONTEXT_MAX_BYTES);
      expect(draft.branch).toBeNull();
      expect(draft.folder).toBeNull();
      expect(draft.running).toBe(false);
      expect(gitSpy).not.toHaveBeenCalled();
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(prepareSpy).not.toHaveBeenCalled();
      expect(existsSync(join(taskHome, "proj"))).toBe(false);

      // Editing the draft's prompt leaves its saved brief alone.
      const edited = await saving.updateDraft(project, draftId, { prompt: "Make the export button teal." });
      expect(edited.draftContext).toBe(savedContext);
    } finally {
      await saving.dispose();
    }

    // The brief survives a restart, and goes out after the prompt when the draft is started.
    const received: string[] = [];
    const chat = new ProjectChat(dataDir, { taskHome, spawnCli: recordingSpawn(received), prepare: prepareSpy });
    try {
      expect((await chat.listSessions("proj")).find(({ id }) => id === draftId)?.draftContext).toBe(savedContext);
      const started = await chat.startDraft(project, draftId);
      expect(started.draft).toBeUndefined();
      expect(started.draftContext).toBeUndefined();
      expect(existsSync(started.folder!)).toBe(true);
      await vi.waitFor(() => expect(received.length).toBe(1), { timeout: 5000 });
      expect(received[0]).toContain(`Make the export button teal.\n\n${savedContext}`);
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 5000 });
      expect(readFileSync(join(dataDir, "project-chat.json"), "utf8")).not.toContain(CONTEXT_MARK);
    } finally {
      await chat.dispose();
    }
  });

  it("clamps a stored brief that is longer than the cap when the index is read", async () => {
    const dataDir = tempDir("meridian-quick-data-");
    const taskHome = tempDir("meridian-quick-home-");
    const folder = tempDir("meridian-quick-proj-");
    const first = new ProjectChat(dataDir, { taskHome, git: refuseGit(), spawnCli: refuseSpawn() });
    const draft = await first.createSession({ key: "proj", folder }, { title: "Later", prompt: "p", draft: true });
    await first.dispose();
    const indexPath = join(dataDir, "project-chat.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as Record<string, Record<string, unknown>>;
    const row = Object.values(index).find((entry) => entry.session === draft.id)!;
    row.draftContext = "漢".repeat(PROJECT_CONTEXT_MAX_BYTES);
    writeFileSync(indexPath, JSON.stringify(index));

    const second = new ProjectChat(dataDir, { taskHome, git: refuseGit(), spawnCli: refuseSpawn() });
    try {
      const read = (await second.listSessions("proj")).find(({ id }) => id === draft.id)!;
      expect(Buffer.byteLength(read.draftContext!)).toBeLessThanOrEqual(PROJECT_CONTEXT_MAX_BYTES);
    } finally {
      await second.dispose();
    }
  });

  it("leaves create calls that ask for neither context nor start as they were", async () => {
    const dataDir = tempDir("meridian-quick-data-");
    const taskHome = tempDir("meridian-quick-home-");
    const repo = tempDir("meridian-quick-repo-");
    initGitRepo(repo);
    await seedProjectChat(dataDir, taskHome, repo, "proj", "Where does the export button live?");

    const received: string[] = [];
    const spawnSpy = vi.fn<ChatSpawnFn>(recordingSpawn(received));
    const chat = new ProjectChat(dataDir, { taskHome, spawnCli: spawnSpy, prepare: async () => ({ copied: [], linked: [] }) });
    try {
      const project = { key: "proj", folder: repo };
      // A draft with prerequisites, as the task helper saves one: no brief is added to it.
      const first = await chat.createSession(project, { title: "Step 1", draft: true, prompt: "One." });
      const draft = await chat.createSession(project, {
        title: "Step 2", draft: true, prompt: "Two.", after: [first.id], condition: "After the release.",
      });
      expect(draft.draftPrompt).toBe("Two.");
      expect(draft.draftContext).toBeUndefined();
      expect(draft.draftDependency).toBeTruthy();

      // A live create with a prompt still starts nothing: the opening turn comes from a later send.
      const live = await chat.createSession(project, { title: "Live task", prompt: "Do the work." });
      expect(live.running).toBe(false);
      expect(existsSync(live.folder!)).toBe(true);
      expect(spawnSpy).not.toHaveBeenCalled();
      chat.send({ key: "proj", folder: live.folder!, session: live.id }, "Do the work.", []);
      await vi.waitFor(() => expect(received.length).toBe(1), { timeout: 5000 });
      expect(received[0]).toContain("Do the work.");
      expect(received[0]).not.toContain(CONTEXT_MARK);
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 5000 });

      // A started draft that was saved without a brief sends only its prompt.
      const started = await chat.startDraft(project, first.id);
      await vi.waitFor(() => expect(received.length).toBe(2), { timeout: 5000 });
      expect(received[1]!.endsWith("One.")).toBe(true);
      expect(started.draftContext).toBeUndefined();
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 5000 });
    } finally {
      await chat.dispose();
    }
  });

  it("refuses start without a prompt, and context with nowhere to go, before making anything", async () => {
    const dataDir = tempDir("meridian-quick-data-");
    const taskHome = tempDir("meridian-quick-home-");
    const folder = tempDir("meridian-quick-proj-");
    const gitSpy = refuseGit();
    const chat = new ProjectChat(dataDir, { taskHome, git: gitSpy, spawnCli: refuseSpawn() });
    try {
      const project = { key: "proj", folder };
      await expect(chat.createSession(project, { title: "t", start: true })).rejects.toMatchObject({ status: 400 });
      await expect(chat.createSession(project, { title: "t", start: true, prompt: "   " })).rejects.toMatchObject({ status: 400 });
      await expect(chat.createSession(project, { title: "t", start: true, draft: true, prompt: "p" })).rejects.toMatchObject({ status: 400 });
      await expect(chat.createSession(project, { title: "t", start: true, projectChat: true, prompt: "p" })).rejects.toMatchObject({ status: 400 });
      await expect(chat.createSession(project, { title: "t", context: true, prompt: "p" })).rejects.toMatchObject({ status: 400 });
      await expect(chat.createSession(project, { title: "t", context: true, projectChat: true })).rejects.toMatchObject({ status: 400 });
      expect(gitSpy).not.toHaveBeenCalled();
      expect(await chat.listSessions("proj")).toHaveLength(1);
    } finally {
      await chat.dispose();
    }
  });
});

describe("quick task routes", () => {
  const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
  const headers = { Authorization: "Bearer test-chat-token", "Content-Type": "application/json" };
  let bridge: BridgeServer | undefined;

  async function startBridge(): Promise<{ base: string; alpha: string; root: string }> {
    const root = tempDir("meridian-quick-bridge-");
    const alpha = join(root, "project-a");
    const homes = [join(root, "claude-home"), join(root, "codex-home")];
    for (const dir of [alpha, ...homes]) mkdirSync(dir, { recursive: true });
    const registryPath = join(root, "registry.json");
    writeFileSync(registryPath, JSON.stringify([{ key: "alpha", folder: alpha }]));
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "task-home") },
      token: "test-chat-token",
      accountManager: new DurableAccountManager(new AccountStore(root)),
      accountBindings: createAccountBindingRegistry([
        { accountId: "claude_personal", home: homes[0]! },
        { accountId: "codex_personal", home: homes[1]! },
      ], { allowlistedRoots: [root] }),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      registryPath,
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
      projectChatSpawn: (req) => spawn(process.execPath, [fixture, req.provider, req.modelId, req.resumeId ?? ""], {
        stdio: "pipe", cwd: req.cwd, env: req.env,
      }),
      findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
    });
    await new Promise<void>((resolve) => bridge!.server.listen(0, "127.0.0.1", resolve));
    return { base: `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}/project-chat`, alpha, root };
  }

  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  it("declares the context route in the route table as a GET", () => {
    expect(PROJECT_CHAT_PATHS).toContain("/project-chat/context");
    expect(allowedMethodsFor("/project-chat/context")).toBe("GET");
  });

  it("serves the brief, and creates a started task or a draft with it over POST /project-chat/session/create", async () => {
    const { base, alpha, root } = await startBridge();
    initGitRepo(alpha);
    const post = (path: string, body: Record<string, unknown>) => fetch(`${base}/${path}`, {
      method: "POST", headers, body: JSON.stringify({ project: "alpha", ...body }), signal: AbortSignal.timeout(8000),
    });
    const sessions = async () => (await (await fetch(`${base}/sessions?project=alpha`, { headers })).json() as {
      sessions: Array<{ id: string; running: boolean; messageCount?: number; draftContext?: string; folder: string | null }>;
    }).sessions;

    const read = await fetch(`${base}/context?project=alpha`, { headers });
    expect(read.status).toBe(200);
    const brief = await read.json() as { context: string; bytes: number; maxBytes: number };
    expect(brief.maxBytes).toBe(PROJECT_CONTEXT_MAX_BYTES);
    expect(brief.bytes).toBe(Buffer.byteLength(brief.context));
    expect(brief.context).toContain(join(alpha, "TECHNICAL-GUIDE.md"));
    expect((await post("context", {})).status).toBe(405);
    expect((await fetch(`${base}/context?project=nope`, { headers })).status).toBe(400);

    for (const bad of [
      { context: "yes", draft: true }, { start: 1, prompt: "p" }, { start: true }, { start: true, prompt: "p", draft: true },
      { context: true, prompt: "p" },
      { draft: true, attachments: [{ name: "../x", mediaType: "text/plain", base64: "" }] },
      { start: true, attachments: [{ name: "empty.png", mediaType: "image/png", base64: "" }] },
      { draft: true, attachments: Array(7).fill({ name: "x", mediaType: "text/plain", base64: "" }) },
      { attachments: [{ name: "x", mediaType: "text/plain", base64: "eA==" }] },
    ]) {
      expect((await post("session/create", { title: "Bad", model: "grok:grok-4.7", ...bad })).status).toBe(400);
    }
    expect(await sessions()).toHaveLength(1);

    const attachment = { name: "notes.txt", mediaType: "text/plain", base64: Buffer.alloc(300_000).toString("base64") };
    expect((await post("session/create", { draft: true, attachments: [
      { ...attachment, base64: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64") },
    ] })).status).toBe(413);
    const go = await post("session/create", { attachments: [attachment], model: "grok:grok-4.7", prompt: "Make the export button blue.", context: true, start: true });
    expect(go.status).toBe(200);
    const { session } = await go.json() as { session: { id: string; running: boolean; folder: string } };
    expect(session.running).toBe(true);
    expect(existsSync(session.folder)).toBe(true);
    await vi.waitFor(async () => {
      const row = (await sessions()).find(({ id }) => id === session.id)!;
      expect(row.running).toBe(false);
      expect(row.messageCount).toBeGreaterThan(1);
    }, { timeout: 8000, interval: 50 });
    const stream = await fetch(`${base}/stream?project=alpha&session=${session.id}`, { headers });
    const reader = stream.body!.getReader();
    let text = "";
    while (!text.includes("\n")) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const snapshot = JSON.parse(text.slice(0, text.indexOf("\n"))) as { messages: ProjectChatMessage[] };
    const opening = snapshot.messages.find(({ role }) => role === "user")!;
    expect(opening.files).toEqual([{ name: attachment.name, mediaType: attachment.mediaType }]);
    expect(opening.text.startsWith("Make the export button blue.\n\n" + CONTEXT_MARK)).toBe(true);
    expect(opening.text).toContain(join(alpha, "TECHNICAL-GUIDE.md"));

    const saved = await post("session/create", { title: "Later", model: "grok:grok-4.7", prompt: "Tidy the toolbar.", context: true, draft: true });
    expect(saved.status).toBe(200);
    const draft = (await saved.json() as { session: { id: string; draft: boolean; draftPrompt: string; draftContext: string; folder: string | null } }).session;
    expect(draft.draft).toBe(true);
    expect(draft.draftPrompt).toBe("Tidy the toolbar.");
    expect(draft.draftContext.startsWith(CONTEXT_MARK)).toBe(true);
    expect(draft.folder).toBeNull();
    expect((await sessions()).find(({ id }) => id === draft.id)?.running).toBe(false);
    expect(existsSync(join(root, "task-home", "alpha"))).toBe(true);
  });
});
