/**
 * Types for `review-recommendation.js` (hand-written; the module is plain JavaScript so the
 * Bridge's tsc and Vite import it with no build step). Keep every export here in step with the
 * `.js` file.
 */

/** Rail buttons and manual decisions. Only the rule can recommend a manual decision. */
export type ReviewNextAction =
  | "decide"
  | "check_work"
  | "run_review"
  | "re_review"
  | "send_findings"
  | "ship_merge"
  | "resolve_conflicts"
  /** The pull request's checks failed: look at them on the pull request. Only the rule recommends it. */
  | "inspect_checks"
  /** Checks ran to their end and failed the commit the task is on: hand them to the task. Only the rule recommends it. */
  | "send_failed_checks"
  /** The pull request's checks have not finished on the commit that would merge: nothing to press yet. Only the rule recommends it. */
  | "wait_for_checks";

export declare const REVIEW_NEXT_ACTIONS: readonly ReviewNextAction[];
export declare const MAX_RECOMMENDATION_REASON_LENGTH: number;
export declare const DEFAULT_MAX_REVIEW_ROUNDS: number;
export declare const REVIEW_SEND_BACK_PREFIX: string;
export declare const RESUME_INTERRUPTED_PROMPT: string;
export declare const REVIEW_REPEAT_NOTE: string;
export declare const REVIEW_REPEAT_TAG: string;
export declare const MAX_SEND_BACK_CAUSE_LENGTH: number;
export declare const SEND_BACK_IDLE_REASON: string;
export declare const MAX_CHECK_NAMES: number;
/** "Checks failed on pull request #7: build, lint." */
export declare function checksFailedReason(pr: number, failed: readonly string[]): string;
/** Whether a stop's reason is the one `checksFailedReason` writes. */
export declare function isChecksFailedReason(reason: unknown): boolean;
/** The checks known to have failed on what would merge, or `null`: running, none, unread and another commit's are not known failures. */
export declare function knownFailedChecks(
  pr: { state?: string | undefined; checks?: import("./contracts/project-chat.js").ProjectChatPullRequestChecks | null | undefined } | null | undefined,
  headSha?: string | null | undefined,
): string[] | null;
/** The failed checks a task can be asked to fix, or `null`: the task's commit must be known and be the one
 *  they ran on, and at least one must have run to its end and failed. */
export declare function fixableFailedChecks(
  pr: {
    state?: string | undefined; checks?: import("./contracts/project-chat.js").ProjectChatPullRequestChecks | null | undefined;
    checksOnBase?: import("./contracts/project-chat.js").ProjectChatChecksOnBase | null | undefined;
  } | null | undefined,
  headSha?: string | null | undefined,
): string[] | null;
/** The failed checks of `headSha` that also fail on the base branch, with that branch, or `null`. */
export declare function failedChecksOnBase(
  pr: { state?: string | undefined; checksOnBase?: import("./contracts/project-chat.js").ProjectChatChecksOnBase | null | undefined } | null | undefined,
  headSha?: string | null | undefined,
): { base: string; failed: string[] } | null;
/** What is said of a task that waits for its base branch. */
export declare function baseWaitingReason(base: string): string;
/** What happens next for such a task, and the one choice a person still has. */
export declare function baseWaitingNext(base: string): string;
/** How a task's wait for its base branch stands for `headSha`, or `null`. */
export declare function baseWaitFor(
  pr: { state?: string | undefined; checksOnBase?: import("./contracts/project-chat.js").ProjectChatChecksOnBase | null | undefined } | null | undefined,
  headSha?: string | null | undefined,
): "waiting" | "passed" | null;
/** "web failed once and passed when run again, so the test is unreliable, not this change." */
export declare function unreliableChecksLine(names: readonly string[]): string;
/** Whether the failed checks of `headSha` were already handed to the task. */
export declare function failedChecksSentFor(
  pr: { checksSent?: readonly { headSha?: unknown; delivered?: unknown }[] | null | undefined } | null | undefined,
  headSha?: string | null | undefined,
): boolean;
export declare const SEND_FAILED_CHECKS_LABEL: string;
/** "Checks are still running on commit 1a2b3c4." */
export declare function checksRunningReason(headSha: string): string;
export declare const MERGE_WAITING_REASON: string;
export declare const MERGE_WAITING_NEXT: string;
export declare const MAX_AUTOMATIC_CHECK_SENDS: number;
export declare const MAX_AUTOMATIC_COMMIT_SENDS: number;
/** Why the task stopped before it worked on the findings, as one sentence. */
export declare function sendBackStoppedReason(standing: { how?: "failed" | "stopped" | undefined; cause?: string | undefined } | null | undefined): string;
export declare function verdictLabel(verdict: string | null): string;
export declare function reviewSendBackHeader(run: { verdict: string | null; commitSha: string }): string;
export declare function sentReviewHeader(text: string): string | undefined;

