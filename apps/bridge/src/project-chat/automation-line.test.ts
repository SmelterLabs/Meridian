import { describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../../shared/automation-settings.js";
import type { TaskAutomationStatus } from "../../../../shared/contracts/automation.js";
import type { TaskReviewRun } from "../../../../shared/contracts/review.js";
import { MAX_AUTOMATIC_REVIEWS, TaskAutomation } from "./automation.js";

/** The line for reviews: several finished tasks, two reviews at once, and what each task's row says of its
 *  place. Everything here is invented. */

const HEAD = "aaaaaaa1111111111111111111111111111111111";
const run = (over: Partial<TaskReviewRun>): TaskReviewRun => ({
  id: "r1", round: 1, model: "claude:reviewer", commitSha: HEAD, headSha: HEAD, baseSha: "base", status: "completed", verdict: "approve",
  summary: "Fine.", riskLevel: "low", changeGroups: [], findings: [], startedAt: "2026-12-01T10:00:00.000Z", finishedAt: "2026-12-01T10:02:00.000Z", ...over,
} as TaskReviewRun);

interface Task { reviews: TaskReviewRun[]; activity: TaskAutomationStatus | null; acted: string[]; paused?: { reason: string }; gone?: boolean }

function lineWorld(names: string[]) {
  const tasks = new Map<string, Task>(names.map((name) => [name, { reviews: [], activity: null, acted: [] }]));
  const started: string[] = [];
  let most = 0;
  const control = {
    /** Runs while a task's state is being read. */
    onRead: async (_name: string): Promise<void> => {},
    /** Runs while a review is on its way to starting, before it counts as running. */
    onStart: async (_name: string): Promise<void> => {},
  };
  const active = () => [...tasks.values()].filter((task) => task.reviews[0]?.status === "running").length;
  const chat = {
    automationTasks: () => names.map((session) => ({ project: "shop", session })),
    automationTask: (_p: string, name: string) => {
      const task = tasks.get(name)!;
      return task.gone ? null : {
        root: { key: "shop", folder: "/work/shop" },
        summary: { id: name, commits: 1, running: false, latestReview: null, pr: null }, overrides: undefined, paused: task.paused,
        lastTurn: { outcome: "finished", at: "2026-12-01T09:59:00.000Z" }, acted: task.acted, resolves: 0, planUnfinished: false,
      };
    },
    automationFor: async () => ({ values: { ...AUTOMATION_DEFAULTS, autoReview: "on" }, sources: { autoReview: "global" } }),
    projectStatus: async (_root: unknown, name: string) => {
      await control.onRead(name);
      return { project: {}, task: { id: name, headSha: HEAD, uncommitted: [], conflictingFiles: [], pr: null, commits: 1 } };
    },
    claimAutomationAction: (_p: string, name: string, key: string) => {
      const { acted } = tasks.get(name)!;
      return acted.includes(key) ? false : Boolean(acted.push(key));
    },
    releaseAutomationAction: () => {},
    automationNotice: () => {},
    setAutomationActivity: (_p: string, name: string, status: TaskAutomationStatus | null) => { tasks.get(name)!.activity = status; },
    oweAutomationLook: (_p: string, name: string) => { tasks.get(name)!.activity = { state: "looking" }; },
    beginAutomationLook: () => {},
    endAutomationLook: (_p: string, name: string, then: TaskAutomationStatus | null) => {
      const task = tasks.get(name)!;
      if (task.activity?.state === "looking") task.activity = then;
    },
    setTaskAutomationPaused: async (_p: string, name: string, pause: { reason: string }) => {
      Object.assign(tasks.get(name)!, { paused: pause, activity: null });
      return {};
    },
  };
  const reviews = {
    get activeRuns() { return active(); },
    snapshot: async (_p: string, name: string) => {
      const { reviews: history } = tasks.get(name)!;
      return {
        latest: history[0] ?? null, history, suggestedModel: "claude:reviewer", authorModel: "claude:author", headSha: HEAD,
        uiFilesTouched: false, stale: false, comparisonConfirmed: true, lane: "standard",
      };
    },
    start: async (_p: string, name: string) => {
      await control.onStart(name);
      const task = tasks.get(name)!;
      task.reviews = [run({ id: `${name}-${task.reviews.length + 1}`, status: "running", verdict: null }), ...task.reviews];
      started.push(name);
      most = Math.max(most, active());
      return { ok: true, reviewId: "x", model: "claude:reviewer" };
    },
  };
  const automation = new TaskAutomation(chat as never, reviews as never, {});
  /** A review ends the way the review service ends one: its record first, then everyone who waits is told. */
  const end = async (name: string, how: Partial<TaskReviewRun> = {}) => {
    const task = tasks.get(name)!;
    task.reviews = [{ ...task.reviews[0]!, status: "completed", verdict: "approve", ...how }, ...task.reviews.slice(1)];
    automation.reviewFinished("shop", name);
    await automation.idle();
  };
  const finish = async (...finished: string[]) => {
    for (const name of finished) { automation.notify("shop", name); await automation.idle(); }
  };
  return {
    automation, tasks, started, control, end, finish, most: () => most,
    line: () => names.filter((name) => tasks.get(name)!.activity?.state === "review_queue").map((name) => [name, tasks.get(name)!.activity!.ahead]),
    says: (name: string) => tasks.get(name)!.activity,
  };
}

describe("the line for reviews", () => {
  it("says how many tasks are ahead, and moves everyone up when a review ends", async () => {
    const w = lineWorld(["a", "b", "c", "d", "e"]);
    await w.finish("a", "b", "c", "d", "e");
    expect(w.started).toEqual(["a", "b"]);
    expect(w.line()).toEqual([["c", 0], ["d", 1], ["e", 2]]);
    for (const name of ["c", "d", "e"]) expect(w.automation.isWaiting("shop", name), name).toBe(true);

    await w.end("a");
    expect(w.started).toHaveLength(3);
    expect(w.line().map(([, ahead]) => ahead)).toEqual([0, 1]);
    await w.end("b");
    expect(w.started).toHaveLength(4);
    expect(w.line().map(([, ahead]) => ahead)).toEqual([0]);
    await w.end(w.started[2]!);
    expect([...w.started].sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(w.line()).toEqual([]);
    expect(w.most()).toBe(MAX_AUTOMATIC_REVIEWS);
  });

  it("keeps a task's place when it is looked at again for another reason", async () => {
    const w = lineWorld(["a", "b", "c", "d", "e"]);
    await w.finish("a", "b", "c", "d", "e");
    await w.finish("c", "e", "d");
    expect(w.line()).toEqual([["c", 0], ["d", 1], ["e", 2]]);
  });

  it("moves up after a cancelled and after a failed review too", async () => {
    for (const how of [{ status: "canceled", verdict: null }, { status: "failed", verdict: null, error: "You've hit your usage limit for this account." }] as Partial<TaskReviewRun>[]) {
      const w = lineWorld(["a", "b", "c", "d"]);
      await w.finish("a", "b", "c", "d");
      await w.end("a", how);
      expect(w.started, String(how.status)).toHaveLength(3);
      expect(w.line().map(([, ahead]) => ahead), String(how.status)).toEqual([0]);
      expect(w.tasks.get("a")!.paused, String(how.status)).toBeDefined();
    }
  });

  it("lets nobody wait behind a task that is gone or was paused in line", async () => {
    const w = lineWorld(["a", "b", "c", "d", "e"]);
    await w.finish("a", "b", "c", "d", "e");
    w.tasks.get("c")!.gone = true;
    w.tasks.get("d")!.paused = { reason: "You paused automation." };
    await w.finish("c", "d");
    expect(w.says("e")).toEqual({ state: "review_queue", ahead: 0 });
  });

  it("never runs more than its limit when several tasks finish in the same moment", async () => {
    const w = lineWorld(["a", "b", "c", "d", "e"]);
    w.control.onStart = () => new Promise((resolve) => setTimeout(resolve, 5));
    w.automation.notifyAll();
    await w.automation.idle();
    expect(w.started).toHaveLength(MAX_AUTOMATIC_REVIEWS);
    expect(w.most()).toBe(MAX_AUTOMATIC_REVIEWS);
    expect(w.line().map(([, ahead]) => ahead).sort()).toEqual([0, 1, 2]);
  });

  it("wakes the line when a review that was being started did not start", async () => {
    const w = lineWorld(["a", "b", "c"]);
    w.control.onStart = async (name) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (name !== "c") throw new Error("The reviewer is not installed.");
    };
    w.automation.notifyAll();
    await w.automation.idle();
    expect(w.started).toEqual(["c"]);
    expect(w.line()).toEqual([]);
    expect(w.tasks.get("a")!.paused?.reason).toContain("The reviewer is not installed.");
  });
});

describe("a look that goes wrong", () => {
  it("gives the task back with what went wrong, and leaves its place in the line", async () => {
    const w = lineWorld(["a", "b", "c", "d"]);
    await w.finish("a", "b", "c", "d");
    w.control.onRead = async (name) => { if (name === "c") throw new Error("git went away"); };
    await w.finish("c");
    expect(w.says("c")).toEqual({ state: "stalled", brief: "Next step could not be worked out", detail: "Meridian could not work out this task's next step: git went away" });
    expect(w.says("d")).toEqual({ state: "review_queue", ahead: 0 });
    // Looked at again, it carries on.
    w.control.onRead = async () => {};
    await w.finish("c");
    expect(w.says("c")).toEqual({ state: "review_queue", ahead: 1 });
  });

  it("still takes the look that was asked for while the failing one ran", async () => {
    const w = lineWorld(["a"]);
    let reads = 0;
    w.control.onRead = async (name) => {
      if (++reads > 1) return;
      w.automation.notify("shop", name);
      throw new Error("git went away");
    };
    await w.finish("a");
    expect(reads).toBe(2);
    expect(w.started).toEqual(["a"]);
    expect(w.says("a")).toEqual({ state: "reviewing" });
  });
});
