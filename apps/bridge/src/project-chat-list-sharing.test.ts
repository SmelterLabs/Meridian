import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function chatWithOneProject(): ProjectChat {
  const dataDir = mkdtempSync(join(tmpdir(), "meridian-chat-list-"));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify({
    alpha: { provider: "claude", model: "claude:claude-opus-5-5", sessionId: "s-main", messages: [], updatedAt: "2026-12-07T00:00:00.000Z" },
  }), "utf8");
  return new ProjectChat(dataDir);
}

describe("task list reads asked for at the same time", () => {
  it("share one read of a project while it runs, and read again once it has finished", async () => {
    const chat = chatWithOneProject();
    try {
      const first = chat.listSessions("alpha");
      expect(chat.listSessions("alpha")).toBe(first);
      // Another project's list is its own read.
      expect(chat.listSessions("beta")).not.toBe(first);
      const rows = await first;
      const later = chat.listSessions("alpha");
      expect(later).not.toBe(first);
      expect(await later).toEqual(rows);
    } finally {
      await chat.dispose();
    }
  });

  it("do not hand a read that began before a change to a caller that asks after it", async () => {
    const chat = chatWithOneProject();
    try {
      const before = chat.listSessions("alpha");
      chat.listChanged();
      const after = chat.listSessions("alpha");
      expect(after).not.toBe(before);
      // Callers that ask after the change share the newer read.
      expect(chat.listSessions("alpha")).toBe(after);
      await Promise.all([before, after]);
    } finally {
      await chat.dispose();
    }
  });

  it("starts a fresh read after automation activity changes while a read is running", async () => {
    const chat = chatWithOneProject();
    try {
      const before = chat.listSessions("alpha");
      chat.setAutomationActivity("alpha", "task-1", { state: "reviewing" });
      const after = chat.listSessions("alpha");
      expect(after).not.toBe(before);
      await Promise.all([before, after]);
    } finally {
      await chat.dispose();
    }
  });
});
