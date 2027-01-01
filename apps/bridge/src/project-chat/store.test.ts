import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARCHIVE_TRIM_SUFFIX,
  compactLandedMessages,
  MAX_ARCHIVED_TOOL_TEXT,
  parsePersistedMessages,
  ProjectChatStore,
  settleToolDuration,
  transcriptFileName,
  type PersistedMessage,
} from "./store.js";

const dirs: string[] = [];
function tempDir(prefix = "meridian-chat-store-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("ProjectChatStore", () => {
  it("generates collision-free, filesystem-safe transcript filenames", () => {
    const keys = [
      "meridian",
      "Meridian",
      "meridian\u0000task-1",
      "meridian__task-1",
      "proj/with:bad*chars?<>|",
      "...leading-dots",
      "a".repeat(200) + "\u0000one",
      "a".repeat(200) + "\u0000two",
    ];
    const names = keys.map(transcriptFileName);
    expect(new Set(names).size).toBe(keys.length);
    for (const name of names) {
      expect(name).toMatch(/^[a-zA-Z0-9._-]+-[0-9a-f]{16}\.json$/);
      expect(name.length).toBeLessThanOrEqual(90);
    }
  });

  it("migrates legacy monolithic project-chat.json into per-session files and a lightweight index", () => {
    const dataDir = tempDir();
    const legacy = {
      alpha: {
        provider: "claude",
        model: "claude:claude-opus-5-5",
        sessionId: "sid-main",
        updatedAt: "2026-12-08T00:00:00.000Z",
        messages: [
          { id: "u1", role: "user", text: "Hello main" },
          { id: "a1", role: "assistant", text: "Hi from main" },
        ],
      },
      "alpha\u0000task-1": {
        provider: "codex",
        model: "codex:gpt-6.2-sol",
        sessionId: "sid-task1",
        project: "alpha",
        session: "task-1",
        kind: "task",
        title: "Fix storage",
        createdAt: "2026-12-08T00:01:00.000Z",
        updatedAt: "2026-12-08T00:02:00.000Z",
        messages: [
          { id: "u2", role: "user", text: "Split the store" },
          { id: "t1", role: "tool", title: "Read: store.ts", status: "completed", text: "file contents" },
          { id: "a2", role: "assistant", text: "Done splitting." },
        ],
      },
      "alpha\u0000empty-1": {
        provider: "claude",
        model: "claude:claude-opus-5-5",
        sessionId: "",
        project: "alpha",
        session: "empty-1",
        kind: "task",
        title: "Empty task",
        messages: [],
      },
    };
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify(legacy), "utf8");

    const store = new ProjectChatStore(dataDir);
    const index = store.load();

    // Index metadata is populated with messageCount & lastAssistantMessageId.
    expect(index.get("alpha")?.messageCount).toBe(2);
    expect(index.get("alpha")?.lastAssistantMessageId).toBe("a1");
    expect(index.get("alpha\u0000task-1")?.messageCount).toBe(3);
    expect(index.get("alpha\u0000task-1")?.lastAssistantMessageId).toBe("a2");
    expect(index.get("alpha\u0000empty-1")?.messageCount).toBe(0);
    expect(index.get("alpha\u0000empty-1")?.lastAssistantMessageId).toBeNull();

    // On-disk project-chat.json no longer contains inline `messages` arrays.
    const rewrittenIndex = JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(rewrittenIndex.alpha?.messages).toBeUndefined();
    expect(rewrittenIndex["alpha\u0000task-1"]?.messages).toBeUndefined();
    expect(rewrittenIndex["alpha\u0000empty-1"]?.messages).toBeUndefined();
    expect(rewrittenIndex.alpha?.messageCount).toBe(2);
    expect(rewrittenIndex["alpha\u0000task-1"]?.lastAssistantMessageId).toBe("a2");

    // Per-session transcript files were created for non-empty sessions only.
    expect(existsSync(store.transcriptPath("alpha"))).toBe(true);
    expect(existsSync(store.transcriptPath("alpha\u0000task-1"))).toBe(true);
    expect(existsSync(store.transcriptPath("alpha\u0000empty-1"))).toBe(false);

    // A fresh store instance reads back all metadata and per-session transcripts cleanly.
    const reloaded = new ProjectChatStore(dataDir);
    reloaded.load();
    expect(reloaded.getMessages("alpha").map((m) => m.text)).toEqual(["Hello main", "Hi from main"]);
    expect(reloaded.getMessages("alpha\u0000task-1").map((m) => m.id)).toEqual(["u2", "t1", "a2"]);
    expect(reloaded.getMessages("alpha\u0000empty-1")).toEqual([]);
  });

  it("falls back gracefully to [] when a per-session transcript file is missing or corrupt", () => {
    const dataDir = tempDir();
    const store = new ProjectChatStore(dataDir);
    const index = store.load();
    index.set("alpha", {
      provider: "claude",
      model: "claude:claude-opus-5-5",
      sessionId: "sid-1",
      messageCount: 5,
      lastAssistantMessageId: "a5",
    });
    expect(store.saveIndex()).toBe(true);

    // Missing transcript file returns [] without throwing.
    const fresh1 = new ProjectChatStore(dataDir);
    expect(fresh1.getMessages("alpha")).toEqual([]);

    // Corrupt transcript file returns [] without throwing.
    mkdirSync(fresh1.transcriptsDir, { recursive: true });
    writeFileSync(fresh1.transcriptPath("alpha"), "{not valid json", "utf8");
    const fresh2 = new ProjectChatStore(dataDir);
    expect(fresh2.getMessages("alpha")).toEqual([]);
  });

  it("keeps inline messages intact in project-chat.json if migration cannot write per-session files", () => {
    const dataDir = tempDir();
    // Block creation of project-chat-messages/ by placing a regular file at that path.
    writeFileSync(join(dataDir, "project-chat-messages"), "blocker", "utf8");
    const legacy = {
      alpha: {
        provider: "claude",
        model: "claude:claude-opus-5-5",
        sessionId: "sid-1",
        messages: [{ id: "u1", role: "user", text: "Do not lose me" }],
      },
    };
    writeFileSync(join(dataDir, "project-chat.json"), JSON.stringify(legacy), "utf8");

    const logs: string[] = [];
    const store = new ProjectChatStore(dataDir, { log: (m) => logs.push(m) });
    store.load();

    // Still readable in memory and untouched on disk (inline messages preserved).
    expect(store.getMessages("alpha").map((m) => m.text)).toEqual(["Do not lose me"]);
    const onDisk = JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, { messages?: unknown[] }>;
    expect(onDisk.alpha?.messages).toHaveLength(1);
    expect(logs.some((line) => line.includes("partial transcript migration"))).toBe(true);
  });

  it("isolates per-session writes and deletes transcript files on close", () => {
    const dataDir = tempDir();
    const store = new ProjectChatStore(dataDir);
    const index = store.load();
    index.set("alpha\u0000s1", {
      provider: "claude",
      model: "claude:claude-opus-5-5",
      sessionId: "sid-1",
      project: "alpha",
      session: "s1",
      messageCount: 0,
      lastAssistantMessageId: null,
    });
    index.set("alpha\u0000s2", {
      provider: "claude",
      model: "claude:claude-opus-5-5",
      sessionId: "sid-2",
      project: "alpha",
      session: "s2",
      messageCount: 0,
      lastAssistantMessageId: null,
    });

    expect(store.saveMessages("alpha\u0000s1", [{ id: "m1", role: "user", text: "Session 1" }])).toBe(true);
    expect(store.saveMessages("alpha\u0000s2", [{ id: "m2", role: "user", text: "Session 2" }])).toBe(true);
    expect(store.saveIndex()).toBe(true);

    const s1Path = store.transcriptPath("alpha\u0000s1");
    const s2Path = store.transcriptPath("alpha\u0000s2");
    expect(existsSync(s1Path)).toBe(true);
    expect(existsSync(s2Path)).toBe(true);
    const s2Before = statSync(s2Path).mtimeMs;

    // Updating s1 only writes s1's file, leaving s2 untouched.
    expect(store.saveMessages("alpha\u0000s1", [
      { id: "m1", role: "user", text: "Session 1" },
      { id: "a1", role: "assistant", text: "Reply 1" },
    ])).toBe(true);
    expect(store.saveIndex()).toBe(true);
    expect(statSync(s2Path).mtimeMs).toBe(s2Before);
    expect(JSON.parse(readFileSync(s1Path, "utf8"))).toHaveLength(2);

    // Deleting s1 removes its index row AND its transcript file, leaving s2 intact.
    expect(store.deleteSession("alpha\u0000s1")).toBe(true);
    expect(existsSync(s1Path)).toBe(false);
    expect(existsSync(s2Path)).toBe(true);
    expect(readdirSync(store.transcriptsDir)).toHaveLength(1);

    // Deleting a session with no transcript file ignores ENOENT cleanly.
    index.set("alpha\u0000s3", {
      provider: "claude",
      model: "claude:claude-opus-5-5",
      sessionId: "",
      project: "alpha",
      session: "s3",
      messageCount: 0,
      lastAssistantMessageId: null,
    });
    expect(store.deleteSession("alpha\u0000s3")).toBe(true);
  });

  it("scales past the old 32 MiB global cap across multiple sessions without failing", () => {
    const dataDir = tempDir();
    const store = new ProjectChatStore(dataDir);
    const index = store.load();

    // 7 sessions x ~6 MiB each = ~42 MiB total (> old 32 MiB global ceiling).
    const chunk = "a".repeat(60 * 1024); // 60 KiB per message
    const sessionCount = 7;
    let totalBytes = 0;
    for (let s = 0; s < sessionCount; s++) {
      const key = `proj\u0000task-${s}`;
      index.set(key, {
        provider: "claude",
        model: "claude:claude-opus-5-5",
        sessionId: `sid-${s}`,
        project: "proj",
        session: `task-${s}`,
        title: `Task ${s}`,
        messageCount: 0,
        lastAssistantMessageId: null,
      });
      const messages: PersistedMessage[] = Array.from({ length: 100 }, (_, i) => ({
        id: `m-${s}-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        text: chunk,
      }));
      expect(store.saveMessages(key, messages)).toBe(true);
      totalBytes += statSync(store.transcriptPath(key)).size;
    }
    expect(store.saveIndex()).toBe(true);

    // Combined transcripts exceed 32 MiB, while project-chat.json index stays tiny.
    expect(totalBytes).toBeGreaterThan(36 * 1024 * 1024);
    expect(statSync(store.indexPath).size).toBeLessThan(16 * 1024);

    // Reload from disk and verify every session's metadata and transcript are intact.
    const reloaded = new ProjectChatStore(dataDir);
    const reloadedIndex = reloaded.load();
    expect(reloadedIndex.size).toBe(sessionCount);
    expect(reloadedIndex.get("proj\u0000task-6")?.messageCount).toBe(100);
    expect(reloadedIndex.get("proj\u0000task-6")?.lastAssistantMessageId).toBe("m-6-99");
    expect(reloaded.getMessages("proj\u0000task-6")).toHaveLength(100);
    expect(reloaded.getMessages("proj\u0000task-0")[0]?.text.length).toBe(60 * 1024);
  });

  it("evicts oldest persisted images within a session when exceeding per-session image budget", () => {
    const dataDir = tempDir();
    const store = new ProjectChatStore(dataDir, {
      maxSessionImageBytes: 20_000,
      maxSessionTranscriptBytes: 40_000,
    });
    const index = store.load();
    index.set("alpha", {
      provider: "claude",
      model: "claude:claude-opus-5-5",
      sessionId: "sid-a",
      messageCount: 0,
      lastAssistantMessageId: null,
    });
    const bigBase64 = "A".repeat(12_000);
    const messages: PersistedMessage[] = [
      {
        id: "u1",
        role: "user",
        text: "older image caption",
        imageOrder: store.nextImageOrder(),
        images: [{ name: "old.png", mediaType: "image/png", base64: bigBase64 }],
      },
      {
        id: "u2",
        role: "user",
        text: "newer image caption",
        imageOrder: store.nextImageOrder(),
        images: [{ name: "new.png", mediaType: "image/png", base64: bigBase64 }],
      },
    ];
    expect(store.saveMessages("alpha", messages)).toBe(true);
    const reloaded = new ProjectChatStore(dataDir);
    const loaded = reloaded.getMessages("alpha");
    expect(loaded[0]?.text).toBe("older image caption");
    expect(loaded[0]?.images).toBeUndefined();
    expect(loaded[1]?.text).toBe("newer image caption");
    expect(loaded[1]?.images?.[0]?.name).toBe("new.png");
  });
});

describe("compactLandedMessages", () => {
  it("trims oversized tool outputs while preserving user/assistant messages, notices, and tool metadata", () => {
    const hugeToolOutput = "line-of-output\n".repeat(1000); // ~15 KB
    const longAssistantReply = "Detailed explanation. ".repeat(300); // ~6.6 KB
    const shortToolOutput = "ok (12ms)";
    const messages: PersistedMessage[] = [
      { id: "u1", role: "user", text: "Run the full test suite and summarize." },
      { id: "t1", role: "tool", title: "Bash: pnpm gate", status: "completed", text: hugeToolOutput },
      { id: "t2", role: "tool", title: "Read: config.ts", status: "completed", text: shortToolOutput },
      { id: "a1", role: "assistant", text: longAssistantReply, model: "claude:claude-opus-5-5" },
      { id: "n1", role: "notice", text: "Committed 3 files." },
    ];

    const compacted = compactLandedMessages(messages);

    // User, assistant, and notice messages are 100% untouched (even multi-KB assistant replies).
    expect(compacted[0]).toEqual(messages[0]);
    expect(compacted[3]).toEqual(messages[3]);
    expect(compacted[4]).toEqual(messages[4]);

    // Short tool output is untouched.
    expect(compacted[2]).toEqual(messages[2]);

    // Oversized tool output is capped to <= MAX_ARCHIVED_TOOL_TEXT with archive suffix, keeping title/status intact.
    expect(compacted[1]?.id).toBe("t1");
    expect(compacted[1]?.role).toBe("tool");
    expect(compacted[1]?.title).toBe("Bash: pnpm gate");
    expect(compacted[1]?.status).toBe("completed");
    expect(compacted[1]!.text.length).toBeLessThanOrEqual(MAX_ARCHIVED_TOOL_TEXT);
    expect(compacted[1]!.text.endsWith(ARCHIVE_TRIM_SUFFIX)).toBe(true);

    // Idempotent when applied a second time.
    expect(compactLandedMessages(compacted)).toEqual(compacted);
  });
});

describe("ProjectChatStore restart-resume marks", () => {
  const base = { provider: "claude", model: "claude:claude-sonnet-5-5", sessionId: "s", messageCount: 0, lastAssistantMessageId: null };
  const task = (id: string) => ({ ...base, project: "alpha", session: id, kind: "task", root: "/r", folder: `/t/${id}`, branch: `task/${id}` });
  const plan = (state: string, first: string) => ({
    state, currentStepIndex: 0,
    steps: [{ id: "step-1", title: "One", prompt: "Do one", status: first }, { id: "step-2", title: "Two", prompt: "Do two", status: "pending" }],
  });

  function load(rows: Record<string, unknown>) {
    const dir = tempDir();
    writeFileSync(join(dir, "project-chat.json"), JSON.stringify(rows));
    const store = new ProjectChatStore(dir);
    return { dir, store, index: store.load() };
  }

  it("reads and saves the marks, and drops values it does not know", () => {
    const { dir, store, index } = load({
      a: { ...task("a"), resumeOnRestart: "task" },
      b: { ...task("b"), resumeOnRestart: "plan", plan: plan("paused", "pending") },
      c: { ...task("c"), restartResumed: true },
      d: { ...task("d"), resumeOnRestart: true, restartResumed: "yes" },
      // A plan mark with no plan left to run means nothing.
      e: { ...task("e"), resumeOnRestart: "plan" },
    });
    expect(index.get("a")).toMatchObject({ resumeOnRestart: "task" });
    expect(index.get("b")).toMatchObject({ resumeOnRestart: "plan" });
    expect(index.get("c")).toMatchObject({ restartResumed: true });
    expect(index.get("c")!.resumeOnRestart).toBeUndefined();
    expect(index.get("d")!.resumeOnRestart).toBeUndefined();
    expect(index.get("d")!.restartResumed).toBeUndefined();
    expect(index.get("e")!.resumeOnRestart).toBeUndefined();

    delete index.get("a")!.resumeOnRestart;
    expect(store.saveIndex()).toBe(true);
    const again = new ProjectChatStore(dir).load();
    expect(again.get("a")!.resumeOnRestart).toBeUndefined();
    expect(again.get("b")).toMatchObject({ resumeOnRestart: "plan" });
    expect(again.get("c")).toMatchObject({ restartResumed: true });
  });

  it("keeps the commit a pull request was found ready to merge at, so a ready one stays ready after a restart", () => {
    const pr = (extra: Record<string, unknown>) => ({ number: 7, url: "https://example.test/o/r/pull/7", state: "open", headSha: "abc1234", ...extra });
    const { dir, store, index } = load({
      ready: { ...task("ready"), pr: pr({ mergeableHead: "abc1234" }) },
      // The mark is about one head. When the pull request's known head is another, the mark says nothing
      // about it and is dropped, or a review of the old commit would read as ready to merge.
      moved: { ...task("moved"), pr: pr({ headSha: "def5678", mergeableHead: "abc1234" }) },
      // A pull request saved before its head was recorded keeps its mark: there is nothing to contradict it.
      headless: { ...task("headless"), pr: { number: 7, url: "https://example.test/o/r/pull/7", state: "open", mergeableHead: "abc1234" } },
      unchecked: { ...task("unchecked"), pr: pr({}) },
      damaged: { ...task("damaged"), pr: pr({ mergeableHead: 7 }) },
      endless: { ...task("endless"), pr: pr({ mergeableHead: "a".repeat(129) }) },
      empty: { ...task("empty"), pr: pr({ mergeableHead: "" }) },
    });
    expect(index.get("ready")!.pr).toMatchObject({ headSha: "abc1234", mergeableHead: "abc1234" });
    expect(index.get("headless")!.pr!.mergeableHead).toBe("abc1234");
    expect(index.get("moved")!.pr).toMatchObject({ headSha: "def5678" });
    for (const id of ["moved", "unchecked", "damaged", "endless", "empty"]) {
      expect(index.get(id)!.pr, id).toMatchObject({ number: 7, state: "open" });
      expect(index.get(id)!.pr!.mergeableHead, id).toBeUndefined();
    }

    expect(store.saveIndex()).toBe(true);
    const again = new ProjectChatStore(dir).load();
    expect(again.get("ready")!.pr!.mergeableHead).toBe("abc1234");
    expect(again.get("unchecked")!.pr!.mergeableHead).toBeUndefined();
  });

  it("reads a task's automation overrides and pause, a row without them, and damaged ones as nothing turned on", () => {
    const { dir, store, index } = load({
      a: task("a"),
      b: { ...task("b"), automation: { autoReview: "on", autoSendFindings: "blockers" }, automationPaused: { reason: "Review failed.", at: "2026-12-01T10:00:00.000Z" } },
      c: { ...task("c"), automation: { autoMerge: true, holdDeepLane: "maybe", autoReview: "on", unknown: "on" }, automationPaused: { reason: "x" } },
      d: { ...task("d"), automation: "on", automationPaused: null },
    });
    expect(index.get("a")!.automation).toBeUndefined();
    expect(index.get("a")!.automationPaused).toBeUndefined();
    expect(index.get("b")).toMatchObject({
      automation: { autoReview: "on", autoSendFindings: "blockers" },
      automationPaused: { reason: "Review failed.", at: "2026-12-01T10:00:00.000Z" },
    });
    expect(index.get("c")!.automation).toEqual({ autoMerge: "off", holdDeepLane: "on", autoReview: "on" });
    // A pause with no usable time is still a pause.
    expect(index.get("c")!.automationPaused).toMatchObject({ reason: "Paused." });
    expect(index.get("d")!.automation).toEqual({
      autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off",
    });
    expect(index.get("d")!.automationPaused).toBeUndefined();

    expect(store.saveIndex()).toBe(true);
    const again = new ProjectChatStore(dir).load();
    expect(again.get("b")).toMatchObject({ automation: { autoReview: "on" }, automationPaused: { reason: "Review failed." } });
    expect(again.get("c")!.automation).toEqual({ autoMerge: "off", holdDeepLane: "on", autoReview: "on" });
  });

  it("marks a plan saved as running, which is what a killed Bridge leaves, unless the task is finished or already resumed", () => {
    const running = () => plan("running", "running");
    const { index } = load({
      live: { ...task("live"), plan: running() },
      landed: { ...task("landed"), plan: running(), landed: true },
      done: { ...task("done"), plan: running(), done: true },
      draft: { ...task("draft"), plan: running(), draft: true },
      resumed: { ...task("resumed"), plan: running(), restartResumed: true },
      // Paused by the person with its last step still running: it stays paused.
      paused: { ...task("paused"), plan: plan("paused", "running") },
    });
    expect(index.get("live")).toMatchObject({ resumeOnRestart: "plan", plan: { state: "paused" } });
    expect(index.get("live")!.plan!.steps[0]!.status).toBe("pending");
    for (const key of ["landed", "done", "draft", "resumed", "paused"]) {
      expect(index.get(key)!.resumeOnRestart).toBeUndefined();
      expect(index.get(key)!.plan).toMatchObject({ state: "paused" });
    }
  });
});

describe("a tool row's duration", () => {
  it("is recorded once, when the call is first seen completed or failed", () => {
    const row: PersistedMessage = { id: "t", role: "tool", text: "", status: "running" };
    settleToolDuration(row, 1_000, 1_400);
    expect(row.durationMs).toBeUndefined();
    row.status = "completed";
    settleToolDuration(row, 1_000, 3_250.4);
    expect(row.durationMs).toBe(2_250);
    // A later update of the same finished row does not move it.
    settleToolDuration(row, 1_000, 9_000);
    expect(row.durationMs).toBe(2_250);

    const failed: PersistedMessage = { id: "f", role: "tool", text: "", status: "failed" };
    // A clock that went backwards never gives a negative time.
    settleToolDuration(failed, 5_000, 4_000);
    expect(failed.durationMs).toBe(0);

    const interrupted: PersistedMessage = { id: "i", role: "tool", text: "", status: "interrupted" };
    settleToolDuration(interrupted, 0, 500);
    expect(interrupted.durationMs).toBeUndefined();
  });

  it("survives a save and load on tool rows only, and a malformed value is dropped", () => {
    const loaded = parsePersistedMessages([
      { id: "t1", role: "tool", text: "", status: "completed", durationMs: 1234.6 },
      { id: "t2", role: "tool", text: "", status: "completed", durationMs: -5 },
      { id: "t3", role: "tool", text: "", status: "completed", durationMs: "12" },
      { id: "a1", role: "assistant", text: "hi", durationMs: 50 },
    ]);
    expect(loaded.map((message) => message.durationMs)).toEqual([1235, undefined, undefined, undefined]);
  });
});

describe("a chat's earlier sessions", () => {
  const row = { provider: "grok", model: "grok:grok-4.7", sessionId: "cli-1", messageCount: 0, lastAssistantMessageId: null };
  const messages: PersistedMessage[] = [
    { id: "u1", role: "user", text: "first question" },
    { id: "a1", role: "assistant", text: "first answer" },
  ];

  it("sets a transcript aside in its own file, lists it on the row and reads it back after a restart", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "project-chat.json"), JSON.stringify({ alpha: row }));
    const store = new ProjectChatStore(dir);
    store.saveMessages("alpha", messages);
    const entry = store.archiveEarlier("alpha", messages, "grok:grok-4.7")!;
    expect(entry).toMatchObject({ messageCount: 2, model: "grok:grok-4.7" });
    expect(Number.isNaN(Date.parse(entry.endedAt))).toBe(false);
    expect(store.saveIndex()).toBe(true);
    // The chat's own transcript is a separate file: emptying it for the new session leaves the earlier one.
    store.saveMessages("alpha", []);
    expect(existsSync(store.transcriptPath("alpha"))).toBe(false);
    expect(readdirSync(store.earlierDir("alpha"))).toEqual([`${entry.id}.json`]);

    const reopened = new ProjectChatStore(dir);
    expect(reopened.load().get("alpha")!.earlier).toEqual([entry]);
    expect(reopened.readEarlier("alpha", entry.id)!.map(({ text }) => text)).toEqual(["first question", "first answer"]);
    expect(reopened.getMessages("alpha")).toEqual([]);
  });

  it("reads only a session the row lists, so an id can never name another file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "project-chat.json"), JSON.stringify({ alpha: row, beta: row }));
    const store = new ProjectChatStore(dir);
    const entry = store.archiveEarlier("alpha", messages, "grok:grok-4.7")!;
    expect(store.readEarlier("alpha", "../alpha")).toBeUndefined();
    expect(store.readEarlier("beta", entry.id)).toBeUndefined();
    expect(store.readEarlier("alpha", "00000000-0000-4000-8000-000000000000")).toBeUndefined();
    // No row, nothing kept.
    expect(store.archiveEarlier("missing", messages, "grok:grok-4.7")).toBeUndefined();
  });

  it("drops a listed entry it cannot trust on load and keeps the rest", () => {
    const dir = tempDir();
    const good = { id: "11111111-2222-4333-8444-555555555555", endedAt: "2026-01-02T03:04:05.000Z", messageCount: 3 };
    writeFileSync(join(dir, "project-chat.json"), JSON.stringify({
      alpha: { ...row, earlier: [good, { id: "../escape", endedAt: "x", messageCount: 1 }, { id: good.id, endedAt: "x", messageCount: -1 }, "nope"] },
    }));
    expect(new ProjectChatStore(dir).load().get("alpha")!.earlier).toEqual([good]);
  });

  it("takes an entry back when the new session did not go through, and deletes them all with the chat", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "project-chat.json"), JSON.stringify({ alpha: row }));
    const store = new ProjectChatStore(dir);
    const first = store.archiveEarlier("alpha", messages, "grok:grok-4.7")!;
    const second = store.archiveEarlier("alpha", messages, "grok:grok-4.7")!;
    store.unarchiveEarlier("alpha", second.id);
    expect(store.load().get("alpha")!.earlier).toEqual([first]);
    expect(readdirSync(store.earlierDir("alpha"))).toEqual([`${first.id}.json`]);
    store.unarchiveEarlier("alpha", first.id);
    expect(store.load().get("alpha")!.earlier).toBeUndefined();

    store.archiveEarlier("alpha", messages, "grok:grok-4.7");
    expect(store.deleteSession("alpha")).toBe(true);
    expect(existsSync(store.earlierDir("alpha"))).toBe(false);
  });
});
