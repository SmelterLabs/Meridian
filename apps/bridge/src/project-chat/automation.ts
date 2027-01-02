import { isAccountFailureText } from "./account-failure.js";
import { anyAutomationOn, AUTOMATION_KEYS, AUTOMATION_SETTING_NAMES, leavesMergeHereOnly, MAX_AUTOMATION_PAUSE_REASON, MAX_PAUSE_CAUSE_CHECKS } from "../../../../shared/automation-settings.js";
import { mergeLeftBySetting } from "../../../../shared/automation-text.js";
import type { AutomationSettings, MergeHoldingSetting, ResolvedAutomation, TaskAutomationPause, TaskAutomationPauseCause, TaskAutomationStatus } from "../../../../shared/contracts/automation.js";
import type { ProjectChatSessionSummary, ProjectChatStatus } from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewFinding, TaskReviewRun, TaskReviewSnapshot } from "../../../../shared/contracts/review.js";
import {
  formatFindingsForTask, previousCompletedRound, reviewDecisionEvidence, summaryFromSnapshot,
} from "../../../../shared/review-evidence.js";
import {
  baseWaitingNext, checksFailedReason, DEFAULT_MAX_REVIEW_ROUNDS, isChecksFailedReason, MAX_AUTOMATIC_CHECK_SENDS, MAX_AUTOMATIC_COMMIT_SENDS, recommendationStateForTask, recommendNextAction,
  type RecommendationState, type ReviewRecommendation,
} from "../../../../shared/review-recommendation.js";
import { rowRecommendationInput } from "../../../../shared/task-turn.js";
import type { ProjectChat } from "../project-chat.js";
import type { PullRequestChecks, PullRequestSeen } from "../sessions/worktree.js";
import { COMMIT_STOP_NEXT, type CommitRefusalNext, commitSentBecause, commitStopQuestion } from "./commit-refusal.js";
import { checksInWords, countedChecksSent, MAX_AUTOMATIC_BASE_UPDATES, MAX_RERUNS_PER_COMMIT, plainCheckText } from "./failed-checks.js";
import type { TaskReviewRunner } from "./review.js";
import type { TaskLastTurn } from "./store.js";

/**
 * Presses a task's recommended button when the setting for that button is on.
 *
 * There is one rule for what a task needs next: `recommendNextAction`, the same one the cockpit shows a
 * person. This file does not decide anything about a task's state. It reads the task again, builds the
 * rule's input with the builder the cockpit uses, and, when the answer is a button whose setting is on,
 * calls the service method that button calls. Where the rule's answer is right for a person and wrong
 * for something acting unasked, the difference is a guard in `chooseAutomaticAction`, with its reason.
 *
 * It runs when something happens to a task (a turn ends, a plan completes, a review finishes, a setting
 * changes, its pull request is read again, the Bridge starts) and never on a timer. It keeps no queue: a
 * task it could not act on is looked at again at the next thing that happens.
 *
 * What it is doing is said on the task's row the whole time (`TaskAutomationStatus`), because the row is how
 * a person knows whether anything is asked of them. `ProjectChat` says `looking` in the same change that ends
 * a turn or a review. From there every way out of a look either names the next step, or ends with the
 * step being the person's: nothing said when the task's own state shows it, and `giveBack` with a sentence
 * when it does not.
 */

/** Reviews that automation runs at once, across every project. One more waits for a review to finish. */
export const MAX_AUTOMATIC_REVIEWS = 2;
/** Conflict-resolution turns automation starts for one task. Still conflicted after these, a person looks. */
export const MAX_AUTOMATIC_RESOLVES = 2;

/** How long an automatic merge waits for a pull request's checks before a person is asked to look. */
export const CHECKS_TIMEOUT_MS = 30 * 60 * 1000;
/** How often a task that is waiting for checks is read again. The sweep that follows pull requests runs
 *  every half hour, which is the whole of the wait, so the wait has a re-read of its own; it exists only
 *  while a merge is waiting and ends with it. */
export const CHECKS_RECHECK_MS = 60 * 1000;
/** A commit that has only just reached GitHub shows no checks before its checks are registered. Where the
 *  project allows a merge without checks, "no checks" counts as an answer only once the commit has been seen
 *  that long. */
export const CHECKS_SETTLE_MS = 60 * 1000;
/** How many settle times a commit is given to show its first check before the merge stops because none ran.
 *  Longer than the settle time, because this answer asks a person to come and look: GitHub being slow to
 *  register checks must not stop a project that has them. Three minutes. */
export const NO_CHECKS_SETTLES = 3;
/** How often a task that waits for its base branch has the base's checks read again. The half-hourly sweep
 *  and a merge into the base bring it back as well; this is what notices a base that was repaired some other
 *  way within a few minutes. One question to GitHub per waiting task, and only while one waits. */
export const BASE_RECHECK_MS = 5 * 60 * 1000;
/** How long a base branch may stay failing before the project says so, once for all the tasks that wait on
 *  it: the half hour an automatic merge waits for checks. */
export const BASE_BROKEN_LIMIT_MS = 30 * 60 * 1000;

export { AUTOMATION_SETTING_NAMES };


export type AutomaticAction =
  /** Start a review. `model` is the ranked fallback, on the one retry of a failed review. */
  | { kind: "review"; key: string; retry: boolean; model?: string }
  | { kind: "send"; key: string; reviewId: string }
  | { kind: "resolve"; key: string }
  /** Every condition that can be judged from the task and its review holds for a merge. The pull
   *  request and its checks are looked at next, by the executor. */
  | { kind: "merge"; key: string }
  /** The task is ready to merge and automation leaves the merge to a person: said once, quietly. */
  | { kind: "ready"; key: string; text: string; /** Why, for the task's screen. */ held?: string; /** The setting that left it, when one did. */ setting?: MergeHoldingSetting }
  /** Approved on this commit with nothing to do or say about a merge. Like `ready`, it is a task whose pull
   *  request's checks are worth a look when failed checks are sent back. */
  | { kind: "approved" }
  /** Nothing can be done unasked and a person has to look: automation pauses with this one line.
   *  `conflict`: the stop is for a pull request that still conflicts, which GitHub can later show to be over. */
  | { kind: "stop"; reason: string; conflict?: true };

export interface AutomaticActionInput {
  settings: AutomationSettings;
  /** Where the settings came from, so that a merge left to the person says whose setting left it. */
  from?: Pick<ResolvedAutomation, "sources" | "inherited"> | undefined;
  recommendation: ReviewRecommendation | null;
  state: RecommendationState;
  snapshot: Pick<TaskReviewSnapshot, "stale" | "comparisonConfirmed" | "nextFallbackModel" | "repliedAfterSendBack" | "uiFilesTouched"> & {
    latest: (Pick<TaskReviewRun, "id" | "status" | "verdict" | "commitSha" | "error" | "changedDuring"> & {
      findings: readonly Pick<TaskReviewFinding, "severity">[];
    }) | null;
  };
  /** The commit the task's copy is on. */
  head: string;
  lastTurn: TaskLastTurn | undefined;
  hasPlan: boolean;
  /** Conflict-resolution turns already started for this task. */
  resolves: number;
}


const EVERYTHING_GENERAL = Object.fromEntries(AUTOMATION_KEYS.map((key) => [key, "global"])) as ResolvedAutomation["sources"];

/**
 * What automation does for a task in this state, or null for nothing. Pure: every fact comes in.
 * The recommendation decides; this only says whether its button may be pressed without a person.
 */
export function chooseAutomaticAction(input: AutomaticActionInput): AutomaticAction | null {
  const { settings, recommendation, state, snapshot, head, lastTurn } = input;
  const resolved: ResolvedAutomation = { values: settings, sources: EVERYTHING_GENERAL, ...input.from };
  // A turn that no account could serve: it was moved to each available account in turn and none was left.
  // The work is not done and another turn would end the same way, so automation stops here, and only here:
  // a turn that carried on with another account is a turn like any other.
  if (lastTurn?.usageLimit) return { kind: "stop", reason: lastTurn.usageLimit };
  // A merge with nowhere to go is still judged below: what comes before it (a review, warnings) can be done.
  if (!recommendation || (recommendation.blocked && recommendation.action !== "ship_merge")) return null;
  const review = state.review ?? null;
  const latest = snapshot.latest;
  // Guard: the rule recommends a review for any commits that have none. A person can see that the task is
  // still talking; automation cannot, so it reviews only work whose last turn ended by itself and did not
  // say it was waiting. A stopped or failed turn, and a reply that asks a question, leave the commits
  // unreviewed until a person acts. A plan's steps are judged by the plan, which must be complete.
  const finished = lastTurn ? lastTurn.outcome === "finished" && !lastTurn.waiting : input.hasPlan;

  switch (recommendation.action) {
    case "run_review":
    case "re_review": {
      if (settings.autoReview !== "on" || !finished) return null;
      if (latest?.status === "failed") {
        // A failed review is never a pass. It is run again once, on the ranked fallback model when one
        // is offered, and a second failure is a person's to look at.
        const key = `review-retry:${head}`;
        if (isAccountFailureText(latest.error ?? "") && !snapshot.nextFallbackModel) {
          return { kind: "stop", reason: `The review could not run: ${oneLine(latest.error)}` };
        }
        return { kind: "review", key, retry: true, ...(snapshot.nextFallbackModel ? { model: snapshot.nextFallbackModel } : {}) };
      }
      if (latest?.status === "canceled") return { kind: "stop", reason: "The review was cancelled before it finished." };
      // Guard: the rule also recommends reviewing a commit again when its review left no verdict, or
      // when the task answered findings without committing. Another review of the same commit proves
      // nothing new, and running it unasked could go on for ever.
      if (latest?.status === "completed" && !snapshot.stale) {
        return {
          kind: "stop",
          reason: snapshot.repliedAfterSendBack
            ? "The task answered the findings without a new commit."
            : review?.sentBack
              ? "The task stopped working on the findings without a new commit."
              : "The review ended without a verdict.",
        };
      }
      // The copy changed while the review ran and the task is still on the commit it covered: nothing new is
      // committed to review, and what changed the files is a person's to look at.
      if (latest?.status === "completed" && latest.changedDuring && latest.commitSha === head) return null;
      // Stale without a new commit: the review was compared with something other than what the task merges
      // into. It is run again for that, once.
      const again = latest?.status === "completed" && latest.commitSha === head;
      return { kind: "review", key: again ? `review-compared:${head}` : `review:${head}`, retry: false };
    }
    case "send_findings": {
      if (settings.autoSendFindings === "off" || !latest) return null;
      // Guard: the rule tells a person to send the findings again when the turn that carried them failed or
      // was stopped. Sent again unasked, a turn that fails the same way would be sent to for ever, so the
      // findings go once per review (the `send:` record) and this is a stop with the rule's own reason.
      if (recommendation.resend) return { kind: "stop", reason: recommendation.reason };
      const blocking = (review?.blockerCount ?? 0) > 0 || review?.verdict === "changes_requested";
      if (settings.autoSendFindings === "blockers" && !blocking) return null;
      return { kind: "send", key: `send:${latest.id}`, reviewId: latest.id };
    }
    case "ship_merge": {
      // Guard: on the Fast lane the rule says a task with no review may ship, because a person can look
      // at it instead. Someone who turned automatic review on asked for the review, on every lane.
      if (settings.autoReview === "on" && !latest && state.lane === "fast") {
        return finished ? { kind: "review", key: `review:${head}`, retry: false } : null;
      }
      // Guard: an approval with advisory warnings is ready to merge, and for a person that is the right
      // next button. Someone who chose "blockers and warnings" asked for the warnings to be fixed first,
      // so they are sent back, but only below the round cap: after the last round the approval stands
      // with its warnings, or fixing warnings could go round for ever.
      if (settings.autoSendFindings === "blockers_and_warnings" && latest?.status === "completed" && !snapshot.stale &&
          review?.verdict === "approve" && (review.warningCount ?? 0) > 0 && !review.sentBack &&
          (review.round ?? 1) < DEFAULT_MAX_REVIEW_ROUNDS) {
        return { kind: "send", key: `send:${latest.id}`, reviewId: latest.id };
      }
      // Guard: the rule says "merge" in cases a person can judge and automation must not: a Fast-lane
      // task nobody reviewed, and an approval that is not for the commit the task is on now. A merge
      // nobody presses needs a finished review that approved exactly this commit with no blocker open.
      // `stale` is false for the reviewed commit itself, for a base merge verified to be a clean sync,
      // and for the commit a conflict check approved; nothing else carries an approval over.
      const approvedHere = latest?.status === "completed" && latest.verdict === "approve" && !snapshot.stale &&
        review?.verdict === "approve" && (review.blockerCount ?? 0) === 0;
      if (!approvedHere || !latest) return null;
      // Warnings follow the person's own send-back setting. With "blockers and warnings" they are sent
      // back until the round cap (above); if they were sent and are still there, the merge is a person's.
      const warnings = latest.findings.filter((finding) => finding.severity === "warning").length;
      if (settings.autoSendFindings === "blockers_and_warnings" && warnings > 0 && (review.round ?? 1) < DEFAULT_MAX_REVIEW_ROUNDS) {
        return settings.autoMerge === "on"
          ? { kind: "ready", key: `ready:${head}:warnings`, text: "Ready to merge. Not merged automatically: the review's warnings were sent back and are still open." }
          : { kind: "approved" };
      }
      if (settings.autoMerge !== "on") {
        // What automatic merging would have done, for someone who has the review automated and not the merge, or
        // who switched the merge off for this task alone.
        const off = mergeLeftBySetting(resolved, "autoMerge");
        return settings.autoReview === "on" || leavesMergeHereOnly(resolved, "autoMerge")
          ? { kind: "ready", key: `ready:${head}:off`, setting: "autoMerge", held: off, text: `Ready to merge. Not merged automatically: ${off}.` }
          : settings.autoSendFindings !== "off" ? { kind: "approved" } : null;
      }
      if (recommendation.blocked) {
        return { kind: "ready", key: `ready:${head}:remote`, held: "the project is not on GitHub yet", text: "Ready to merge. Not merged automatically: this project is not on GitHub yet. Details can connect it." };
      }
      if (settings.holdUiChanges === "on" && snapshot.uiFilesTouched) {
        const on = mergeLeftBySetting(resolved, "holdUiChanges");
        return { kind: "ready", key: `ready:${head}:ui`, setting: "holdUiChanges", held: `UI files changed, and ${on}`, text: `Ready to merge. Not merged automatically: this task changes UI files (${on}).` };
      }
      if (settings.holdDeepLane === "on" && state.lane === "deep") {
        const on = mergeLeftBySetting(resolved, "holdDeepLane");
        return { kind: "ready", key: `ready:${head}:deep`, setting: "holdDeepLane", held: `Deep review lane, and ${on}`, text: `Ready to merge. Not merged automatically: this task is on the Deep review lane (${on}).` };
      }
      // Guard: an approval is of the changes the reviewer was shown. They are held against the base as
      // `origin` has it, because the names in the task's own repository are the task's to move.
      if (!snapshot.comparisonConfirmed) {
        return { kind: "ready", key: `ready:${head}:base`, held: "Comparison not confirmed", text: "Ready to merge. Not merged automatically: Meridian could not confirm with origin that the review covered everything this task would merge." };
      }
      return { kind: "merge", key: `merge:${head}` };
    }
    case "resolve_conflicts": {
      if (settings.autoResolveConflicts !== "on" || !(state.pr?.state === "open" && state.pr.conflicted)) return null;
      // A turn that was stopped, failed or ended with a question is the person's, as it is for a review or failed checks.
      if (lastTurn && (lastTurn.outcome !== "finished" || lastTurn.waiting)) return null;
      if (input.resolves >= MAX_AUTOMATIC_RESOLVES) {
        return { kind: "stop", conflict: true, reason: `The pull request still conflicts after ${MAX_AUTOMATIC_RESOLVES} automatic attempts to resolve it.` };
      }
      return { kind: "resolve", key: `resolve:${head}` };
    }
    default:
      // `decide` and `check_work` are a person's by definition.
      return null;
  }
}

