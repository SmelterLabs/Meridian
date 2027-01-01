import { describe, expect, it, vi } from "vitest";
import { taskStatus, taskStatusText, taskStatusTone, type ChatSessionSummary } from "./chatClient";
import {
  createNeedsYouDingTracker, HIDDEN_DING_HEARTBEAT_MS, needsYouStates, projectsToPollForDing, sidebarState, type ActiveTaskRow,
} from "./needsYou";
import { phoneNextStep, stepInDetails } from "./phoneNextStep";
import { taskAnswer, withLiveReview } from "./taskAnswer";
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

describe("a task whose only next step is its pull request's checks finishing", () => {
  const HEAD = "a".repeat(40);
  const approved = {
    id: "review-1", revision: 1, commitSha: HEAD, headSha: HEAD, model: "codex:gpt", status: "completed", verdict: "approve",
    findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, stale: false, finishedAt: "2026-12-08T10:10:00Z",
  } as ChatSessionSummary["latestReview"];
  type Checks = NonNullable<NonNullable<ChatSessionSummary["pr"]>["checks"]>;
  const running: Checks = { state: "pending", headSha: HEAD, failed: [] };
  const pr = (checks: Checks | null, over: Partial<NonNullable<ChatSessionSummary["pr"]>> = {}) => ({
    number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main", headSha: HEAD, mergeableHead: HEAD,
    ...(checks ? { checks } : {}), ...over,
  });
  /** Approved, pull request open, checks running. `over` says who merges: nobody yet unless it says so. */
  const waiting = (id: string, over: Partial<ChatSessionSummary> = {}) =>
    task(id, { commits: 2, latestReview: approved, pr: pr(running), ...over });
  const words = (row: ChatSessionSummary) => taskStatusText(taskStatus(row), row.commits);
  const automationWaiting = { automationStatus: { state: "waiting_checks", detail: "its checks are still running" } } as Partial<ChatSessionSummary>;
  const merge = { mergeWhenChecksPass: { since: "2026-12-08T10:00:00Z", head: HEAD } } as Partial<ChatSessionSummary>;

  const whoMerges: Array<{ name: string; row: ChatSessionSummary; says: string }> = [
    { name: "automatic merge is on", row: waiting("auto", automationWaiting), says: "PR #7 · checks running" },
    { name: "the person asked for the merge", row: waiting("asked", merge), says: "PR #7 · waiting for checks" },
    { name: "merging is left to the person", row: waiting("manual"), says: "PR #7 · checks running" },
  ];
  for (const { name, row, says } of whoMerges) {
    it(`is in Working, not in Needs you, when ${name}`, () => {
      expect(sidebarState(row)).toBe("Working");
      // The filter count, the phone's Tasks badge and the sound all read this one map.
      expect(needsYouStates(["p"], { p: [row] }, {}, null).get(`p\u0000${row.id}`)).toBe(false);
    });

    it(`keeps its amber words when ${name}, so it does not look as if the agent is working`, () => {
      const status = taskStatus(row);
      expect(taskStatusText(status, row.commits)).toBe(says);
      expect(taskStatusTone(status)).toBe("attention");
      expect(status.kind).toBe("pr");
      // The phone's bar says the same words in the same colour and offers nothing to press.
      const step = phoneNextStep({ row });
      expect(step).toEqual({ kind: "quiet", words: says, tone: "attention" });
      expect(stepInDetails(step)).toBe(false);
    });
  }

  it("makes no sound when a turn ends into waiting for checks, and one when the checks pass and the merge is the person's", () => {
    const { play, show, advance } = page();
    show({ p: [task("t", { running: true, commits: 2, latestReview: approved, pr: pr(running) })] });
    show({ p: [waiting("t")] });
    advance(5_000);
    show({ p: [waiting("t")] });
    expect(play).not.toHaveBeenCalled();
    const passed = waiting("t", { pr: pr({ state: "passed", headSha: HEAD, failed: [] }) });
    expect(words(passed)).toBe("PR #7 · approved");
    expect(show({ p: [passed] }).get("p\u0000t")).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
  });

  const needsAPerson: Array<{ name: string; row: ChatSessionSummary; says: string }> = [
    {
      name: "the checks failed",
      row: waiting("failed", { pr: pr({ state: "failed", headSha: HEAD, failed: ["build"] }) }),
      says: "PR #7 · checks failed",
    },
    {
      name: "the checks failed under a merge the person asked for",
      row: waiting("failed-asked", { ...merge, pr: pr({ state: "failed", headSha: HEAD, failed: ["build"] }) }),
      says: "PR #7 · checks failed",
    },
    {
      name: "automation stopped itself",
      row: waiting("stopped", { automationPaused: { reason: "The checks of pull request #7 had not finished after 30 minutes.", at: "t", by: "automation" } } as Partial<ChatSessionSummary>),
      says: "Checks did not finish",
    },
    { name: "the pull request conflicts", row: waiting("conflict", { pr: pr(running, { conflicted: true }) }), says: "PR #7 · conflict" },
    {
      name: "a commit is held for the person's OK",
      row: waiting("hold", { commitFailure: { at: "t", step: "checks-changed", reason: "The task changed a script that runs at a commit.", files: 1, output: "" } } as Partial<ChatSessionSummary>),
      says: "Needs your OK",
    },
    {
      name: "the checks passed and merging is left to the person",
      row: waiting("passed", { pr: pr({ state: "passed", headSha: HEAD, failed: [] }) }),
      says: "PR #7 · approved",
    },
    {
      name: "the work is unreviewed and the review is left to the person: Run Review can be pressed now",
      row: waiting("unreviewed", { latestReview: null }),
      says: "PR #7 · not reviewed",
    },
    {
      name: "the checks have not finished in half an hour and nobody else is waiting for them",
      row: waiting("overdue", { pr: pr({ ...running, overdue: true }) }),
      says: "PR #7 · checks still running",
    },
  ];
  for (const { name, row, says } of needsAPerson) {
    it(`is in Needs you when ${name}`, () => {
      expect(words(row)).toBe(says);
      expect(sidebarState(row)).toBe("Needs you");
      expect(needsYouStates(["p"], { p: [row] }, {}, null).get(`p\u0000${row.id}`)).toBe(true);
      // The phone's bar has a step for it: never the quiet line of a task nobody is needed for.
      expect(phoneNextStep({ row })?.kind).not.toBe("quiet");
    });
  }

  it("dings when running checks turn into failed ones", () => {
    const { play, show } = page();
    show({ p: [waiting("t")] });
    show({ p: [waiting("t", { pr: pr({ state: "failed", headSha: HEAD, failed: ["build"] }) })] });
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("stays out of Needs you past half an hour while automation or a requested merge is still waiting: each has its own limit", () => {
    const overdue = pr({ ...running, overdue: true });
    expect(sidebarState(waiting("auto", { ...automationWaiting, pr: overdue }))).toBe("Working");
    expect(sidebarState(waiting("asked", { ...merge, pr: overdue }))).toBe("Working");
    // Amber, with what to do in the tooltip: nothing failed.
    const status = taskStatus(waiting("manual", { pr: overdue }));
    expect(taskStatusTone(status)).toBe("attention");
    expect(status.detail).toContain("They have not finished in half an hour");
  });

  it("is unreviewed work that still waits for nobody once the person asked for the merge", () => {
    const row = waiting("asked-unreviewed", { ...merge, latestReview: null });
    expect(words(row)).toBe("PR #7 · waiting for checks");
    expect(sidebarState(row)).toBe("Working");
  });

  it("keeps a hidden page asking for its project, so the list hears that the checks finished", () => {
    const projects = [{ key: "alpha" }, { key: "beta" }];
    expect(projectsToPollForDing(projects, { alpha: [waiting("t")], beta: [task("idle")] })).toEqual([{ key: "alpha" }]);
    // Once they are overdue the row is in Needs you and only the heartbeat asks.
    expect(projectsToPollForDing(projects, { alpha: [waiting("t", { pr: pr({ ...running, overdue: true }) })], beta: [] })).toEqual([]);
  });
});

describe("a task that waits for its base branch", () => {
  const HEAD = "a".repeat(40);
  const approved = { id: "r1", round: 1, status: "completed", verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, stale: false, commitSha: HEAD, headSha: HEAD };
  const failed = { state: "failed", headSha: HEAD, failed: ["test"], fixable: ["test"] };
  const waiting = (id: string, onBase: Record<string, unknown> = { waiting: "2026-12-01T12:00:00.000Z" }, over: Partial<ChatSessionSummary> = {}) => task(id, {
    commits: 2, latestReview: approved,
    pr: { number: 7, url: "https://example.test/o/r/pull/7", state: "open", base: "main", mergeableHead: HEAD, checks: failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["test"], ...onBase } },
    ...over,
  } as never);

  it("is in Working, not Needs you, says what it waits on, and makes no sound", () => {
    const row = waiting("t");
    const status = taskStatus(row);
    expect(status).toMatchObject({ kind: "pr", waitsOn: "checks", label: "PR #7 · waiting on main" });
    expect(status.detail).toContain("Nothing is needed from you: Meridian watches main and carries on when its checks pass.");
    // Merge anyway is still said as the one choice a person has.
    expect(status.detail).toContain("To merge now, press Merge PR and choose Merge anyway.");
    expect(sidebarState(row)).toBe("Working");
    expect(needsYouStates(["p"], { p: [row] }, {}, null).get("p\u0000t")).toBe(false);
    // The card at the top of Details says the same: whose failure it is, that nothing is needed, and what follows.
    expect(taskAnswer(row)).toMatchObject({
      needsYou: false, label: null,
      happened: "The check “test” failed on this pull request, and it fails on main as well, so it is not this change.",
      needed: "Nothing needed from you.",
      after: "Meridian watches main and carries on by itself when its checks pass.",
    });
    // Once main passes and the merge is the person's, the card's one button is the merge.
    expect(taskAnswer(waiting("t", { basePassed: true }))).toMatchObject({ needsYou: true, label: "Merge PR", needed: "Press Merge PR." });
    // The same failure without a wait is a person's to look at, as before.
    expect(sidebarState(waiting("plain", {}))).toBe("Needs you");
    expect(taskStatus(waiting("plain", {})).label).toBe("PR #7 · checks failed");
    // Arriving in the wait from running checks does not ring.
    const p = page();
    p.show({ p: [task("t", { commits: 2, latestReview: approved, pr: { number: 7, state: "open", checks: { state: "pending", headSha: HEAD, failed: [] } } } as never)] });
    p.show({ p: [row] });
    expect(p.play).not.toHaveBeenCalled();
    // On a phone the bar offers no button for it either.
    expect(phoneNextStep({ row })).not.toMatchObject({ kind: "act" });
  });

  it("comes back to Needs you when the base passes and the merge is the person's, and when the wait is for another commit", () => {
    const passed = waiting("t", { basePassed: true });
    expect(sidebarState(passed)).toBe("Needs you");
    expect(taskStatus(passed).detail).toContain("Press Merge PR: Meridian brings main in and merges once the checks of the new commit pass.");
    // A wait recorded for an older commit says nothing about the checks of this one.
    const moved = waiting("t", { waiting: "2026-12-01T12:00:00.000Z", headSha: "b".repeat(40) });
    expect(sidebarState(moved)).toBe("Needs you");
  });
});

describe("a 0-commit task whose last reply did not finish", () => {
  it.each([["stopped", "was stopped"], ["failed", "failed"]] as const)("says it %s, in the card of a task at rest", (lastReplyEnded, said) => {
    const row = task("release", { commits: 0, messageCount: 2, lastAssistantMessageId: "a-2", lastReplyEnded });
    expect(sidebarState(row, false)).toBe("Idle");
    expect(phoneNextStep({ row })).toBeNull();
    expect(taskAnswer(row)).toMatchObject({
      needsYou: false, label: null, needed: "Nothing needed from you.",
      happened: `The last reply ${said} before it committed anything.`, alternatives: [],
    });
  });
});

describe("a 0-commit task that finished replying", () => {
  it("stays in Idle without Needs you count, ding, or phone bar, while Details offers calm Mark done and Close task actions", () => {
    const replied = task("release", { commits: 0, messageCount: 2, lastAssistantMessageId: "a-2" });
    // Viewed (on screen): Idle, out of Needs you, no phone next-step bar.
    expect(sidebarState(replied, false)).toBe("Idle");
    expect(needsYouStates(["p"], { p: [replied] }, {}, { projectKey: "p", sessionId: "release" }).get("p\u0000release")).toBe(false);
    expect(phoneNextStep({ row: replied })).toBeNull();
    // No ding when the active 0-commit task finishes its turn on screen.
    const ui = page({ active: { projectKey: "p", sessionId: "release" } });
    ui.show({ p: [working("release")] });
    ui.show({ p: [replied] });
    expect(ui.play).not.toHaveBeenCalled();

    // Details card stays calm (`needsYou: false`) with updated copy and Mark done / Close task choices.
    expect(taskAnswer(replied)).toMatchObject({
      needsYou: false,
      label: null,
      needed: "Nothing needed from you.",
      happened: "Finished without committing code changes.",
      after: "Mark it done or close it if the task is complete, or reply to continue.",
      alternatives: [
        { step: "mark_done", label: "Mark done" },
        { step: "close_task", label: "Close task" },
      ],
    });

    // Once marked done, it moves to Done, stays out of Needs you, and drops Mark done.
    const done = { ...replied, done: true };
    expect(sidebarState(done)).toBe("Done");
    expect(needsYouStates(["p"], { p: [done] }, {}, null).get("p\u0000release")).toBe(false);
    expect(phoneNextStep({ row: done })).toBeNull();
    expect(taskAnswer(done).alternatives.map((choice) => choice.step)).toEqual(["close_task"]);
  });
});

describe("a task automation takes from the reply to the end", () => {
  const HEAD = "a".repeat(40);
  const on = (over: object = {}) => ({ values: { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off", ...over }, sources: {} });
  const review = (over: object = {}) => ({
    id: "r1", revision: 1, commitSha: HEAD, headSha: HEAD, model: "codex:gpt", status: "completed", verdict: "approve",
    findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, stale: false, finishedAt: "2026-12-08T10:10:00Z", ...over,
  }) as NonNullable<ChatSessionSummary["latestReview"]>;
  const running = review({ status: "running", verdict: null, finishedAt: null });
  const findings = review({ verdict: "changes_requested", findingCount: 1, blockerCount: 1 });
  const at = (automation: object, over: Partial<ChatSessionSummary> = {}) => task("t", { commits: 2, automation, ...over } as Partial<ChatSessionSummary>);
  const pr = (state: "pending" | "passed") => ({ number: 7, url: "https://example.test/pull/7", state: "open" as const, base: "main", mergeableHead: HEAD, checks: { state, headSha: HEAD, failed: [] } });
  /** Shows each row in turn, well apart, and says which group it was in. */
  const walk = (rows: ChatSessionSummary[]) => {
    const ui = page();
    const groups = rows.map((row) => { ui.show({ p: [row] }); ui.advance(5_000); return sidebarState(row); });
    return { groups, dings: ui.play.mock.calls.length };
  };
  const toReview = (automation: object) => [
    at(automation, { running: true }), at(automation, { automationStatus: { state: "looking", next: "review" } }),
    at(automation, { automationStatus: { state: "review_queue", ahead: 1 } }), at(automation, { automationStatus: { state: "reviewing" } }),
    at(automation, { latestReview: running, automationStatus: { state: "reviewing" } }),
  ];

  it("never visits Needs you and makes no sound when everything is automatic", () => {
    const all = on();
    const { groups, dings } = walk([
      ...toReview(all), at(all, { latestReview: findings, automationStatus: { state: "looking", next: "send" } }), at(all, { latestReview: findings, automationStatus: { state: "sending" } }),
      at(all, { running: true, latestReview: findings }), at(all, { latestReview: review({ stale: true }), automationStatus: { state: "looking", next: "review" } }), at(all, { latestReview: running }),
      at(all, { latestReview: review(), automationStatus: { state: "looking", next: "merge" } }), at(all, { latestReview: review(), automationStatus: { state: "opening_pr" } }),
      at(all, { running: true, latestReview: review() }), at(all, { latestReview: review(), pr: pr("pending"), automationStatus: { state: "waiting_checks" } }),
      at(all, { latestReview: review(), pr: pr("passed"), automationStatus: { state: "merging" } }), at(all, { latestReview: review(), pr: pr("passed"), merging: true }),
      at(all, { landed: true, done: false }),
    ]);
    expect([...new Set(groups.slice(0, -1))]).toEqual(["Working"]);
    expect(groups.at(-1)).toBe("Merged");
    expect(dings).toBe(0);
  });

  it("comes to Needs you once, with one sound, when the step after the automatic ones is the person's", () => {
    const partly = on({ autoMerge: "off" });
    const { groups, dings } = walk([...toReview(partly), at(partly, { latestReview: review() }), at(partly, { latestReview: review() })]);
    expect(groups).toEqual(["Working", "Working", "Working", "Working", "Working", "Needs you", "Needs you"]);
    expect(dings).toBe(1);
    expect(taskStatus(at(partly, { latestReview: review() })).label).toBe("Approved · ready to merge");
  });

  it("comes to Needs you with one sound and the reason when Meridian stalls or stops", () => {
    const stalled = at(on(), { automationStatus: { state: "stalled", brief: "Review did not start", detail: "Meridian got no further with starting a review, so the next step is yours." } });
    expect(walk([...toReview(on()).slice(0, 4), stalled])).toEqual({ groups: ["Working", "Working", "Working", "Working", "Needs you"], dings: 1 });
    expect(taskStatus(stalled).label).toBe("Review did not start");
    expect(taskAnswer(stalled)).toMatchObject({ needsYou: true, label: "Run Review", happened: expect.stringContaining("Meridian got no further with starting a review") });
    const stopped = at(on(), { automationPaused: { reason: "The review failed twice.", at: "2026-12-08T10:12:00Z", by: "automation" } });
    expect(walk([...toReview(on()), stopped])).toMatchObject({ dings: 1 });
    expect(taskStatus(stopped).label).toBe("Review failed twice");
  });

  it("does not visit Needs you when the page hears of the review's end before the list does", () => {
    // The open task's own stream brings the verdict; what Meridian does about it comes with the next list read.
    for (const verdict of [review(), findings]) {
      const heard = withLiveReview(at(on(), { latestReview: running }), verdict);
      expect(heard.latestReview).toBe(verdict);
      expect(sidebarState(heard)).toBe("Working");
      const next = at(on(), { latestReview: verdict, automationStatus: { state: "looking", next: verdict.verdict === "approve" ? "merge" : "send" } });
      expect(walk([...toReview(on()), heard, next])).toMatchObject({ dings: 0 });
    }
    // Nothing automatic, or paused: the person's at once, as before.
    expect(sidebarState(withLiveReview(at({ ...on({ autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off" }) }, { latestReview: running }), review()))).toBe("Needs you");
    expect(sidebarState(withLiveReview(at(on(), { latestReview: running, automationPaused: { reason: "Paused by you.", at: "t" } }), review()))).toBe("Needs you");
    // A later word on a review that had ended already changes nothing of whose turn it is.
    expect(withLiveReview(at(on(), { latestReview: review() }), review({ revision: 2 })).automationStatus).toBeUndefined();
  });
});
