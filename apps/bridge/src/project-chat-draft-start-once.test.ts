import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newWorld } from "./project-chat/automation-scene.js";
import { ON, close, closeAll, draft, git, merge, open, openings, pushToMain, quiet, rewrite, started } from "./project-chat/draft-start-scene.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";

afterEach(closeAll, 60_000);

describe("a waiting draft starts exactly once", () => {
  it("when the merge was seen just before the Bridge stopped", async () => {
    const world = newWorld({ remote: true });
    const before = await open(world, ON, {}, { pass: false });
    const first = await before.task("first");
    const next = await draft(before, "Next", "the next piece", { after: [first] });
    await merge(before, world, first, "landed.txt");
    expect(before.saved(next)).toMatchObject({ draft: true, draftStart: { state: "due" } });
    await close(before);

    const scene = await open(world, ON);
    await started(scene, next);
    await scene.settle(next);
    expect(existsSync(join((await scene.row(next)).folder!, "landed.txt"))).toBe(true);
    await close(scene);
    const again = await open(world, ON);
    await quiet(again);
    expect(openings(again, "the next piece")).toBe(1);
  }, 60_000);

  it("when the Bridge stopped while the copy was being made", async () => {
    const world = newWorld({ remote: true });
    const before = await open(world, ON, {}, { pass: false });
    const first = await before.task("first");
    const next = await draft(before, "Next", "the next piece", { after: [first] });
    await merge(before, world, first, "landed.txt");
    await close(before);
    // What a kill halfway leaves: the copy's place on the row, its folder and branch in git.
    const folder = join(world.taskHome, "alpha", "next-12345678");
    git(world.repo, "worktree", "add", "-q", "-b", "task/next-12345678", folder, "HEAD");
    rewrite(world, (rows) => Object.assign(rows[`alpha\u0000${next}`]!, { creating: true, root: world.repo, folder, branch: "task/next-12345678" }));

    const scene = await open(world, ON);
    await started(scene, next);
    await scene.settle(next);
    expect(existsSync(folder)).toBe(false);
    expect(openings(scene, "the next piece")).toBe(1);
  }, 60_000);

  it("when two merges and a person's Start come at the same moment", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const [first, second] = [await scene.task("first"), await scene.task("second")];
    const next = await draft(scene, "Next", "the next piece", { after: [first, second] });
    const race = await draft(scene, "Race", "the raced piece", { after: [first, second] });
    const [one, two] = [pushToMain(world, "one.txt"), pushToMain(world, "two.txt")];
    await Promise.allSettled([
      merge(scene, world, first, "", one), merge(scene, world, second, "", two),
      ...[1, 2].map(() => scene.chat.startDraft(scene.project, race)),
    ]);
    await started(scene, next);
    await started(scene, race);
    await quiet(scene);
    await scene.settle(next);
    await scene.settle(race);
    expect([openings(scene, "the next piece"), openings(scene, "the raced piece")]).toEqual([1, 1]);
    expect(scene.notices(next)).toHaveLength(1);
    expect(scene.notices(next)[0]).toContain("because Cart totals and Cart totals merged");
  }, 60_000);

  it("and a person who presses Start while Meridian is still fetching has the draft", async () => {
    const world = newWorld({ remote: true });
    let press: (() => Promise<unknown>) | undefined;
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (args[0] === "ls-remote" && press) { const now = press; press = undefined; await now(); }
      return runGit(args, cwd, timeout);
    };
    const scene = await open(world, ON, { git: runner });
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    press = () => scene.chat.startDraft(scene.project, next);
    await merge(scene, world, first, "landed.txt");
    await started(scene, next);
    await quiet(scene);
    await scene.settle(next);
    expect(openings(scene, "the next piece")).toBe(1);
    expect(scene.notices(next)).toEqual([]);
  }, 60_000);
});