/** What the task list knows of a task at rest, for `automationNext`. */
export interface RestingTask {
  row: ProjectChatSessionSummary;
  settings: AutomationSettings;
  lastTurn: TaskLastTurn | undefined;
  resolves: number;
  /** What automation may do about the task's refused commit, when it has one. */
  refusedCommit: CommitRefusalNext | undefined;
}

/**
 * What a look at this task would do, told from its row alone: the step its row names as the next one, `stop`
 * for a look that would end in giving the task back with a reason, or `null` for a step the settings leave to
 * the person, whose task it is at once. It is `chooseAutomaticAction` itself, asked with the row's reduced
 * facts, so there is no second copy of the rules to keep in step. Where the row cannot know something (whether
 * UI files changed, whether the comparison is confirmed) the answer is the step itself: the look settles it a
 * moment later. It starts nothing, and it reads nothing.
 */
export function automationNext({ row, settings, lastTurn, resolves, refusedCommit }: RestingTask): NonNullable<TaskAutomationStatus["next"]> | "stop" | null {
  if (row.running || row.merging || row.draft || row.landed || row.waitingFor) return null;
  // What the task cannot settle is asked of the person in the next moment, and is theirs already.
  if (refusedCommit) return refusedCommit === "send" && settings.autoSendFindings !== "off" ? "send_commit" : null;
  const pr = row.pr?.state === "open" ? row.pr : null;
  if (pr?.mergeError && !pr.conflicted) return null;
  const checksFailed = pr?.checks?.state === "failed";
  // A merge the person asked for is carried on whatever the settings are, unless a reply after it ended
  // badly or asked a question.
  if (row.mergeWhenChecksPass) {
    const turnIssue = shipTurnIssue(row.mergeWhenChecksPass, lastTurn);
    if (turnIssue) return turnIssue.kind === "waiting" ? null : "stop";
    if (!pr?.conflicted) return checksFailed ? "checks" : "merge";
  }
  if (!anyAutomationOn(settings)) return null;
  if (row.plan?.steps.some((step) => step.status !== "done" && step.status !== "skipped")) return null;
  const review = row.latestReview ?? null;
  const { mergeWaiting: _waiting, ...input } = rowRecommendationInput(row);
  const state = recommendationStateForTask({
    ...input,
    // Judged at the gate, as in `automationRecommendationInput`.
    pr: input.pr ? withoutChecks(input.pr) : input.pr,
    // Work that could not be read just now is what the look is for.
    workUnknown: false,
  });
  const choice = chooseAutomaticAction({
    settings, state, recommendation: recommendNextAction(state), lastTurn, resolves,
    head: review?.headSha ?? review?.commitSha ?? "",
    hasPlan: Boolean(row.plan),
    snapshot: {
      latest: review && {
        id: review.id, status: review.status, verdict: review.verdict, commitSha: review.commitSha,
        ...(review.changedDuring ? { changedDuring: review.changedDuring } : {}),
        findings: Array.from({ length: review.warningCount ?? 0 }, () => ({ severity: "warning" as const })),
      },
      stale: Boolean(review?.stale), repliedAfterSendBack: Boolean(review?.repliedAfterSendBack),
      comparisonConfirmed: true, uiFilesTouched: false,
    },
  });
  if (!choice) return null;
  // Approved, and the merge is a person's: theirs at once, unless its checks failed and those go back.
  if (choice.kind === "ready" || choice.kind === "approved") return sendsFailedChecks(settings, pr) ? "checks" : null;
  return choice.kind === "merge" && checksFailed ? "checks" : choice.kind;
}

/** Whether failed checks known of an approved task's pull request are automation's to look into. */
function sendsFailedChecks(settings: AutomationSettings, pr: { state?: string; checks?: { state?: string } | undefined } | null | undefined): boolean {
  return settings.autoSendFindings !== "off" && pr?.state === "open" && pr.checks?.state === "failed";
}

function oneLine(text: string | null | undefined, max = 160): string {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, max) || "no reason was given.";
}

/** "once", "twice", "3 times". */
function times(count: number): string {
  return count === 1 ? "once" : count === 2 ? "twice" : `${count} times`;
}

/** What a failed check that is the task's own turned out to be, once it was judged (`judgeFailedChecks`). */
interface JudgedFailure {
  /** The checks that failed the code and do not fail on the base branch: the task's to fix. */
  own: string[];
  /** Those that fail on the base branch as well, with that branch: named to the task as not its own. */
  onBase?: { base: string; failed: string[] };
}

/** The rule's input for a task, from the same reads the cockpit's Details pane makes. */
export function automationRecommendationInput(
  task: { commits: number; running: boolean; merging?: boolean | undefined; latestReview?: unknown },
  status: NonNullable<ProjectChatStatus["task"]>,
  snapshot: TaskReviewSnapshot,
) {
  return {
    commits: task.commits,
    lane: snapshot.lane ?? null,
    taskRunning: task.running,
    merging: Boolean(task.merging),
    merged: false,
    // Guard: for a person, checks that failed at the last status read turn "merge" into "look at the checks".
    // Automation asks GitHub itself at the moment of the merge (`judgeChecks`) and stops with what it finds,
    // so it is given the pull request without that older reading: one check of the checks, at the gate.
    pr: status.pr ? withoutChecks(status.pr) : status.pr,
    hasLocalConflicts: (status.conflictingFiles ?? []).length > 0,
    reviewerAvailable: Boolean(snapshot.suggestedModel),
    // Findings go straight into the task's conversation: there is always somewhere to send them.
    sendAvailable: true,
    workUnknown: status.headSha === null || status.headSha === undefined || Boolean(task.latestReview && !snapshot.latest) ||
      Boolean(snapshot.historyUnavailable),
    offBranch: Boolean(status.offBranch),
    noRemote: Boolean(status.noRemote),
    evidence: reviewDecisionEvidence(snapshot).evidence,
    resolvingConflicts: Boolean(status.resolvingConflicts),
    baseBranch: status.pr?.base ?? null,
    behindCount: status.behindCount,
    hasUncommitted: status.uncommitted.length > 0,
    repliedAfterSendBack: Boolean(snapshot.repliedAfterSendBack),
    review: summaryFromSnapshot(snapshot),
  };
}

function withoutChecks<T extends { checks?: unknown }>(pr: T): Omit<T, "checks"> {
  const { checks: _checks, ...rest } = pr;
  return rest;
}

/** What the pull request's checks mean for a merge that is about to be made. */
export type ChecksVerdict =
  | { go: true; none: boolean }
  | { go: false; wait: true; why: string }
  | {
      go: false;
      wait: false;
      reason: string;
      /** The checks that finished and did not succeed, when that is the reason. */
      failed?: string[];
      /** The checks were still running when `CHECKS_TIMEOUT_MS` elapsed. */
      timedOut?: true;
      /** GitHub reported no checks at all for the commit, and the project does not allow that. */
      noChecks?: true;
    };

/** Whether a readable check result had no check succeed (none reported, or every check skipped/neutral). */
function checksHadNone(checks: Exclude<PullRequestChecks, { state: "unreadable" }>): boolean {
  return checks.state === "none" || (checks.state === "passed" && Array.isArray(checks.succeeded) && checks.succeeded.length === 0);
}

/**
 * Whether a pull request's checks allow a merge of `head`. Fails closed: only checks that have all
 * finished and succeeded, on exactly this commit, are a yes. No checks at all (including when every check
 * was skipped or neutral) are a yes only with `allowNone`, the project's own `mergeWithoutChecks`: a project
 * without tests and one whose checks failed to start or were all skipped look the same from here. `waitedMs`
 * is how long this commit has been waited for.
 */
export function judgeChecks(
  checks: PullRequestChecks, head: string, waitedMs: number, pr: number, settleMs = CHECKS_SETTLE_MS, allowNone = false,
): ChecksVerdict {
  const late = waitedMs > CHECKS_TIMEOUT_MS;
  if (checks.state === "unreadable") {
    return late
      ? { go: false, wait: false, reason: `The checks of pull request #${pr} could not be read.` }
      : { go: false, wait: true, why: "its checks could not be read" };
  }
  if (checks.headSha !== head) {
    // What GitHub has is not the commit that was approved: its checks say nothing about this one.
    return late
      ? { go: false, wait: false, reason: `Pull request #${pr} on GitHub is not at the task's latest commit.` }
      : { go: false, wait: true, why: "GitHub does not have the task's latest commit yet" };
  }
  if (checks.state === "failed") {
    return { go: false, wait: false, reason: checksFailedReason(pr, checks.failed), failed: checks.failed };
  }
  if (checks.state === "pending") {
    return late
      ? { go: false, wait: false, reason: `The checks of pull request #${pr} had not finished after ${Math.round(CHECKS_TIMEOUT_MS / 60000)} minutes.`, timedOut: true }
      : { go: false, wait: true, why: "its checks are still running" };
  }
  if (checksHadNone(checks)) {
    if (waitedMs < noChecksWaitMs(settleMs, allowNone)) return { go: false, wait: true, why: "its checks have not been reported yet" };
    if (!allowNone) return { go: false, wait: false, reason: `No checks ran on pull request #${pr}, so Meridian did not merge it.`, noChecks: true };
    return { go: true, none: true };
  }
  return { go: true, none: false };
}

/** How long a commit with no checks is waited on before that is taken as the answer. */
function noChecksWaitMs(settleMs: number, allowNone: boolean): number {
  return allowNone ? settleMs : settleMs * NO_CHECKS_SETTLES;
}

