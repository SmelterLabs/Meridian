import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PLAN_STEP_COMMIT_WAITING } from "../../../shared/commit-failure.js";
import { TaskAutomation } from "./project-chat/automation.js";
import { endScenes, git, HOOK, scene, statuses, type Step } from "./project-chat/commit-scene.js";

/** A plan step whose work is finished and only waits for the person's OK to commit: one press commits it,
 *  counts the step done and carries the plan on. Everything here is invented. */

afterEach(endScenes);

const three: Step[] = [
  { title: "Prepare", prompt: "[[write:one.txt]]" },
  { title: "Change the check", prompt: "[[hook:faster]] [[write:two.txt]]" },
  { title: "Finish", prompt: "[[write:three.txt]]" },
];

it("waits as a question, and one press commits the work, finishes the step and starts the next", async () => {
  const s = await scene(three);
  const waiting = await s.run();
  expect(waiting.plan).toMatchObject({ state: "failed", currentStepIndex: 1 });
  expect(waiting.plan!.steps[1]).toMatchObject({ status: "failed", commitWaiting: true, error: PLAN_STEP_COMMIT_WAITING });
  expect(waiting.commitFailure).toMatchObject({ step: "checks-changed" });
  // One quiet line, and nothing that says the plan stopped or failed.
  expect(s.notices().map(({ text, status }) => [text, status])).toEqual([["Committed 1 file.", undefined], ["Waiting for your OK to commit (see Pull Request).", "commit-wait"]]);
  // Nothing can redo the step or go past it meanwhile, whatever asks.
  for (const act of ["startPlan", "retryPlanStep", "skipPlanStep", "markPlanStepDone"] as const) {
    expect(() => s.chat[act](s.project, s.id)).toThrow("Step 2/3 (Change the check) is finished and waits for your OK to commit.");
  }

  await s.allow();
  const after = await s.rest();
  expect(statuses(after)).toEqual(["done", "done", "done"]);
  expect(after.plan!.state).toBe("completed");
  expect(after.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(after.plan!.steps[1]!.error).toBeUndefined();
  expect(s.subjects()).toEqual(["Faster checks — Step 3/3: Finish", "Faster checks — Step 2/3: Change the check", "Faster checks — Step 1/3: Prepare"]);
  expect(after.plan!.steps[1]!.commitSha).toBe(git(["rev-parse", "HEAD~1"], s.folder));
  expect([1, 2, 3].map(s.sent)).toEqual([1, 1, 1]);
  expect(s.notices().map(({ text }) => text)).toContain("You allowed the changed scripts. Committed 2 files. Step 2/3 (Change the check) is done.");
  expect(s.chat.planStepLog("shop", s.id, 1)).toMatchObject({ status: "done", outcome: "done" });
  expect(s.chat.planStepLog("shop", s.id, 1).error).toBeUndefined();
}, 90_000);

it("completes the plan when the last step was the one waiting, so that a review follows", async () => {
  const s = await scene(three.slice(0, 2));
  const started: string[] = [];
  const reviews = {
    activeRuns: 0,
    snapshot: async () => ({ latest: null, history: [], suggestedModel: "claude:reviewer", authorModel: null, headSha: null, uiFilesTouched: false, stale: false, comparisonConfirmed: true, lane: "standard" }),
    start: async (_project: unknown, session: string) => { started.push(session); return {}; },
  };
  const automation = new TaskAutomation(s.chat, reviews as never, { settleMs: 0 });
  await s.chat.setTaskAutomation("shop", s.id, { autoReview: "on", autoSendFindings: "blockers_and_warnings", autoMerge: "on" });
  s.chat.addTaskSettledListener((project, session) => automation.notify(project, session));
  await s.run();
  // A question asked meanwhile leaves the step waiting, and does not stand in the review's way later.
  const asked = await s.say("What did you change?");
  expect(asked.plan!.steps[1]!.commitWaiting).toBe(true);
  // Every setting is on, and automation neither gives the OK nor reviews an unfinished plan.
  automation.notify("shop", s.id);
  await new Promise((go) => setTimeout(go, 1500));
  expect((await s.question())!.checks!.files).toEqual([".githooks/pre-commit"]);
  expect(s.subjects()).toHaveLength(1);
  expect(started).toEqual([]);

  await s.allow();
  expect((await s.row()).plan).toMatchObject({ state: "completed", currentStepIndex: 2 });
  await s.until("the review to start", () => started.length > 0);
  expect(started[0]).toBe(s.id);
  expect(s.notices().map(({ text }) => text)).toContain("Plan complete (2/2 steps finished). Ready to preview, review, and ship.");
}, 90_000);

it("does not finish the step when the commit still fails after the OK, and says why", async () => {
  const s = await scene([three[0]!, { title: "Change the check", prompt: "[[badhook]] [[write:two.txt]]" }, three[2]!]);
  await s.run();
  await s.allow();
  const after = await s.rest();
  expect(statuses(after)).toEqual(["done", "failed", "pending"]);
  expect(after.plan!.state).toBe("failed");
  expect(after.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(after.plan!.steps[1]!.error).toBe("You allowed the changed scripts, and its changes could still not be committed: the new check says no");
  expect(await s.question()).toMatchObject({ step: "pre-commit", reason: "the new check says no" });
  expect(s.sent(3)).toBe(0);
  // While the refused changes are still loose in the copy, Skip and Mark done refuse with 409.
  expect(() => s.chat.markPlanStepDone(s.project, s.id, 1)).toThrow(/commit was refused/);
  expect(() => s.chat.skipPlanStep(s.project, s.id)).toThrow(/commit was refused/);
  // Once the loose changes are discarded, it becomes an ordinary failed step with its ordinary ways out.
  git(["reset", "-q", "--hard"], s.folder);
  git(["clean", "-fdq"], s.folder);
  await s.chat.settleClearedCommitFailure("shop", s.id);
  expect(s.chat.markPlanStepDone(s.project, s.id, 1).plan!.state).toBe("paused");
}, 90_000);

it("keeps a paused plan paused: the step is done, and Resume starts the next one", async () => {
  const s = await scene([three[0]!, { title: "Change the check", prompt: "[[gate:go]] [[hook:faster]]" }, three[2]!]);
  s.chat.startPlan(s.project, s.id);
  await s.until("step 2 to run", async () => (await s.row()).plan!.steps[1]!.status === "running" && s.sent(2) === 1);
  s.chat.pausePlan(s.project, s.id);
  s.open("go");
  const waiting = await s.rest();
  expect(waiting.plan!.state).toBe("paused");
  expect(waiting.plan!.steps[1]!.commitWaiting).toBe(true);
  await s.allow();
  const after = await s.rest();
  expect(after.plan).toMatchObject({ state: "paused", currentStepIndex: 2 });
  expect(statuses(after)).toEqual(["done", "done", "pending"]);
  expect(s.sent(3)).toBe(0);
  s.chat.startPlan(s.project, s.id);
  expect(statuses(await s.rest())).toEqual(["done", "done", "done"]);
}, 90_000);

it.each([
  ["cut short", "[[hook:faster]] [[cut]]", { error: "The model's reply was cut short." }],
  ["blocked", "[[hook:faster]] [[blocked:It needs a release first.]]", { error: "It needs a release first.", blocked: true }],
])("leaves a step that was %s to the person, also when its commit waits as well", async (_what, prompt, said) => {
  const s = await scene([three[0]!, { title: "Change the check", prompt }, three[2]!], { model: "grok:grok-4.7" });
  const stopped = await s.run();
  expect(stopped.plan!.steps[1]).toMatchObject({ status: "failed", ...said });
  expect(stopped.plan!.steps[1]!.commitWaiting).toBeUndefined();
  await s.allow();
  const after = await s.rest();
  expect(after.commitFailure).toBeUndefined();
  expect(after.plan!.state).toBe("failed");
  expect(after.plan!.steps[1]).toMatchObject({ status: "failed", ...said });
  expect(s.sent(3)).toBe(0);
}, 90_000);

it("asks again for a file that changed since it was shown, and the step goes on waiting", async () => {
  const s = await scene(three);
  await s.run();
  const { stamp } = (await s.question())!.checks!;
  writeFileSync(join(s.folder, ".githooks", "pre-commit"), "#!/bin/sh\n# something else\nexit 0\n");
  await expect(s.chat.allowChecks(s.target, stamp)).rejects.toMatchObject({ status: 409 });
  const still = await s.row();
  expect(still.plan!.steps[1]!.commitWaiting).toBe(true);
  expect(statuses(still)).toEqual(["done", "failed", "pending"]);
  expect(s.subjects()).toHaveLength(1);
  // The task looks once more, the question names the new version, and that is what is allowed.
  await s.say("Anything else?");
  expect((await s.question())!.checks!.stamp).not.toBe(stamp);
  await s.allow();
  expect((await s.rest()).plan!.state).toBe("completed");
}, 90_000);

it("carries on by itself once the task has put the files back", async () => {
  const s = await scene(three);
  await s.run();
  const after = await s.say("[[undo]] Undo your changes to the scripts.");
  await s.until("the plan to finish", async () => (await s.row()).plan!.state === "completed");
  expect(after.commitFailure).toBeUndefined();
  expect(statuses(await s.row())).toEqual(["done", "done", "done"]);
  expect([1, 2, 3].map(s.sent)).toEqual([1, 1, 1]);
  expect(git(["show", "HEAD:.githooks/pre-commit"], s.folder)).toBe(HOOK.trim());
  expect(git(["ls-tree", "--name-only", "HEAD"], s.folder)).toContain("two.txt");
}, 90_000);

it("starts nothing by itself when the reply that put the files back asks something", async () => {
  const s = await scene(three);
  await s.run();
  const after = await s.say("[[undo]] [[ask:Is that what you meant?]]");
  expect(after.plan).toMatchObject({ state: "paused", currentStepIndex: 2 });
  expect(statuses(after)).toEqual(["done", "done", "pending"]);
  expect(s.sent(3)).toBe(0);
}, 90_000);

it("does not call the step done when its changes went away outside Meridian", async () => {
  const s = await scene(three);
  await s.run();
  git(["reset", "-q", "--hard"], s.folder);
  git(["clean", "-fdq"], s.folder);
  const after = await s.row();
  expect(after.commitFailure).toBeUndefined();
  expect(after.plan!.steps[1]).toMatchObject({ status: "failed", error: expect.stringContaining("no longer wait for your OK") });
  expect(after.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(s.chat.retryPlanStep(s.project, s.id, 1).plan!.steps[1]!.status).toBe("running");
  await s.rest();
}, 90_000);

it("starts the next step once when Allow and commit is pressed twice", async () => {
  const s = await scene(three);
  await s.run();
  const { stamp } = (await s.question())!.checks!;
  const presses = await Promise.allSettled([s.chat.allowChecks(s.target, stamp), s.chat.allowChecks(s.target, stamp)]);
  expect(presses.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  // Pressed again while the next step runs, and again when the plan is over.
  await expect(s.chat.allowChecks(s.target, stamp)).rejects.toMatchObject({ status: 409 });
  await s.rest();
  await s.chat.allowChecks(s.target, stamp);
  expect((await s.rest()).plan!.state).toBe("completed");
  expect(s.sent(3)).toBe(1);
  expect(s.subjects()).toHaveLength(3);
}, 90_000);

it("keeps the question over a restart, and answers it the same way", async () => {
  const s = await scene(three);
  await s.run();
  const { stamp } = (await s.question())!.checks!;
  await s.restart();
  expect(await s.chat.resumeInterruptedTasks()).toBe(0);
  expect((await s.row()).plan!.steps[1]!.commitWaiting).toBe(true);
  expect((await s.question())!.checks!.stamp).toBe(stamp);
  await s.allow();
  expect((await s.rest()).plan!.state).toBe("completed");
  expect(s.sent(2)).toBe(1);
}, 90_000);

it("reads a plan an earlier version left waiting in the old form, and one whose question was answered there", async () => {
  const s = await scene(three);
  await s.run();
  /** What the earlier version saved: a failed step and the words, with nothing that says it only waits. */
  const older = (saved: Record<string, any>) => { delete saved.plan.steps[1].commitWaiting; };
  await s.restart(older);
  expect((await s.row()).plan!.steps[1]!.commitWaiting).toBe(true);
  await s.restart((saved) => { older(saved); delete saved.lastCommitFailure; });
  const answered = await s.row();
  expect(answered.plan!.steps[1]!.commitWaiting).toBeUndefined();
  expect(answered.plan!.steps[1]!.error).toContain("no longer wait for your OK");
  await s.restart((saved) => {
    saved.plan.steps[1].error = PLAN_STEP_COMMIT_WAITING;
    saved.lastCommitFailure = { at: new Date().toISOString(), step: "checks-changed", reason: "Waiting for your OK", files: 2 };
  });
  // The question is asked with its files at the next look; the OK is for the files as they are.
  await s.say("Anything else?");
  await s.allow();
  expect((await s.rest()).plan!.state).toBe("completed");
}, 90_000);

it("goes on to a parallel wave, whose steps never wait, and stops for the OK where their work is next committed", async () => {
  const s = await scene([
    { id: "a", title: "Change the check", prompt: "[[hook:first]]", dependsOn: [] },
    { id: "b", title: "Left", prompt: "[[hook:left]] [[write:left.txt]]", dependsOn: ["a"] },
    { id: "c", title: "Right", prompt: "[[write:right.txt]]", dependsOn: ["a"] },
    { id: "d", title: "Join", prompt: "[[write:join.txt]]", dependsOn: ["b", "c"] },
  ]);
  expect((await s.run()).plan!.steps[0]!.commitWaiting).toBe(true);
  await s.allow();
  // The wave's own copies commit without running any script, so neither step waits. The step after them
  // commits in the task's copy, with a check changed again since the OK: that is asked about.
  const second = await s.rest();
  expect(statuses(second)).toEqual(["done", "done", "done", "failed"]);
  expect(second.plan!.steps[3]!.commitWaiting).toBe(true);
  expect([2, 3, 4].map(s.sent)).toEqual([1, 1, 1]);
  await s.allow();
  const after = await s.rest();
  expect(after.plan!.state).toBe("completed");
  expect(git(["ls-tree", "--name-only", "HEAD"], s.folder).split("\n")).toEqual(expect.arrayContaining(["left.txt", "right.txt", "join.txt"]));
}, 120_000);
