import { afterEach, describe, expect, it } from "vitest";
import type { AutomationSettings } from "../../../shared/contracts/automation.js";
import { taskTurn } from "../../../shared/task-turn.js";
import { blocker, newWorld, removeWorlds, start } from "./project-chat/automation-scene.js";

/** Whose turn it is, in every task list the Bridge answers with while automation works: a real repository, the
 *  chat and review services wired as the Bridge wires them, and stand-in CLIs. */

afterEach(removeWorlds);

type Scene = ReturnType<typeof start>;
type Seen = { who: string | null; state: string; says: string };

const watching = new Set<() => Promise<void>>();
/** Reads the task list without a pause, one answer after another as a page does, and keeps each that differs from
 *  the one before (`seen`): whose turn it was, and what automation said. The list is also read at every change of
 *  it; those reads overlap, so they have no order and are only counted (`ever`). */
function watch(s: Scene, id: string) {
  const seen: Seen[] = [];
  const ever = new Set<string | null>();
  let on = true;
  const reads = new Set<Promise<unknown>>();
  const read = async (): Promise<Seen | null> => {
    const row = await s.row(id);
    if (!row) return null;
    const turn = taskTurn(row);
    ever.add(turn.who);
    return { who: turn.who, state: row.running ? "running" : row.latestReview?.status === "running" ? "review" : row.automationStatus?.state ?? "", says: turn.says };
  };
  const changed = s.chat.listChanged.bind(s.chat);
  s.chat.listChanged = (...args) => {
    changed(...args);
    if (!on) return;
    const one = read().catch(() => {}).finally(() => reads.delete(one));
    reads.add(one);
  };
  const keep = (now: Seen | null) => { if (now && JSON.stringify(now) !== JSON.stringify(seen.at(-1))) seen.push(now); };
  const loop = (async () => {
    while (on) {
      keep(await read());
      await new Promise((next) => setImmediate(next));
    }
  })();
  const end = async () => {
    on = false;
    watching.delete(end);
    await loop;
    await Promise.all(reads);
    keep(await read());
  };
  loop.catch(() => {});
  watching.add(end);
  return { seen, ever, end, who: () => seen.map(({ who }) => who).filter((who, at, all) => who !== all[at - 1]), states: () => seen.map(({ state }) => state) };
}
/** Before a scene stops: a list that is still being read would be refused. */
async function stop(s: Scene) {
  for (const end of [...watching]) await end();
  await s.stop();
}

/** A review's verdict is on its record a moment before the review has ended. */
const approved = (row: Awaited<ReturnType<Scene["row"]>>) => row.latestReview?.status === "completed" && row.latestReview.verdict === "approve";