/**
 * Whether what automation stopped for is over, judged from one answer GitHub just gave. Fails closed: the
 * answer has to be about the same pull request, still open, at exactly the commit the task's copy is on.
 *
 * - A conflict is over only when GitHub says the pull request is mergeable. "Unknown" is not an answer.
 * - A checks timeout is over only when every check has finished and passed at `head`, with none failed.
 * - A stop because no checks ran is over as soon as GitHub shows any check at `head`, in whatever state:
 *   the ordinary look that follows waits for it, or finds that it failed. (It is also over when the project
 *   comes to allow a merge without checks, which is not GitHub's to say: see `recover`.)
 * - Failed checks are over only when every check has finished, none failed, and each check that had failed
 *   is there again by name and succeeded. A check that is now missing, skipped, neutral or still running
 *   proves nothing, and neither do checks of another commit or an answer that could not be read.
 */
export function automaticStopIsOver(cause: TaskAutomationPauseCause, seen: PullRequestSeen | null, head: string): boolean {
  if (!seen || seen.state !== "open" || seen.number !== cause.pr || !head || seen.headSha !== head) return false;
  if (cause.kind === "conflict") return seen.mergeable === "MERGEABLE";
  const checks = seen.checks;
  if (cause.kind === "no_checks") return Boolean(checks && checks.state !== "unreadable" && !checksHadNone(checks) && checks.headSha === head);
  if (!checks || checks.state !== "passed" || checksHadNone(checks) || checks.headSha !== head || checks.failed.length > 0) return false;
  if (cause.kind === "checks_timeout") return true;
  const succeeded = new Set(checks.succeeded ?? []);
  return cause.failed.length > 0 && cause.failed.every((name) => succeeded.has(name));
}

/**
 * Whether a stop automation made for failed, timed-out or absent checks is about a commit the task's own work has
 * since gone past, so that nothing it said is about what would merge now. Fails closed, and every part has
 * to hold:
 *
 * - the stop is one for failed, timed-out or absent checks, with its commit saved. A conflict stop is not lifted
 *   this way: a conflict is a fact about whichever commit the pull request is on, which GitHub answers in
 *   one read (`automaticStopIsOver`), and a new commit that still conflicts would only be stopped again at
 *   once, because the attempts to resolve it are spent;
 * - the task's last turn ended by itself, after the stop was made, without the waiting line and without
 *   running out of accounts, and that turn itself left the copy on a new commit (`lastTurn.commit`). A
 *   commit made any other way (by hand in the copy, by a sync) lifts nothing;
 * - the copy is on that commit, it is not the commit the stop was for, and GitHub has the same pull request,
 *   open, at exactly that commit: an unpushed commit lifts nothing.
 *
 * What the checks of the new commit say is not asked here. The stop is only lifted; the ordinary look that
 * follows reads the new commit from the start, checks included, and never merges over a failed one.
 */
export function automaticStopIsSuperseded(
  pause: Pick<TaskAutomationPause, "at" | "by" | "cause">, seen: PullRequestSeen | null, head: string, lastTurn: TaskLastTurn | undefined,
): boolean {
  const cause = pause.by === "automation" ? pause.cause : undefined;
  if (!cause || cause.kind === "conflict" || !head || head === cause.head) return false;
  if (!seen || seen.state !== "open" || seen.number !== cause.pr || seen.headSha !== head) return false;
  if (!lastTurn || lastTurn.outcome !== "finished" || lastTurn.waiting || lastTurn.usageLimit || lastTurn.commit !== head) return false;
  const stopped = Date.parse(pause.at);
  const ended = Date.parse(lastTurn.at);
  return Number.isFinite(stopped) && Number.isFinite(ended) && ended > stopped;
}

/** The record that the base branch was brought into a task's branch for a commit, because the base passed
 *  again: once per commit. */
function baseSyncKey(head: string): string {
  return `base-sync:${head}`;
}

export type ShipTurnIssue =
  | { kind: "waiting"; reason: string }
  | { kind: "usage_limit"; reason: string }
  | { kind: "stopped" }
  | { kind: "failed"; failure?: string };

/**
 * Whether `lastTurn` happened after the person asked for `ship` and did not end cleanly: failed, was
 * stopped, ran out of accounts, or asked the person something. A turn that was already finished before
 * `ship.since` was what the person saw when they pressed Merge PR (or resumed after looking), and does
 * not hold the merge back.
 */
export function shipTurnIssue(
  ship: { since: string; head?: string } | undefined,
  lastTurn: TaskLastTurn | undefined,
): ShipTurnIssue | null {
  if (!ship || !lastTurn) return null;
  const since = Date.parse(ship.since);
  const ended = Date.parse(lastTurn.at);
  if (!Number.isFinite(since) || !Number.isFinite(ended) || ended < since) return null;
  if (lastTurn.usageLimit) return { kind: "usage_limit", reason: lastTurn.usageLimit };
  if (lastTurn.waiting) return { kind: "waiting", reason: lastTurn.waiting };
  if (lastTurn.outcome === "stopped") return { kind: "stopped" };
  if (lastTurn.outcome === "failed") return { kind: "failed", ...(lastTurn.failure ? { failure: lastTurn.failure } : {}) };
  return null;
}

/** Whether a pause reason was written by `ship()` for a reply that failed or was stopped. */
export function isShipTurnStop(reason: string): boolean {
  return /^The task's last reply (?:failed|was stopped) before it finished\b/.test(reason.trim());
}

/** The record that a stop was made for a commit and a reason, so it is said once per state. */
export function automationStopKey(head: string, reason: string): string {
  return `stop:${head}:${oneLine(reason).slice(0, 80)}`;
}

function stopKey(head: string, reason: string): string {
  return automationStopKey(head, reason);
}

/** A service call refused only because the task is working (`TASK_BUSY`). */
function refusedAsBusy(error: unknown): boolean {
  return (error as { detail?: { busy?: unknown } } | null)?.detail?.busy === true;
}

/** A review refused only because one is running already (`REVIEW_RUNNING`): the person pressed Run Review first. */
function refusedAsReviewing(error: unknown): boolean {
  return (error as { detail?: { reviewRunning?: unknown } } | null)?.detail?.reviewRunning === true;
}

/** The cause saved with a stop for failed checks, so the stop is lifted once GitHub shows each of them
 *  passed (`automaticStopIsOver`). None when more failed than a pause keeps: then it could not be told that
 *  every one of them passed later. */
function checksFailedCause(pr: number, head: string, failed: readonly string[] | undefined): TaskAutomationPauseCause | undefined {
  if (!failed?.length || failed.length > MAX_PAUSE_CAUSE_CHECKS) return undefined;
  return { kind: "checks_failed", pr, head, failed: [...failed] };
}

/** Which setting, at which level, acts: for the transcript line. */
/** “Merge automatically” is on for this project: how a transcript names the setting that acted. */
export function settingSource(resolved: { values: AutomationSettings; sources: Record<string, unknown> }, setting: keyof typeof AUTOMATION_SETTING_NAMES): string {
  const from = resolved.sources[setting];
  const value = setting === "autoSendFindings" ? `: ${resolved.values.autoSendFindings === "blockers" ? "blockers" : "blockers and warnings"}` : "";
  return `“${AUTOMATION_SETTING_NAMES[setting]}${value}” is on${from === "task" ? " for this task" : from === "project" ? " for this project" : ""}`;
}

/** A task as automation just read it, for `sendFailedChecks`. */
interface FailedChecksContext {
  merging: boolean;
  root: { key: string; folder: string };
  /** The commit the task's copy is on. */
  head: string;
  pr: number;
  settings: AutomationSettings;
  /** Which setting, at which level, acts: for the transcript line. */
  source: string;
  lastTurn: TaskLastTurn | undefined;
  /** The merge is one a person asked for: Meridian's lines say so in place of "Automation". */
  ship?: boolean;
}

/** Thrown inside the merge lock when a merge that was about to be made must not be. Nothing was merged. */
class MergeHold extends Error {
  constructor(readonly why: "synced" | "changed" | "unmoved") { super(why); }
}

type Chat = Pick<ProjectChat,
  "automationTask" | "automationTasks" | "automationFor" | "claimAutomationAction" | "releaseAutomationAction" |
  "automationNotice" | "automationWaitSince" | "taskPullRequestChecks" | "setTaskAutomationPaused" | "setAutomationActivity" |
  "oweAutomationLook" | "beginAutomationLook" | "endAutomationLook" |
  "taskPullRequestEvidence" | "liftAutomaticStop" | "cancelMergeWhenChecksPass" | "settleMergeWhenChecksPassHead" |
  "rerunFailedChecks" | "taskBaseChecks" | "recordChecksOnBase" | "rerunBaseChecks" | "countBaseUpdate" |
  "noteUnreliableChecks" | "knownUnreliableChecks" |
  "projectStatus" |
  "sessionFolder" | "sendReviewFindings" | "sendFailedChecks" | "sendCommitFailure" | "openPr">;
type Reviews = Pick<TaskReviewRunner, "snapshot" | "start" | "activeRuns">;

export interface TaskAutomationOptions {
  log?: ((message: string) => void) | undefined;
  now?: (() => number) | undefined;
  recheckMs?: number | undefined;
  settleMs?: number | undefined;
  /** How often a task waiting for its base branch reads the base again (default `BASE_RECHECK_MS`). */
  baseRecheckMs?: number | undefined;
}

export class TaskAutomation {
  /** One evaluation per task at a time; a second request while one runs makes it run once more after.
   *  `queued`: this look ended with the task in line for a review. */
  private readonly running = new Map<string, { again: boolean; queued: boolean }>();
  /** Tasks whose review had to wait for one of the running reviews to end, in the order they came. Looked at
   *  again, from their saved state, when a review finishes: this holds no work, only which tasks to read
   *  again. A task keeps its place until a look ends any other way than in line. */
  private readonly reviewLine = new Set<string>();
  /** Reviews automation is starting that do not count as running yet. */
  private startingReviews = 0;
  /** One pending re-read per task that is waiting for its pull request's checks. */
  private readonly rechecks = new Map<string, ReturnType<typeof setTimeout>>();
  /** When each pending re-read is due, so a sooner one replaces a later one. */
  private readonly recheckDue = new Map<string, number>();
  private readonly work = new Set<Promise<void>>();
  private readonly log: ((message: string) => void) | undefined;
  private readonly now: () => number;
  private readonly recheckMs: number;
  private readonly settleMs: number;
  private readonly baseRecheckMs: number;
  private stopped = false;

  constructor(private readonly chat: Chat, private readonly reviews: Reviews, options: TaskAutomationOptions | ((message: string) => void) = {}) {
    const opts = typeof options === "function" ? { log: options } : options;
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
    this.recheckMs = opts.recheckMs ?? CHECKS_RECHECK_MS;
    this.settleMs = opts.settleMs ?? CHECKS_SETTLE_MS;
    this.baseRecheckMs = opts.baseRecheckMs ?? BASE_RECHECK_MS;
  }

  /** Something happened to this task: look at it again. Never throws and never blocks the caller. */
  notify(projectKey: string, session: string): void {
    if (this.stopped || !session) return;
    const key = `${projectKey}\u0000${session}`;
    const current = this.running.get(key);
    if (current) { current.again = true; return; }
    const entry = { again: false, queued: false };
    this.running.set(key, entry);
    const run = (async () => {
      do {
        entry.again = false;
        entry.queued = false;
        this.chat.beginAutomationLook(projectKey, session);
        try {
          await this.evaluate(projectKey, session);
        } catch (error) {
          const said = error instanceof Error ? error.message : String(error);
          this.log?.(`[automation] ${projectKey}/${session}: ${said}`);
          // Whatever it was doing did not happen, and nothing else would say so.
          if (!entry.again) this.giveBack(projectKey, session, `Meridian could not work out this task's next step: ${oneLine(said)}`, "Next step could not be worked out");
        }
        if (!entry.queued) this.leaveReviewLine(key);
      } while (entry.again && !this.stopped);
      this.running.delete(key);
      if (!this.stopped) this.settleLook(projectKey, session);
    })();
    this.work.add(run);
    void run.finally(() => this.work.delete(run));
  }

  /** A look is over. `looking` that nothing replaced means the step is the person's, unless the task is to be
   *  read again in a moment. */
  private settleLook(projectKey: string, session: string): void {
    this.chat.endAutomationLook(projectKey, session, this.rechecks.has(`${projectKey}\u0000${session}`)
      ? { state: "waiting_checks", detail: "GitHub is asked again in a moment" } : null);
  }

  /** The next step is the person's, for a reason the task's own state does not show: the row says it, in
   *  `brief` where the whole reason does not fit. Not over a task that is at work, whose end is looked at
   *  again, nor over a pause, which has its own reason. */
  private giveBack(projectKey: string, session: string, reason: string, brief?: string): void {
    const task = this.chat.automationTask(projectKey, session);
    if (!task || task.paused || task.summary.running || task.summary.merging || this.stopped) return;
    // A commit or a push that waits for the person's OK is a question the task's screen already asks.
    this.chat.setAutomationActivity(projectKey, session,
      task.refusedCommit?.next === "person" ? null : { state: "stalled", detail: reason, ...(brief ? { brief } : {}) });
  }

