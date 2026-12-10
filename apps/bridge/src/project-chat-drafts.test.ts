import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAIN_SESSION, ProjectChat, ProjectChatError } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { PROJECT_CHAT_PATHS, allowedMethodsFor } from "./routes-table.js";
import type { GitRunner } from "./sessions/worktree.js";

const dirs: string[] = [];
function tempDir(prefix = "meridian-draft-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  const git = (args: string[]) => execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "v1\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-m", "initial"]);
  return git(["rev-parse", "HEAD"]);
}

function fakeClaudeSpawn(onStdinLine?: (line: string) => void): ChatSpawnFn {
  return () => {
    const child = new EventEmitter() as ReturnType<ChatSpawnFn>;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      pid: 42424,
      killed: false,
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
        if (!line.trim()) continue;
        onStdinLine?.(line);
        try {
          const parsed = JSON.parse(line) as { type?: string };
          if (parsed.type === "user") {
            stdout.write(JSON.stringify({
              type: "system",
              subtype: "init",
              session_id: "cli-sess-1",
            }) + "\n");
            stdout.write(JSON.stringify({
              type: "assistant",
              message: { content: [{ type: "text", text: "Started working on the draft." }] },
            }) + "\n");
            stdout.write(JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: "cli-sess-1",
            }) + "\n");
          }
        } catch {
          // ignore non-JSON
        }
      }
    });
    return child;
  };
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("ProjectChat draft tasks", () => {
  it("registers draft and start routes in PROJECT_CHAT_PATHS", () => {
    expect(PROJECT_CHAT_PATHS).toContain("/project-chat/session/draft");
    expect(PROJECT_CHAT_PATHS).toContain("/project-chat/session/start");
    expect(allowedMethodsFor("/project-chat/session/draft")).toBe("POST");
    expect(allowedMethodsFor("/project-chat/session/start")).toBe("POST");
  });

  it("creates, updates, streams safely, blocks send, and closes a draft without git or CLI", async () => {
    const dataDir = tempDir("meridian-draft-data-");
    const taskHome = tempDir("meridian-draft-home-");
    const projectDir = tempDir("meridian-draft-proj-");
    const gitSpy = vi.fn<GitRunner>(async () => {
      throw new Error("git must not be called for draft create/update/close");
    });
    const prepareSpy = vi.fn(async () => ({ copied: [], linked: [] }));
    const spawnSpy = vi.fn<ChatSpawnFn>(() => {
      throw new Error("spawnCli must not be called for draft sessions");
    });

    const chat = new ProjectChat(dataDir, {
      taskHome,
      git: gitSpy,
      prepare: prepareSpy,
      spawnCli: spawnSpy,
    });
    try {
      const created = await chat.createSession(
        { key: "proj-a", folder: projectDir },
        { title: "Queued follow-up", draft: true, prompt: "Implement CSV export." },
      );
      expect(created.draft).toBe(true);
      expect(created.draftPrompt).toBe("Implement CSV export.");
      expect(created.branch).toBeNull();
      expect(created.folder).toBeNull();
      expect(created.commits).toBe(0);
      expect(created.pr).toBeNull();
      expect(created.landed).toBe(false);
      expect(gitSpy).not.toHaveBeenCalled();
      expect(prepareSpy).not.toHaveBeenCalled();
      expect(spawnSpy).not.toHaveBeenCalled();

      // Persisted and listed cleanly.
      const listed = await chat.listSessions("proj-a");
      const found = listed.find((s) => s.id === created.id);
      expect(found?.draft).toBe(true);
      expect(found?.draftPrompt).toBe("Implement CSV export.");

      // Update draft title, prompt, and model.
      const updated = await chat.updateDraft(
        { key: "proj-a" },
        created.id,
        { title: "CSV export v2", prompt: "Add streaming CSV export.", model: created.model },
      );
      expect(updated.title).toBe("CSV export v2");
      expect(updated.draftPrompt).toBe("Add streaming CSV export.");
      expect(updated.draft).toBe(true);

      // Updating a non-draft session (main) returns 409.
      await expect(chat.updateDraft({ key: "proj-a" }, MAIN_SESSION, { title: "Nope" }))
        .rejects.toMatchObject({ status: 409 });

      // Stream on a draft returns a passive snapshot without spawning a CLI child.
      const chunks: string[] = [];
      const fakeRes = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableLength: 0,
        writeHead: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn((chunk: string) => { chunks.push(chunk); return true; }),
        end: vi.fn(),
        destroy: vi.fn(),
      }) as unknown as ServerResponse;
      await chat.stream({ key: "proj-a", folder: projectDir, session: created.id }, fakeRes);
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(chunks.length).toBe(1);
      const snap = JSON.parse(chunks[0]!) as { type: string; messages: unknown[]; turnId: string | null };
      expect(snap.type).toBe("snapshot");
      expect(snap.messages).toEqual([]);
      expect(snap.turnId).toBeNull();

      // Send on a draft is refused with 409 without spawning a CLI child.
      expect(() => chat.send({ key: "proj-a", folder: projectDir, session: created.id }, "Hello", []))
        .toThrowError(ProjectChatError);
      try {
        chat.send({ key: "proj-a", folder: projectDir, session: created.id }, "Hello", []);
      } catch (err) {
        expect((err as ProjectChatError).status).toBe(409);
      }
      expect(spawnSpy).not.toHaveBeenCalled();

      // Closing a draft removes it from the store without calling git.
      await chat.closeSession({ key: "proj-a", folder: projectDir }, created.id);
      expect(gitSpy).not.toHaveBeenCalled();
      const afterClose = await chat.listSessions("proj-a");
      expect(afterClose.find((s) => s.id === created.id)).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  });

  it("starts a draft by cutting a worktree from current HEAD, running prepare, clearing draft, and dispatching the prompt", async () => {
    const dataDir = tempDir("meridian-draft-start-data-");
    const taskHome = tempDir("meridian-draft-start-home-");
    const repoDir = tempDir("meridian-draft-start-repo-");
    initGitRepo(repoDir);

    const prepareSpy = vi.fn(async () => ({ copied: [], linked: [] }));
    const receivedPrompts: string[] = [];
    const spawnSpy = vi.fn<ChatSpawnFn>(fakeClaudeSpawn((line) => {
      try {
        const msg = JSON.parse(line) as { type?: string; message?: { content?: string | Array<{ text?: string }> } };
        if (msg.type === "user") {
          const content = msg.message?.content;
          const text = typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content.map((c) => c.text ?? "").join("")
              : "";
          receivedPrompts.push(text);
        }
      } catch {
        // ignore
      }
    }));

    const chat = new ProjectChat(dataDir, {
      taskHome,
      prepare: prepareSpy,
      spawnCli: spawnSpy,
    });
    try {
      const draft = await chat.createSession(
        { key: "proj-b", folder: repoDir },
        { title: "Add draft export", draft: true, prompt: "Initial draft prompt." },
      );
      expect(draft.draft).toBe(true);
      expect(spawnSpy).not.toHaveBeenCalled();

      // Advance main HEAD *after* creating the draft — starting must cut from this newer HEAD.
      writeFileSync(join(repoDir, "latest.txt"), "from-latest-main\n", "utf8");
      execFileSync("git", ["add", "latest.txt"], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "advance main"], { cwd: repoDir });

      const started = await chat.startDraft(
        { key: "proj-b", folder: repoDir },
        draft.id,
        { title: "Add draft export final", prompt: "Build the final export feature." },
      );

      expect(started.id).toBe(draft.id);
      expect(started.draft).toBeUndefined();
      expect(started.draftPrompt).toBeUndefined();
      expect(started.title).toBe("Add draft export final");
      expect(started.branch).toMatch(/^task\//);
      expect(started.folder).toBeTruthy();
      expect(existsSync(started.folder!)).toBe(true);
      // Worktree was cut from current HEAD (includes latest.txt).
      expect(readFileSync(join(started.folder!, "latest.txt"), "utf8").trim()).toBe("from-latest-main");
      expect(prepareSpy).toHaveBeenCalledOnce();

      // Wait for the opening turn to dispatch and finish.
      await vi.waitFor(() => expect(receivedPrompts.length).toBeGreaterThan(0), { timeout: 5000 });
      expect(receivedPrompts[0]).toContain("Build the final export feature.");
      expect(spawnSpy).toHaveBeenCalledOnce();

      // Starting an already-started task returns 409.
      await expect(chat.startDraft({ key: "proj-b", folder: repoDir }, draft.id))
        .rejects.toMatchObject({ status: 409 });

      // Wait for turn to settle before dispose.
      await vi.waitFor(() => expect(chat.activeTurns).toBe(0), { timeout: 5000 });
    } finally {
      await chat.dispose();
    }
  });
});
