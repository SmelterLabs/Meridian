import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PollGit } from "./poll-git.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0)) clean();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "poll-git-"));
  const common = join(root, ".git");
  const watchers = new Map<string, FSWatcher>();
  const observe = vi.fn((path: string) => {
    const watcher = Object.assign(new EventEmitter(), { close: () => watchers.delete(path) }) as unknown as FSWatcher;
    watchers.set(path, watcher);
    return watcher;
  });
  const polls = new PollGit(observe);
  cleanups.push(() => {
    polls.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const copy = (name: string) => {
    const folder = join(root, name);
    const admin = join(common, "worktrees", name);
    mkdirSync(admin, { recursive: true });
    mkdirSync(folder);
    writeFileSync(join(folder, ".git"), "gitdir: " + admin + "\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), join(folder, ".git") + "\n");
    return folder;
  };
  let count = 0;
  const git = vi.fn(async () => ({ code: 0, stdout: String(++count), stderr: "" }));
  const read = polls.runner(root, git);
  return { common, copy, git, watchers, observe, polls, read: (folder: string) => read(["status"], folder) };
}

it.skipIf(process.platform === "win32")("never watches outside Windows", async () => {
  const f = fixture();
  const folder = f.copy("one");
  expect(await f.read(folder)).not.toEqual(await f.read(folder));
  expect(f.observe).not.toHaveBeenCalled();
});
