import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DRAFT_READY } from "../../../shared/task-preview.js";
import { taskTurn } from "../../../shared/task-turn.js";
import { newWorld } from "./project-chat/automation-scene.js";
import { ON, answer, close, closeAll, copies, draft, git, merge, open, openings, pushToMain, quiet, rewrite, started } from "./project-chat/draft-start-scene.js";

afterEach(closeAll, 60_000);

describe("starting waiting drafts automatically", () => {
  it("runs a chain of three through by itself, each on the work the one before it merged", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, { ...ON, autoReview: "on", autoMerge: "on", holdUiChanges: "off" });
    const first = await scene.begin("[[write:one.txt]] chain piece one");
    const second = await draft(scene, "Cart 2/3: Totals", "[[write:two.txt]] chain piece two", { after: [first] });
    const third = await draft(scene, "Cart 3/3: Receipt", "[[write:three.txt]] chain piece three", { after: [second] });
    expect(await answer(scene, third)).toMatchObject({ who: "meridian", label: "Starts after 2/3 merges" });

    await scene.merged(first);
    await scene.merged(second);
    await scene.merged(third);
    for (const file of ["one.txt", "two.txt", "three.txt"]) expect(scene.github.mainFile(file)).toBe("made by the task");
    expect(["one", "two", "three"].map((n) => openings(scene, `.txt]] chain piece ${n}`))).toEqual([1, 1, 1]);
    // The commit the third started from holds what the first two merged, and the folder was never pulled.
    const base = scene.saved(third).base as string;
    expect(git(world.repo, "show", `${base}:two.txt`)).toBe("made by the task");
    expect(existsSync(join(world.repo, "one.txt"))).toBe(false);
    expect(scene.notices(third)[0]).toBe("Automation: started this task because 2/3 merged (“Start waiting drafts automatically” is on).");
  }, 180_000);

  it("works on its own, uses the draft's own model, and cuts the copy from the newest base branch", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const first = await scene.task("first");
    const models = (await scene.chat.getAvailableModels()).map((entry) => entry.id).filter((id) => id.startsWith("claude:"));
    const next = await draft(scene, "Next", "the next piece", { after: [first], model: models[1]! });
    await merge(scene, world, first, "landed.txt");
    pushToMain(world, "later.txt");
    await started(scene, next);
    await scene.settle(next);
    const row = await scene.row(next);
    expect(row.model).toBe(models[1]);
    expect(existsSync(join(row.folder!, "landed.txt"))).toBe(true);
    expect(existsSync(join(world.repo, "landed.txt"))).toBe(false);
    expect(row.draftStart).toBeUndefined();
    expect(scene.saved(next)).not.toHaveProperty("draftStart");
    expect(scene.transcript(next)[0]).toMatchObject({ role: "notice", text: expect.stringContaining("started this task because Cart totals merged") });
  }, 60_000);

  it("changes nothing while it is off, and does not catch up when it is turned on later", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, {});
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    expect(await answer(scene, next)).toMatchObject({ who: "person", says: "It waits for “Cart totals” to merge. Then you start it: “Start waiting drafts automatically” is off." });
    await merge(scene, world, first, "landed.txt");
    await quiet(scene);
    expect(await scene.row(next)).toMatchObject({ draft: true, draftDependency: DRAFT_READY });
    expect(taskTurn(await scene.row(next)).who).toBeNull();
    await scene.chat.setTaskAutomation("alpha", next, { autoStartDrafts: "on" });
    await quiet(scene);
    await close(scene);

    const again = await open(world, ON);
    await quiet(again);
    expect((await again.row(next)).draft).toBe(true);
    expect((await answer(again, next))!.says).toContain("became ready while “Start waiting drafts automatically” was off");
    expect(openings(again, "the next piece")).toBe(0);
  }, 60_000);

  it("leaves a draft that was ready before this version ran", async () => {
    const world = newWorld({ remote: true });
    const before = await open(world, {});
    const first = await before.task("first");
    const next = await draft(before, "Next", "the next piece", { after: [first] });
    await merge(before, world, first, "landed.txt");
    await quiet(before);
    await close(before);
    rewrite(world, (rows) => { for (const row of Object.values(rows)) delete row.draftStart; });
    const scene = await open(world, ON);
    await quiet(scene);
    expect((await scene.row(next)).draft).toBe(true);
    expect((await answer(scene, next))!.says).toBe("“Cart totals” merged. It was ready before Meridian could start it, so you start it.");
  }, 60_000);

  it("never starts a plain draft, a held one or a release, and starts a release the person let go", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const first = await scene.task("first");
    const after = [first];
    const plain = await draft(scene, "Plain", "plain work");
    const held = await draft(scene, "Held", "held work", { after, hold: true });
    const release = await draft(scene, "Release v1.2", "release work", { after });
    const conditional = await draft(scene, "Checked", "checked work", { after, condition: "The server was looked at" });
    const letGo = await draft(scene, "Deploy notes", "notes work", { after });
    expect((await answer(scene, release))!.says).toContain("its title says release or deploy");
    expect(await answer(scene, held)).toMatchObject({ label: "Waiting for Cart totals, then for you", says: expect.stringContaining("it is held for you") });
    expect((await answer(scene, conditional))!.who).toBe("person");
    expect(await answer(scene, plain)).toBeNull();
    await scene.chat.updateDraft(scene.project, letGo, { hold: false });
    expect((await answer(scene, letGo))!.who).toBe("meridian");

    await merge(scene, world, first, "landed.txt");
    await started(scene, letGo);
    await quiet(scene);
    for (const id of [plain, held, release, conditional]) expect((await scene.row(id)).draft).toBe(true);
    expect(copies(world)).toBeLessThanOrEqual(2);
    expect((await answer(scene, release))!.says).toContain("held for you");
    expect(["plain", "held", "release", "checked"].map((word) => openings(scene, `${word} work`))).toEqual([0, 0, 0, 0]);
  }, 60_000);

  it("does not start behind a task that closed without merging, or a paused draft", async () => {
    const world = newWorld({ remote: true });
    const seed = await open(world, ON);
    const first = await seed.task("first");
    const other = await seed.task("other");
    const next = await draft(seed, "Next", "the next piece", { after: [first] });
    const paused = await draft(seed, "Paused", "the paused piece", { after: [other] });
    await seed.chat.setTaskAutomationPaused("alpha", paused, { reason: "Not yet." });
    await close(seed);
    rewrite(world, (rows) => {
      rows[`alpha\u0000${first}`]!.pr = { number: 9, url: "https://example.test/o/r/pull/9", state: "closed", base: "main" };
    });
    const scene = await open(world, ON);
    await merge(scene, world, other, "landed.txt");
    await quiet(scene);
    expect(await scene.row(next)).toMatchObject({ draft: true, draftDependency: "Cart totals closed without merging", draftStart: { able: false, state: "waiting" } });
    expect(await answer(scene, next)).toMatchObject({ who: "person" });
    expect(await scene.row(paused)).toMatchObject({ draft: true, draftStart: { stayed: { why: "paused" } } });
  }, 60_000);

  it("waits while as many tasks work as may, and starts when one of them ends", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON, { maxActiveTurns: 1 });
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    const busy = (await scene.chat.createSession(scene.project, { title: "Busy", prompt: "[[hold]] busy work", model: (await scene.row(first)).model!, start: true })).id;
    await merge(scene, world, first, "landed.txt");
    await quiet(scene);
    // Not a failure and not the person's: it is still due, which the list shows as about to start.
    expect(await scene.row(next)).toMatchObject({ draft: true, draftStart: { state: "starting" } });
    expect((await scene.row(next)).draftStart!.stayed).toBeUndefined();
    expect(copies(world)).toBe(1);

    scene.releaseTask();
    await scene.settle(busy);
    await started(scene, next);
    await scene.settle(next);
    expect(openings(scene, "the next piece")).toBe(1);
  }, 60_000);

  it("starts a grouped plan draft as a plan", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const first = await scene.task("first");
    const plan = await draft(scene, "A plan", "", {
      after: [first], planSteps: [{ title: "One", prompt: "[[write:p1.txt]] plan one" }, { title: "Two", prompt: "[[write:p2.txt]] plan two" }],
    });
    await merge(scene, world, first, "landed.txt");
    await scene.until("the plan finished", async () => (await scene.row(plan))?.plan?.state === "completed");
    expect([openings(scene, "plan one"), openings(scene, "plan two")]).toEqual([1, 1]);
  }, 60_000);
});
