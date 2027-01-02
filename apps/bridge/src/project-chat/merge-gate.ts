import type { PullRequestChecks } from "../sessions/worktree.js";

/**
 * What the checks of a pull request mean for a merge a person pressed, immediately before it is made.
 *
 * Pure. Automation has its own, stricter gate (`judgeChecks`), which waits; this one never waits, because
 * it runs inside the project's merge lock with the person's request open. It answers with a hold when the
 * commit that would merge is known to fail its checks, is still being checked, or was pushed by Meridian a
 * moment ago in a repository that is known to run checks, so that they are only now starting. A hold
 * merges nothing and says why; the person can press again and choose to merge over it (`overChecks`).
 *
 * It holds only on what GitHub was read to say. Checks that cannot be read hold nothing: a person's merge
 * is never blocked on what cannot be known, and GitHub's own required checks still refuse what they must.
 */
export interface MergeChecksHold {
  /** `failed` / `pending`: what GitHub says of this commit. `restarted`: Meridian's own push made this
   *  commit the head, and its checks have not reported or are running. */
  why: "failed" | "pending" | "restarted";
  failed?: string[];
}

/** How often GitHub is asked for a pull request's head after Meridian's own push, at most. */
export const MERGE_HEAD_READS = 6;

type Readable = Exclude<PullRequestChecks, { state: "unreadable" }>;

export function mergeChecksHold(input: {
  /** The commit that would merge: the task's branch as it was just pushed. "" when it could not be read. */
  head: string;
  /** Meridian's own push, in this same press, made `head` the pull request's head. */
  pushedNow: boolean;
  /** The checks of the head GitHub had before that push (the same read as `now` when nothing was pushed). */
  before: PullRequestChecks | undefined;
  /** The checks GitHub reports now. They count only when they are of `head`. */
  now: PullRequestChecks | undefined;
}): MergeChecksHold | null {
  const isNone = (checks: Readable | null) =>
    Boolean(checks && (checks.state === "none" || (checks.state === "passed" && Array.isArray(checks.succeeded) && checks.succeeded.length === 0)));
  const read = input.now && input.now.state !== "unreadable" ? input.now as Readable : null;
  const now = read && (!input.head || read.headSha === input.head) ? read : null;
  if (now?.state === "failed") return { why: "failed", failed: now.failed };
  if (now?.state === "pending") return { why: input.pushedNow ? "restarted" : "pending" };
  if (now?.state === "passed" && !isNone(now)) return null;
  // Nothing is known, or no check has reported, of a head GitHub has had for a while: there is nothing
  // to hold a person's merge for.
  if (!input.pushedNow) return null;
  // A head pushed a moment ago with nothing reported for it yet. The head before it had checks, so this
  // repository runs them and they start again here. With no check on the head before it, or none that
  // could be read, nothing says there is anything to wait for.
  const before = input.before && input.before.state !== "unreadable" ? input.before as Readable : null;
  return before && !isNone(before) ? { why: "restarted" } : null;
}
