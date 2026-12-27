import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  it("freezes shared list and row objects and never leaks a concurrent task mutation into an earlier caller's read", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "meridian-chat-list-"));
    const rootDir = mkdtempSync(join(tmpdir(), "meridian-chat-root-"));
    const copyDir = join(dataDir, "tasks", "alpha", "before-rename-11111111");
    mkdirSync(copyDir, { recursive: true });
    dirs.push(dataDir, rootDir);
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify({
      alpha: { provider: "claude", model: "claude:claude-opus-5-5", sessionId: "s-main", messages: [], updatedAt: "2026-12-07T00:00:00.000Z" },
      "alpha\u000011111111-1111-4111-8111-111111111111": {
        project: "alpha",
        session: "11111111-1111-4111-8111-111111111111",
        kind: "task",
        title: "Before rename",
        provider: "claude",
        model: "claude:claude-opus-5-5",
        root: rootDir,
        folder: copyDir,
        branch: "task/before-rename-11111111",
        commits: 1,
        plan: {
          state: "paused",
          currentStepIndex: 0,
          steps: [
            { id: "step-1", title: "Step one", prompt: "Do step one", status: "pending" },
            { id: "step-2", title: "Step two", prompt: "Do step two", status: "pending" },
          ],
        },
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
    }), "utf8");

    const taskId = "11111111-1111-4111-8111-111111111111";
    let releaseFirstGit = null as (() => void) | null;
    let gitCalls = 0;
    const chat = new ProjectChat(dataDir, {
      git: async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return { code: 0, stdout: `worktree ${copyDir}\nbranch refs/heads/task/before-rename-11111111\n\n`, stderr: "" };
        }
        if (args.includes("status")) {
          gitCalls++;
          if (gitCalls === 1) {
            await new Promise<void>((resolve) => { releaseFirstGit = resolve; });
          }
          return { code: 0, stdout: "# branch.oid 1111111111111111111111111111111111111111\n# branch.head task/before-rename-11111111\n", stderr: "" };
        }
        return { code: 0, stdout: "1\n", stderr: "" };
      },
    });

    try {
      const callerA1 = chat.listSessions("alpha");
      const callerA2 = chat.listSessions("alpha");
      expect(callerA2).toBe(callerA1);
      for (let i = 0; i < 50 && !releaseFirstGit; i++) await new Promise((r) => setTimeout(r, 5));

      // Mutate the task while Caller A's git read is still suspended in flight.
      chat.renameSession({ key: "alpha" }, taskId, "After rename");
      const callerB = chat.listSessions("alpha");
      expect(callerB).not.toBe(callerA1);

      releaseFirstGit?.();
      const [rowsA1, rowsA2, rowsB] = await Promise.all([callerA1, callerA2, callerB]);
      expect(rowsA1).toBe(rowsA2);
      expect(rowsA1.find((r) => r.id === taskId)?.title).toBe("Before rename");
      expect(rowsB.find((r) => r.id === taskId)?.title).toBe("After rename");

      // In-memory mutation attempts by one caller throw and cannot corrupt shared or nested objects.
      expect(() => { (rowsB as unknown as unknown[]).push({}); }).toThrow(TypeError);
      expect(() => { (rowsB[1] as { title: string }).title = "Tampered"; }).toThrow(TypeError);
      expect(() => { (rowsB[1]!.plan!.steps[0] as { title: string }).title = "Tampered step"; }).toThrow(TypeError);
      expect(rowsB.find((r) => r.id === taskId)?.title).toBe("After rename");
      expect(rowsB.find((r) => r.id === taskId)?.plan?.steps[0]?.title).toBe("Step one");
    } finally {
      releaseFirstGit?.();
      await chat.dispose();
    }
  });
});