  /** Whether the task waits for something that ends by itself and is being watched: a slot for its review while
   *  all are taken, or a re-read that is due. */
  isWaiting(projectKey: string, session: string): boolean {
    const key = `${projectKey}\u0000${session}`;
    return this.rechecks.has(key) || (this.reviewLine.has(key) && this.reviewSlotsTaken());
  }

  private reviewSlotsTaken(): boolean {
    return this.reviews.activeRuns + this.startingReviews >= MAX_AUTOMATIC_REVIEWS;
  }

  /** Says each waiting task's place in line. */
  private sayReviewLine(): void {
    let ahead = 0;
    for (const key of this.reviewLine) {
      const at = key.indexOf("\u0000");
      this.chat.setAutomationActivity(key.slice(0, at), key.slice(at + 1), { state: "review_queue", ahead: ahead++ });
    }
  }

  private leaveReviewLine(key: string): void {
    if (this.reviewLine.delete(key)) this.sayReviewLine();
  }

  /** Has every task in line looked at again. One that a slot is free for starts its review. */
  private wakeReviewLine(): void {
    for (const key of [...this.reviewLine]) {
      const at = key.indexOf("\u0000");
      this.notify(key.slice(0, at), key.slice(at + 1));
    }
  }

  /** A review ended, however it ended: its own task, and every task that was waiting for a review to end. */
  reviewFinished(projectKey: string, session: string): void {
    // In the same change as the end of the review, so that no list says the task is the person's in between.
    this.chat.oweAutomationLook(projectKey, session, "always");
    this.notify(projectKey, session);
    this.wakeReviewLine();
  }

  /** Every task there is, or every task of a project. `owed`: something about the tasks changed that automation
   *  answers to (a start, a setting), so each says that it is being looked at from now on. Without it the look
   *  is only a check whether anything is new, and a task that is the person's stays theirs meanwhile. */
  notifyAll(projectKey?: string, owed = false): void {
    const tasks = this.chat.automationTasks().filter((task) => !projectKey || task.project === projectKey);
    if (owed) for (const task of tasks) this.chat.oweAutomationLook(task.project, task.session);
    for (const task of tasks) this.notify(task.project, task.session);
  }

  /** Resolves when nothing is being evaluated. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.rechecks.values()) clearTimeout(timer);
    this.rechecks.clear();
    this.recheckDue.clear();
    await this.idle();
  }

  /** Reads the task again in a while, once. Only a task waiting for its pull request's checks, or for its
   *  base branch, asks. A re-read asked for sooner than the one pending takes its place. */
  private recheckLater(projectKey: string, session: string, delayMs = this.recheckMs): void {
    const key = `${projectKey}\u0000${session}`;
    if (this.stopped) return;
    const wait = Math.max(0, delayMs);
    const due = Date.now() + wait;
    const pending = this.rechecks.get(key);
    if (pending) {
      if ((this.recheckDue.get(key) ?? 0) <= due) return;
      clearTimeout(pending);
    }
    const timer = setTimeout(() => {
      this.rechecks.delete(key);
      this.recheckDue.delete(key);
      this.notify(projectKey, session);
    }, wait);
    timer.unref?.();
    this.rechecks.set(key, timer);
    this.recheckDue.set(key, due);
  }

  /** Everything about a task that decides what may be done, read fresh. `duringMerge` is the read made
   *  inside the merge lock, where the task is marked as merging by the very merge that is asking.
   *  `busy`: at work, paused or gone, so there is nothing to say about it now. `person`: at rest, and nothing
   *  here is automation's. */
  private async read(projectKey: string, session: string, duringMerge = false) {
    const before = this.chat.automationTask(projectKey, session);
    if (!before) return "busy";
    const resolved = await this.chat.automationFor(projectKey, session);
    const settings = resolved.values;
    // Every setting off: nothing is read and nothing is done, exactly as before the settings existed.
    if (before.paused) return "busy";
    // One exception, which only says something: merging was switched off for this task alone, so the task is told
    // that its own setting is what keeps the merge for the person.
    const anyOn = anyAutomationOn(settings);
    if (!anyOn && !leavesMergeHereOnly(resolved, "autoMerge")) return "person";
    const busy = (task: typeof before) => task.summary.running || (!duringMerge && Boolean(task.summary.merging));
    if (busy(before)) return "busy";
    const [status, snapshot] = await Promise.all([
      this.chat.projectStatus(before.root, session),
      this.reviews.snapshot(projectKey, session, { freshBase: true }),
    ]);
    // Read again after the slow part: a person may have sent a message, paused, or started something.
    const task = this.chat.automationTask(projectKey, session);
    if (!task || task.paused || busy(task) || this.stopped) return "busy";
    const detail = status.task;
    if (!detail || !detail.headSha) return anyOn ? "unreadable" : "person";
    // The cockpit shows no recommendation while a plan has steps left or failed, or after a merge that
    // was refused for a reason other than a conflict. Those are a person's.
    if (task.planUnfinished || (detail.pr?.state === "open" && detail.pr.mergeError && !detail.pr.conflicted)) return "person";
    const state = recommendationStateForTask(automationRecommendationInput({ ...task.summary, merging: false }, detail, snapshot));
    const choice = chooseAutomaticAction({
      settings,
      from: resolved,
      recommendation: recommendNextAction(state),
      state,
      snapshot,
      head: detail.headSha,
      lastTurn: task.lastTurn,
      hasPlan: Boolean(task.summary.plan),
      resolves: task.resolves,
    });
    if (!anyOn && choice?.kind !== "ready") return "person";
    return { task, resolved, settings, detail: { ...detail, headSha: detail.headSha }, snapshot, choice };
  }

  /**
   * A task whose automation stopped itself over failed checks, or over a pull request that still conflicted,
   * and whose pull request GitHub now shows to be past that: the stop is lifted, and nothing else is done
   * here. A stop for failed checks is also lifted when the task's own finished turn has moved the pull
   * request to a new commit (`automaticStopIsSuperseded`): what was said about the older commit is about
   * work that is no longer what would merge. What happens next is the ordinary look at the task that follows, with its review, its checks at the
   * gate, its attempt limits and its once-per-state records all as they were. This never merges.
   *
   * It runs on the same notices as everything else (a turn or review ends, the pull request is read again,
   * a setting changes, the Bridge starts) and asks GitHub itself each time: nothing Meridian remembered
   * about the pull request counts. Any other pause is left exactly as it is, and so is this one whenever
   * the answer is anything short of a clear yes.
   */
  private async recover(projectKey: string, session: string): Promise<void> {
    const before = this.chat.automationTask(projectKey, session);
    const pause = before?.paused;
    const cause = pause?.by === "automation" ? pause.cause : undefined;
    if (!before || !pause || !cause || this.stopped) return;
    const busy = (task: typeof before) => task.summary.running || Boolean(task.summary.merging);
    if (busy(before)) return;
    // Every setting off: nothing is read, as everywhere else. The pause waits for a person. A merge the
    // person asked for and that waits for these checks is the exception: it was stopped for them, whatever
    // the settings are, and goes on when they pass.
    const { values } = await this.chat.automationFor(projectKey, session);
    if (!before.ship && !anyAutomationOn(values)) return;
    const detail = (await this.chat.projectStatus(before.root, session)).task;
    const head = detail?.headSha;
    if (!detail || !head || detail.pr?.state !== "open" || detail.pr.number !== cause.pr) return;
    // A merge GitHub refused for another reason, or conflicts still in the copy, are a person's to look at.
    if ((detail.pr.mergeError && !detail.pr.conflicted) || (detail.conflictingFiles ?? []).length > 0) return;
    const seen = await this.chat.taskPullRequestEvidence(projectKey, session);
    // The project has since allowed a merge without checks: that was the whole of this stop.
    const allowed = cause.kind === "no_checks" && values.mergeWithoutChecks === "on";
    const over = allowed || automaticStopIsOver(cause, seen, head);
    // Read again after the slow part: a person may have sent a message or started something meanwhile.
    const task = this.chat.automationTask(projectKey, session);
    if (!task || busy(task) || this.stopped) return;
    // The turn is read from the row as it is now, with nothing awaited between this and the lift.
    if (!over && !automaticStopIsSuperseded(pause, seen, head, task.lastTurn)) return;
    const short = head.slice(0, 7);
    const lifted = this.chat.liftAutomaticStop(projectKey, session, pause, !over
      ? `Automation resumed for this task: it stopped ${cause.kind === "checks_timeout" ? "when checks did not finish" : cause.kind === "no_checks" ? "because no checks ran" : "for failed checks"} at ${cause.head.slice(0, 7)}, and the task has since finished a reply that moved pull request #${cause.pr} to a new commit, ${short}. That commit is looked at from the start.`
      : cause.kind === "conflict"
      ? `Automation resumed for this task: GitHub now reports that pull request #${cause.pr} has no conflicts with its base at ${short}.`
      : cause.kind === "no_checks"
      ? allowed
        ? `Automation resumed for this task: “${AUTOMATION_SETTING_NAMES.mergeWithoutChecks}” is now on for this project.`
        : `Automation resumed for this task: GitHub now shows checks on pull request #${cause.pr} at ${short}.`
      : cause.kind === "checks_timeout"
      ? `Automation resumed for this task: the checks on pull request #${cause.pr} have passed at ${short}.`
      : `Automation resumed for this task: the checks that had failed on pull request #${cause.pr} have passed at ${short}.`);
    // The same state coming back is a new stop, said again.
    if (lifted) this.chat.releaseAutomationAction(projectKey, session, stopKey(cause.head, pause.reason));
  }

  /** A task that was waiting for its base branch, with nothing left that would carry it on: it is paused,
   *  or every setting is off and no merge was asked for. The wait ends, so the task's screen stops saying that Meridian is
   *  watching the base, and the failed checks are the person's to look at as before. */
  private async endUnwatchedBaseWait(projectKey: string, session: string): Promise<void> {
    const task = this.chat.automationTask(projectKey, session);
    const record = task?.summary.pr?.state === "open" ? task.summary.pr.checksOnBase : undefined;
    if (!task || !record?.waiting || this.stopped) return;
    if (!task.paused) {
      if (task.ship) return;
      if (anyAutomationOn((await this.chat.automationFor(projectKey, session)).values)) return;
    }
    this.chat.recordChecksOnBase(projectKey, session, record.headSha, record.base, record.failed, "none");
  }

  /** A check that failed on `head`, was run again and now succeeded there is unreliable: recorded for the
   *  project and said once, in one line. */
  private noteUnreliable(projectKey: string, session: string, head: string, checks: PullRequestChecks): void {
    if (checks.state !== "passed" || checks.headSha !== head) return;
    const wait = this.chat.automationTask(projectKey, session)?.wait;
    const rerun = wait?.head === head ? wait.rerun : undefined;
    if (!rerun?.runs || !rerun.checks?.length) return;
    const passed = new Set(checks.succeeded ?? []);
    const unreliable = rerun.checks.filter((name) => passed.has(name));
    if (unreliable.length) this.chat.noteUnreliableChecks(projectKey, session, head, unreliable);
  }

