import { describe, expect, it } from "vitest";
import type { ChatSessionSummary } from "./chatClient";
import {
  getProjectChatTabAttention, markProjectChatTabRead, projectChatTabKey, reconcileProjectChatAttention,
  summarizeProjectChatAttention, syncActiveProjectChatActivity,
  type ProjectChatAttentionMap,
} from "./projectChatAttention";

function makeTab(overrides: Partial<ChatSessionSummary> & { id: string }): ChatSessionSummary {
  return {
    title: overrides.id === "main" ? "Project chat" : overrides.id,
    model: "codex:gpt",
    provider: "codex",
    kind: "project-chat",
    branch: null,
    folder: null,
    running: false,
    commits: 0,
    pr: null,
    landed: false,
    messageCount: 0,
    lastAssistantMessageId: null,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    ...overrides,
  };
}

describe("projectChatAttention", () => {
  it("establishes a baseline on initial load without spuriously badging historical messages, while surfacing live needsAttention", () => {
    const rows = [
      makeTab({ id: "main", messageCount: 6, lastAssistantMessageId: "a3" }),
      makeTab({ id: "chat-2", messageCount: 4, lastAssistantMessageId: "b2" }),
      makeTab({ id: "chat-3", running: true, needsAttention: true, messageCount: 2, lastAssistantMessageId: "c1" }),
    ];
    const active = projectChatTabKey("proj-a", "main");
    const map = reconcileProjectChatAttention(new Map(), { "proj-a": rows }, active);

    expect(getProjectChatTabAttention(map, "proj-a", "main", true)).toBeNull();
    expect(getProjectChatTabAttention(map, "proj-a", "chat-2", false)).toBeNull();
    expect(getProjectChatTabAttention(map, "proj-a", "chat-3", false)).toBe("needs-attention");
    expect(summarizeProjectChatAttention(map, "proj-a", rows, active)).toEqual({
      needsAttentionCount: 1,
      unreadOnlyCount: 0,
      totalCount: 1,
      kind: "needs-attention",
    });
  });

  it("marks background tabs unread on new assistant reply or turn completion, never on the active visible tab", () => {
    const initialRows = [
      makeTab({ id: "main", messageCount: 2, lastAssistantMessageId: "m1" }),
      makeTab({ id: "chat-2", messageCount: 2, lastAssistantMessageId: "c1" }),
      makeTab({ id: "chat-3", running: true, messageCount: 3, lastAssistantMessageId: "d1" }),
    ];
    const active = projectChatTabKey("proj-a", "main");
    let map: ProjectChatAttentionMap = reconcileProjectChatAttention(new Map(), { "proj-a": initialRows }, active);

    // Poll 2: main gets a new reply (active -> NOT unread); chat-2 gets a new reply; chat-3 finishes streaming d1.
    const nextRows = [
      makeTab({ id: "main", messageCount: 4, lastAssistantMessageId: "m2" }),
      makeTab({ id: "chat-2", messageCount: 4, lastAssistantMessageId: "c2" }),
      makeTab({ id: "chat-3", running: false, messageCount: 3, lastAssistantMessageId: "d1" }),
    ];
    map = reconcileProjectChatAttention(map, { "proj-a": nextRows }, active);

    expect(getProjectChatTabAttention(map, "proj-a", "main", true)).toBeNull();
    expect(getProjectChatTabAttention(map, "proj-a", "chat-2", false)).toBe("unread");
    expect(getProjectChatTabAttention(map, "proj-a", "chat-3", false)).toBe("unread");
    expect(summarizeProjectChatAttention(map, "proj-a", nextRows, active)).toEqual({
      needsAttentionCount: 0,
      unreadOnlyCount: 2,
      totalCount: 2,
      kind: "unread",
    });
  });

  it("clears per-tab badges on selection and clears the left-pane aggregate once all tabs are read", () => {
    const rows1 = [
      makeTab({ id: "main", lastAssistantMessageId: "m1" }),
      makeTab({ id: "chat-2", lastAssistantMessageId: "c1" }),
      makeTab({ id: "chat-3", lastAssistantMessageId: "d1" }),
    ];
    const mainKey = projectChatTabKey("proj-a", "main");
    const chat2Key = projectChatTabKey("proj-a", "chat-2");
    const chat3Key = projectChatTabKey("proj-a", "chat-3");

    let map: ProjectChatAttentionMap = reconcileProjectChatAttention(new Map(), { "proj-a": rows1 }, mainKey);

    // chat-2 gets an unread reply; chat-3 enters needsAttention.
    const rows2 = [
      makeTab({ id: "main", lastAssistantMessageId: "m1" }),
      makeTab({ id: "chat-2", messageCount: 2, lastAssistantMessageId: "c2" }),
      makeTab({ id: "chat-3", running: true, needsAttention: true, lastAssistantMessageId: "d1" }),
    ];
    map = reconcileProjectChatAttention(map, { "proj-a": rows2 }, mainKey);
    expect(summarizeProjectChatAttention(map, "proj-a", rows2, mainKey)).toEqual({
      needsAttentionCount: 1,
      unreadOnlyCount: 1,
      totalCount: 2,
      kind: "needs-attention",
    });

    // User selects chat-3 -> needsAttention clears; chat-2 remains unread.
    map = markProjectChatTabRead(map, chat3Key);
    expect(getProjectChatTabAttention(map, "proj-a", "chat-3", true)).toBeNull();
    expect(getProjectChatTabAttention(map, "proj-a", "chat-2", false)).toBe("unread");
    expect(summarizeProjectChatAttention(map, "proj-a", rows2, chat3Key)).toEqual({
      needsAttentionCount: 0,
      unreadOnlyCount: 1,
      totalCount: 1,
      kind: "unread",
    });

    // User selects chat-2 -> unread clears; aggregate clears completely.
    map = markProjectChatTabRead(map, chat2Key);
    expect(getProjectChatTabAttention(map, "proj-a", "chat-2", true)).toBeNull();
    expect(summarizeProjectChatAttention(map, "proj-a", rows2, chat2Key)).toEqual({
      needsAttentionCount: 0,
      unreadOnlyCount: 0,
      totalCount: 0,
      kind: null,
    });

    // Switching back to main does not re-badge chat-3 while the same attention episode persists,
    // but a later episode (false -> true) re-arms it.
    map = reconcileProjectChatAttention(map, { "proj-a": rows2 }, mainKey);
    expect(getProjectChatTabAttention(map, "proj-a", "chat-3", false)).toBeNull();

    const rows3 = [
      makeTab({ id: "main", lastAssistantMessageId: "m1" }),
      makeTab({ id: "chat-2", messageCount: 2, lastAssistantMessageId: "c2" }),
      makeTab({ id: "chat-3", running: true, needsAttention: false, lastAssistantMessageId: "d1" }),
    ];
    map = reconcileProjectChatAttention(map, { "proj-a": rows3 }, mainKey);
    const rows4 = [
      makeTab({ id: "main", lastAssistantMessageId: "m1" }),
      makeTab({ id: "chat-2", messageCount: 2, lastAssistantMessageId: "c2" }),
      makeTab({ id: "chat-3", running: true, needsAttention: true, lastAssistantMessageId: "d1" }),
    ];
    map = reconcileProjectChatAttention(map, { "proj-a": rows4 }, mainKey);
    expect(getProjectChatTabAttention(map, "proj-a", "chat-3", false)).toBe("needs-attention");
  });

  it("syncs active SSE activity so switching away before the next poll does not spuriously badge seen replies", () => {
    const mainKey = projectChatTabKey("proj-a", "main");
    const chat2Key = projectChatTabKey("proj-a", "chat-2");
    const rows1 = [
      makeTab({ id: "main", messageCount: 2, lastAssistantMessageId: "m1" }),
      makeTab({ id: "chat-2", messageCount: 0, lastAssistantMessageId: null }),
    ];
    let map: ProjectChatAttentionMap = reconcileProjectChatAttention(new Map(), { "proj-a": rows1 }, mainKey);

    // Live SSE delivers m2 while the user is viewing main.
    map = syncActiveProjectChatActivity(map, mainKey, {
      running: false,
      messageCount: 4,
      lastAssistantMessageId: "m2",
      needsAttention: false,
    });

    // User switches to chat-2 before the next 4s poll; then the poll arrives with m2.
    const rows2 = [
      makeTab({ id: "main", messageCount: 4, lastAssistantMessageId: "m2" }),
      makeTab({ id: "chat-2", messageCount: 0, lastAssistantMessageId: null }),
    ];
    map = reconcileProjectChatAttention(map, { "proj-a": rows2 }, chat2Key);
    expect(getProjectChatTabAttention(map, "proj-a", "main", false)).toBeNull();
  });

  it("prunes closed tabs and isolates projects", () => {
    const rowsA = [
      makeTab({ id: "main", lastAssistantMessageId: "a1" }),
      makeTab({ id: "chat-2", lastAssistantMessageId: "a2" }),
    ];
    const rowsB = [makeTab({ id: "main", lastAssistantMessageId: "b1" })];
    const active = projectChatTabKey("proj-a", "main");
    let map: ProjectChatAttentionMap = reconcileProjectChatAttention(new Map(), { "proj-a": rowsA, "proj-b": rowsB }, active);

    // proj-a chat-2 and proj-b main both receive replies.
    const rowsA2 = [
      makeTab({ id: "main", lastAssistantMessageId: "a1" }),
      makeTab({ id: "chat-2", messageCount: 2, lastAssistantMessageId: "a3" }),
    ];
    const rowsB2 = [makeTab({ id: "main", messageCount: 2, lastAssistantMessageId: "b2" })];
    map = reconcileProjectChatAttention(map, { "proj-a": rowsA2, "proj-b": rowsB2 }, active);
    expect(summarizeProjectChatAttention(map, "proj-a", rowsA2, active).totalCount).toBe(1);
    expect(summarizeProjectChatAttention(map, "proj-b", rowsB2, active).totalCount).toBe(1);

    // Closing proj-a chat-2 removes its badge without touching proj-b.
    const rowsA3 = [makeTab({ id: "main", lastAssistantMessageId: "a1" })];
    map = reconcileProjectChatAttention(map, { "proj-a": rowsA3, "proj-b": rowsB2 }, active);
    expect(summarizeProjectChatAttention(map, "proj-a", rowsA3, active).totalCount).toBe(0);
    expect(summarizeProjectChatAttention(map, "proj-b", rowsB2, active).totalCount).toBe(1);
  });
});
