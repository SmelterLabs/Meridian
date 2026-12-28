export type MergeRefusalKind =
  /** GitHub had not caught up with a change to the head or the base. Asking again succeeds. */
  | "base_modified"
  /** The branch on GitHub was not at the commit being merged. */
  | "head_moved"
  /** A rule requires the branch to be up to date with its base, and the base moved. */
  | "behind"
  /** A check the base requires failed. */
  | "checks_failed"
  /** A check the base requires has not finished. */
  | "checks_running"
  | "conflict"
  /** "Not mergeable", with no reason given and no conflict confirmed. */
  | "not_mergeable"
  /** A branch rule other than a named check: an approval, a rule set, a permission. */
  | "protected"
  /** Meridian's own push of the base brought into the branch was refused. */
  | "push"
  | "other";

export declare const MERGE_REFUSAL_KINDS: readonly MergeRefusalKind[];
/** How often a merge is asked for, at most, when the refusal is one that passes by itself. */
export declare const MERGE_ATTEMPTS: number;

export interface MergeRefusal {
  kind: MergeRefusalKind;
  /** What happened, in Meridian's words. */
  said: string;
  /** What to do next. */
  next: string;
  /** `said` and `next` as one line. */
  text: string;
  /** The few words a task's row has room for, after "PR #N · ". */
  row: string;
  /** What GitHub said, without its command line's wrapping. Empty when the refusal was not GitHub's. */
  github: string;
}

export declare function shortSha(sha: unknown): string;
export declare function githubWords(raw: unknown): string;
/** The one line of a refused `gh pr merge` that says why, never its advice about flags. */
export declare function mergeRefusalLine(stderr: unknown): string;
export declare function mergeRefusalMayBeConflict(raw: unknown): boolean;
/** Whether asking again, unchanged, can succeed. `pushed`: Meridian pushed to the branch just before. */
export declare function mergeRefusalPasses(raw: unknown, about?: { pushed?: boolean }): boolean;
export declare function explainMergeRefusal(
  raw: unknown,
  about?: { pr?: number | undefined; base?: string | undefined; conflicted?: boolean | undefined },
): MergeRefusal;

export interface ChecksSaid {
  state: "failed" | "pending" | "passed";
  /** The commit the checks are of, cut for showing. */
  commit: string;
  /** The checks that failed; empty unless `state` is `failed`. */
  names: string[];
  /** One sentence: what the checks say and of which commit. */
  text: string;
  /** Two or three words for a badge. */
  pill: string;
}

/** What is known of the checks of an open pull request's head, or `null` when nothing is. */
export declare function pullRequestChecksSaid(
  pr: {
    state?: string | undefined; number?: number | undefined;
    checks?: import("./contracts/project-chat.js").ProjectChatPullRequestChecks | null | undefined;
  } | null | undefined,
  headSha?: string | null | undefined,
): ChecksSaid | null;

/** The question asked before a merge over failed or unfinished checks; `null` when there is none to ask. */
export declare function mergeOverChecksQuestion(
  said: ChecksSaid | null | undefined,
): { title: string; detail: string; confirmLabel: string; cancelLabel: string; waitLabel?: string } | null;
export declare const MERGE_WHEN_CHECKS_PASS_LABEL: string;
export declare const WAITING_FOR_CHECKS_LABEL: string;

/** Why Meridian held a merge back for the pull request's checks.
 *  `restarted`: its own push made a new head, whose checks start again. `unseen`: GitHub has not shown that push yet. */
export declare function mergeHeldForChecks(
  why: "failed" | "pending" | "restarted" | "unseen",
  about: { pr: number; head?: string | undefined; base?: string | undefined; failed?: readonly string[] | undefined; synced?: boolean | undefined },
): string;
/** What is said when a merge a person asked for is remembered and made once the checks have passed. */
export declare function mergeWaitsForChecks(
  why: "pending" | "restarted" | "unseen" | "opening",
  about: { pr?: number | undefined; head?: string | undefined; base?: string | undefined; synced?: boolean | undefined },
): string;