  private async evaluate(projectKey: string, session: string): Promise<void> {
    await this.recover(projectKey, session);
    await this.endUnwatchedBaseWait(projectKey, session);
    // Work that could not be committed comes before everything that builds on it, a plan with steps left too.
    if (await this.sendRefusedCommit(projectKey, session)) return;
    // A merge a person asked for comes first, and is theirs: while it waits, nothing else is started for the
    // task unasked except the resolution of a conflict that stands in its way.
    const shipped = await this.ship(projectKey, session);
    if (shipped === "handled") return;
    const seen = await this.read(projectKey, session);
    // A task that was read at rest is doing nothing until something below says otherwise. One that is
    // busy (a turn, a review, a merge) keeps what was said when that work was started.
    const say = (status: Parameters<Chat["setAutomationActivity"]>[2]) => this.chat.setAutomationActivity(projectKey, session, status);
    if (seen === "busy") return;
    if (seen === "unreadable") return this.giveBack(projectKey, session, "Meridian could not read this task's copy, so it cannot tell what comes next.", "Task’s copy could not be read");
    if (seen === "person") return say(null);
    if (!seen.choice) { if (seen.snapshot.latest?.status !== "running") say(null); return; }
    if (shipped === "conflict" && seen.choice.kind !== "resolve" && !(seen.choice.kind === "stop" && seen.choice.conflict)) return say(null);
    const { task, resolved, settings, detail, snapshot, choice } = seen;
    if (choice.kind === "stop") {
      await this.stopOnce(projectKey, session, detail.headSha, choice.reason,
        choice.conflict && detail.pr ? { kind: "conflict", pr: detail.pr.number, head: detail.headSha } : undefined);
      return;
    }
    const sourceOf = (setting: keyof typeof AUTOMATION_SETTING_NAMES) => settingSource(resolved, setting);
    const short = detail.headSha.slice(0, 7);
    /** What sending failed checks back needs to know of the task as it was just read. */
    const checksFor = (pr: number) => ({ root: task.root, head: detail.headSha, pr, merging: choice.kind === "merge", settings, source: sourceOf("autoSendFindings"), lastTurn: task.lastTurn });

    if (choice.kind === "ready" || choice.kind === "approved") {
      const rests = () => say(choice.kind === "ready" && choice.held ? { state: "held", detail: choice.held, ...(choice.setting ? { setting: choice.setting } : {}) } : null);
      // The merge is the person's from here on. Failed checks are looked into first, and what is said of the
      // task stands until that is decided.
      if (!sendsFailedChecks(settings, detail.pr)) rests();
      // Approved and not merged by automation. Its checks can still have failed, and with sending back on
      // that is the task's to fix whoever merges: GitHub is asked once, now, and nothing waits on a timer.
      if (settings.autoSendFindings !== "off" && detail.pr?.state === "open") {
        const checks = await this.chat.taskPullRequestChecks(projectKey, session);
        this.noteUnreliable(projectKey, session, detail.headSha, checks);
        // A rerun asked for here is followed to its end. Nothing else brings the task back: a rerun that
        // fails again leaves the checks as failed on the same commit as before, which is no news to anyone.
        // It is followed for as long as a merge would wait for it, and then the task is at rest again.
        const rerun = task.wait?.head === detail.headSha ? task.wait.rerun : undefined;
        if (rerun && rerun.runs > 0 && checks.state === "pending" && checks.headSha === detail.headSha &&
            this.now() - Date.parse(task.wait!.since) <= CHECKS_TIMEOUT_MS) {
          say({ state: "waiting_checks", detail: "its failed checks are running once more" });
          this.recheckLater(projectKey, session);
          return;
        }
        // A cancellation cannot block an automatic merge when the merge is already a person's.
        if (checks.state === "failed" && checks.headSha === detail.headSha &&
            (!checks.details || checks.details.some(check => check.codeFailure))) {
          // Judged first, as before a merge: run once more, then held against the base branch.
          const judged = await this.judgeFailedChecks(projectKey, session, checksFor(detail.pr.number), checks);
          if (judged === "wait" || judged === "moved") { this.recheckLater(projectKey, session); return; }
          if (judged === "base_wait") { this.recheckLater(projectKey, session, this.baseRecheckMs); return; }
          // `base_passed` is only answered to a merge: here the base passing again is said and left.
          if (judged === "stopped" || judged === "base_passed") return rests();
          if (await this.sendFailedChecks(projectKey, session, checksFor(detail.pr.number), checks.failed, judged) !== "no") return;
        }
        rests();
      }
      if (choice.kind === "ready" && this.chat.claimAutomationAction(projectKey, session, choice.key)) this.chat.automationNotice(projectKey, session, choice.text);
      return;
    }

    if (choice.kind === "review") {
      const key = `${projectKey}\u0000${session}`;
      if (this.reviewSlotsTaken()) {
        this.reviewLine.add(key);
        const look = this.running.get(key);
        if (look) look.queued = true;
        this.sayReviewLine();
        return;
      }
      if (!this.chat.claimAutomationAction(projectKey, session, choice.key)) {
        // Already tried for this commit. A retry that was used up means the review failed twice.
        if (choice.retry) await this.stopOnce(projectKey, session, detail.headSha, "The review failed twice.");
        else this.giveBack(projectKey, session, `Meridian already started a review of ${short}, and there is no result of it. Start one yourself.`, "Review gave no result");
        return;
      }
      this.chat.automationNotice(projectKey, session, choice.retry
        ? `Automation: the review of ${short} failed, so it is being run once more${choice.model ? ` on ${choice.model}` : ""} (${sourceOf("autoReview")}).`
        : `Automation: started a review of ${short} (${sourceOf("autoReview")}).`);
      say({ state: "reviewing" });
      // Counted from here: a review takes a while to start, and another task's look meanwhile would find a slot
      // that is as good as taken.
      this.startingReviews += 1;
      this.leaveReviewLine(key);
      try {
        await this.act(projectKey, session, "start the review", () =>
          this.reviews.start(projectKey, session, choice.model ? { model: choice.model } : {}), { key: choice.key });
      } finally {
        this.startingReviews -= 1;
        // A task that joined the line while this start was counted has nothing else to wake it.
        if (!this.reviewSlotsTaken()) this.wakeReviewLine();
      }
      return;
    }

    if (choice.kind === "send") {
      const run = snapshot.latest;
      if (!run || run.id !== choice.reviewId) return;
      if (!this.chat.claimAutomationAction(projectKey, session, choice.key)) {
        return this.giveBack(projectKey, session, "Meridian already tried to send this review's findings to the task, and they did not reach it.", "Findings did not reach the task");
      }
      const text = formatFindingsForTask(run, previousCompletedRound(snapshot.history, 0));
      const blockers = run.findings.filter((finding) => finding.severity === "blocker").length;
      const warnings = run.findings.filter((finding) => finding.severity === "warning").length;
      const what = [blockers ? `${blockers} blocker${blockers === 1 ? "" : "s"}` : "", warnings ? `${warnings} warning${warnings === 1 ? "" : "s"}` : ""]
        .filter(Boolean).join(" and ") || "the review's findings";
      this.chat.automationNotice(projectKey, session, `Automation: sent ${what} back to the task (${sourceOf("autoSendFindings")}).`);
      say({ state: "sending" });
      await this.act(projectKey, session, "send the findings to the task", async () => {
        const folder = await this.chat.sessionFolder(task.root, session);
        await this.chat.sendReviewFindings({ key: projectKey, folder, session }, text, [], run.id);
      }, { key: choice.key });
      return;
    }

    if (choice.kind === "merge") {
      await this.merge(projectKey, session, { root: task.root, head: detail.headSha, pr: detail.pr, key: choice.key, source: sourceOf("autoMerge"), checksFor });
      return;
    }

    if (!this.chat.claimAutomationAction(projectKey, session, choice.key, { resolve: true })) {
      return this.giveBack(projectKey, session, `Meridian already asked the task to resolve the conflicts at ${short}, and they are still there.`, "Conflicts are still there");
    }
    this.chat.automationNotice(projectKey, session,
      `Automation: asked the task to resolve the pull request's conflicts (${sourceOf("autoResolveConflicts")}; attempt ${task.resolves + 1} of ${MAX_AUTOMATIC_RESOLVES}).`);
    say({ state: "resolving" });
    await this.act(projectKey, session, "start resolving the conflicts", async () => {
      const folder = await this.chat.sessionFolder(task.root, session);
      // The same call as the Resolve conflicts button.
      await this.chat.openPr({ key: projectKey, folder, session }, { merge: true, resolveConflicts: true });
    }, { key: choice.key, resolve: true });
  }

  /**
   * A merge a person asked for (Ship & Merge, or Merge PR with "merge when checks pass"), which is
   * remembered on the task's row. It is made by the path an automatic merge takes (`merge`): the checks of
   * exactly the commit the press was for, the wait with its re-read, and the guard inside the project's merge
   * lock. What differs is the authority. The press is the person's own, so it needs no automation setting
   * and no approving review, and it switches nothing on.
   *
   * - `none`: nothing is waiting for this task.
   * - `handled`: there is, and nothing else is done for the task now.
   * - `conflict`: the pull request conflicts with its base. The merge stays remembered and the ordinary look
   *   may start the resolution, when that setting is on; otherwise Resolve conflicts is the person's.
   *
   * It is for what the person saw: a copy that is on another commit than the one the press was for ends
   * it, with one line. A stop for failed checks keeps it, so it goes on once they pass (`recover`).
   */
  private async ship(projectKey: string, session: string): Promise<"none" | "handled" | "conflict"> {
    const before = this.chat.automationTask(projectKey, session);
    if (!before?.ship) return "none";
    // Working, merging or stopped: the end of the reply, the merge, or the lift of the stop brings it back.
    const resting = (task: typeof before) => !task.summary.running && !task.summary.merging && !task.paused && !this.stopped;
    if (!resting(before)) return "handled";
    const [status, resolved] = await Promise.all([this.chat.projectStatus(before.root, session), this.chat.automationFor(projectKey, session)]);
    // Read again after the slow part: the person may have cancelled, paused or sent a message meanwhile.
    const task = this.chat.automationTask(projectKey, session);
    if (!task?.ship) return task ? "none" : "handled";
    if (!resting(task)) return "handled";
    const detail = status.task;
    const head = detail?.headSha;
    if (!detail || !head) {
      this.giveBack(projectKey, session, "Meridian could not read this task's copy, so the merge you asked for is waiting.", "Task’s copy could not be read");
      return "handled";
    }
    const end = (why: string) => { this.chat.cancelMergeWhenChecksPass(projectKey, session, why, "failed"); return "handled" as const; };
    if (detail.pr?.state !== "open") return end("this task has no open pull request.");
    // A refused or held commit waits for the person before anything merges.
    if (task.refusedCommit) {
      this.chat.setAutomationActivity(projectKey, session, null);
      return "handled";
    }
    // A reply after the merge was asked for that failed, was stopped, ran out of accounts or asked a
    // question leaves the task to the person through the card that already exists for that outcome.
    const turnIssue = shipTurnIssue(task.ship, task.lastTurn);
    if (turnIssue) {
      if (turnIssue.kind === "waiting") {
        this.chat.setAutomationActivity(projectKey, session, null);
        return "handled";
      }
      if (turnIssue.kind === "usage_limit") {
        await this.stopOnce(projectKey, session, head, turnIssue.reason);
        return "handled";
      }
      const reason = turnIssue.kind === "stopped"
        ? "The task's last reply was stopped before it finished, so nothing merged by itself."
        : turnIssue.failure
          ? `The task's last reply failed before it finished: ${oneLine(turnIssue.failure)}`
          : "The task's last reply failed before it finished, so nothing merged by itself.";
      await this.stopOnce(projectKey, session, head, reason);
      return "handled";
    }
    if (task.ship.head && task.ship.head !== head) {
      return end(`the task is now on ${head.slice(0, 7)}, not the commit you asked to merge (${task.ship.head.slice(0, 7)}). Press Merge PR when you want it merged.`);
    }
    if (!task.ship.head && !this.chat.settleMergeWhenChecksPassHead(projectKey, session, head)) {
      this.giveBack(projectKey, session, "The merge you asked for could not be saved, so nothing merges by itself.", "Merge could not be saved");
      return "handled";
    }
    if (detail.pr.conflicted || (detail.conflictingFiles ?? []).length > 0) return "conflict";
    // A merge GitHub refused for this commit is final for it, and already said in full.
    if (detail.pr.mergeError) {
      this.chat.setAutomationActivity(projectKey, session, null);
      return "handled";
    }
    await this.merge(projectKey, session, {
      root: task.root, head, pr: detail.pr, key: `ship:${head}`, source: "", ship: true,
      checksFor: (pr) => ({ root: task.root, head, pr, merging: true, settings: resolved.values, source: settingSource(resolved, "autoSendFindings"), lastTurn: task.lastTurn, ship: true }),
    });
    return "handled";
  }