const ONLY: [string, Partial<AutomationSettings>][] = [
  ["Send findings", { autoSendFindings: "blockers_and_warnings" }], ["Resolve conflicts", { autoResolveConflicts: "on" }],
  ["Merge", { autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off" }],
];

describe("whose turn it is while automation works, end to end", () => {
  it("is never the person's from the first reply to the merge, with everything automatic", async () => {
    const s = start(newWorld({ remote: true }), {
      autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on", autoMerge: "on", holdUiChanges: "off", holdDeepLane: "off",
    });
    try {
      await s.configure();
      let polls = 0;
      s.github.control.rollup = () => {
        const done = ++polls > 6;
        return [{ __typename: "CheckRun", name: "tests", status: done ? "COMPLETED" : "IN_PROGRESS", conclusion: done ? "SUCCESS" : null }];
      };
      s.queue(
        { verdict: "changes_requested", summary: "Breaks on an empty cart.", findings: [blocker("Totals are wrong for an empty cart", "totals.txt")] },
        { verdict: "approve", summary: "Fixed.", findings: [] },
      );
      const id = await s.begin("Add the totals. [[write:totals.txt]]");
      const w = watch(s, id);
      await s.merged(id);
      await w.end();
      expect(w.seen.filter(({ who }) => who === "person")).toEqual([]);
      expect([...w.ever]).not.toContain("person");
      expect(w.who().at(-1)).toBeNull();
      // Both reviews, the hand-back and the pull request were each said.
      for (const state of ["running", "looking", "review", "opening_pr", "waiting_checks"]) expect(w.states(), state).toContain(state);
      expect(w.states().filter((state) => state === "review").length).toBeGreaterThanOrEqual(2);
      for (const { who, says } of w.seen) if (who === "meridian") expect(says).toMatch(/\. .+\.$/);
      // Every look named the step that followed it, so the row never said less than it knew.
      for (const { state, says } of w.seen) if (state === "looking") expect(says).not.toContain("working out the next step");
    } finally {
      await stop(s);
    }
  }, 180_000);

  it("is the person's at once when the review approved and only reviewing is automatic", async () => {
    const s = start(newWorld(), { autoReview: "on" });
    try {
      await s.configure();
      const id = await s.begin("Add the totals. [[write:totals.txt]]");
      const w = watch(s, id);
      await s.until("the approval", async () => approved(await s.row(id)));
      await s.settle(id);
      await w.end();
      expect(w.who()).toEqual(["agent", "meridian", "person"]);
      // Nothing between the end of the review and the person: no look that has nothing to do. Why the merge is
      // theirs is said once automation has looked.
      expect(w.states().slice(w.states().lastIndexOf("review") + 1)).toEqual(["", "held"]);
      expect((await s.row(id)).automationStatus?.detail).toBe("“Merge automatically” is off in the general settings");
    } finally {
      await stop(s);
    }
  }, 120_000);

  it("is the person's as soon as unreviewed work is finished, with any other setting on alone, off, or paused", async () => {
    const s = start(newWorld(), {});
    try {
      await s.configure();
      const tasks: { name: string; id: string; w: ReturnType<typeof watch> }[] = [];
      for (const [name, settings, paused] of [...ONLY.map(([name, on]) => [name, on, false] as const), ["off", {}, false] as const, ["paused", { autoReview: "on" }, true] as const]) {
        const id = await s.begin("Add the totals. [[write:totals.txt]] [[hold]]");
        await s.chat.setTaskAutomation("alpha", id, settings);
        if (paused) await s.chat.setTaskAutomationPaused("alpha", id, { reason: "You paused automation for this task." });
        tasks.push({ name, id, w: watch(s, id) });
      }
      s.releaseTask();
      for (const { id } of tasks) await s.settle(id);
      for (const { name, w } of tasks) {
        await w.end();
        expect(w.who(), name).toEqual(["agent", "person"]);
        expect([...w.ever], name).not.toContain("meridian");
        expect(w.states().filter(Boolean), name).toEqual(["running"]);
      }
      expect(s.reviewsRun()).toBe(0);
    } finally {
      s.releaseTask();
      await stop(s);
    }
  }, 180_000);

  it("is the person's when the reply asked something, though its work could be reviewed", async () => {
    const s = start(newWorld(), { autoReview: "on" });
    try {
      await s.configure();
      const id = await s.begin("Add the totals. [[write:totals.txt]] [[ask]]");
      const w = watch(s, id);
      await s.settle(id);
      await w.end();
      expect(w.who()).toEqual(["agent", "person"]);
      expect(w.seen.at(-1)!.says).toBe("Which currency should totals use?");
    } finally {
      await stop(s);
    }
  }, 120_000);

  it("keeps tasks in line for a review Meridian's for as long as it takes, and says their place", async () => {
    const s = start(newWorld(), { autoReview: "on" }, { automationStallMs: 3_000 });
    try {
      await s.configure();
      const approve = { verdict: "approve", summary: "Fine.", findings: [], hold: true };
      s.queue(approve, approve, approve, approve);
      const ids: string[] = [];
      for (const name of ["one", "two", "three", "four"]) {
        const id = await s.begin(`Add it. [[write:${name}.txt]]`);
        ids.push(id);
        // One after another, so that the order of the line is known.
        await s.until("the next step of the task", async () => ["reviewing", "review_queue"].includes((await s.row(id)).automationStatus?.state ?? ""));
      }
      const [third, fourth] = [watch(s, ids[2]!), watch(s, ids[3]!)];
      // Longer than a step may take without progress.
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect((await s.row(ids[2]!)).automationStatus).toEqual({ state: "review_queue", ahead: 0 });
      expect((await s.row(ids[3]!)).automationStatus).toEqual({ state: "review_queue", ahead: 1 });
      expect(taskTurn(await s.row(ids[3]!)).says).toBe("Built. In line for review, 1 ahead. Then you act on what it finds.");
      s.releaseReview();
      await s.until("all four reviews", async () => (await Promise.all(ids.map((id) => s.row(id)))).every(approved));
      for (const w of [third, fourth]) {
        await w.end();
        expect(w.who()).toEqual(["meridian", "person"]);
      }
    } finally {
      s.releaseReview();
      await stop(s);
    }
  }, 180_000);

  it("gives a task back with a reason when its next step comes to nothing, and takes it again when the step does come", async () => {
    const s = start(newWorld(), { autoReview: "on" }, { automationStallMs: 400 });
    const real = s.feature.runner.start.bind(s.feature.runner);
    let go = () => {};
    const held = new Promise<void>((resolve) => { go = resolve; });
    try {
      await s.configure();
      s.feature.runner.start = async (...args) => { await held; return real(...args); };
      const id = await s.begin("Add the totals. [[write:totals.txt]]");
      await s.until("the task is given back", async () => (await s.row(id)).automationStatus?.state === "stalled");
      expect(taskTurn(await s.row(id))).toEqual({ who: "person", label: "Review did not start", says: "Meridian got no further with starting a review, so the next step is yours." });
      expect((await s.row(id)).automationPaused).toBeUndefined();
      go();
      await s.until("the review", async () => approved(await s.row(id)));
      await s.settle(id);
      // Nothing of the stop is left: only that the merge is the person's.
      expect((await s.row(id)).automationStatus).toMatchObject({ state: "held", setting: "autoMerge" });
    } finally {
      go();
      await stop(s);
    }
  }, 120_000);

  it("gives a task back with what went wrong when looking at it fails", async () => {
    const s = start(newWorld(), { autoReview: "on" });
    try {
      await s.configure();
      s.feature.runner.snapshot = async () => { throw new Error("git went away"); };
      const id = await s.begin("Add the totals. [[write:totals.txt]]");
      await s.settle(id);
      expect(taskTurn(await s.row(id))).toEqual({ who: "person", label: "Next step could not be worked out", says: "Meridian could not work out this task's next step: git went away" });
    } finally {
      await stop(s);
    }
  }, 120_000);
});

describe("whose turn it is after a restart, end to end", () => {
  it("is right in the first list, and a look that never comes gives the task back", async () => {
    const world = newWorld();
    const first = start(world, { autoReview: "on" });
    await first.configure();
    const reviewed = await first.task("Add the totals. [[write:totals.txt]]");
    expect((await first.row(reviewed)).latestReview?.verdict).toBe("approve");
    await first.stop();
    const off = start(world, {});
    await off.configure();
    const unreviewed = await off.task("Add shipping. [[write:shipping.txt]]");
    await off.stop();

    // A Bridge whose pass over the tasks never comes.
    const lost = start(world, { autoReview: "on" }, { automationStallMs: 3_000 });
    try {
      await lost.configure();
      lost.chat.resumeInterruptedTasks = () => new Promise(() => {});
      lost.chat.scheduleRestartResume(50);
      expect(taskTurn(await lost.row(unreviewed)).who).toBe("meridian");
      await lost.until("the task is given back", async () => taskTurn(await lost.row(unreviewed)).who === "person");
      expect(taskTurn(await lost.row(unreviewed)).says).toContain("since it restarted");
    } finally {
      await stop(lost);
    }

    const second = start(world, { autoReview: "on" });
    try {
      await second.configure();
      second.chat.scheduleRestartResume(400);
      // The first read of all, before anything was looked at.
      const rows = await second.chat.listSessions("alpha");
      const turn = (id: string) => taskTurn(rows.find((row) => row.id === id)!).who;
      expect(turn(unreviewed)).toBe("meridian");
      expect(turn(reviewed)).toBe("person");
      const w = watch(second, unreviewed);
      await second.until("the review", async () => approved(await second.row(unreviewed)));
      await second.settle(unreviewed);
      await w.end();
      expect(w.who()).toEqual(["meridian", "person"]);
    } finally {
      await stop(second);
    }
  }, 180_000);
});