/** What a reviewer suggested with its finished review, after validation. Persisted with the round. */
export interface ReviewerRecommendation {
  action: ReviewNextAction;
  /** One plain-English sentence. Absent when the reviewer's wording could not be shown as written. */
  reason?: string;
}

/** The one line shown above the buttons. */
export interface ReviewRecommendation {
  action: ReviewNextAction;
  /** One plain-English sentence, ending in a full stop. */
  reason: string;
  /** `reviewer`: the reviewer's own suggestion passed the guard. `rule`: derived from state. */
  source: "reviewer" | "rule";
  /** True when the recommended rail button is unavailable or disabled and the user must unblock it first. */
  blocked?: boolean;
  /** `send_findings` for findings that were sent before: the task stopped before it worked on them. */
  resend?: boolean;
  /** `wait_for_checks` only: what is waited for is the base branch's checks, not this pull request's own. */
  waits?: "base";
}

/** The latest review round, as far as the recommendation needs it. */
export interface RecommendationReviewState {
  status: "running" | "completed" | "failed" | "canceled";
  verdict?: "approve" | "changes_requested" | "comment" | null;
  blockerCount?: number;
  warningCount?: number;
  nitCount?: number;
  /** The reviewed code is no longer what the task holds. */
  stale?: boolean;
  /** Stale at the commit it covered: see `reviewComparedElsewhere`. */
  comparedElsewhere?: boolean;
  /** The copy changed while the review ran (`TaskReviewRun.changedDuring`): re-review, whatever it found. */
  changedDuring?: "task" | "files" | undefined;
  /** The findings of this round were sent back to the task. */
  sentBack?: boolean;
  /** How that hand-off stands, as the Bridge recorded it. Absent from a Bridge that does not say. */
  sendBack?: import("./contracts/review.js").TaskSendBackStanding;
  /** This round, on changed work, raises a point the round before raised. Below the round cap the
   *  findings are sent back once more; at the cap it is a decision. */
  repeatedFindings?: boolean;
  round?: number;
  sameCommitRereview?: boolean;
  /** This run checked a conflict resolution on approved work. It is not a round: it never reaches the cap. */
  conflictCheck?: boolean;
  issue?: string;
  decision?: "repeat" | "changed" | "dispute" | "verify" | "cap";
  recommendation?: ReviewerRecommendation | null;
}