  /**
   * The merge, through the Open PR and Merge PR buttons' own call. With no pull request yet, one is opened
   * first, so that its checks can run before anything merges; Ship & Merge in one step would merge the
   * moment the pull request exists. An open pull request is merged once its checks, read for exactly the
   * approved commit, have all finished and none failed. Everything is checked again inside the project's
   * merge lock, immediately before the merge: the lock is where two approved tasks of one project meet.
   */
  private async merge(
    projectKey: string, session: string,
    seen: {
      root: { key: string; folder: string }; head: string; pr: { number: number; state: string; headSha?: string } | null; key: string; source: string;
      checksFor: (pr: number) => FailedChecksContext;
      /** The merge is one a person asked for (`ship`): no review is asked of it, it says so in its own
       *  words, and what cannot go on ends it with a line instead of pausing automation. */
      ship?: boolean;
    },
  ): Promise<void> {
    const { head, key, source } = seen;
    const ship = Boolean(seen.ship);
    const short = head.slice(0, 7);
    /** Stops for something a person has to look at. A stop with a cause GitHub can show to be over (failed
     *  checks) is a stop either way; anything else ends a person's merge, which they can ask for again. */
    const stop = async (reason: string, cause?: TaskAutomationPauseCause) => {
      if (ship && !cause) this.chat.cancelMergeWhenChecksPass(projectKey, session, `${oneLine(reason)} Press Merge PR when you have looked.`, "failed");
      else await this.stopOnce(projectKey, session, head, reason, cause);
    };
    const project = async () => ({ key: projectKey, folder: await this.chat.sessionFolder(seen.root, session), session });
    if (seen.pr?.state !== "open") {
      // Somebody closed the pull request of this very work: opening and merging another would overrule them.
      if (seen.pr?.state === "closed" && (seen.pr.headSha ?? head) === head) {
        return this.giveBack(projectKey, session,
          `Pull request #${seen.pr.number} was closed without being merged, so Meridian does not open another for the same work. Press Open PR if you want one.`,
          "Pull request was closed");
      }
      if (!this.chat.claimAutomationAction(projectKey, session, `open-pr:${head}`)) {
        return this.giveBack(projectKey, session, `Meridian already tried to open a pull request for ${short}, and none is open.`, "Pull request was not opened");
      }
      this.chat.automationNotice(projectKey, session,
        `Automation: opening a pull request for ${short}. It is merged once its checks have passed (${source}).`);
      this.chat.setAutomationActivity(projectKey, session, { state: "opening_pr" });
      // The same call as the Open PR button.
      await this.act(projectKey, session, "open the pull request", async () => this.chat.openPr(await project(), { merge: false }), { key: `open-pr:${head}` });
      // Open PR normally starts a turn, whose end brings the task back here. When the branch already had a
      // pull request, opened outside Meridian, the call only adopts it (or lands it, if it was merged) and
      // starts nothing: no turn will end, so the task is looked at again now, to read that pull request’s
      // checks or to clear what was said above.
      if (!this.chat.automationTask(projectKey, session)?.summary.running) this.notify(projectKey, session);
      return;
    }
    const pr = seen.pr.number;
    if (!this.chat.automationWaitSince(projectKey, session, head, new Date(this.now()))) {
      return this.giveBack(projectKey, session, `The wait for the checks of pull request #${pr} could not be saved, so nothing merges by itself.`, "Wait for checks was not saved");
    }
    // Read from the row each time: a rerun of failed checks starts the wait for this commit again.
    const waited = () => {
      const wait = this.chat.automationTask(projectKey, session)?.wait;
      return wait?.head === head ? this.now() - Date.parse(wait.since) : 0;
    };
    // The project's own word on a pull request without checks, read each time it is needed.
    const allowsNone = async () => (await this.chat.automationFor(projectKey, session)).values.mergeWithoutChecks === "on";
    const [checks, allowNone] = await Promise.all([this.chat.taskPullRequestChecks(projectKey, session), allowsNone()]);
    const verdict = judgeChecks(checks, head, waited(), pr, this.settleMs, allowNone);
    if (!verdict.go) {
      // An answer that cannot be read is neither a pass nor a failure. A task that waits for its base has
      // usually waited longer than a wait for checks may last, so the time limit does not end it here:
      // it goes on waiting for the base and is read again.
      const open = this.chat.automationTask(projectKey, session)?.summary.pr;
      const onBase = open?.state === "open" ? open.checksOnBase : undefined;
      if (!verdict.wait && checks.state === "unreadable" && onBase?.headSha === head && onBase.waiting) {
        this.chat.setAutomationActivity(projectKey, session, { state: "waiting_base", detail: plainCheckText(onBase.base, 30) || "the base branch" });
        this.recheckLater(projectKey, session, this.baseRecheckMs);
        return;
      }
      if (verdict.wait) {
        this.chat.setAutomationActivity(projectKey, session, { state: "waiting_checks", detail: verdict.why });
        // A commit with no checks reported is only being given time to show some: it is read again when
        // that time is up, not a whole interval later.
        const settles = checks.state === "none" ? Math.max(0, noChecksWaitMs(this.settleMs, allowNone) - waited()) + 1 : this.recheckMs;
        this.recheckLater(projectKey, session, Math.min(this.recheckMs, settles));
        return;
      }
      // A failure is judged before anyone is troubled with it: run once more on GitHub, then held against
      // the base branch. What is left is the task's own, and goes back to the task when sending back is on.
      // `moved`: GitHub answered differently a moment later, so the task is read again as a merge that waits
      // would be.
      let sent: "sent" | "stopped" | "moved" | "no" = "no";
      if (isChecksFailedReason(verdict.reason) && checks.state === "failed") {
        const judged = await this.judgeFailedChecks(projectKey, session, seen.checksFor(pr), checks);
        if (judged === "wait") {
          // Read again when GitHub has had time to show the rerun, and then at the usual interval.
          const rerun = this.chat.automationTask(projectKey, session)?.wait?.rerun;
          const shows = rerun ? Math.max(0, this.settleMs - (this.now() - Date.parse(rerun.at))) + 1 : this.recheckMs;
          this.recheckLater(projectKey, session, Math.min(this.recheckMs, shows));
          return;
        }
        if (judged === "stopped") return;
        // Waiting for the base branch: nothing is asked of anyone, and the base is read again in a while.
        if (judged === "base_wait") { this.recheckLater(projectKey, session, this.baseRecheckMs); return; }
        if (judged === "base_passed") { await this.bringBaseIn(projectKey, session, seen, pr); return; }
        sent = judged === "moved" ? "moved" : await this.sendFailedChecks(projectKey, session, seen.checksFor(pr), checks.failed, judged);
      }
      if (sent === "moved") this.recheckLater(projectKey, session);
      if (sent !== "no") return;
      // Anything else that failed is reported, here and in the pause.
      const cause = checksFailedCause(pr, head, verdict.failed) ?? (verdict.timedOut ? { kind: "checks_timeout" as const, pr, head }
        : verdict.noChecks ? { kind: "no_checks" as const, pr, head } : undefined);
      await stop(verdict.reason, cause);
      // Never leave an unpaused task with pending checks silently idle (for example if its stop key was
      // already claimed or saving the pause failed): keep watching so checks finishing later can still merge.
      const after = verdict.timedOut ? this.chat.automationTask(projectKey, session) : null;
      if (after && !after.paused && (!ship || after.ship)) {
        this.chat.setAutomationActivity(projectKey, session, { state: "waiting_checks", detail: "its checks are still running" });
        this.recheckLater(projectKey, session);
      }
      return;
    }
    this.noteUnreliable(projectKey, session, head, checks);
    // A merge is tried once for a commit. Refused, it is final for that commit.
    if (!this.chat.claimAutomationAction(projectKey, session, key)) {
      return this.giveBack(projectKey, session, `Meridian already tried to merge pull request #${pr} at ${short}, and it is still open.`, "Merge did not go through");
    }
    const because = verdict.none ? "GitHub reports no checks for it, which this project allows" : "its checks passed";
    this.chat.automationNotice(projectKey, session, ship
      ? `Merging pull request #${pr} at ${short}, as you asked: ${because}.`
      : `Automation: merging pull request #${pr} at ${short}. The review approved it and ${because} (${source}).`);
    this.chat.setAutomationActivity(projectKey, session, { state: "merging" });
    try {
      // The same call as the Merge PR button. It pushes, syncs with the base and merges under the
      // project's merge lock; the guard runs inside that lock, immediately before the merge.
      await this.chat.openPr(await project(), {
        merge: true,
        expectedHead: head,
        beforeMerge: async ({ headMoved }) => {
          // The sync brought the base in: what would merge now is a new commit, whose checks have not run.
          if (headMoved) throw new MergeHold("synced");
          if (ship) {
            // Still asked for, for this very commit, and not stopped, cancelled or left with a bad reply while the lock was waited for.
            const now = this.chat.automationTask(projectKey, session);
            if (!now?.ship || now.ship.head !== head || now.paused || now.refusedCommit || shipTurnIssue(now.ship, now.lastTurn)) {
              throw new MergeHold("changed");
            }
          } else {
            const fresh = await this.read(projectKey, session, true);
            if (typeof fresh === "string" || fresh.choice?.kind !== "merge" || fresh.choice.key !== key) throw new MergeHold("changed");
          }
          const again = judgeChecks(await this.chat.taskPullRequestChecks(projectKey, session), head, waited(), pr, this.settleMs, await allowsNone());
          if (!again.go) throw new MergeHold("changed");
        },
      });
    } catch (error) {
      // The task started working while the merge waited its turn, or in the moment before it was asked for:
      // a person sent it a message. Nothing was merged, and the end of that reply decides afresh.
      // That holds for a hold of either kind: a sync that moved the head is not "waiting for checks"
      // while the task is answering.
      if ((error instanceof MergeHold || refusedAsBusy(error)) &&
          this.stepAside(projectKey, session, `merge pull request #${pr}`, { key }, ship ? "Merge when checks pass" : "Automation")) return;
      if (error instanceof MergeHold) {
        // Held back for a change a second time on the same commit: the outside look and the look inside the
        // lock keep disagreeing, and going round again would not settle it.
        if (error.why === "changed" && !this.chat.claimAutomationAction(projectKey, session, `merge-held:${head}`)) {
          await stop(`Pull request #${pr} was not merged: the task kept changing while the merge waited its turn.`);
          return;
        }
        // Nothing was attempted for this commit: the next look decides afresh.
        this.chat.releaseAutomationAction(projectKey, session, key);
        // A merge that was cancelled while it waited its turn has said so already.
        if (ship && !this.chat.automationTask(projectKey, session)?.ship) return;
        const lead = ship ? "Merge when checks pass" : "Automation";
        this.chat.automationNotice(projectKey, session, error.why === "synced"
          ? `${lead}: brought the base into the task's branch before merging. Pull request #${pr} is merged once the checks of the new commit have passed.`
          : `${lead}: did not merge pull request #${pr}: something changed while the merge was waiting its turn.`);
        this.chat.setAutomationActivity(projectKey, session,
          error.why === "synced" ? { state: "waiting_checks", detail: "the checks of the new commit" } : { state: "looking" });
        this.recheckLater(projectKey, session, error.why === "synced" ? this.recheckMs : 0);
        return;
      }
      // A conflict with the base is not a refusal to merge: it goes through resolution and a conflict
      // check like any other, when those are on, and is the person's when they are not.
      if (this.chat.automationTask(projectKey, session)?.summary.pr?.conflicted) {
        // The resolution makes a new commit, and the merge asked for is tried again for that one.
        if (ship) this.chat.releaseAutomationAction(projectKey, session, key);
        this.chat.automationNotice(projectKey, session, ship
          ? `Merge when checks pass: pull request #${pr} now conflicts with its base and was not merged. It is merged once the conflicts are resolved and its checks have passed.`
          : `Automation: pull request #${pr} now conflicts with its base and was not merged.`);
        this.chat.setAutomationActivity(projectKey, session, { state: "looking" });
        this.notify(projectKey, session);
        return;
      }
      // The push waits for the person's OK: the task's own screen asks, and nothing failed.
      if (!ship && (error as { detail?: { needsOk?: unknown } } | null)?.detail?.needsOk === true) {
        this.chat.setAutomationActivity(projectKey, session, null);
        this.notify(projectKey, session);
        return;
      }
      // A merge GitHub refused is already said in full, with what to do next.
      const said = oneLine(error instanceof Error ? error.message : String(error));
      const refused = typeof (error as { detail?: { mergeRefusal?: unknown } } | null)?.detail?.mergeRefusal === "string";
      await stop(refused ? said : `Could not merge pull request #${pr}: ${said}`);
      return;
    }
    // The base moved: every other task of the project is looked at again, so one that now conflicts
    // goes through resolution and a conflict check before it can merge.
    this.notifyAll(projectKey);
  }

  /**
   * An action automation had chosen was not taken because the task is working: a message reached it between
   * the look at the task and the action. That is not a fault and not a state to act on. The claim is taken
   * back, so the action is not counted as tried, one line says nothing was done, and the end of the reply
   * brings the task back to be read from the start. False when the task is not working: then the refusal
   * is something else, and the caller treats it as one.
   */
  private stepAside(projectKey: string, session: string, what: string, claim: { key: string; resolve?: boolean }, lead = "Automation"): boolean {
    if (!this.chat.automationTask(projectKey, session)?.summary.running) return false;
    this.chat.releaseAutomationAction(projectKey, session, claim.key, claim.resolve ? { resolve: true } : {});
    this.chat.setAutomationActivity(projectKey, session, null);
    this.chat.automationNotice(projectKey, session,
      `${lead}: did not ${what}: the task started working on a message first. It is looked at again when that reply ends.`);
    return true;
  }

