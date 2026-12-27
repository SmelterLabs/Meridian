import { describe, expect, it, vi } from "vitest";
import type { ChatSessionSummary } from "./chatClient";
import {
  createNeedsYouDingTracker, HIDDEN_DING_HEARTBEAT_MS, needsYouStates, projectsToPollForDing, sidebarState, type ActiveTaskRow,
} from "./needsYou";
import { markTaskRead, taskReadStamp, type TaskReadMap } from "./projectChatAttention";

function task(id: string, over: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id, title: id, model: "", provider: "", kind: "task", branch: `task/${id}`, folder: null, running: false,
    commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null, ...over,
  } as ChatSessionSummary;
}

/** A page that polls the task list: each `show` is one poll's rows going through the real state derivation. */
function page(options: { enabled?: () => boolean; active?: ActiveTaskRow } = {}) {
  const play = vi.fn();
  let clock = 0;
  const tracker = createNeedsYouDingTracker({ play, now: () => clock });
  let readMap: TaskReadMap = {};
  return {
    play,
    advance(ms: number) { clock += ms; },
    markRead(projectKey: string, row: ChatSessionSummary) {
      readMap = markTaskRead(readMap, projectKey, row.id, taskReadStamp(row));
    },
    show(sessionsByProject: Record<string, ChatSessionSummary[]>) {
      const states = needsYouStates(Object.keys(sessionsByProject), sessionsByProject, readMap, options.active ?? null);
      tracker.update(states, options.enabled?.() ?? true);
      return states;
    },
  };
}

const working = (id: string) => task(id, { running: true });
const approval = (id: string) => task(id, { running: true, needsAttention: true });
const unshipped = (id: string) => task(id, { commits: 2 });

describe("needsYouStates", () => {
  it("agrees with the sidebar's state for every task row and leaves project chats out", () => {
    const rows = [
      task("main", { kind: "project-chat", needsAttention: true }),
      working("w"), approval("a"), unshipped("c"), task("d", { draft: true }), task("idle"),
      task("replied", { messageCount: 3, lastAssistantMessageId: "m3" }),
      task("pr", { pr: { number: 7, state: "open" } as ChatSessionSummary["pr"] }),
      task("merged", { landed: true, done: false }), task("done", { done: true }),
    ];
    const states = needsYouStates(["p"], { p: rows }, {}, null);
    expect([...states].filter(([, needsYou]) => needsYou).map(([key]) => key.split("\u0000")[1]))
      .toEqual(["a", "c", "replied", "pr"]);
    expect(states.has("p\u0000main")).toBe(false);
    for (const row of rows.slice(1)) {
      const unread = row.id === "replied";
      expect(states.get(`p\u0000${row.id}`)).toBe(sidebarState(row, unread) === "Needs you");
    }
  });

  it("does not count an unread reply on the task that is on screen", () => {
    const rows = [task("t", { messageCount: 1, lastAssistantMessageId: "m1" })];
    expect(needsYouStates(["p"], { p: rows }, {}, null).get("p\u0000t")).toBe(true);
    expect(needsYouStates(["p"], { p: rows }, {}, { projectKey: "p", sessionId: "t" }).get("p\u0000t")).toBe(false);
  });

  it("skips projects that are no longer listed", () => {
    expect(needsYouStates(["p"], { p: [working("a")], gone: [approval("b")] }, {}, null).size).toBe(1);
  });
});

describe("projectsToPollForDing", () => {
  const projects = [{ key: "alpha" }, { key: "beta" }, { key: "gamma" }];

  it("asks for no project while every session is at rest or already waiting for the person", () => {
    expect(projectsToPollForDing(projects, {
      alpha: [
        task("main", { kind: "project-chat", running: true, needsAttention: true }),
        approval("a"), unshipped("c"), task("d", { draft: true }), task("idle"),
      ],
      beta: [task("merged", { landed: true, done: false }), task("done", { done: true })],
    })).toEqual([]);
  });

  it("asks only for the projects that have work running on a task", () => {
    const reviewing = {
      id: "r1", commitSha: "abc1234", model: "codex:gpt", status: "running" as const,
      verdict: null, findingCount: 0, stale: false, finishedAt: null,
    };
    expect(projectsToPollForDing(projects, {
      alpha: [task("idle")],
      beta: [task("rev", { commits: 1, latestReview: reviewing })],
      gamma: [task("m", { merging: true })],
    })).toEqual([{ key: "beta" }, { key: "gamma" }]);
  });

  it("watches every project while a Project Chat reply is running", () => {
    expect(projectsToPollForDing(projects, {
      alpha: [task("main", { kind: "project-chat", running: true })],
      beta: [task("idle")],
    })).toBe(projects);
  });

  it("checks every project once the hidden heartbeat falls due, even when everything was idle", () => {
    const allIdle = { alpha: [task("idle-a")], beta: [task("idle-b")], gamma: [] };
    expect(projectsToPollForDing(projects, allIdle, { elapsedSinceFullPollMs: HIDDEN_DING_HEARTBEAT_MS - 1 }))
      .toEqual([]);
    expect(projectsToPollForDing(projects, allIdle, { elapsedSinceFullPollMs: HIDDEN_DING_HEARTBEAT_MS }))
      .toBe(projects);
    // Even while one project is working, the heartbeat still checks the others once a minute.
    const oneWorking = { alpha: [working("w")], beta: [task("idle-b")], gamma: [] };
    expect(projectsToPollForDing(projects, oneWorking, { elapsedSinceFullPollMs: 4_000 }))
      .toEqual([{ key: "alpha" }]);
    expect(projectsToPollForDing(projects, oneWorking, { elapsedSinceFullPollMs: HIDDEN_DING_HEARTBEAT_MS }))
      .toBe(projects);
  });
});

