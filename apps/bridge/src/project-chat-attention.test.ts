import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat, MAIN_SESSION } from "./project-chat.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-chat-attn-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("ProjectChat listSessions unread/attention fields", () => {
  it("reports lastAssistantMessageId for persisted main and secondary project-chat tabs", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify({
      "proj-a": {
        provider: "claude",
        model: "claude:claude-opus-5-5",
        sessionId: "s-main",
        messages: [
          { id: "u1", role: "user", text: "Hi" },
          { id: "a1", role: "assistant", text: "Hello" },
          { id: "t1", role: "tool", title: "Read", status: "completed", text: "ok" },
          { id: "a2", role: "assistant", text: "Done" },
        ],
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      "proj-a\u0000chat-2": {
        provider: "claude",
        model: "claude:claude-opus-5-5",
        sessionId: "s-tab2",
        project: "proj-a",
        session: "chat-2",
        kind: "project-chat",
        title: "Chat 2",
        messages: [
          { id: "u2", role: "user", text: "Only user message" },
        ],
        createdAt: "2026-12-07T00:01:00.000Z",
        updatedAt: "2026-12-07T00:01:00.000Z",
      },
    }), "utf8");

    const chat = new ProjectChat(dataDir);
    try {
      const sessions = await chat.listSessions("proj-a");
      const main = sessions.find((s) => s.id === MAIN_SESSION);
      const tab2 = sessions.find((s) => s.id === "chat-2");
      expect(main?.lastAssistantMessageId).toBe("a2");
      expect(main?.needsAttention).toBeUndefined();
      expect(tab2?.lastAssistantMessageId).toBeNull();
      expect(tab2?.needsAttention).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  });
});
