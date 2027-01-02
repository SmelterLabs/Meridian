import { describe, expect, it } from "vitest";
import { MERGE_HEAD_READS, mergeChecksHold } from "./merge-gate.js";
import type { PullRequestChecks } from "../sessions/worktree.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const checks = (state: "none" | "passed" | "pending" | "failed", headSha = HEAD, failed: string[] = []): PullRequestChecks =>
  ({ state, headSha, total: state === "none" ? 0 : 1, failed });

describe("the checks gate of a merge a person pressed", () => {
  it("holds a merge over checks that failed or are running on the commit that would merge", () => {
    const failed = checks("failed", HEAD, ["semgrep"]);
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: failed, now: failed })).toEqual({ why: "failed", failed: ["semgrep"] });
    const pending = checks("pending");
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: pending, now: pending })).toEqual({ why: "pending" });
  });

  it("lets a merge go when the checks passed, and when nothing is known of a head GitHub has had", () => {
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: checks("passed"), now: checks("passed") })).toBeNull();
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: checks("none"), now: checks("none") })).toBeNull();
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: { state: "unreadable" }, now: { state: "unreadable" } })).toBeNull();
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: undefined, now: undefined })).toBeNull();
    // Failed checks of another commit are not a verdict on this one.
    expect(mergeChecksHold({ head: HEAD, pushedNow: false, before: undefined, now: checks("failed", OLD, ["semgrep"]) })).toBeNull();
  });

  it("after Meridian's own push, never skips the checks of the new head", () => {
    // They are already running on it.
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("passed", OLD), now: checks("pending") })).toEqual({ why: "restarted" });
    // Not reported yet (or only skipped/neutral with none succeeding), in a repository whose head before it had checks: they start again.
    for (const before of [checks("passed", OLD), checks("failed", OLD, ["semgrep"]), checks("pending", OLD)]) {
      expect(mergeChecksHold({ head: HEAD, pushedNow: true, before, now: checks("none") })).toEqual({ why: "restarted" });
      expect(mergeChecksHold({ head: HEAD, pushedNow: true, before, now: { state: "passed", headSha: HEAD, total: 1, failed: [], succeeded: [] } })).toEqual({ why: "restarted" });
    }
    // They ran on the head before it and cannot be read for this one: still held.
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("passed", OLD), now: { state: "unreadable" } })).toEqual({ why: "restarted" });
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("passed", OLD), now: undefined })).toEqual({ why: "restarted" });
    // GitHub still shows the checks of the commit before the push: they are not this commit's.
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("passed", OLD), now: checks("passed", OLD) })).toEqual({ why: "restarted" });
    // Already failed on the new head: said as a failure.
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("passed", OLD), now: checks("failed", HEAD, ["build"]) })).toEqual({ why: "failed", failed: ["build"] });
  });

  it("after a push, merges at once only when the new head passed or the repository shows no checks at all", () => {
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("failed", OLD, ["semgrep"]), now: checks("passed") })).toBeNull();
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: checks("none", OLD), now: checks("none") })).toBeNull();
    // Nothing could be read of either head: there is nothing known to wait for, and nothing is held.
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: { state: "unreadable" }, now: checks("none") })).toBeNull();
    expect(mergeChecksHold({ head: HEAD, pushedNow: true, before: undefined, now: undefined })).toBeNull();
  });

  it("asks GitHub for a pushed head a bounded number of times", () => {
    expect(MERGE_HEAD_READS).toBeGreaterThan(1);
    expect(MERGE_HEAD_READS).toBeLessThanOrEqual(10);
  });
});