describe("the Needs you ding", () => {
  it("dings once when a working task starts waiting for approval", () => {
    const ui = page();
    ui.show({ p: [working("a")] });
    ui.show({ p: [approval("a")] });
    expect(ui.play).toHaveBeenCalledTimes(1);
  });

  it("dings when a finished turn leaves commits to decide on, and when a reply arrives unread", () => {
    const ui = page();
    ui.show({ p: [working("a"), working("b")] });
    ui.show({ p: [unshipped("a"), working("b")] });
    expect(ui.play).toHaveBeenCalledTimes(1);
    ui.advance(5000);
    ui.show({ p: [unshipped("a"), task("b", { messageCount: 2, lastAssistantMessageId: "m2" })] });
    expect(ui.play).toHaveBeenCalledTimes(2);
  });

  it("stays silent on page load for rows already in Needs you", () => {
    const ui = page();
    ui.show({});
    ui.show({ p: [approval("a"), unshipped("b"), working("c")] });
    ui.show({ p: [approval("a"), unshipped("b"), working("c")] });
    expect(ui.play).not.toHaveBeenCalled();
  });

  it("stays silent for a project whose rows load later than the others", () => {
    const ui = page();
    ui.show({ p: [working("a")] });
    ui.show({ p: [working("a")], q: [approval("b")] });
    expect(ui.play).not.toHaveBeenCalled();
  });

  it("stays silent while a row stays in Needs you, even as its details change", () => {
    const ui = page();
    ui.show({ p: [working("a")] });
    ui.show({ p: [approval("a")] });
    ui.advance(5000);
    ui.show({ p: [unshipped("a")] });
    ui.advance(5000);
    ui.show({ p: [task("a", { commits: 3, pr: { number: 4, state: "open" } as ChatSessionSummary["pr"] })] });
    expect(ui.play).toHaveBeenCalledTimes(1);
  });

  it("stays silent when a row leaves Needs you, and dings again when it comes back", () => {
    const ui = page();
    ui.show({ p: [approval("a")] });
    ui.show({ p: [working("a")] });
    ui.show({ p: [task("a", { landed: true, done: false })] });
    expect(ui.play).not.toHaveBeenCalled();
    const replied = task("b", { messageCount: 1, lastAssistantMessageId: "m1" });
    ui.show({ p: [working("b")] });
    ui.advance(5000);
    ui.show({ p: [replied] });
    expect(ui.play).toHaveBeenCalledTimes(1);
    ui.markRead("p", replied);
    ui.advance(5000);
    ui.show({ p: [replied] });
    ui.advance(5000);
    ui.show({ p: [working("b")] });
    ui.advance(5000);
    ui.show({ p: [approval("b")] });
    expect(ui.play).toHaveBeenCalledTimes(2);
  });

  it("makes one ding for several rows arriving together or within a second", () => {
    const ui = page();
    ui.show({ p: [working("a"), working("b")], q: [working("c"), working("d")] });
    ui.show({ p: [approval("a"), unshipped("b")], q: [working("c"), working("d")] });
    ui.advance(400);
    ui.show({ p: [approval("a"), unshipped("b")], q: [approval("c"), working("d")] });
    ui.advance(500);
    expect(ui.play).toHaveBeenCalledTimes(1);
    ui.advance(200);
    ui.show({ p: [approval("a"), unshipped("b")], q: [approval("c"), approval("d")] });
    expect(ui.play).toHaveBeenCalledTimes(2);
  });

  it("makes no sound while switched off, and does not announce old arrivals when switched back on", () => {
    let enabled = false;
    const ui = page({ enabled: () => enabled });
    ui.show({ p: [working("a"), working("b")] });
    ui.show({ p: [approval("a"), working("b")] });
    expect(ui.play).not.toHaveBeenCalled();
    enabled = true;
    ui.advance(5000);
    ui.show({ p: [approval("a"), working("b")] });
    expect(ui.play).not.toHaveBeenCalled();
    ui.show({ p: [approval("a"), approval("b")] });
    expect(ui.play).toHaveBeenCalledTimes(1);
  });

  it("treats a task that disappears and returns as new", () => {
    const ui = page();
    ui.show({ p: [working("a")] });
    ui.show({ p: [] });
    ui.show({ p: [approval("a")] });
    expect(ui.play).not.toHaveBeenCalled();
  });
});
