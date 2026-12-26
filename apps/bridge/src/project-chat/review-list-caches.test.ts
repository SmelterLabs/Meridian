import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReviewSettingsStore } from "../review-settings.js";
import { reviewFileName, REVIEWS_DIR_NAME, TaskReviewRunner, type TaskReviewInfo } from "./review.js";

// The task list asks about every task, in the same order, on every poll. What it is answered from must
// outlast one pass over an account with many hundreds of tasks, or every poll starts from nothing.
describe("what the task list remembers per task, with more tasks than the old ceilings", () => {
  const TASKS = 700;
  const sessions = Array.from({ length: TASKS }, (_, i) => `task-${i}`);
  let dataDir: string;
  let gitCalls: number;
  let runner: TaskReviewRunner;
  const task: TaskReviewInfo = { root: "/nowhere", folder: "/nowhere", branch: "task/x", base: "b".repeat(40), title: "x", model: "claude:claude-opus-4-6", landed: false, running: false };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "meridian-list-caches-"));
    mkdirSync(join(dataDir, REVIEWS_DIR_NAME), { recursive: true });
    gitCalls = 0;
    runner = new TaskReviewRunner(dataDir, new ReviewSettingsStore(dataDir), {
      getTask: () => task,
      getAvailableModels: async () => [],
      resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
      git: async (args) => {
        gitCalls++;
        return args[0] === "rev-parse" && args[1] === "HEAD" ? { code: 0, stdout: "head-1\n", stderr: "" } : { code: 1, stdout: "", stderr: "" };
      },
    });
  });
  afterEach(async () => {
    await runner.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const saveReview = (session: string) => writeFileSync(
    join(dataDir, REVIEWS_DIR_NAME, reviewFileName(`proj\u0000${session}`)),
    JSON.stringify([{
      id: `review-${session}`, commitSha: "head-1", model: "codex:gpt-5", status: "completed", verdict: "approve", summary: "", findings: [],
      messages: [], screenshots: [], startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z",
    }]),
  );

  it("answers a second pass over every task's latest review without reading a review file again", () => {
    for (const session of sessions) saveReview(session);
    const first = sessions.map((session) => runner.latestSummary("proj", session, "head-1"));
    expect(first.filter((summary) => summary?.verdict === "approve")).toHaveLength(TASKS);
    // With the files gone, only what was remembered can answer.
    for (const name of readdirSync(join(dataDir, REVIEWS_DIR_NAME))) rmSync(join(dataDir, REVIEWS_DIR_NAME, name));
    expect(sessions.map((session) => runner.latestSummary("proj", session, "head-1"))).toEqual(first);
  });

  it("still forgets a task whose reviews are removed", () => {
    for (const session of sessions) saveReview(session);
    for (const session of sessions) runner.latestSummary("proj", session, "head-1");
    runner.deleteTaskReviews("proj", "task-3");
    expect(runner.latestSummary("proj", "task-3", "head-1")).toBeNull();
    expect(runner.latestSummary("proj", "task-4", "head-1")?.id).toBe("review-task-4");
  });

  it("answers a second pass over every unreviewed open task's lane without running git again", async () => {
    const first = [];
    for (const session of sessions) first.push(await runner.prepareSession("proj", session, "head-1"));
    expect(new Set(first).size).toBe(1);
    expect(first[0]).toBeTruthy();
    expect(gitCalls).toBeGreaterThan(0);
    gitCalls = 0;
    const second = [];
    for (const session of sessions) second.push(await runner.prepareSession("proj", session, "head-1"));
    expect(second).toEqual(first);
    expect(gitCalls).toBe(0);
  });
});
