import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat, SUMMARY_FIELD_EPOCH_SOURCES, type SummaryFieldEpochSource } from "./project-chat.js";
import { TaskReviewRunner } from "./project-chat/review.js";
import { ReviewSettingsStore } from "./review-settings.js";
import { NEW_INSTALL_TOOL_SETTINGS } from "./tool-settings.js";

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

  it("pushes coalesced list-changed hints only to streams that opted in with list=1", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "meridian-chat-list-"));
    const rootDir = mkdtempSync(join(tmpdir(), "meridian-chat-root-"));
    dirs.push(dataDir, rootDir);
    const draftId = "22222222-2222-4222-8222-222222222222";
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify({
      alpha: { provider: "claude", model: "claude:claude-opus-5-5", sessionId: "s-main", messages: [], updatedAt: "2026-12-07T00:00:00.000Z" },
      [`alpha\u0000${draftId}`]: {
        project: "alpha",
        session: draftId,
        kind: "task",
        draft: true,
        draftPrompt: "Check stream hints",
        title: "Draft before",
        provider: "claude",
        model: "claude:claude-opus-5-5",
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
    }), "utf8");

    const mockStreamResponse = () => {
      const lines: Array<Record<string, unknown>> = [];
      const emitter = new EventEmitter();
      const res = Object.assign(emitter, {
        destroyed: false,
        writableLength: 0,
        writeHead: () => res,
        flushHeaders: () => {},
        write: (chunk: string) => {
          for (const line of String(chunk).split("\n")) {
            if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
          }
          return true;
        },
        end: () => {
          res.destroyed = true;
          emitter.emit("close");
          return res;
        },
        destroy: () => {
          res.destroyed = true;
          emitter.emit("close");
          return res;
        },
      }) as unknown as ServerResponse;
      return { res, lines };
    };

    const chat = new ProjectChat(dataDir);
    const optedIn = mockStreamResponse();
    const plain = mockStreamResponse();
    try {
      await chat.stream({ key: "alpha", folder: rootDir, session: draftId }, optedIn.res, { list: true });
      await chat.stream({ key: "alpha", folder: rootDir, session: draftId }, plain.res);
      expect(optedIn.lines.map((e) => e.type)).toEqual(["snapshot"]);
      expect(plain.lines.map((e) => e.type)).toEqual(["snapshot"]);

      // Synchronous burst of changes to one project coalesces into a single project-scoped list-changed event.
      chat.listChanged("alpha");
      chat.renameSession({ key: "alpha" }, draftId, "Draft after");
      chat.setAutomationActivity("alpha", draftId, { state: "reviewing" });
      await new Promise<void>((resolve) => queueMicrotask(resolve));

      expect(optedIn.lines.slice(1)).toEqual([{ type: "list-changed", project: "alpha" }]);
      expect(plain.lines.slice(1)).toEqual([]);

      // Changes across more than one project (or unscoped) omit `project` so all projects refresh.
      chat.listChanged("alpha");
      chat.listChanged("beta");
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      expect(optedIn.lines.at(-1)).toEqual({ type: "list-changed" });
      expect(plain.lines.slice(1)).toEqual([]);
    } finally {
      optedIn.res.end();
      plain.res.end();
      await chat.dispose();
    }
  });

  it("covers every live in-memory ChatSessionSummary field source and invalidates running reads on each transition", async () => {
    // Applied by the HTTP route after the shared read, not by a chat turn.
    for (const field of ["runningTests", "waitingForTests", "testSlots"] as const) {
      expect(SUMMARY_FIELD_EPOCH_SOURCES[field]).toBe("capacity-ledger");
    }
    const liveCategories = new Set(
      (Object.values(SUMMARY_FIELD_EPOCH_SOURCES) as SummaryFieldEpochSource[]).filter((s) => s.startsWith("live-")),
    );
    expect([...liveCategories].sort()).toEqual([
      "live-automation",
      "live-merging",
      "live-messages",
      "live-permission",
      "live-review",
      "live-turn",
    ]);

    const dataDir = mkdtempSync(join(tmpdir(), "meridian-chat-live-epoch-"));
    const rootDir = mkdtempSync(join(tmpdir(), "meridian-chat-live-root-"));
    const copyDir = join(dataDir, "tasks", "alpha", "live-task-33333333");
    mkdirSync(copyDir, { recursive: true });
    dirs.push(dataDir, rootDir);
    const taskId = "33333333-3333-4333-8333-333333333333";
    // Notice: no "alpha" main row in project-chat.json yet, exercising first-turn live-turn invalidation before stampTurn has a row.
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify({
      [`alpha\u0000${taskId}`]: {
        project: "alpha",
        session: taskId,
        kind: "task",
        title: "Live epoch task",
        provider: "claude",
        model: "claude:claude-opus-5-5",
        root: rootDir,
        folder: copyDir,
        branch: "task/live-task-33333333",
        base: "0000000000000000000000000000000000000000",
        commits: 1,
        pr: { number: 12, url: "https://example.test/o/r/pull/12", state: "open", base: "main" },
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
    }), "utf8");

    let emitCli!: (frame: Record<string, unknown>) => void;
    let onUserPrompt: (() => void) | null = null;
    let holdMerge = null as (() => void) | null;
    let holdNextGitStatus = false;
    let releaseHeldGit = null as (() => void) | null;
    const chat = new ProjectChat(dataDir, {
      mergeRetryDelayMs: 0,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      toolSettings: {
        get: () => NEW_INSTALL_TOOL_SETTINGS,
        autoApproves: () => false,
      },
      spawnCli: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const proc = Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr,
          pid: 4242,
          kill: () => {
            stdin.end();
            stdout.end();
            stderr.end();
            proc.emit("close", 0, null);
            return true;
          },
        }) as unknown as ChildProcessWithoutNullStreams;
        emitCli = (frame) => { stdout.write(JSON.stringify(frame) + "\n"); };
        createInterface({ input: stdin }).on("line", (line) => {
          const msg = JSON.parse(line) as { type?: string };
          if (msg.type === "user") {
            emitCli({ type: "system", subtype: "init", session_id: "live-sess-1", cwd: rootDir });
            onUserPrompt?.();
          }
        });
        return proc;
      },
      git: async (args) => {
        if (args.includes("status")) {
          if (holdNextGitStatus) {
            holdNextGitStatus = false;
            await new Promise<void>((resolve) => { releaseHeldGit = resolve; });
          }
          return { code: 0, stdout: "# branch.oid 1111111111111111111111111111111111111111\n# branch.head task/live-task-33333333\n", stderr: "" };
        }
        if (args[0] === "rev-parse") {
          return { code: 0, stdout: "1111111111111111111111111111111111111111\n", stderr: "" };
        }
        return { code: 0, stdout: "1\n", stderr: "" };
      },
      gh: async (args) => {
        if (args[0] === "pr" && args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({ number: 12, url: "https://example.test/o/r/pull/12", state: "OPEN", baseRefName: "main", headRefOid: "1111111111111111111111111111111111111111", mergeable: "MERGEABLE" }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "merge") {
          await new Promise<void>((resolve) => { holdMerge = resolve; });
          return { code: 1, stdout: "", stderr: "Merge blocked by branch policy" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    const reviewSettings = new ReviewSettingsStore(dataDir);
    const reviews = new TaskReviewRunner(dataDir, reviewSettings, {
      getTask: (p, s) => chat.getTaskForReview(p, s),
      getAvailableModels: async () => [{ id: "claude:claude-opus-5-5", label: "Opus 5.5" }],
      resolveAccountEnv: (provider, cwd, account) => chat.resolveProviderEnv(provider, cwd, account),
      onReviewChanged: (projectKey) => chat.listChanged(projectKey),
    });
    chat.setLatestReviewProvider(
      (p, s, head) => reviews.latestSummary(p, s, head),
      async () => "standard",
      (p, sessions) => reviews.warmSummaries(p, sessions),
    );

    const sendCli = async (frame: Record<string, unknown>) => {
      emitCli(frame);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    const expectFreshReadAfter = async (mutate: () => void | Promise<void>) => {
      holdNextGitStatus = true;
      const before = chat.listSessions("alpha");
      for (let i = 0; i < 40 && !releaseHeldGit; i++) await new Promise((r) => setTimeout(r, 2));
      // Before mutation, concurrent callers genuinely share the suspended in-flight read.
      expect(chat.listSessions("alpha")).toBe(before);
      await mutate();
      const after = chat.listSessions("alpha");
      expect(after).not.toBe(before);
      const release = releaseHeldGit;
      releaseHeldGit = null;
      release?.();
      const [, rows] = await Promise.all([before, after]);
      return rows;
    };

    try {
      // 1. live-turn (start on MAIN_SESSION before any persisted row exists): running becomes true immediately.
      const prompted = new Promise<void>((resolve) => { onUserPrompt = resolve; });
      let rows = await expectFreshReadAfter(() => {
        chat.send({ key: "alpha", folder: rootDir }, "Hello live turn", []);
      });
      expect(rows.find((r) => r.id === "main")?.running).toBe(true);
      await prompted;

      const hints: string[] = [];
      let permSnapshotId: string | null = null;
      const permStream = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableLength: 0,
        writeHead: () => permStream,
        flushHeaders: () => {},
        write: (chunk: string) => {
          for (const line of String(chunk).split("\n")) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as { type?: string; permission?: { id?: string } | null };
            if (parsed.type === "list-changed") hints.push(parsed.type);
            if ((parsed.type === "snapshot" || parsed.type === "permission") && parsed.permission?.id) {
              permSnapshotId = parsed.permission.id;
            }
          }
          return true;
        },
        end: () => permStream,
        destroy: () => permStream,
      }) as unknown as ServerResponse;
      await chat.stream({ key: "alpha", folder: rootDir }, permStream, { list: true });

      // 2. live-permission (permission requested, then auto-cleared by tool completion, then requested & answered):
      rows = await expectFreshReadAfter(() =>
        sendCli({
          type: "control_request",
          request_id: "perm-1",
          request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool-1", input: { command: "echo test" } },
        }),
      );
      expect(rows.find((r) => r.id === "main")?.needsAttention).toBe(true);

      expect(hints.length).toBeGreaterThan(0);
      hints.length = 0;

      // 3. live-messages (new tool call row created before the 2.5 s save timer fires) + permission auto-clear:
      const countBeforeTool = rows.find((r) => r.id === "main")?.messageCount ?? 0;
      rows = await expectFreshReadAfter(() =>
        sendCli({
          type: "assistant",
          message: { id: "m-tool", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "echo test" } }] },
        }),
      );
      expect(rows.find((r) => r.id === "main")?.messageCount).toBe(countBeforeTool + 1);

      expect(hints).toHaveLength(0);

      rows = await expectFreshReadAfter(() =>
        sendCli({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "test", is_error: false }] },
        }),
      );
      expect(rows.find((r) => r.id === "main")?.needsAttention).toBeUndefined();

      expect(hints.length).toBeGreaterThan(0);

      // Explicit user permission answer also invalidates in-flight list reads:
      rows = await expectFreshReadAfter(() =>
        sendCli({
          type: "control_request",
          request_id: "perm-2",
          request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool-2", input: { command: "echo second" } },
        }),
      );
      expect(rows.find((r) => r.id === "main")?.needsAttention).toBe(true);
      expect(permSnapshotId).toBeTruthy();
      rows = await expectFreshReadAfter(() => {
        chat.permission({ key: "alpha", folder: rootDir }, permSnapshotId!, "allow");
      });
      expect(rows.find((r) => r.id === "main")?.needsAttention).toBeUndefined();
      hints.length = 0;

      // First assistant message chunk (live-messages lastAssistantMessageId) before the 2.5 s save timer fires:
      rows = await expectFreshReadAfter(() =>
        sendCli({
          type: "stream_event",
          api_message_id: "reply-live-1",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "First chunk" } },
        }),
      );
      expect(rows.find((r) => r.id === "main")?.lastAssistantMessageId).not.toBeNull();

      expect(hints).toHaveLength(0);

      // 4. live-turn (end of turn): running becomes false and invalidates an in-flight read.
      const beforeFinish = chat.listSessions("alpha");
      emitCli({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "live-sess-1" });
      for (let i = 0; i < 40; i++) {
        const probe = chat.listSessions("alpha");
        if (probe !== beforeFinish && !(await probe).find((r) => r.id === "main")?.running) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      const afterFinish = chat.listSessions("alpha");
      expect(afterFinish).not.toBe(beforeFinish);
      expect((await afterFinish).find((r) => r.id === "main")?.running).toBe(false);
      expect(hints.length).toBeGreaterThan(0);
      permStream.emit("close");

      // 5. live-automation (set and clear):
      rows = await expectFreshReadAfter(() => {
        chat.setAutomationActivity("alpha", taskId, { state: "merging" });
      });
      expect(rows.find((r) => r.id === taskId)?.automationStatus).toEqual({ state: "merging" });
      rows = await expectFreshReadAfter(() => {
        chat.setAutomationActivity("alpha", taskId, null);
      });
      expect(rows.find((r) => r.id === taskId)?.automationStatus).toBeUndefined();

      // 6. live-review (review history updated/deleted via TaskReviewRunner -> onReviewChanged):
      await expectFreshReadAfter(() => {
        reviews.deleteTaskReviews("alpha", taskId);
      });

      // 7. live-merging (entering and leaving direct open-PR merge):
      const beforeMerge = chat.listSessions("alpha");
      const mergePromise = chat.openPr({ key: "alpha", folder: copyDir, session: taskId }, { merge: true }).catch(() => {});
      for (let i = 0; i < 40 && !holdMerge; i++) await new Promise((r) => setTimeout(r, 5));
      const duringMerge = chat.listSessions("alpha");
      expect(duringMerge).not.toBe(beforeMerge);
      expect((await duringMerge).find((r) => r.id === taskId)?.merging).toBe(true);
      holdMerge?.();
      await mergePromise;
      const afterMerge = chat.listSessions("alpha");
      expect(afterMerge).not.toBe(duringMerge);
      expect((await afterMerge).find((r) => r.id === taskId)?.merging).toBeUndefined();
    } finally {
      releaseHeldGit?.();
      holdMerge?.();
      await reviews.dispose();
      await chat.dispose();
    }
  });
});
