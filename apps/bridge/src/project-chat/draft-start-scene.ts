import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { draftStart } from "../../../../shared/draft-start.js";
import type { ProjectChatDeps } from "../project-chat.js";
import { removeWorlds, start, type World } from "./automation-scene.js";

/** For tests only. Waiting drafts from end to end: a real repository with a remote, real copies, and tasks that
 *  merge. The project's own folder is never pulled here, as Meridian's served checkout is not: what a new copy
 *  contains it can only have from the remote. */

export type Scene = ReturnType<typeof start>;
const scenes: Scene[] = [];
/** Stops every Bridge a test left running, then removes its folders: what `afterEach` runs. */
export async function closeAll(): Promise<void> {
  while (scenes.length) await scenes.pop()!.stop();
  removeWorlds();
}

export const ON = { autoStartDrafts: "on" } as const;
const notPulled = { is: () => true, onMerged: () => {} };

export async function open(world: World, automation: Parameters<typeof start>[1], deps: Partial<ProjectChatDeps> = {}, opts: { pass?: boolean } = {}) {
  const scene = start(world, automation, { deps: { servedRepo: notPulled, ...deps } });
  scenes.push(scene);
  await scene.configure();
  if (opts.pass !== false) await scene.chat.resumeInterruptedTasks();
  return scene;
}
export async function close(scene: Scene) {
  scenes.splice(scenes.indexOf(scene), 1);
  await scene.stop();
}

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** Puts one file on the remote's main, as merging a pull request does, and answers the commit. */
export function pushToMain(world: World, file: string): string {
  const clone = join(world.scripts, "outside-clone");
  if (!existsSync(clone)) git(world.scripts, "clone", "-q", world.origin!, clone);
  git(clone, "fetch", "-q", "origin");
  git(clone, "checkout", "-q", "-B", "main", "origin/main");
  writeFileSync(join(clone, file), "merged work\n");
  git(clone, "add", "-A");
  git(clone, "-c", "user.name=gh", "-c", "user.email=gh@example.test", "commit", "-q", "-m", file);
  git(clone, "push", "-q", "origin", "main");
  return git(clone, "rev-parse", "HEAD");
}
let numbers = 500;
/** The task's pull request merged: the same landing every way of merging ends in. */
export async function merge(scene: Scene, world: World, id: string, file: string, commit = pushToMain(world, file)) {
  const number = numbers++;
  await scene.chat.landExternallyMergedTask("alpha", id, {
    number, url: `https://example.test/o/r/pull/${number}`, state: "merged", base: "main", mergeCommitSha: commit,
  });
}
export async function draft(scene: Scene, title: string, prompt: string, more: Partial<Parameters<Scene["chat"]["createSession"]>[1]> = {}) {
  const model = (await scene.chat.getAvailableModels()).map((entry) => entry.id).find((id) => id.startsWith("claude:"))!;
  return (await scene.chat.createSession(scene.project, { title, prompt, model, draft: true, ...more })).id;
}
export const openings = (scene: Scene, words: string) => scene.taskPrompts().filter((prompt) => prompt.includes(words)).length;
export const started = (scene: Scene, id: string) => scene.until(`${id} started`, async () => { const row = await scene.row(id); return Boolean(row && !row.draft && row.folder); });
/** Nothing is under way that could still start a draft. */
export const quiet = async (scene: Scene) => {
  const inner = scene.chat as unknown as { draftStarts: Set<string> };
  await scene.until("draft starts at rest", () => inner.draftStarts.size === 0);
};
export const answer = async (scene: Scene, id: string) => draftStart(await scene.row(id));
export const copies = (world: World) => git(world.repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("branch refs/heads/task/")).length;
export function rewrite(world: World, change: (rows: Record<string, Record<string, unknown>>) => void) {
  const path = join(world.dataDir, "project-chat.json");
  const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
  change(rows);
  writeFileSync(path, JSON.stringify(rows));
}
