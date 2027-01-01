import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceFileAtomicSync } from "../atomic-file.js";
import { ReviewSettingsStore } from "../review-settings.js";
import { normalizeDiffForFingerprint, reviewFileName, REVIEWS_DIR_NAME, SUMMARY_SIDECAR_FILE, TaskReviewRunner, type TaskReviewInfo } from "./review.js";

vi.mock("../atomic-file.js", async (original) => {
  const real = await original<typeof import("../atomic-file.js")>();
  return { ...real, replaceFileAtomicSync: vi.fn(real.replaceFileAtomicSync) };
});

// The task list asks about every task, in the same order, on every poll. What it is answered from must
// outlast one pass over an account with many hundreds of tasks, or every poll starts from nothing.
describe("what the task list remembers per task, with more tasks than the old ceilings", () => {
  const TASKS = 700;
  const sessions = Array.from({ length: TASKS }, (_, i) => `task-${i}`);
  let dataDir: string;
  let gitCalls: number;
  let runner: TaskReviewRunner;
  const task: TaskReviewInfo = { root: "/nowhere", folder: "/nowhere", branch: "task/x", base: "b".repeat(40), title: "x", model: "claude:claude-opus-4-6", landed: false, running: false };

  const makeRunner = () => new TaskReviewRunner(dataDir, new ReviewSettingsStore(dataDir), {
    getTask: () => task,
    getAvailableModels: async () => [],
    resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
    git: async (args) => {
      gitCalls++;
      return args[0] === "rev-parse" && args[1] === "HEAD" ? { code: 0, stdout: "head-1\n", stderr: "" } : { code: 1, stdout: "", stderr: "" };
    },
  });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "meridian-list-caches-"));
    mkdirSync(join(dataDir, REVIEWS_DIR_NAME), { recursive: true });
    gitCalls = 0;
    runner = makeRunner();
  });
  afterEach(async () => {
    await runner.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const saveReview = (session: string, overrides: Record<string, unknown> = {}) => writeFileSync(
    join(dataDir, REVIEWS_DIR_NAME, reviewFileName(`proj\u0000${session}`)),
    JSON.stringify([{
      id: `review-${session}`, commitSha: "head-1", model: "codex:gpt-5", status: "completed", verdict: "approve", summary: "", findings: [],
      messages: [], screenshots: [], startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z",
      ...overrides,
    }]),
  );

  it("answers a second pass over every task's latest review without reading a review file again", () => {
    for (const session of sessions) saveReview(session);
    const first = sessions.map((session) => runner.latestSummary("proj", session, "head-1"));
    expect(first.filter((summary) => summary?.verdict === "approve")).toHaveLength(TASKS);
    // With the files gone, only what was remembered can answer.
    for (const name of readdirSync(join(dataDir, REVIEWS_DIR_NAME))) rmSync(join(dataDir, REVIEWS_DIR_NAME, name));
    expect(sessions.map((session) => runner.latestSummary("proj", session, "head-1"))).toEqual(first);
  }, 60_000);

  it("writes a change again after the file could not be written, without waiting for another change", async () => {
    saveReview("busy", { verdict: "changes_requested", findings: [{ severity: "blocker", title: "Bug", detail: "Fix it." }] });
    const saved = () => JSON.parse(readFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000busy")), "utf8"))[0];
    vi.mocked(replaceFileAtomicSync).mockImplementationOnce(() => { throw new Error("The file is in use by another program."); });
    const now = vi.spyOn(Date, "now");
    try {
      const sent = await runner.markSentBack("proj", "busy", "review-busy");
      expect(saved().sentBackAt).toBeUndefined();
      expect(runner.latestSummary("proj", "busy", "head-1")?.revision).toBe(sent.revision);
      now.mockReturnValue(Date.now() + 6_000);
      runner.latestSummary("proj", "busy", "head-1");
      expect(saved()).toMatchObject({ id: "review-busy", sentBackAt: sent.sentBackAt });
    } finally {
      now.mockRestore();
    }
  });

  it("still forgets a task whose reviews are removed", () => {
    for (const session of sessions) saveReview(session);
    for (const session of sessions) runner.latestSummary("proj", session, "head-1");
    runner.deleteTaskReviews("proj", "task-3");
    expect(runner.latestSummary("proj", "task-3", "head-1")).toBeNull();
    expect(runner.latestSummary("proj", "task-4", "head-1")?.id).toBe("review-task-4");
  }, 60_000);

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

  it("persists a validated summary sidecar and warms cold restarts without re-reading unchanged review files", async () => {
    const subset = ["t-1", "t-2", "t-3"];
    for (const session of subset) saveReview(session);
    const t1Path = join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000t-1"));
    const fixedMtime = new Date(1_700_000_000_000);
    utimesSync(t1Path, fixedMtime, fixedMtime);
    // First start: warms asynchronously and writes the sidecar on dispose.
    await runner.warmSummaries("proj", [...subset, "t-absent"]);
    const initial = subset.map((session) => runner.latestSummary("proj", session, "head-1"));
    expect(initial.map((s) => s?.verdict)).toEqual(["approve", "approve", "approve"]);
    expect(runner.latestSummary("proj", "t-absent", "head-1")).toBeNull();
    await runner.dispose();

    const sidecarPath = join(dataDir, SUMMARY_SIDECAR_FILE);
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as { version: number; entries: Record<string, { mtimeMs: number; size: number }> };
    expect(sidecar.version).toBe(1);
    expect(Object.keys(sidecar.entries)).toHaveLength(3);

    // Replace t-1's file contents with invalid JSON while keeping its exact size and mtime: a cold restart
    // that trusts a matching (mtimeMs, size) sidecar entry never reads or parses the file body.
    const t1Meta = sidecar.entries["proj\u0000t-1"]!;
    writeFileSync(t1Path, "x".repeat(t1Meta.size));
    utimesSync(t1Path, fixedMtime, fixedMtime);

    // Modify t-2 with a new verdict and different size/mtime: the sidecar mismatch must re-read t-2.
    saveReview("t-2", {
      id: "review-t-2-round-2",
      round: 2,
      verdict: "changes_requested",
      findings: [{ severity: "blocker", title: "Bug", detail: "Fix it." }],
    });

    // Delete t-3's file externally: cold restart must drop it instead of serving a stale sidecar entry.
    rmSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000t-3")));

    runner = makeRunner();
    await runner.warmSummaries("proj", [...subset, "t-absent"]);
    expect(runner.latestSummary("proj", "t-1", "head-1")).toEqual(initial[0]);
    expect(runner.latestSummary("proj", "t-2", "head-1")).toMatchObject({
      id: "review-t-2-round-2",
      round: 2,
      verdict: "changes_requested",
      blockerCount: 1,
      findingCount: 1,
    });
    expect(runner.latestSummary("proj", "t-3", "head-1")).toBeNull();
    expect(runner.latestSummary("proj", "t-absent", "head-1")).toBeNull();
  });

  it("ignores a corrupt sidecar and never bypasses restart recovery for interrupted running reviews", async () => {
    saveReview("t-ok");
    saveReview("t-interrupted", { status: "running", verdict: null, finishedAt: null });
    writeFileSync(join(dataDir, SUMMARY_SIDECAR_FILE), "{not-valid-json");

    await runner.warmSummaries("proj", ["t-ok", "t-interrupted"]);
    expect(runner.latestSummary("proj", "t-ok", "head-1")?.verdict).toBe("approve");
    // Interrupted running review must still be recovered to failed on cold start.
    expect(runner.latestSummary("proj", "t-interrupted", "head-1")?.status).toBe("failed");
    await runner.dispose();

    // Even if a sidecar file hand-crafted a "running" status entry, a cold start refuses it and reads the file.
    saveReview("t-running-sidecar", { status: "running", verdict: null, finishedAt: null });
    const filePath = join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000t-running-sidecar"));
    const body = readFileSync(filePath, "utf8");
    const mtimeMs = Date.now();
    utimesSync(filePath, new Date(mtimeMs), new Date(mtimeMs));
    writeFileSync(join(dataDir, SUMMARY_SIDECAR_FILE), JSON.stringify({
      version: 1,
      entries: {
        "proj\u0000t-running-sidecar": {
          mtimeMs,
          size: Buffer.byteLength(body),
          summary: {
            id: "review-t-running-sidecar", commitSha: "head-1", sameCommitRereview: false, model: "codex:gpt-5",
            status: "running", verdict: null, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, finishedAt: null,
          },
        },
      },
    }));

    runner = makeRunner();
    await runner.warmSummaries("proj", ["t-running-sidecar"]);
    expect(runner.latestSummary("proj", "t-running-sidecar", "head-1")?.status).toBe("failed");
  });

  it("drops a task from the sidecar when its reviews are deleted, without losing other entries on a fresh runner", async () => {
    saveReview("t-keep");
    saveReview("t-drop");
    await runner.warmSummaries("proj", ["t-keep", "t-drop"]);
    await runner.dispose();

    // Fresh runner deletes one task before any poll/warm has loaded the sidecar into memory:
    // flushing the sidecar must merge existing on-disk entries rather than dropping t-keep.
    runner = makeRunner();
    runner.deleteTaskReviews("proj", "t-drop");
    await runner.dispose();

    const sidecar = JSON.parse(readFileSync(join(dataDir, SUMMARY_SIDECAR_FILE), "utf8")) as { entries: Record<string, unknown> };
    expect(Object.keys(sidecar.entries)).toEqual(["proj\u0000t-keep"]);
  });

  it("does not let an in-flight warmSummaries overwrite a concurrent save or delete", async () => {
    const batch = ["t-save", "t-delete", ...Array.from({ length: 24 }, (_, i) => `t-fill-${i}`)];
    for (const session of batch) {
      saveReview(session, session === "t-save" ? {
        verdict: "changes_requested",
        findings: [{ severity: "blocker", title: "Fix race", detail: "Keep newer state." }],
      } : {});
    }

    // Start warming without awaiting, then concurrently save (markSentBack) and delete before the warm finishes.
    const warming = runner.warmSummaries("proj", batch);
    runner.deleteTaskReviews("proj", "t-delete");
    const sent = await runner.markSentBack("proj", "t-save", "review-t-save");
    await warming;

    expect(runner.latestSummary("proj", "t-save", "head-1")).toMatchObject({
      id: "review-t-save",
      revision: sent.revision,
      sentBackAt: sent.sentBackAt,
      sentBackCommit: "head-1",
    });
    expect(runner.latestSummary("proj", "t-delete", "head-1")).toBeNull();

    await runner.dispose();
    const sidecar = JSON.parse(readFileSync(join(dataDir, SUMMARY_SIDECAR_FILE), "utf8")) as {
      entries: Record<string, { summary?: { sentBackAt?: string; revision?: number } | null }>;
    };
    expect(sidecar.entries["proj\u0000t-delete"]).toBeUndefined();
    expect(sidecar.entries["proj\u0000t-save"]?.summary).toMatchObject({
      revision: sent.revision,
      sentBackAt: sent.sentBackAt,
    });
  });

  it("deduplicates concurrent warmSummaries calls and settles waiters cleanly if disposed mid-warm", async () => {
    const batch = Array.from({ length: 30 }, (_, i) => `t-conc-${i}`);
    for (const session of batch) saveReview(session);

    await Promise.all([
      runner.warmSummaries("proj", batch),
      runner.warmSummaries("proj", batch),
    ]);
    for (const session of batch) {
      expect(runner.latestSummary("proj", session, "head-1")?.verdict).toBe("approve");
    }
    await runner.dispose();

    // Dispose while a cold warmSummaries is in flight: the warm promise must settle rather than hang.
    runner = makeRunner();
    const midWarm = runner.warmSummaries("proj", batch);
    await runner.dispose();
    await expect(midWarm).resolves.toBeUndefined();
  });

  it("persists verifiedHeadSha into the review and sidecar for a completed review after a clean base merge, but never for failed or changedDuring", async () => {
    const baseSha = "a".repeat(40);
    const reviewedHead = "b".repeat(40);
    const syncedHead = "c".repeat(40);
    const treeSha = "d".repeat(40);
    const diffText = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const diffHash = createHash("sha256").update(normalizeDiffForFingerprint(diffText)).digest("hex");

    saveReview("t-approved", { status: "completed", verdict: "approve", commitSha: reviewedHead, diffHash });
    saveReview("t-failed", { status: "failed", verdict: null, commitSha: reviewedHead, diffHash, error: "timed out" });
    saveReview("t-changed", { status: "completed", verdict: "approve", commitSha: reviewedHead, diffHash, changedDuring: "task" });

    let syncGitCalls = 0;
    const makeSyncRunner = () => new TaskReviewRunner(dataDir, new ReviewSettingsStore(dataDir), {
      getTask: () => task,
      getAvailableModels: async () => [],
      resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
      git: async (args) => {
        syncGitCalls++;
        if (args[0] === "remote" && args[1] === "get-url") return { code: 0, stdout: "https://example.invalid/o/r.git\n", stderr: "" };
        if (args[0] === "ls-remote") return { code: 0, stdout: `ref: refs/heads/main\tHEAD\n${baseSha}\tHEAD\n`, stderr: "" };
        if (args[0] === "cat-file") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "rev-list") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "show" && args[2] === "--format=%T %P") return { code: 0, stdout: `${treeSha} ${reviewedHead} ${baseSha}\n`, stderr: "" };
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "merge-base") return { code: 0, stdout: `${baseSha}\n`, stderr: "" };
        if (args[0] === "merge-tree") return { code: 0, stdout: `${treeSha}\n`, stderr: "" };
        if (args[0] === "diff") return { code: 0, stdout: diffText, stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
    });

    await runner.dispose();
    runner = makeSyncRunner();
    await runner.prepareSession("proj", "t-approved", syncedHead);
    await runner.prepareSession("proj", "t-failed", syncedHead);
    await runner.prepareSession("proj", "t-changed", syncedHead);
    expect(runner.latestSummary("proj", "t-approved", syncedHead)).toMatchObject({ stale: false, syncedWithBase: true });
    expect(runner.latestSummary("proj", "t-failed", syncedHead)).toMatchObject({ stale: true });
    expect(runner.latestSummary("proj", "t-changed", syncedHead)).toMatchObject({ stale: true });
    await runner.dispose();

    // Only the completed review without changedDuring persists cleanMergeVerified/verifiedHeadSha.
    const approvedOnDisk = JSON.parse(readFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000t-approved")), "utf8")) as Array<{ cleanMergeVerified?: boolean; verifiedHeadSha?: string }>;
    const failedOnDisk = JSON.parse(readFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000t-failed")), "utf8")) as Array<{ cleanMergeVerified?: boolean }>;
    const changedOnDisk = JSON.parse(readFileSync(join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj\u0000t-changed")), "utf8")) as Array<{ cleanMergeVerified?: boolean }>;
    expect(approvedOnDisk[0]).toMatchObject({ cleanMergeVerified: true, verifiedHeadSha: syncedHead });
    expect(failedOnDisk[0]?.cleanMergeVerified).toBeUndefined();
    expect(changedOnDisk[0]?.cleanMergeVerified).toBeUndefined();

    // After a restart, the warmed sidecar carries verifiedHeadSha so latestSummary stays fresh without re-running git.
    syncGitCalls = 0;
    runner = makeSyncRunner();
    await runner.warmSummaries("proj", ["t-approved", "t-failed", "t-changed"]);
    expect(runner.latestSummary("proj", "t-approved", syncedHead)).toMatchObject({ stale: false, syncedWithBase: true });
    expect(syncGitCalls).toBe(0);
  });
});