  /**
   * Judges failed checks before anyone is troubled with them, for an automatic merge and for a merge a
   * person asked for alike. A failure is the task's to fix only when nothing shows it to be something else,
   * and each thing that can show it is tried a bounded number of times:
   *
   * 1. The failed runs are run once more on GitHub (`rerunFailedChecks`). A check that failed for no reason
   *    of the code's passes the second time, the merge goes ahead, and no turn was spent. The rerun is on the
   *    row with the wait it restarts, so a restart neither asks again nor forgets it.
   * 2. A check that still fails is read on the base branch (`taskBaseChecks`). One that fails there too was
   *    failing before this task: it is not sent to the task. When that is all that failed, the task waits for
   *    the base (`waitOnBase`): nothing is asked of the task or of a person, and the base is read again.
   * 3. When the base's latest finished checks pass again, a merge carries on (`base_passed`, then
   *    `bringBaseIn`); where the merge is a person's, the task's screen says the base passes and that is all.
   * 4. A check that is not failing on the base now, and is known in this project to be unreliable or has
   *    been failing on the base lately, is run one more time before it is called the task's fault.
   *
   * - `wait`: the checks are running again, or about to show as running. The caller reads the task again.
   * - `base_wait`: every failure of the code is the base branch's. The caller reads the task again later.
   * - `base_passed`: the task was waiting for the base and the base passes. Only answered to a merge.
   * - `stopped`: said, and nothing more is done here.
   * - `moved`: GitHub answered differently a moment later.
   * - otherwise what is the task's own (`JudgedFailure`), for `sendFailedChecks`. A base that cannot be read
   *   blames nothing on the base, and clears nothing either: a task already waiting for the base keeps
   *   waiting. Checks that were cancelled or timed out are not failures of the code; they are never run
   *   again here, never looked up on the base and never sent.
   */
  private async judgeFailedChecks(
    projectKey: string, session: string, ctx: FailedChecksContext, checks: Extract<PullRequestChecks, { state: "failed" }> | PullRequestChecks,
  ): Promise<"wait" | "stopped" | "moved" | "base_wait" | "base_passed" | JudgedFailure> {
    const { head, pr } = ctx;
    if (checks.state !== "failed") return "moved";
    // Without the details of what failed, every failed check is taken for one that failed the code.
    const code = checks.details ? checks.details.filter((check) => check.codeFailure).map((check) => check.name) : [...checks.failed];
    if (!code.length) return { own: [] };
    const task = this.chat.automationTask(projectKey, session);
    if (!task || task.paused || task.summary.running || task.summary.merging || this.stopped) return "moved";
    const lead = ctx.ship ? "Merge when checks pass" : "Automation";
    const short = head.slice(0, 7);
    const running = () => this.chat.setAutomationActivity(projectKey, session, { state: "waiting_checks", detail: "its failed checks are running once more" });
    const openPr = task.summary.pr?.state === "open" ? task.summary.pr : undefined;
    /** What was found failing on the base for this very commit, if anything. */
    const record = openPr?.checksOnBase?.headSha === head ? openPr.checksOnBase : undefined;
    // The base passed again and the merge is a person's: that was said, and this commit is left to them.
    if (record?.basePassed && !ctx.merging) return "stopped";
    const watching = Boolean(record?.waiting || record?.basePassed);
    const rerun = task.wait?.head === head ? task.wait.rerun : undefined;
    if (!rerun) {
      const asked = await this.chat.rerunFailedChecks(projectKey, session, head, new Date(this.now()));
      if (asked.outcome === "moved") return "moved";
      if (asked.outcome === "rerun") {
        const { what, many } = checksInWords(asked.checks);
        this.chat.automationNotice(projectKey, session,
          `${lead}: ${what} failed on pull request #${pr} at ${short}. Running ${many ? "them" : "it"} once more on GitHub before anything else is done.`);
        running();
        return "wait";
      }
      // Nothing to run again, or GitHub refused: the failure is judged as it stands.
    } else if (rerun.runs > 0 && this.now() - Date.parse(rerun.at) < this.settleMs) {
      // Asked a moment ago: GitHub may still show the old result. It is given the time a new commit gets.
      running();
      return "wait";
    }
    const base = await this.chat.taskBaseChecks(projectKey, session);
    // An answer that cannot be read is neither a pass nor a failure: a task that waits for the base goes
    // on waiting, and one that does not is judged as it was before the base could be asked about.
    if (!base) return record && watching ? this.waitOnBase(projectKey, session, ctx, record.base, record.failed, null) : { own: code };
    const branch = plainCheckText(base.base, 30) || "the base branch";
    /**
     * Runs the failed checks one more time when some of `names` are suspect: known in this project to be
     * unreliable, or failing on the base lately. True when GitHub took the rerun. Never more than
     * `MAX_RERUNS_PER_COMMIT` for a commit, and not at all when nothing could be run again the first time.
     */
    const again = async (names: readonly string[]): Promise<boolean> => {
      const known = new Set(this.chat.knownUnreliableChecks(projectKey));
      const lately = new Set([...(base.recent ?? []), ...(record?.failed ?? [])]);
      const suspect = names.filter((name) => known.has(name) || lately.has(name));
      const made = this.chat.automationTask(projectKey, session)?.wait;
      const last = made?.head === head ? made.rerun : undefined;
      if (!suspect.length || !last?.runs || (last.times ?? 1) >= MAX_RERUNS_PER_COMMIT) return false;
      const asked = await this.chat.rerunFailedChecks(projectKey, session, head, new Date(this.now()), { again: true });
      if (asked.outcome !== "rerun") return false;
      const { what, many } = checksInWords(suspect);
      const why = suspect.every((name) => known.has(name))
        ? `${many ? "are" : "is"} known to be unreliable in this project`
        : `${many ? "have" : "has"} been failing on ${branch} too`;
      this.chat.automationNotice(projectKey, session,
        `${lead}: ${what} still ${many ? "fail" : "fails"} on pull request #${pr} at ${short} and ${why}, so ${many ? "they are" : "it is"} being run a second time before the task is asked to fix ${many ? "them" : "it"}.`);
      running();
      return true;
    };
    const onBase = code.filter((name) => base.failed.includes(name));
    if (onBase.length) {
      const own = code.filter((name) => !onBase.includes(name));
      // Every failure of the code is the base's: the task waits for the base, and nobody is asked anything.
      if (!own.length) return this.waitOnBase(projectKey, session, ctx, base.base, onBase, base);
      if (await again(own)) return "wait";
      this.chat.recordChecksOnBase(projectKey, session, head, base.base, onBase);
      return { own, onBase: { base: base.base, failed: onBase } };
    }
    if (record && watching) {
      // A newer commit of the base is still being checked: what the branch will say is not known yet.
      if (base.newerRunning) return this.waitOnBase(projectKey, session, ctx, record.base, record.failed, null);
      if (!task.acted.includes(baseSyncKey(head))) {
        if (ctx.merging) return "base_passed";
        // The merge is a person's: their one press brings the base in, and the screen now says so.
        this.chat.recordChecksOnBase(projectKey, session, head, record.base, record.failed, "passed");
        this.chat.setAutomationActivity(projectKey, session, null);
        if (this.chat.claimAutomationAction(projectKey, session, `base-passed:${head}`)) {
          this.chat.automationNotice(projectKey, session,
            `Automation: the checks of ${branch} pass again. Press Merge PR for pull request #${pr}: ${branch} is brought into the task's branch and the pull request merges once the checks of the new commit pass.`);
        }
        return "stopped";
      }
      // The base was brought in for this commit, or the branch already had it, and the check still fails
      // here while it passes there: the failure is this commit's, and is judged as one.
      this.chat.recordChecksOnBase(projectKey, session, head, record.base, []);
    }
    if (await again(code)) return "wait";
    return { own: code };
  }

  /**
   * A task whose failed checks all fail on its base branch too waits for the base. Nothing is asked of the
   * task, and nothing of a person: the wait is on the pull request's record (`checksOnBase.waiting`), where
   * the task's screen reads it, and the base is read again by the caller's re-read, by the sweep that
   * follows pull requests and whenever something merges into the base.
   *
   * Said once per commit, in one line. The base's own failed runs are asked to run once more, once per base
   * commit for the whole project (`rerunBaseChecks`): a base that failed for no reason of the code's cannot
   * otherwise recover, because nothing merges into it while it fails. A wait that has outlasted
   * `BASE_BROKEN_LIMIT_MS` is marked, which is what makes the project say so, once for all its tasks.
   * `seen` is the base as it was just read; null when it could not be, or its tip is still being checked.
   */
  private async waitOnBase(
    projectKey: string, session: string, ctx: FailedChecksContext, base: string, failed: readonly string[],
    seen: { headSha: string; newerRunning?: boolean | undefined } | null,
  ): Promise<"base_wait"> {
    const { head, pr } = ctx;
    const now = this.now();
    const before = this.chat.automationTask(projectKey, session)?.summary.pr;
    const record = before?.state === "open" && before.checksOnBase?.headSha === head ? before.checksOnBase : undefined;
    const overdue = Boolean(record?.waiting && now - Date.parse(record.waiting) >= BASE_BROKEN_LIMIT_MS);
    this.chat.recordChecksOnBase(projectKey, session, head, base, failed, "waiting", { now: new Date(now), overdue });
    const branch = plainCheckText(base, 30) || "the base branch";
    const lead = ctx.ship ? "Merge when checks pass" : "Automation";
    const { what, many } = checksInWords(failed);
    if (this.chat.claimAutomationAction(projectKey, session, `base-wait:${head}`)) {
      this.chat.automationNotice(projectKey, session,
        `${lead}: ${what} failed on pull request #${pr} and already ${many ? "fail" : "fails"} on ${branch}, so the task was not asked to fix ${many ? "them" : "it"}. ${baseWaitingNext(branch)}`);
    }
    // Once per base commit: this task asks only when its record does not name that commit already.
    if (seen && !seen.newerRunning && record?.rerunBase !== seen.headSha) {
      const asked = await this.chat.rerunBaseChecks(projectKey, session);
      if (asked.outcome === "rerun") {
        const ran = checksInWords(asked.checks);
        this.chat.automationNotice(projectKey, session,
          `${lead}: asked GitHub to run ${ran.what.charAt(0).toLowerCase()}${ran.what.slice(1)} once more on ${branch}, in case ${ran.many ? "they" : "it"} failed there for no reason of the code's.`);
      }
    }
    this.chat.setAutomationActivity(projectKey, session, { state: "waiting_base", detail: branch });
    return "base_wait";
  }

  /**
   * The base branch a task was waiting for passes again: the base is brought into the task's branch, by the
   * Merge PR button's own call, which pushes the branch and syncs it with the base under the project's
   * merge lock. Nothing is merged here: the guard holds the merge back whatever the sync did, because the
   * checks on record for this commit failed. The new commit's checks are waited for and the merge is made
   * by the ordinary path, with the review rules a new commit always has.
   *
   * Once per commit, and at most `MAX_AUTOMATIC_BASE_UPDATES` times for a pull request (counted on the row,
   * across restarts): a check that keeps failing with a base that keeps passing is a person's to look at.
   * When the branch already had the base's latest commit nothing moves, and the failure is judged again as
   * this commit's own.
   */
  private async bringBaseIn(
    projectKey: string, session: string,
    seen: { root: { key: string; folder: string }; head: string; ship?: boolean; checksFor: (pr: number) => FailedChecksContext }, pr: number,
  ): Promise<void> {
    const { head } = seen;
    const ship = Boolean(seen.ship);
    const lead = ship ? "Merge when checks pass" : "Automation";
    const key = baseSyncKey(head);
    const on = this.chat.automationTask(projectKey, session)?.summary.pr;
    const record = on?.state === "open" && on.checksOnBase?.headSha === head ? on.checksOnBase : undefined;
    const branch = plainCheckText(record?.base, 30) || "the base branch";
    if (!this.chat.claimAutomationAction(projectKey, session, key)) {
      return this.giveBack(projectKey, session, `Meridian already tried to bring ${branch} into pull request #${pr}, and its check still fails.`, "Check still fails after the update");
    }
    if (!this.chat.countBaseUpdate(projectKey, session)) {
      const { what, many } = checksInWords(record?.failed ?? []);
      this.chat.setAutomationActivity(projectKey, session, null);
      await this.stopOnce(projectKey, session, head,
        `${what} still ${many ? "fail" : "fails"} on pull request #${pr} after ${branch} was brought in ${times(MAX_AUTOMATIC_BASE_UPDATES)}, although ${branch} passes. Look at the check, then merge anyway or tell the task what to do.`,
        checksFailedCause(pr, head, record?.failed),
        "To merge anyway, press Merge PR and choose Merge anyway. It also carries on by itself once Meridian sees those checks pass on the pull request's latest commit.");
      return;
    }
    this.chat.automationNotice(projectKey, session,
      `${lead}: the checks of ${branch} pass again, so ${branch} is being brought into the task's branch. Pull request #${pr} is merged once the checks of the new commit have passed.`);
    this.chat.setAutomationActivity(projectKey, session, { state: "waiting_checks", detail: `${branch} is being brought in` });
    try {
      await this.chat.openPr({ key: projectKey, folder: await this.chat.sessionFolder(seen.root, session), session }, {
        merge: true,
        expectedHead: head,
        // Never a merge: this commit's checks failed. Only the sync before this guard is wanted.
        beforeMerge: async ({ headMoved }) => { throw new MergeHold(headMoved ? "synced" : "unmoved"); },
      });
    } catch (error) {
      if ((error instanceof MergeHold || refusedAsBusy(error)) && this.stepAside(projectKey, session, `bring ${branch} into pull request #${pr}`, { key }, lead)) return;
      if (error instanceof MergeHold && error.why === "synced") {
        this.chat.setAutomationActivity(projectKey, session, { state: "waiting_checks", detail: "the checks of the new commit" });
        this.recheckLater(projectKey, session);
        return;
      }
      if (error instanceof MergeHold) {
        this.chat.setAutomationActivity(projectKey, session, { state: "looking" });
        this.chat.automationNotice(projectKey, session,
          `${lead}: the task's branch already has the latest commit of ${branch}, so the failed check is looked at again as this commit's own.`);
        this.recheckLater(projectKey, session, 0);
        return;
      }
      // A conflict with the base goes through resolution like any other, when that is on.
      if (this.chat.automationTask(projectKey, session)?.summary.pr?.conflicted) {
        this.chat.automationNotice(projectKey, session, `${lead}: pull request #${pr} conflicts with ${branch}, so ${branch} could not be brought in.`);
        this.chat.setAutomationActivity(projectKey, session, { state: "looking" });
        this.notify(projectKey, session);
        return;
      }
      this.chat.setAutomationActivity(projectKey, session, null);
      // The push waits for the person's OK: the task's own screen asks, and nothing failed.
      if ((error as { detail?: { needsOk?: unknown } } | null)?.detail?.needsOk === true) return;
      const said = oneLine(error instanceof Error ? error.message : String(error));
      const reason = `Could not bring ${branch} into pull request #${pr}: ${said}`;
      if (ship) this.chat.cancelMergeWhenChecksPass(projectKey, session, `${reason} Press Merge PR when you have looked.`, "failed");
      else await this.stopOnce(projectKey, session, head, reason);
    }
  }

