import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DRAFT_START_FAILED, draftStart } from "../../../shared/draft-start.js";
import { DRAFT_READY } from "../../../shared/task-preview.js";
import { taskTurn } from "../../../shared/task-turn.js";
import type { ProjectChatDeps } from "./project-chat.js";
import { newWorld } from "./project-chat/automation-scene.js";
import { ON, close, closeAll, copies, draft, merge, open, openings, pushToMain, quiet, started, type Scene } from "./project-chat/draft-start-scene.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";

afterEach(closeAll, 60_000);

describe("a start that fails", () => {
  /** Expects a draft that asks for the person, with this reason, and that nothing tries again. */
  async function failed(scene: Scene, id: string, reason: RegExp) {
    await scene.until("the start was given up", async () => (await scene.row(id))?.draftStart?.stayed?.why === "failed");
    const row = await scene.row(id);
    expect(row).toMatchObject({ draft: true, folder: null, branch: null });
    expect(taskTurn(row)).toEqual({ who: "person", says: expect.stringMatching(reason), label: DRAFT_START_FAILED });
    expect(draftStart(row)).toMatchObject({ who: "person", says: expect.stringMatching(reason) });
  }

  it("for want of the base branch stays a draft, is not tried again, and starts fresh on the person's press", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    const commit = pushToMain(world, "landed.txt");
    renameSync(world.origin!, `${world.origin!}.away`);
    await merge(scene, world, first, "", commit);
    await failed(scene, next, /base branch.*could not be fetched from origin/);
    renameSync(`${world.origin!}.away`, world.origin!);
    scene.chat.renameSession(scene.project, next, "Next, renamed");
    await quiet(scene);
    expect((await scene.row(next)).draft).toBe(true);
    await close(scene);

    const again = await open(world, ON);
    await quiet(again);
    await failed(again, next, /could not be fetched/);
    const row = await again.chat.startDraft(again.project, next);
    expect(existsSync(join(row.folder!, "landed.txt"))).toBe(true);
    await again.settle(next);
    expect(openings(again, "the next piece")).toBe(1);
  }, 60_000);

  it("because the copy cannot be made leaves nothing behind", async () => {
    const world = newWorld({ remote: true });
    let making: (() => Promise<unknown>) | undefined;
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (!making || args[0] !== "worktree" || args[1] !== "add") return runGit(args, cwd, timeout);
      await making();
      return { code: 1, stdout: "", stderr: "No space left on device" };
    };
    const scene = await open(world, ON, { git: runner });
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    const listed: unknown[] = [];
    making = async () => listed.push(await scene.row(next));
    await merge(scene, world, first, "landed.txt");
    await failed(scene, next, /No space left on device/);
    // Whoever has it open keeps it in the list while its copy is made, as a draft that is starting.
    expect(listed).toEqual([expect.objectContaining({ draft: true, branch: null, folder: null, draftStart: expect.objectContaining({ state: "starting" }) })]);
    // Answering it with "wait for me" takes it out of Needs you.
    await scene.chat.updateDraft(scene.project, next, { hold: true });
    expect(taskTurn(await scene.row(next)).who).toBeNull();
  }, 60_000);

  it("because the base branch lacks the merged work says which", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    await merge(scene, world, first, "", "0".repeat(39) + "1");
    await failed(scene, next, /Cart totals merged, but main does not contain that work/);
    expect(copies(world)).toBeLessThanOrEqual(1);
  }, 60_000);

  it("because no account is left makes no copy and names the account", async () => {
    const world = newWorld({ remote: true });
    let state = "ready";
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const deps = {
      accountManager: {
        getPolicy: async () => ({ schemaVersion: 1, policies: [{ provider: "claude", primary: "claude-1", automaticFallback: false, fallbackOrder: [] }] }),
        getAccounts: async () => [{ id: "claude-1", provider: "claude", label: "Work", state, identityVerified: true, heldUntil: state === "ready" ? null : until, resetAt: null }],
        updateAccountHealth: async () => {},
      },
      // Not signed in on this computer while the first task runs, so the stand-in CLI needs no account home.
      accountBindings: { resolve: () => (state === "ready" ? null : {}) },
    } as unknown as Partial<ProjectChatDeps>;
    const scene = await open(world, ON, deps);
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    state = "exhausted";
    await merge(scene, world, first, "landed.txt");
    await failed(scene, next, /^No account is left for this request\. Work /);
    expect(openings(scene, "the next piece")).toBe(0);
  }, 60_000);
});

describe("a person's edits", () => {
  it("are not started under: the draft becomes ready and says why", async () => {
    const world = newWorld({ remote: true });
    const scene = await open(world, ON);
    const first = await scene.task("first");
    const next = await draft(scene, "Next", "the next piece", { after: [first] });
    const before = scene.saved(next);
    await scene.chat.updateDraft(scene.project, next, { editing: true });
    expect(scene.saved(next)).toEqual(before);
    await merge(scene, world, first, "landed.txt");
    await quiet(scene);
    const row = await scene.row(next);
    expect(row).toMatchObject({ draft: true, draftDependency: DRAFT_READY });
    expect(draftStart(row)!.says).toMatch(/^“.+” merged\. It became ready while it was being edited, so you start it\.$/);
    expect(taskTurn(row).who).toBeNull();
  }, 60_000);

  it("saved while the start is under way are what it starts with, and a hold set then is kept", async () => {
    const world = newWorld({ remote: true });
    const during: (() => Promise<unknown>)[] = [];
    const runner: GitRunner = async (args, cwd, timeout) => {
      if (args[0] === "ls-remote") for (const act of during.splice(0)) await act();
      return runGit(args, cwd, timeout);
    };
    const scene = await open(world, ON, { git: runner });
    const [first, second] = [await scene.task("first"), await scene.task("second")];
    const edited = await draft(scene, "Edited", "the old words", { after: [first] });
    const held = await draft(scene, "Kept", "the kept piece", { after: [second] });
    during.push(() => scene.chat.updateDraft(scene.project, edited, { prompt: "the new words" }));
    await merge(scene, world, first, "one.txt");
    await started(scene, edited);
    await scene.settle(edited);
    expect([openings(scene, "the old words"), openings(scene, "the new words")]).toEqual([0, 1]);
    during.push(() => scene.chat.updateDraft(scene.project, held, { hold: true }));
    await merge(scene, world, second, "two.txt");
    await quiet(scene);
    expect(await scene.row(held)).toMatchObject({ draft: true, draftStart: { stayed: { why: "held" } } });
  }, 60_000);
});
