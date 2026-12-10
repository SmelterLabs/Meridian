import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import { ProjectChatStore, TRANSCRIPTS_DIR_NAME, transcriptFileName } from "./project-chat/store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "meridian-chat-recovery-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("ProjectChat startup recovery for orphaned running tool calls", () => {
  it("normalizes stuck running/pending tool calls during legacy store migration, appends the restart notice, and persists once", async () => {
    const dataDir = makeTempDir();
    const storePath = join(dataDir, "project-chat.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        "demo\u0000sess-crash": {
          provider: "claude",
          model: "claude:claude-opus-4-6",
          sessionId: "cli-1",
          project: "demo",
          session: "sess-crash",
          kind: "task",
          title: "Crashed task",
          messages: [
            { id: "m1", role: "user", text: "Run tests" },
            { id: "t1", role: "tool", title: "Bash", status: "running", text: "pnpm test" },
            { id: "t2", role: "tool", title: "Read", status: "pending", text: "file.ts" },
          ],
        },
        "demo\u0000sess-clean": {
          provider: "claude",
          model: "claude:claude-opus-4-6",
          sessionId: "cli-2",
          project: "demo",
          session: "sess-clean",
          kind: "task",
          title: "Clean task",
          messages: [
            { id: "m2", role: "user", text: "Hello" },
            { id: "t3", role: "tool", title: "Read", status: "completed", text: "ok" },
            { id: "a1", role: "assistant", text: "Done." },
          ],
        },
      }),
    );

    const chat = new ProjectChat(dataDir);
    await chat.listSessions("demo");

    const crashFile = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName("demo\u0000sess-crash"));
    const crashed = JSON.parse(readFileSync(crashFile, "utf8")) as Array<{ id: string; role: string; status?: string; text: string }>;
    expect(crashed).toHaveLength(4);
    expect(crashed[1]).toMatchObject({ id: "t1", role: "tool", status: "interrupted" });
    expect(crashed[2]).toMatchObject({ id: "t2", role: "tool", status: "interrupted" });
    expect(crashed[3]).toMatchObject({
      role: "notice",
      status: "interrupted",
      text: expect.stringContaining("Interrupted by Bridge restart"),
    });

    const cleanFile = join(dataDir, TRANSCRIPTS_DIR_NAME, transcriptFileName("demo\u0000sess-clean"));
    const clean = JSON.parse(readFileSync(cleanFile, "utf8")) as Array<{ id: string; role: string; status?: string; text: string }>;
    expect(clean).toHaveLength(3);
    expect(clean[1]).toMatchObject({ id: "t3", status: "completed" });

    await chat.dispose();
  });

  it("recovers orphaned running tool calls in split per-session transcript files without duplicating an existing interrupted notice", () => {
    const dataDir = makeTempDir();
    const transcriptsDir = join(dataDir, TRANSCRIPTS_DIR_NAME);
    mkdirSync(transcriptsDir, { recursive: true });
    writeFileSync(
      join(dataDir, "project-chat.json"),
      JSON.stringify({
        "demo\u0000sess-split": {
          provider: "claude",
          model: "claude:claude-opus-4-6",
          sessionId: "cli-3",
          project: "demo",
          session: "sess-split",
          kind: "task",
          title: "Split crashed task",
          messageCount: 2,
          lastAssistantMessageId: null,
        },
        "demo\u0000sess-already": {
          provider: "claude",
          model: "claude:claude-opus-4-6",
          sessionId: "cli-4",
          project: "demo",
          session: "sess-already",
          kind: "task",
          title: "Already noticed",
          messageCount: 3,
          lastAssistantMessageId: null,
        },
      }),
    );

    const splitFile = join(transcriptsDir, transcriptFileName("demo\u0000sess-split"));
    writeFileSync(
      splitFile,
      JSON.stringify([
        { id: "m1", role: "user", text: "Run build" },
        { id: "t1", role: "tool", title: "Bash", status: "running", text: "pnpm build" },
      ]),
    );

    const alreadyFile = join(transcriptsDir, transcriptFileName("demo\u0000sess-already"));
    writeFileSync(
      alreadyFile,
      JSON.stringify([
        { id: "m1", role: "user", text: "Run build" },
        { id: "t1", role: "tool", title: "Bash", status: "running", text: "pnpm build" },
        {
          id: "n1",
          role: "notice",
          status: "interrupted",
          text: "Interrupted by Bridge restart. Send a message or click Resume to continue where this left off.",
        },
      ]),
    );

    const store = new ProjectChatStore(dataDir);
    const splitLoaded = store.getMessages("demo\u0000sess-split");
    expect(splitLoaded).toHaveLength(3);
    expect(splitLoaded[1]).toMatchObject({ id: "t1", role: "tool", status: "interrupted" });
    expect(splitLoaded[2]).toMatchObject({
      role: "notice",
      status: "interrupted",
      text: expect.stringContaining("Interrupted by Bridge restart"),
    });
    const persistedSplit = JSON.parse(readFileSync(splitFile, "utf8")) as Array<{ id: string; role: string; status?: string }>;
    expect(persistedSplit).toHaveLength(3);
    expect(persistedSplit[1]).toMatchObject({ id: "t1", status: "interrupted" });

    const alreadyLoaded = store.getMessages("demo\u0000sess-already");
    expect(alreadyLoaded).toHaveLength(3);
    expect(alreadyLoaded[1]).toMatchObject({ id: "t1", role: "tool", status: "interrupted" });
    expect(alreadyLoaded[2]).toMatchObject({ id: "n1", role: "notice", status: "interrupted" });
    const persistedAlready = JSON.parse(readFileSync(alreadyFile, "utf8")) as Array<{ id: string; role: string; status?: string }>;
    expect(persistedAlready).toHaveLength(3);
    expect(persistedAlready[1]).toMatchObject({ id: "t1", status: "interrupted" });
  });
});
