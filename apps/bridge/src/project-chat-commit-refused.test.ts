import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PLAN_STEP_COMMIT_REFUSED } from "../../../shared/commit-failure.js";
import { endScenes, git, scene, statuses, STRICT_HOOK, type Step } from "./project-chat/commit-scene.js";

/** A commit the project's own check refused at the end of a task's reply: automation sends it back, at most
 *  twice in a row and never twice for the same work, and a plan carries on after the fix. */

afterEach(endScenes);

const three: Step[] = [
  { title: "Prepare", prompt: "[[write:one.txt]]" },
  { title: "Add a sample", prompt: "[[bad:two.txt=first]]" },
  { title: "Finish", prompt: "[[write:three.txt]]" },
];
const ON = { autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on", autoMerge: "on" } as const;
const texts = (s: { notices: () => { text: string }[] }) => s.notices().map(({ text }) => text);

it("sends the refusal back by itself, says so in one line, and the plan carries on after the fix", async () => {
  const s = await scene(three, { hook: STRICT_HOOK, fixes: ["[[write:two.txt]]"] });
  await s.automate(ON);
  await s.run();
  await s.until("the plan to finish", async () => (await s.row()).plan!.state === "completed");
  expect(s.refusals()).toHaveLength(1);
  // The same message the button sends: what the check said, and never to go around it.
  expect(s.refusals()[0]).toContain("not allowed: first");
  expect(s.refusals()[0]).toContain("do not edit or bypass the check");
  expect(texts(s).filter((text) => text.startsWith("Automation: sent"))).toEqual([
    "Automation: sent the refused commit back to the task, because the project's pre-commit check refused it (“Send findings automatically: blockers and warnings” is on for this task; attempt 1 of 2).",
  ]);
  const row = await s.row();
  expect(statuses(row)).toEqual(["done", "done", "done"]);
  expect(row.plan!.steps[1]).not.toHaveProperty("error");
  expect(row.plan!.steps[1]).not.toHaveProperty("commitRefused");
  expect(row.commitFailure).toBeUndefined();
  expect([1, 2, 3].map(s.sent)).toEqual([1, 1, 1]);
  // The commit is the step's own, under its name.
  expect(s.subjects()).toEqual(["Faster checks — Step 3/3: Finish", "Faster checks — Step 2/3: Add a sample", "Faster checks — Step 1/3: Prepare"]);
  expect(row.plan!.steps[1]!.commitSha).toBe(git(["rev-parse", "HEAD~1"], s.folder));
  expect(texts(s).filter((text) => /Plan stopped|Automation paused/.test(text))).toEqual([]);
  expect(texts(s)).toContain("Step 2/3 (Add a sample) is done: its changes are committed.");
  expect(s.saved().commitSends).toBeUndefined();
}, 90_000);

it("stops after two sends with one question that says what is still refused, also over a restart", async () => {
  const s = await scene(three, { hook: STRICT_HOOK, fixes: ["[[bad:two.txt=second]]", "[[bad:two.txt=third]]", "[[write:two.txt]]"] });
  await s.automate(ON);
  await s.run();
  await s.until("automation to stop", async () => Boolean((await s.row()).automationPaused));
  const stopped = await s.row();
  expect(s.refusals()).toHaveLength(2);
  expect(stopped.automationPaused).toMatchObject({
    by: "automation", commitRefused: true,
    reason: "The project's pre-commit check still refuses the commit after the task tried to fix it twice: “not allowed: third” Let it try again, or look yourself?",
  });
  expect(stopped.plan!.steps[1]).toMatchObject({ status: "failed", commitRefused: true, error: PLAN_STEP_COMMIT_REFUSED });
  expect(stopped.commitFailure).not.toHaveProperty("automatic");
  await s.restart();
  await s.look();
  // Resumed with nothing changed, it is not sent a third time either, and not asked twice.
  await s.chat.setTaskAutomationPaused("shop", s.id, null);
  await s.look();
  expect(s.refusals()).toHaveLength(2);
  expect(texts(s).filter((text) => text.startsWith("Automation paused"))).toHaveLength(1);

  // The person may let it try again, and the commit that goes through ends the count and the stop.
  await s.send();
  await s.until("the plan to finish", async () => (await s.row()).plan!.state === "completed");
  expect(s.refusals()).toHaveLength(3);
  expect(s.saved().commitSends).toBeUndefined();
}, 90_000);

it("starts the count again once a commit went through", async () => {
  const s = await scene([], { hook: STRICT_HOOK, fixes: ["[[bad:a.txt=two]]", "[[write:a.txt]]", "[[bad:b.txt=two]]", "[[write:b.txt]]"] });
  await s.automate({ autoSendFindings: "blockers" });
  for (const file of ["a.txt", "b.txt"]) {
    await s.say(`[[bad:${file}=one]]`);
    await s.until(`${file} to be committed`, async () => { const now = await s.row(); return !now.running && !now.commitFailure; });
  }
  expect(s.refusals()).toHaveLength(4);
  expect(texts(s).filter((text) => text.startsWith("Automation: sent")).map((text) => /attempt \d of \d/.exec(text)![0]))
    .toEqual(["attempt 1 of 2", "attempt 2 of 2", "attempt 1 of 2", "attempt 2 of 2"]);
  expect((await s.row()).automationPaused).toBeFalsy();
}, 90_000);

it("never sends the same refusal twice for unchanged work, also after a restart", async () => {
  const s = await scene(three, { hook: STRICT_HOOK });
  await s.automate(ON);
  await s.run();
  await s.until("automation to stop", async () => Boolean((await s.row()).automationPaused));
  expect(s.refusals()).toHaveLength(1);
  expect((await s.row()).automationPaused!.reason).toBe(
    "The project's pre-commit check still refuses the commit, and the task changed nothing when it was told: “not allowed: first” Let it try again, or look yourself?");
  // Even a Bridge that lost the stop and its record of it finds what was sent.
  await s.restart((saved) => { delete saved.automationPaused; delete saved.automationActed; });
  await s.look();
  expect(s.refusals()).toHaveLength(1);
  // Committed by hand: nothing is left to ask, so the stop ends by itself and the step is the person's to settle.
  await s.until("the stop", async () => Boolean((await s.row()).automationPaused));
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--no-verify", "-am", "by hand"], { cwd: s.folder });
  await s.until("the stop to end", async () => { await s.question(); return !(await s.row()).automationPaused; });
  const row = await s.row();
  expect(row.plan!.steps[1]).toMatchObject({ status: "failed", error: expect.stringContaining("Mark the step done if its work is on the branch") });
  expect(row.plan!.steps[1]).not.toHaveProperty("commitRefused");
  expect(s.saved().commitSends).toBeUndefined();
}, 90_000);

it("keeps saying that work is unsaved inside a repository of the task's own until it is not", async () => {
  const s = await scene([]);
  const inner = join(s.folder, "inner");
  mkdirSync(inner);
  git(["init", "-q", "-b", "main"], inner);
  writeFileSync(join(inner, "n.txt"), "n\n");
  git(["add", "-A"], inner);
  git(["commit", "-qm", "inner"], inner);
  writeFileSync(join(inner, "n.txt"), "edited\n");
  await s.say("[[write:a.txt]]");
  // The copy's own status is clean, so a look at the list or at Details must not take that for settled.
  expect(git(["status", "--porcelain", "--ignore-submodules=dirty"], s.folder)).toBe("");
  for (let look = 0; look < 2; look++) {
    expect((await s.row()).commitFailure).toMatchObject({ step: "other", files: 1 });
    expect(await s.question()).toMatchObject({ step: "other", files: 1 });
  }
  await s.send();
  await s.rest();
  expect(s.refusals()).toHaveLength(1);
  git(["checkout", "-q", "--", "n.txt"], inner);
  expect((await s.row()).commitFailure).toBeUndefined();
  // The repository is recorded in the task's work by now. Edited again it is unsaved again, and committing
  // the edit there, and then in the task, saves it.
  writeFileSync(join(inner, "n.txt"), "edited again\n");
  await s.say("[[write:b.txt]]");
  for (let look = 0; look < 2; look++) expect((await s.row()).commitFailure).toMatchObject({ step: "other", files: 1 });
  git(["commit", "-qam", "saved"], inner);
  git(["add", "-A"], s.folder);
  git(["commit", "-qm", "saved"], s.folder);
  expect((await s.row()).commitFailure).toBeUndefined();
}, 90_000);

it("asks the person at once when the check itself could not run", async () => {
  const s = await scene(three, { hook: "#!/bin/sh\n[ -f two.txt ] || exit 0\nno-such-checker --all\n" });
  await s.automate(ON);
  await s.run();
  await s.until("automation to stop", async () => Boolean((await s.row()).automationPaused));
  expect(s.refusals()).toHaveLength(0);
  const row = await s.row();
  expect(row.commitFailure).toMatchObject({ step: "pre-commit", fault: { kind: "missing-program", program: "no-such-checker" } });
  expect(row.automationPaused!.reason).toBe(
    "The project's pre-commit check needs “no-such-checker”, which was not found on this computer. Can you put that right, then press Send to task?");
}, 90_000);

it("leaves a commit that waits for the person's OK to the person", async () => {
  const s = await scene([three[0]!, { title: "Change the check", prompt: "[[hook:faster]]" }, three[2]!]);
  await s.automate(ON);
  await s.run();
  await s.look();
  expect((await s.row()).plan!.steps[1]!.commitWaiting).toBe(true);
  await expect(s.send()).rejects.toMatchObject({ status: 409, detail: { commitSend: "hold" } });
  expect(s.refusals()).toHaveLength(0);
  expect(s.subjects()).toHaveLength(1);
  expect((await s.row()).automationPaused).toBeFalsy();
}, 90_000);

it("refuses Skip and Mark done with 409 while a refused commit's changes are loose, and allows them once settled", async () => {
  const s = await scene(three, { hook: STRICT_HOOK });
  const stopped = await s.run();
  expect(stopped.plan!.steps[1]).toMatchObject({ status: "failed", commitRefused: true });

  for (const act of ["skipPlanStep", "markPlanStepDone", "retryPlanStep", "startPlan"] as const) {
    let caught: unknown;
    try { s.chat[act](s.project, s.id); } catch (error) { caught = error; }
    expect(caught, act).toMatchObject({
      status: 409,
      message: expect.stringContaining("Step 2/3 (Add a sample)"),
    });
  }
  expect(statuses(await s.row())).toEqual(["done", "failed", "pending"]);

  // Once the loose changes are discarded, Mark done works again.
  git(["reset", "-q", "--hard"], s.folder);
  git(["clean", "-fdq"], s.folder);
  await s.chat.settleClearedCommitFailure("shop", s.id);
  expect(s.chat.markPlanStepDone(s.project, s.id, 1).plan!.steps[1]!.status).toBe("done");

  // Same for Skip after committing a refused step's loose changes by hand.
  const s2 = await scene(three, { hook: STRICT_HOOK });
  await s2.run();
  expect(() => s2.chat.skipPlanStep(s2.project, s2.id)).toThrow(/commit was refused/);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--no-verify", "-am", "by hand"], { cwd: s2.folder });
  await s2.chat.settleClearedCommitFailure("shop", s2.id);
  expect(s2.chat.skipPlanStep(s2.project, s2.id).plan!.steps[1]!.status).toBe("skipped");
}, 90_000);