export interface RecommendationState {
  /** Commits on the task's branch. */
  commits: number;
  /** Effective review lane (`"fast"`, `"standard"`, or `"deep"`). */
  lane?: "fast" | "standard" | "deep";
  /** The task's current commit has screenshots its session saved as visual proof. */
  visualProof?: boolean;
  /** Optional override for the maximum automated review rounds before escalating (defaults to 2). */
  maxRounds?: number;
  sendAvailable?: boolean;
  workUnknown?: boolean;
  /** The task's copy has something other than the task's branch checked out. */
  offBranch?: boolean;
  /** The pull request merged, or the task's copy was landed. */
  merged?: boolean;
  /** A task turn is running. */
  taskRunning?: boolean;
  /** A merge is in flight. */
  merging?: boolean;
  /** A conflict-resolution turn is in flight. */
  resolvingConflicts?: boolean;
  pr?: {
    state: "open" | "merged" | "closed"; conflicted?: boolean; number?: number;
    /** Names of the checks known to have failed on the commit that would merge. Absent when none is known to have. */
    failedChecks?: readonly string[];
    /** Those of them the task can be asked to fix: they ran to their end and failed the very commit the
     *  task is on. Absent when that commit is not known, or nothing that failed is a verdict on the code. */
    fixableChecks?: readonly string[];
    /** The failed checks of this commit were already handed to the task. */
    checksSentHere?: boolean;
    /** The base branch, when what failed here fails there too and nothing else is the task's to fix. */
    checksOnBase?: string;
    /** With `checksOnBase`: Meridian is watching the base for this task (`waiting`), or saw it pass again
     *  with the merge left to a person (`passed`). */
    baseWait?: "waiting" | "passed";
    /** Set while the checks of the commit that would merge are still running: the sentence that says so. */
    runningChecks?: string;
    /** The person asked for the merge and it is remembered: Meridian makes it when the checks pass. */
    mergeWaiting?: boolean;
  } | null;
  /** The task copy has local unresolved merge conflicts (e.g. `status.task.conflictingFiles.length > 0`). */
  hasLocalConflicts?: boolean;
  /** The project has no remote, so there is nowhere to open a pull request: a merge is then `blocked`. */
  noRemote?: boolean;
  /** Whether a reviewer model is currently available to start a review. Defaults to `true`. */
  reviewerAvailable?: boolean;
  /** The branch this task merges into, for wording. Defaults to `main`. */
  baseBranch?: string | null;
  /** Commits the base branch is ahead of the task. `undefined` when unknown. */
  behindCount?: number | undefined;
  /** The task's copy has uncommitted changes. */
  hasUncommitted?: boolean;
  /** The task finished a turn after the findings were sent back. */
  repliedAfterSendBack?: boolean;
  /** The task has received at least one assistant reply. */
  replied?: boolean;
  /** The last reply did not finish: it was stopped, or it failed. */
  lastReplyEnded?: "stopped" | "failed";
  /** The task is already marked done. */
  done?: boolean;
  /** The latest review round, or none. */
  review?: RecommendationReviewState | null;
}

export declare function isReviewNextAction(value: unknown): value is ReviewNextAction;
export declare function sanitizeRecommendationReason(value: unknown): string | null;
export declare function normalizeReviewerRecommendation(raw: unknown): ReviewerRecommendation | null;
export declare function reviewerRecommendationAllowed(
  action: unknown,
  review: { verdict?: string | null; blockerCount?: number; warningCount?: number },
): boolean;
export declare function recommendNextAction(state: RecommendationState): ReviewRecommendation | null;

/** What the review rounds say when read together (`reviewDecisionEvidence` in `review-evidence.js`). */
export interface ReviewDecisionEvidence {
  issue?: string;
  decision?: RecommendationReviewState["decision"];
  sameCommitRereview?: boolean;
  /** The latest round, on changed work, raises a finding the round before raised. */
  repeated?: boolean;
  coder?: string;
  priorOnly?: boolean;
  unanswered?: boolean;
  reviewer?: string;
  needsVerification?: boolean;
}

