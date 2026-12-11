import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectChat, withMergeTime } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
const spawnCli: ChatSpawnFn = (req) =>
  spawn(process.execPath, [fixture, req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-completion-time-"));
  dirs.push(dir);
  return dir;
}

function gitRepo(dir: string): void {
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "v1\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "initial"]);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type SavedRow = { doneAt?: string; done?: boolean; pr?: { state: string; mergedAt?: string } };

function setup() {
  const dataDir = tempDir();
  const repo = tempDir();
  gitRepo(repo);
  const chat = new ProjectChat(dataDir, {
    taskHome: tempDir(), spawnCli, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
  });
  const create = (title: string) => chat.createSession({ key: "alpha", folder: repo }, { title, model: "claude:claude-sonnet-5-5" });
  const row = async (id: string) => (await chat.listSessions("alpha")).find((session) => session.id === id)!;
  const saved = (id: string) =>
    (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, SavedRow>)[`alpha\u0000${id}`]!;
  return { chat, dataDir, create, row, saved };
}

describe("withMergeTime", () => {
  const pr = { number: 7, url: "https://example.test/o/r/pull/7", state: "merged" as const };

  it("takes GitHub's merge time when the pull request carries one", () => {
    expect(withMergeTime({ ...pr, mergedAt: "2026-12-01T10:00:00.000Z" }, undefined).mergedAt).toBe("2026-12-01T10:00:00.000Z");
    // The row knew the pull request only as open: nothing to keep.
    expect(withMergeTime({ ...pr, mergedAt: "2026-12-01T10:00:00.000Z" }, { ...pr, state: "open" }).mergedAt)
      .toBe("2026-12-01T10:00:00.000Z");
  });

  it("stamps the time the merge was seen when GitHub gave none", () => {
    const before = Date.now();
    const stamped = Date.parse(withMergeTime(pr, undefined).mergedAt!);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(Date.now());
  });

  it("keeps the time the row already recorded, whatever a later read says", () => {
    const recorded = { ...pr, mergedAt: "2026-12-01T10:00:00.000Z" };
    expect(withMergeTime(pr, recorded).mergedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(withMergeTime({ ...pr, mergedAt: "2026-12-05T00:00:00.000Z" }, recorded).mergedAt).toBe("2026-12-01T10:00:00.000Z");
  });
});

describe("ProjectChat: when a task finished", () => {
  it("records when a task is marked done, and forgets it when the mark is removed", async () => {
    const { chat, create, row, saved } = setup();
    try {
      const task = await create("Check me off");
      expect((await row(task.id)).completedAt).toBeNull();
      expect(saved(task.id).doneAt).toBeUndefined();

      const before = new Date().toISOString();
      chat.setSessionDone({ key: "alpha" }, task.id, true);
      const first = (await row(task.id)).completedAt!;
      expect(first >= before).toBe(true);
      expect(saved(task.id).doneAt).toBe(first);

      // Marking a task that is already done does not move it.
      await pause(5);
      chat.setSessionDone({ key: "alpha" }, task.id, true);
      expect((await row(task.id)).completedAt).toBe(first);

      chat.setSessionDone({ key: "alpha" }, task.id, false);
      expect((await row(task.id)).completedAt).toBeNull();
      expect(saved(task.id).doneAt).toBeUndefined();

      // A task with no merge time goes by the latest time it was marked done.
      await pause(5);
      chat.setSessionDone({ key: "alpha" }, task.id, true);
      expect((await row(task.id)).completedAt! > first).toBe(true);
    } finally {
      await chat.dispose();
    }
  }, 30_000);

  it("records GitHub's merge time, and no later mark, un-mark or reload moves it", async () => {
    const { chat, dataDir, create, row, saved } = setup();
    const mergedAt = "2026-12-01T10:00:00.000Z";
    try {
      const task = await create("Merged elsewhere");
      await chat.landExternallyMergedTask("alpha", task.id, {
        number: 7, url: "https://example.test/o/r/pull/7", state: "merged", mergedAt,
      });
      expect((await row(task.id)).pr).toMatchObject({ state: "merged", mergedAt });
      expect((await row(task.id)).completedAt).toBe(mergedAt);
      expect(saved(task.id).pr?.mergedAt).toBe(mergedAt);

      // A later sighting of the same merge with another time changes nothing.
      await chat.landExternallyMergedTask("alpha", task.id, {
        number: 7, url: "https://example.test/o/r/pull/7", state: "merged", mergedAt: "2026-12-09T00:00:00.000Z",
      });
      expect((await row(task.id)).completedAt).toBe(mergedAt);

      // Checking it off, un-checking it and checking it again: the merge time wins every time.
      chat.setSessionDone({ key: "alpha" }, task.id, true);
      expect((await row(task.id)).completedAt).toBe(mergedAt);
      chat.setSessionDone({ key: "alpha" }, task.id, false);
      expect((await row(task.id)).completedAt).toBe(mergedAt);
      await pause(5);
      chat.setSessionDone({ key: "alpha" }, task.id, true);
      expect((await row(task.id)).completedAt).toBe(mergedAt);
      expect(saved(task.id).doneAt! > mergedAt).toBe(true);
    } finally {
      await chat.dispose();
    }

    // Both times survive a restart.
    const reopened = new ProjectChat(dataDir, { spawnCli });
    try {
      const again = (await reopened.listSessions("alpha")).find((session) => session.pr?.number === 7)!;
      expect(again.completedAt).toBe(mergedAt);
      expect(again.pr?.mergedAt).toBe(mergedAt);
    } finally {
      await reopened.dispose();
    }
  }, 30_000);

  it("stamps the time it saw the merge when GitHub gave no merge time", async () => {
    const { chat, create, row, saved } = setup();
    try {
      const task = await create("Merged, time unknown");
      const before = new Date().toISOString();
      await chat.landExternallyMergedTask("alpha", task.id, {
        number: 8, url: "https://example.test/o/r/pull/8", state: "merged",
      });
      const seen = (await row(task.id)).completedAt!;
      expect(seen >= before).toBe(true);
      expect(seen <= new Date().toISOString()).toBe(true);
      expect(saved(task.id).pr?.mergedAt).toBe(seen);
    } finally {
      await chat.dispose();
    }
  }, 30_000);
});
