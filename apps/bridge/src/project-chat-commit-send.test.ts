import { afterEach, expect, it } from "vitest";
import { endScenes, scene, statuses, STRICT_HOOK, type Step } from "./project-chat/commit-scene.js";

/** Send to task for a refused commit, pressed by the person, and what a plan does with the fix. */

afterEach(endScenes);

const three: Step[] = [
  { title: "Prepare", prompt: "[[write:one.txt]]" },
  { title: "Add a sample", prompt: "[[bad:two.txt=first]]" },
  { title: "Finish", prompt: "[[write:three.txt]]" },
];
const ON = { autoSendFindings: "blockers_and_warnings" } as const;

it("sends it once on a double press, and the plan carries on after the fix with automation off", async () => {
  const s = await scene(three, { hook: STRICT_HOOK, fixes: ["[[write:two.txt]]"] });
  const refused = await s.run();
  expect(refused.plan).toMatchObject({ state: "failed", currentStepIndex: 1 });
  expect(refused.plan!.steps[1]).toMatchObject({ status: "failed", commitRefused: true });
  expect(s.refusals()).toHaveLength(0);
  const { at } = (await s.question())!;
  const presses = await Promise.allSettled([s.chat.sendCommitFailure(s.target, { at }), s.chat.sendCommitFailure(s.target, { at })]);
  expect(presses.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  await s.until("the plan to finish", async () => (await s.row()).plan!.state === "completed");
  expect(s.refusals()).toHaveLength(1);
  // A press on a screen that still shows the old refusal sends nothing.
  await expect(s.chat.sendCommitFailure(s.target, { at })).rejects.toMatchObject({ status: 409, detail: { commitSend: "gone" } });
}, 90_000);

it("does nothing by itself with the setting off or the task paused", async () => {
  const s = await scene(three, { hook: STRICT_HOOK });
  await s.automate({ autoReview: "on", autoSendFindings: "off", autoMerge: "on" });
  await s.run();
  await s.look();
  await s.chat.setTaskAutomationPaused("shop", s.id, { reason: "Not now." });
  await s.chat.setTaskAutomation("shop", s.id, ON);
  await s.look();
  expect(s.refusals()).toHaveLength(0);
  expect((await s.row()).automationPaused!.reason).toBe("Not now.");
}, 90_000);

it("keeps a plan the person paused paused after the fix", async () => {
  const s = await scene([three[0]!, { title: "Add a sample", prompt: "[[gate:go]] [[bad:two.txt=first]]" }, three[2]!], { hook: STRICT_HOOK, fixes: ["[[write:two.txt]]"] });
  await s.automate(ON);
  s.chat.startPlan(s.project, s.id);
  await s.until("step 2 to run", async () => (await s.row()).plan!.steps[1]!.status === "running" && s.sent(2) === 1);
  s.chat.pausePlan(s.project, s.id);
  s.open("go");
  await s.until("step 2 to be done", async () => (await s.row()).plan!.steps[1]!.status === "done");
  const after = await s.rest();
  expect(after.plan).toMatchObject({ state: "paused", currentStepIndex: 2 });
  expect(s.sent(3)).toBe(0);
}, 90_000);

it.each([
  ["cut short", "[[bad:two.txt=first]] [[cut]]"],
  ["blocked", "[[bad:two.txt=first]] [[blocked:It needs a release first.]]"],
])("does not settle a step that was %s, nor send its refusal by itself", async (_what, prompt) => {
  const s = await scene([three[0]!, { title: "Add a sample", prompt }, three[2]!], { hook: STRICT_HOOK, fixes: ["[[write:two.txt]]"], model: "grok:grok-4.7" });
  await s.automate(ON);
  expect((await s.run()).plan!.steps[1]).not.toHaveProperty("commitRefused");
  await s.look();
  expect(s.refusals()).toHaveLength(0);
  // Sent by the person, the fix is committed and the step stays theirs.
  await s.send();
  await s.until("the fix", async () => { const now = await s.row(); return !now.running && !now.commitFailure; });
  const after = await s.rest();
  expect(statuses(after)).toEqual(["done", "failed", "pending"]);
  expect(after.plan!.state).toBe("failed");
  expect(s.sent(3)).toBe(0);
}, 90_000);

it("does not call the step done when the task threw its changes away", async () => {
  const s = await scene(three, { hook: STRICT_HOOK, fixes: ["[[remove:two.txt]]"] });
  await s.run();
  await s.send();
  const after = await s.rest();
  expect(after.commitFailure).toBeUndefined();
  expect(statuses(after)).toEqual(["done", "failed", "pending"]);
  expect(after.plan!.steps[1]).not.toHaveProperty("commitRefused");
  // No commit went through, so the count stands.
  expect(s.saved().commitSends).toHaveLength(1);
}, 90_000);

it("counts only what reached the task, and takes a damaged record as used up", async () => {
  const s = await scene([], { hook: STRICT_HOOK });
  await s.say("[[bad:a.txt=one]]");
  // A Bridge that stopped between the record and the message sent nothing.
  await s.restart((saved) => { saved.commitSends = [{ at: new Date().toISOString(), by: "automation" }]; });
  await s.automate(ON);
  await s.look();
  await s.until("the send and the stop", async () => Boolean((await s.row()).automationPaused));
  expect(s.refusals()).toHaveLength(1);
  await s.restart((saved) => { saved.commitSends = "?"; delete saved.automationPaused; delete saved.automationActed; });
  await s.look();
  expect(s.refusals()).toHaveLength(1);
}, 90_000);

it("keeps a parallel step's refusal on the step, where nothing is sent", async () => {
  const s = await scene([
    { id: "a", title: "Left", prompt: "[[bad:left.txt=one]]", dependsOn: [] },
    { id: "b", title: "Right", prompt: "[[write:right.txt]]", dependsOn: [] },
  ], { hook: STRICT_HOOK });
  await s.automate(ON);
  await s.run();
  await s.look();
  const row = await s.row();
  expect(statuses(row)).toEqual(["failed", "done"]);
  expect(row.plan!.steps[0]!.error).toContain("not allowed: one");
  expect(row.plan!.steps[0]).not.toHaveProperty("commitRefused");
  expect(row.commitFailure).toBeUndefined();
  expect(s.refusals()).toHaveLength(0);
}, 90_000);
