import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type FSWatcher } from "node:fs";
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

it.runIf(process.platform === "win32")("drops in-flight reads, overflows and errors, shares the project watch and expires idle copies", async () => {
  const f = fixture();
  const one = f.copy("one"), two = f.copy("two");
  const pending = f.read(one);
  f.watchers.get(one)!.emit("change", "change", "file");
  expect(await pending).not.toEqual(await f.read(one));
  const old = await f.read(one);
  const other = await f.read(two);
  expect(await f.read(one)).toEqual(old);
  expect(f.watchers.size).toBe(3);
  f.watchers.get(f.common)!.emit("change", "rename", null);
  expect(f.watchers.size).toBe(0);
  expect(await f.read(two)).not.toEqual(other);
  expect(await f.read(one)).not.toEqual(old);
  f.watchers.get(two)!.emit("error", new Error("watch lost"));
  expect(f.watchers.size).toBe(2);
  f.watchers.get(f.common)!.emit("error", new Error("watch lost"));
  expect(f.watchers.size).toBe(0);
  const answer = await f.read(one);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
  expect(await f.read(one)).not.toEqual(answer);
  f.polls.dispose();
  expect(f.watchers.size).toBe(0);
});

it.runIf(process.platform === "win32")("falls back for unavailable watches, failed reads and untrusted pointers", async () => {
  const f = fixture();
  const folder = f.copy("one");
  f.observe.mockImplementationOnce(() => { throw new Error("unavailable"); });
  await f.read(folder);
  expect(f.git).toHaveBeenLastCalledWith(["status"], folder, undefined);
  f.git.mockResolvedValueOnce({ code: 1, stderr: "", stdout: "" });
  expect((await f.read(folder)).code).toBe(1);
  expect((await f.read(folder)).code).toBe(0);
  const admin = join(f.common, "worktrees", "one");
  for (const [path, value] of [
    [join(admin, "gitdir"), "elsewhere"], [join(admin, "commondir"), "../../elsewhere"],
    [join(folder, ".git"), "gitdir: //elsewhere/.git/worktrees/one"], [join(folder, ".git"), "a".repeat(5000)],
  ] as const) {
    f.watchers.get(folder)?.emit("change", "rename", ".git");
    const original = readFileSync(path);
    writeFileSync(path, value);
    expect(await f.read(folder)).not.toEqual(await f.read(folder));
    expect(f.watchers.size).toBe(0);
    writeFileSync(path, original);
  }
});

it.runIf(process.platform === "win32")("bounds watches when more copies are polled than can be kept", async () => {
  const f = fixture();
  for (let i = 0; i < 128; i++) await f.read(f.copy("copy-" + i));
  const excess = f.copy("excess");
  expect(await f.read(excess)).not.toEqual(await f.read(excess));
  expect(f.watchers.size).toBe(129);
  f.polls.dispose();
  expect(f.watchers.size).toBe(0);
});