/** Everything known about a task that the rule needs, as the cockpit and the Bridge both hold it. */
export interface TaskRecommendationInput {
  readonly evidence?: ReviewDecisionEvidence | undefined;
  readonly lane?: "fast" | "standard" | "deep" | null | undefined;
  /** The task's current commit has screenshots to look at. */
  readonly visualProof?: boolean | undefined;
  readonly maxRounds?: number | undefined;
  readonly sendAvailable?: boolean;
  readonly workUnknown?: boolean;
  /** The task's copy is not on the task's branch. */
  readonly offBranch?: boolean | undefined;
  /** The project has no remote, so there is nowhere to open a pull request. */
  readonly noRemote?: boolean | undefined;
  readonly queued?: boolean;
  readonly commits: number;
  readonly taskRunning?: boolean | undefined;
  readonly merging?: boolean | undefined;
  readonly merged?: boolean | undefined;
  readonly pr?: {
    state: "open" | "merged" | "closed"; conflicted?: boolean | undefined; base?: string | undefined; number?: number | undefined;
    checks?: import("./contracts/project-chat.js").ProjectChatPullRequestChecks | undefined;
    checksSent?: readonly import("./contracts/project-chat.js").ProjectChatChecksSent[] | undefined;
    checksOnBase?: import("./contracts/project-chat.js").ProjectChatChecksOnBase | undefined;
  } | null | undefined;
  /** The commit the task's copy is on, when known: checks of another commit say nothing about this one. */
  readonly headSha?: string | null | undefined;
  /** A merge the person asked for is waiting for the pull request's checks (`mergeWhenChecksPass` on the row). */
  readonly mergeWaiting?: boolean | undefined;
  readonly hasLocalConflicts?: boolean | undefined;
  readonly reviewerAvailable?: boolean | undefined;
  readonly resolvingConflicts?: boolean | undefined;
  readonly baseBranch?: string | null | undefined;
  readonly behindCount?: number | undefined;
  readonly hasUncommitted?: boolean | undefined;
  readonly repliedAfterSendBack?: boolean | undefined;
  readonly replied?: boolean | undefined;
  readonly lastReplyEnded?: "stopped" | "failed" | undefined;
  readonly done?: boolean | undefined;
  readonly review?: import("./contracts/review.js").TaskReviewSummary | null | undefined;
}

export declare function reviewComparedElsewhere(summary: { stale?: boolean; headSha?: string | null; commitSha?: string; changedDuring?: string | undefined }): boolean;

export declare function reviewFindingCounts(
  summary: { verdict?: string | null; findingCount: number; blockerCount?: number | undefined; warningCount?: number | undefined },
): { blockerCount: number; warningCount: number };
/** The rule's input for a task. One builder for the cockpit and the Bridge. */
export declare function recommendationStateForTask(input: TaskRecommendationInput): RecommendationState;

export declare const RESUME_AUTOMATION_LABEL: string;
export declare const OPEN_ACCOUNTS_LABEL: string;
export declare const TRY_AGAIN_LABEL: string;
export declare const CONNECT_GITHUB_LABEL: string;
export declare const NO_ACCOUNT_LEFT: string;
export declare function isNoAccountStop(reason: unknown): boolean;
export declare const MERGE_ANYWAY_LABEL: string;
export declare const NOTHING_NEEDED: string;
/** What the card asks the task for in one press: the button's name, and the message it sends. */
export declare const ASK_TO_FINISH: { readonly label: string; readonly message: string };
export declare const ASK_TO_FIX_CONFLICTS: { readonly label: string; readonly message: string };
export declare const SEND_TO_TASK_LABEL: string;
export declare const MARK_DONE_LABEL: string;
export declare const CLOSE_TASK_LABEL: string;

/** How a pause of a task's automation stands against the task as it is now (`stopStanding`). */
export interface StopStanding {
  by: "automation" | "person";
  /** The pause's reason, as one sentence. */
  reason: string;
  /** What automation stopped for, when it saved a cause. */
  kind: "checks_failed" | "checks_timeout" | "no_checks" | "conflict" | null;
  /** The reason is about work that has moved on: it is never shown as the present problem. */
  stale: boolean;
  /** The stop is about the pull request's checks: its saved cause says so, or (an older stop) its reason does. */
  aboutChecks?: boolean;
  /** The commit a stop for checks was made for. */
  commit?: string;
}

/** What a stop is held against of the open pull request. */
export interface StopStandingPr {
  state?: string | undefined;
  number?: number | undefined;
  conflicted?: boolean | undefined;
  checks?: { state?: string | undefined; headSha?: string | undefined } | null | undefined;
}

export declare function stopStanding(
  pause: import("./contracts/automation.js").TaskAutomationPause | null | undefined,
  about?: {
    headSha?: string | null | undefined;
    pr?: StopStandingPr | null | undefined;
    workedSince?: boolean | undefined;
  },
): StopStanding | null;