  /**
   * Presses Send failed checks to task for a pull request whose checks GitHub just reported failed on the
   * task's commit, when sending findings back is on (either value: a failed check blocks the merge).
   * The service call asks GitHub again and refuses anything short of a check that failed the code.
   *
   * - `sent`: the task has them, in a turn of its own. What follows is the ordinary path: its new commit is
   *   reviewed, its checks are read at the gate, and nothing merges on the strength of this.
   * - `stopped`: sending again would not help, and the pause says exactly why: this commit's failure was
   *   already sent and the task made no new commit or is waiting for the person, the pull request has had
   *   `MAX_AUTOMATIC_CHECK_SENDS` failing commits in a row, or nothing that failed is a failure of the code.
   * - `moved`: nothing was sent because what GitHub or the task says changed in between.
   * - `no`: not automation's to send (the setting is off, or the last turn was stopped, failed or ended
   *   waiting before anything was sent). The caller does what it did before.
   */
  private async sendFailedChecks(
    projectKey: string, session: string, ctx: FailedChecksContext, failed: readonly string[], judged: JudgedFailure,
  ): Promise<"sent" | "stopped" | "moved" | "no"> {
    const { head, pr, settings, lastTurn } = ctx;
    if (settings.autoSendFindings === "off") return "no";
    const task = this.chat.automationTask(projectKey, session);
    // Never while the task is busy, and never over a pause.
    if (!task || task.paused || task.summary.running || task.summary.merging || this.stopped) return "moved";
    const sent = countedChecksSent(task.summary.pr?.state === "open" ? task.summary.pr.checksSent : undefined, false);
    const said = checksFailedReason(pr, failed);
    // A stop for failed checks keeps its cause, so it is lifted once GitHub shows them passed.
    const stop = async (reason: string, next?: string) => { await this.stopOnce(projectKey, session, head, reason, checksFailedCause(pr, head, failed), next); return "stopped" as const; };
    if (sent.some((entry) => entry.headSha === head)) {
      if (lastTurn?.waiting) return stop(`${said} They were sent to the task, which is waiting for you: ${oneLine(lastTurn.waiting)}`);
      if (lastTurn && lastTurn.outcome !== "finished") return stop(`${said} They were sent to the task, and its reply ${lastTurn.outcome === "stopped" ? "was stopped" : "failed"} before it fixed them.`);
      return stop(`${said} They were sent to the task for this commit and it made no new commit.`);
    }
    // A turn that was stopped, failed or ended with a question is the person's, as it is for a review.
    if (lastTurn && (lastTurn.outcome !== "finished" || lastTurn.waiting)) return "no";
    if (sent.length >= MAX_AUTOMATIC_CHECK_SENDS) {
      // The task had its tries. What is left is one question for the person, in words that need no log.
      const { what, many } = checksInWords(judged.own.length ? judged.own : failed);
      return stop(
        `${what} still ${many ? "fail" : "fails"} on pull request #${pr} after the task tried to fix ${many ? "them" : "it"} ${times(MAX_AUTOMATIC_CHECK_SENDS)}. Let it try again, merge anyway, or leave it?`,
        "To let the task try again, press Send failed checks to task. To merge anyway, press Merge PR and choose Merge anyway. To leave it, do nothing. It also carries on by itself once Meridian sees those checks pass on the pull request's latest commit.",
      );
    }
    this.chat.setAutomationActivity(projectKey, session, { state: "sending_checks" });
    try {
      const folder = await this.chat.sessionFolder(ctx.root, session);
      // The same call as the Send failed checks to task button.
      const done = await this.chat.sendFailedChecks({ key: projectKey, folder, session }, {
        by: "automation", expectedHead: head, ...(judged.onBase ? { onBase: judged.onBase } : {}),
      });
      const names = done.failed.slice(0, 5).join(", ") + (done.failed.length > 5 ? ` and ${done.failed.length - 5} more` : "");
      // Said once it is in the task's conversation, never before.
      this.chat.automationNotice(projectKey, session,
        `${ctx.ship ? "Merge when checks pass" : "Automation"}: sent the failed checks of pull request #${pr} at ${head.slice(0, 7)} back to the task (${names}; ${ctx.source}; commit ${done.sends} of ${MAX_AUTOMATIC_CHECK_SENDS}).`);
      return "sent";
    } catch (error) {
      this.chat.setAutomationActivity(projectKey, session, { state: "looking" });
      const code = (error as { detail?: { checksSend?: unknown } } | null)?.detail?.checksSend;
      const message = error instanceof Error ? error.message : String(error);
      if (code === "not_fixable" || code === "on_base") return ctx.merging ? stop(message) : "no";
      if (code === "already_sent") return stop(`${said} They were sent to the task for this commit and it made no new commit.`);
      // GitHub or the task moved on between the two reads: nothing was sent and nothing is wrong.
      if (typeof code === "string") return "moved";
      await this.pause(projectKey, session, `Could not send the failed checks of pull request #${pr} to the task: ${oneLine(message)}`);
      return "stopped";
    }
  }

  /**
   * Presses Send to task for a commit that was refused when the task's reply ended, when sending findings back is
   * on (either value: work that is not committed cannot be reviewed at all). The rule is `commitRefusalNext`: at
   * most `MAX_AUTOMATIC_COMMIT_SENDS` times in a row without a commit going through, never twice for the same
   * work, and never for a commit that waits for the person's OK. What the task cannot settle, or has had its
   * tries at, is one question to the person.
   *
   * True when it was sent or a stop was made, or the task moved on meanwhile: nothing else is looked at then.
   */
  private async sendRefusedCommit(projectKey: string, session: string): Promise<boolean> {
    const first = this.chat.automationTask(projectKey, session);
    if (!first?.refusedCommit || first.refusedCommit.next === "person") return false;
    const resolved = await this.chat.automationFor(projectKey, session);
    if (resolved.values.autoSendFindings === "off") return false;
    // Read again after the wait: never while the task is busy, and never over a pause.
    const task = this.chat.automationTask(projectKey, session);
    const refused = task?.refusedCommit;
    if (!task || !refused || task.paused || task.summary.running || task.summary.merging || this.stopped) return false;
    const { failure, next, sent } = refused;
    if (next === "person") return false;
    if (next !== "send") {
      // Named by the refusal: resumed with nothing changed, the task is left alone, and a new refusal is a new stop.
      if (this.chat.claimAutomationAction(projectKey, session, `commit-stop:${failure.at}`)) {
        await this.pause(projectKey, session, commitStopQuestion(failure, next, sent), { refusedCommit: true, ask: COMMIT_STOP_NEXT });
      } else {
        // Asked already, and the row still shows the refused commit with its button.
        this.chat.setAutomationActivity(projectKey, session, null);
      }
      return true;
    }
    this.chat.setAutomationActivity(projectKey, session, { state: "sending_commit" });
    try {
      const folder = await this.chat.sessionFolder(task.root, session);
      // The same call as the Send to task button.
      const { sends } = await this.chat.sendCommitFailure({ key: projectKey, folder, session }, { by: "automation", at: failure.at });
      // Said once it is in the task's conversation, never before.
      this.chat.automationNotice(projectKey, session,
        `Automation: sent the refused commit back to the task, because ${commitSentBecause(failure)} (${settingSource(resolved, "autoSendFindings")}; attempt ${sends} of ${MAX_AUTOMATIC_COMMIT_SENDS}).`);
    } catch (error) {
      this.chat.setAutomationActivity(projectKey, session, null);
      // The task or its copy moved on between the two reads: nothing was sent and nothing is wrong.
      if (typeof (error as { detail?: { commitSend?: unknown } } | null)?.detail?.commitSend === "string") return true;
      await this.pause(projectKey, session, `Could not send the refused commit to the task: ${oneLine(error instanceof Error ? error.message : String(error))}`, { refusedCommit: true });
    }
    return true;
  }

  /** Runs one service call. A refusal is never worked around: it is said in the transcript and the task
   *  waits for a person. `claim` is the record made for the action, taken back when the call was refused
   *  only because the task had started working (`stepAside`). */
  private async act(
    projectKey: string, session: string, what: string, call: () => Promise<unknown>, claim: { key: string; resolve?: boolean },
  ): Promise<void> {
    try {
      await call();
    } catch (error) {
      if (refusedAsBusy(error) && this.stepAside(projectKey, session, what, claim)) return;
      // The step is being taken, by the person's own press: its end brings the task back here.
      if (refusedAsReviewing(error)) return this.chat.setAutomationActivity(projectKey, session, null);
      // A push that waits for the person's OK is a question the task's own screen already asks: nothing failed,
      // so automation is not paused over it and says nothing of its own.
      if ((error as { detail?: { needsOk?: unknown } } | null)?.detail?.needsOk === true) {
        this.chat.setAutomationActivity(projectKey, session, null);
        return;
      }
      await this.pause(projectKey, session, `Could not ${what}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
  }

  /** Pauses for a state a person has to look at, once for that state. Resumed with nothing changed, the
   *  task is left alone, not paused again with the same words: the row keeps the reason. */
  private async stopOnce(projectKey: string, session: string, head: string, reason: string, cause?: TaskAutomationPauseCause, next?: string): Promise<void> {
    if (!this.chat.claimAutomationAction(projectKey, session, stopKey(head, reason))) return this.giveBack(projectKey, session, reason);
    await this.pause(projectKey, session, reason, { cause, ask: next });
  }

  /** `cause`: saved with the pause when the stop is one GitHub can later show to be over (`recover`).
   *  `refusedCommit`: the stop is over a refused commit, and ends when nothing of it is left. */
  private async pause(
    projectKey: string, session: string, reason: string,
    { cause, ask, refusedCommit }: { cause?: TaskAutomationPauseCause | undefined; ask?: string | undefined; refusedCommit?: boolean } = {},
  ): Promise<void> {
    // A reason that is a question to the person is kept whole, up to what a pause keeps.
    const line = oneLine(reason, ask ? MAX_AUTOMATION_PAUSE_REASON : undefined);
    try {
      const answer = await this.chat.setTaskAutomationPaused(projectKey, session, { reason: line, by: "automation", ...(cause ? { cause } : {}), ...(refusedCommit ? { commitRefused: true } : {}) });
      // Said once: a task that was already paused keeps its first reason.
      if (answer.automationPaused?.reason === line) {
        // What is left for the person is said as it is: nothing, if GitHub comes to show the cause gone.
        const next = ask ? ask : answer.automationPaused.cause?.kind === "checks_failed"
          ? "It carries on by itself once Meridian sees those checks pass on the pull request's latest commit, or when you resume it."
          : answer.automationPaused.cause?.kind === "checks_timeout"
            ? "It carries on by itself once Meridian sees the checks pass on the pull request's latest commit, or when you resume it."
            : answer.automationPaused.cause?.kind === "no_checks"
              ? `Press Merge PR if you want it merged. It carries on by itself if checks appear, or if you turn on “${AUTOMATION_SETTING_NAMES.mergeWithoutChecks}” in this project's automation settings.`
            : answer.automationPaused.cause?.kind === "conflict"
              ? "It carries on by itself once Meridian sees GitHub report the pull request free of conflicts at its latest commit, or when you resume it."
              : "Resume it when you have looked.";
        this.chat.automationNotice(projectKey, session, `Automation paused for this task: ${line} ${next}`, "failed");
      }
    } catch (error) {
      this.log?.(`[automation] could not pause ${projectKey}/${session}: ${error instanceof Error ? error.message : String(error)}`);
      this.giveBack(projectKey, session, line);
    }
  }
}