/** A step a task's answer can name. The rule's own actions, and the few that are not the rule's. */
export type TaskAnswerStep = ReviewNextAction | "resume_automation" | "open_accounts" | "view_checks" | "answer" | "reply"
  | "allow_commit" | "commit_refused" | "merge_refused" | "plan";

/** A real second choice, with what it comes to in a few words. */
export interface TaskAnswerAlternative {
  step: "merge_anyway" | "merge_now" | "cancel_merge" | "resume_automation" | "try_again" | "view_checks" | "switch_model" | "ship_anyway" | "stop_rethink" | "undo_commit_change" | "mark_done" | "close_task" | "use_project_setting";
  label: string;
  consequence: string;
  /** Only with `use_project_setting`: the task's own setting that is cleared. */
  setting?: import("./contracts/automation.js").MergeHoldingSetting;
}

/** The one answer for a task (`answerNextStep`). */
export interface TaskAnswer {
  /** A person has something to do. False: the card says nothing is needed and what Meridian is doing. */
  needsYou: boolean;
  step: TaskAnswerStep | null;
  /** The one highlighted button, or `null` when there is nothing to press. */
  label: string | null;
  /** Where the step is taken: a task's own button, the conversation, a link, the card itself. `send` puts
   *  `message` in the conversation at the press; `chat` takes the person there to write or answer;
   *  `accounts` opens Settings → Accounts; `connect` opens the form that gives the project a repository. */
  where: "button" | "send" | "chat" | "link" | "refresh" | "section" | "resume" | "accounts" | "connect" | "decision" | "merge" | "none";
  chat?: "composer" | "approval" | "plan";
  /** With `where: "send"`: what the press sends to the task. Absent for `commit_refused`, whose message the
   *  Bridge writes from the refusal it holds. */
  message?: string;
  link?: "checks" | "pr";
  /** What happened, in plain words: no commit ids. */
  happened: string;
  /** What is needed from the person. */
  needed: string;
  /** What happens after they press, or what Meridian is doing. */
  after: string;
  alternatives: TaskAnswerAlternative[];
  /** The technical lines: the rule's own reason, a stop's reason. Kept behind a disclosure. */
  detail: string[];
}

export interface NextStepInput {
  state: RecommendationState;
  /** `recommendNextAction(state)`, as the caller already holds it. */
  recommendation: ReviewRecommendation | null;
  /** The recommended button's label on screen. */
  label?: string | null | undefined;
  pause?: import("./contracts/automation.js").TaskAutomationPause | null | undefined;
  /** The commit the task is on, when known. */
  headSha?: string | null | undefined;
  pr?: StopStandingPr | null | undefined;
  /** The task finished a turn after the pause was made. */
  workedSince?: boolean | undefined;
  /** The pull request's checks have been unfinished for half an hour and nothing is waiting on them itself. */
  checksOverdue?: boolean | undefined;
  /** What is automatic for the task right now. Absent or all false: every step is the person's. */
  automation?: { anyOn?: boolean | undefined; review?: boolean | undefined; send?: boolean | undefined; merge?: boolean | undefined } | undefined;
  /** Something to settle before the recommendation means anything, in the order the task's row uses. */
  block?: {
    kind: "approval" | "question" | "commit_hold" | "commit_refused" | "off_branch" | "merge_refused" | "conflict" | "local_conflicts" | "plan";
    /** What happened, in Meridian's words. */
    said?: string | undefined;
    /** What to do next. */
    next?: string | undefined;
    /** The label of the button that settles it. */
    label?: string | undefined;
    /** With `commit_refused`: the commit was stopped by something no change to the task's files can settle. */
    fault?: boolean | undefined;
    /** With `commit_hold`: the plan step that waits for the OK (`planCommitWait`), when a plan is what waits.
     *  With `commit_refused`: the finished step whose commit was refused (`planCommitRefused`). */
    plan?: import("./commit-failure.js").PlanCommitWait | null | undefined;
  } | null | undefined;
}

export declare function answerNextStep(input: NextStepInput): TaskAnswer;
