// @ts-check
/**
 * The one rule for "which button should be pressed next" on a task's Pull Request and Review
 * sections, imported by the cockpit (apps/ui) and the Bridge (apps/bridge) alike. Plain JavaScript
 * (ES module) with a hand-written `review-recommendation.d.ts` beside it, so the Bridge's tsc and
 * Vite both import this one file with no build step.
 *
 * Advice only: nothing here presses a button. `recommendNextAction` maps a task's state to at
 * most one action and a one-sentence reason. A reviewer may supply its own action and reason with
 * a finished review; that suggestion is used only while it cannot contradict the state (see
 * `reviewerRecommendationAllowed`), and the deterministic rule answers everywhere else.
 *
 * No model call, and no import but the names the automation settings go by.
 */
import { AUTOMATION_SETTING_NAMES } from "./automation-settings.js";

/** Rail buttons and manual decisions. */
export const REVIEW_NEXT_ACTIONS = Object.freeze([
  "decide",
  "check_work",
  "run_review",
  "re_review",
  "send_findings",
  "ship_merge",
  "resolve_conflicts",
  "inspect_checks",
  "send_failed_checks",
  "wait_for_checks",
]);

/** Longest reviewer-written reason that is kept. */
export const MAX_RECOMMENDATION_REASON_LENGTH = 200;

/** How many review rounds findings may be sent back before open ones go to the user to decide: the
 *  decision card appears after this round, for reviews a person asked for and automatic ones alike. */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

export const REVIEW_SEND_BACK_PREFIX = "Please address the findings from the automated PR review";

/** What the Resume button of an interrupted reply sends. */
export const RESUME_INTERRUPTED_PROMPT = "Continue from where you were interrupted.";

export function verdictLabel(verdict) {
  switch (verdict) {
    case "approve": return "Approved";
    case "changes_requested": return "Changes requested";
    case "comment": return "Comment";
    default: return "No verdict";
  }
}

export function reviewSendBackHeader(run) {
  return `${REVIEW_SEND_BACK_PREFIX} (${verdictLabel(run.verdict)}, commit ${run.commitSha.slice(0, 7)}):`;
}

/** The line added to findings sent back when the reviewer raised some of them in the round before
 *  too, so the task does not make the same fix again. */
export const REVIEW_REPEAT_NOTE =
  "Findings marked \"still open\" were raised in the round before too, and the last fix did not resolve them. Look for a different cause instead of repeating that fix.";
/** What a repeated finding's line ends with in that message. */
export const REVIEW_REPEAT_TAG = "(still open after the last fix)";

/** @param {string} round @param {string | undefined} issue */
function repeatedFindingReason(round, issue) {
  const point = issue ? "“" + issue + "”" : "the same problem";
  return `${round}: the reviewer still sees ${point} after the fix. Send it back so the task looks for a different cause.`;
}

/** A single whole header line. The composer can contain user notes on either side. */
export function sentReviewHeader(text) {
  const headers = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith(REVIEW_SEND_BACK_PREFIX));
  return headers.length === 1 ? headers[0] : undefined;
}

/** A commit id, or anything that looks like one: 7 to 40 hex characters with a digit and a letter. */
const SHA_LIKE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;
/** A file path or file name with an extension. */
const PATH_LIKE = /(?:[\w.-]+[\\/])+[\w.-]+|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|rs|py|css|md|ya?ml|toml|html|sh|go|java|cs)\b/i;

/** @param {unknown} value */
export function isReviewNextAction(value) {
  return typeof value === "string" && REVIEW_NEXT_ACTIONS.includes(value);
}

/**
 * A reviewer-written reason, made safe for a one-line label: one line, plain words, no commit ids,
 * file paths or code. Returns `null` when it cannot be shown as written.
 * @param {unknown} value
 * @returns {string | null}
 */
export function sanitizeRecommendationReason(value) {
  if (typeof value !== "string") return null;
  let text = value.replace(/\s+/g, " ").trim();
  text = text.replace(/^recommended\s*:\s*/i, "").trim();
  if (!text || text.length > MAX_RECOMMENDATION_REASON_LENGTH) return null;
  if (text.includes("`") || SHA_LIKE.test(text) || PATH_LIKE.test(text)) return null;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * Validates the `recommendation` object of a reviewer's structured result. An unknown action
 * drops the whole suggestion; an unusable reason drops only the reason, and the rule supplies one.
 * @param {unknown} raw
 * @returns {{ action: string, reason?: string } | null}
 */
export function normalizeReviewerRecommendation(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const action = typeof obj.action === "string" ? obj.action.trim().toLowerCase() : "";
  if (!isReviewNextAction(action)) return null;
  const reason = sanitizeRecommendationReason(obj.reason);
  return reason ? { action, reason } : { action };
}

/**
 * May a reviewer's suggested action stand, given what its own review found? Only the two actions
 * a finished review can lead to are ever accepted, and Ship & Merge never with a blocker open or
 * against a "changes requested" verdict.
 * @param {unknown} action
 * @param {{ verdict?: string | null, blockerCount?: number, warningCount?: number }} review
 */
export function reviewerRecommendationAllowed(action, review) {
  const blockers = Math.max(0, review.blockerCount ?? 0);
  const warnings = Math.max(0, review.warningCount ?? 0);
  if (action === "ship_merge") {
    return blockers === 0 && review.verdict === "approve";
  }
  if (action === "send_findings") {
    return blockers > 0 || review.verdict === "changes_requested" || (review.verdict !== "approve" && warnings > 0);
  }
  return false;
}

/** @param {number} n @param {string} one @param {string} many */
function count(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Longest cause of a stopped hand-off that is shown. */
export const MAX_SEND_BACK_CAUSE_LENGTH = 200;

/**
 * Why the task stopped before it worked on the findings, as one sentence. The cause is what was recorded
 * when the turn ended; it is cut to one line and never decides anything.
 * @param {{ how?: "failed" | "stopped", cause?: string } | null | undefined} standing
 */
export function sendBackStoppedReason(standing) {
  if (standing?.how === "stopped") return "The task was stopped before it worked on the findings.";
  const cause = (standing?.cause ?? "").replace(/\s+/g, " ").trim().replace(/[.!?\s]+$/, "");
  if (!cause) return "The task stopped before it worked on the findings.";
  const shown = cause.length > MAX_SEND_BACK_CAUSE_LENGTH ? cause.slice(0, MAX_SEND_BACK_CAUSE_LENGTH - 1).trimEnd() + "…" : cause;
  return `The task stopped before it worked on the findings: ${shown}${shown.endsWith("…") ? "" : "."}`;
}

/** What is said when findings were sent, the task is at rest, and nothing shows that it answered them. */
export const SEND_BACK_IDLE_REASON =
  "The task is no longer working on the findings and made no new commit. Check its reply against the open findings.";

/** What a stop for failed checks begins with: `isChecksFailedReason` reads back what `checksFailedReason` wrote. */
const CHECKS_FAILED_PREFIX = "Checks failed on pull request #";
/** How many failed checks are named before the rest are counted. */
export const MAX_CHECK_NAMES = 5;

/**
 * "Checks failed on pull request #7: build, lint." One sentence for the recommendation and for the reason
 * automation stops with, so the two never word the same fact differently.
 * @param {number} pr @param {readonly string[]} failed
 */
export function checksFailedReason(pr, failed) {
  const names = failed.map((name) => String(name).replace(/\s+/g, " ").trim()).filter(Boolean);
  const shown = names.slice(0, MAX_CHECK_NAMES).join(", ");
  const more = names.length > MAX_CHECK_NAMES ? ` and ${names.length - MAX_CHECK_NAMES} more` : "";
  return shown ? `${CHECKS_FAILED_PREFIX}${pr}: ${shown}${more}.` : `${CHECKS_FAILED_PREFIX}${pr}.`;
}

/** "Checks are still running on commit 1a2b3c4." One sentence wherever unfinished checks are named.
 *  @param {string} headSha */
export function checksRunningReason(headSha) {
  return `Checks are still running on commit ${String(headSha).trim().slice(0, 7)}.`;
}

/** What a task whose merge was asked for is waiting on, when the checks have not reported yet. */
export const MERGE_WAITING_REASON = "Waiting for the checks of this pull request.";
/** What happens next for such a task: said after what the checks are doing. */
export const MERGE_WAITING_NEXT = "Meridian merges it when they pass; nothing is needed from you.";

/** Whether a stop's reason is the one written for failed checks. @param {unknown} reason */
export function isChecksFailedReason(reason) {
  return typeof reason === "string" && reason.startsWith(CHECKS_FAILED_PREFIX);
}

/**
 * What is said of a task that waits for its base branch: why the failure is not the task's, that nothing is
 * needed, and the one thing a person may still choose. One wording for the rule, the conversation and the row.
 * @param {string} base
 */
export function baseWaitingReason(base) {
  const name = String(base || "the base branch").replace(/\s+/g, " ").trim() || "the base branch";
  return `The same failure is on ${name}, so it is not this change. ${baseWaitingNext(name)}`;
}

/** What happens next for a task that waits for its base branch, and the one choice a person still has.
 *  @param {string} base */
export function baseWaitingNext(base) {
  const name = String(base || "the base branch").replace(/\s+/g, " ").trim() || "the base branch";
  return `Nothing is needed from you: Meridian watches ${name} and carries on when its checks pass. To merge now, press Merge PR and choose Merge anyway.`;
}

/**
 * How a task's wait for its base branch stands for `headSha`, or `null` when it is not waiting on one.
 * `waiting`: Meridian is watching the base. `passed`: the base was seen to pass again and the merge is a
 * person's to press.
 * @param {{ state?: string, checksOnBase?: { headSha?: unknown, waiting?: unknown, basePassed?: unknown } | null } | null | undefined} pr
 * @param {string | null | undefined} headSha
 * @returns {"waiting" | "passed" | null}
 */
export function baseWaitFor(pr, headSha) {
  const found = pr?.state === "open" ? pr.checksOnBase : null;
  if (!found || !headSha || found.headSha !== headSha) return null;
  if (found.basePassed === true) return "passed";
  return typeof found.waiting === "string" && found.waiting ? "waiting" : null;
}

/**
 * "web failed once and passed when run again, so the test is unreliable, not this change." The one line said
 * when a check failed and then passed on the same commit.
 * @param {readonly string[]} names
 */
export function unreliableChecksLine(names) {
  const plain = names.map((name) => String(name).replace(/\s+/g, " ").trim()).filter(Boolean);
  if (plain.length <= 1) return `${plain[0] ?? "A check"} failed once and passed when run again, so the test is unreliable, not this change.`;
  const shown = plain.slice(0, MAX_CHECK_NAMES);
  const list = plain.length > MAX_CHECK_NAMES
    ? `${shown.join(", ")} and ${plain.length - MAX_CHECK_NAMES} more`
    : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return `${list} failed once and passed when run again, so those tests are unreliable, not this change.`;
}

/**
 * The names of the checks known to have failed on what would merge, or `null`. Known means GitHub was
 * read, every check had finished, and the commit they ran on is the one the task is on (when the caller
 * knows that commit). Anything else (running, none, unreadable, another commit) is not a known failure.
 * @param {{ state?: string, checks?: { state?: unknown, headSha?: unknown, failed?: unknown } | null } | null | undefined} pr
 * @param {string | null | undefined} headSha
 * @returns {string[] | null}
 */
export function knownFailedChecks(pr, headSha) {
  const checks = pr?.state === "open" ? pr.checks : null;
  if (!checks || checks.state !== "failed" || !Array.isArray(checks.failed)) return null;
  if (headSha && typeof checks.headSha === "string" && checks.headSha && checks.headSha !== headSha) return null;
  return checks.failed.filter((name) => typeof name === "string");
}

/**
 * The failed checks a task can be asked to fix, or `null`. Stricter than `knownFailedChecks`, because this
 * is what a message to the task rests on: the commit the task is on must be known and must be the one the
 * checks ran on, and at least one check must have run to its end and failed. A check that was cancelled,
 * timed out, went stale or could not start is not in `fixable`, and one that is missing, still running or
 * unreadable never makes the state `failed` at all.
 * @param {{ state?: string, checks?: { state?: unknown, headSha?: unknown, failed?: unknown, fixable?: unknown } | null } | null | undefined} pr
 * @param {string | null | undefined} headSha
 * @returns {string[] | null}
 */
export function fixableFailedChecks(pr, headSha) {
  const failed = knownFailedChecks(pr, headSha);
  const checks = pr?.checks;
  if (!failed || !checks || !headSha || checks.headSha !== headSha || !Array.isArray(checks.fixable)) return null;
  // A check that fails on the base branch as well is not the task's to fix, so it is not one of these.
  const onBase = failedChecksOnBase(pr, headSha)?.failed ?? [];
  const fixable = checks.fixable.filter((name) => typeof name === "string" && failed.includes(name) && !onBase.includes(name));
  return fixable.length ? fixable : null;
}

/**
 * The failed checks of `headSha` that Meridian found failing on the base branch too, with that branch, or
 * `null`. They were failing before this task's work, so they are not sent to it.
 * @param {{ state?: string, checksOnBase?: { headSha?: unknown, base?: unknown, failed?: unknown } | null } | null | undefined} pr
 * @param {string | null | undefined} headSha
 * @returns {{ base: string, failed: string[] } | null}
 */
export function failedChecksOnBase(pr, headSha) {
  const found = pr?.state === "open" ? pr.checksOnBase : null;
  if (!found || !headSha || found.headSha !== headSha || typeof found.base !== "string" || !Array.isArray(found.failed)) return null;
  const failed = found.failed.filter((name) => typeof name === "string");
  return failed.length ? { base: found.base, failed } : null;
}

/**
 * Whether the failed checks of `headSha` were already handed to the task: said once per commit.
 * @param {{ checksSent?: readonly { headSha?: unknown, delivered?: unknown }[] | null } | null | undefined} pr
 * @param {string | null | undefined} headSha
 */
export function failedChecksSentFor(pr, headSha) {
  return Boolean(headSha && Array.isArray(pr?.checksSent) && pr.checksSent.some((sent) => sent?.headSha === headSha && sent.delivered === true));
}

/** The button that hands a pull request's failed checks to its task. */
export const SEND_FAILED_CHECKS_LABEL = "Send failed checks to task";

/** How many commits in a row automation sends failed checks back for, on one pull request. One more
 *  failing commit after these is a person's to look at. A person's own press is never counted out. */
export const MAX_AUTOMATIC_CHECK_SENDS = 2;
/** How many times in a row a refused commit is sent to its task without a commit going through, before
 *  automation asks the person. A press by the person counts too. */
export const MAX_AUTOMATIC_COMMIT_SENDS = 2;

/** @param {string} action @param {string} reason @param {"reviewer" | "rule"} [source] @param {boolean} [blocked] */
function rec(action, reason, source = "rule", blocked = false) {
  return blocked ? { action, reason, source, blocked: true } : { action, reason, source };
}

/**
 * The recommendation for a task's state, or `null` when there is nothing to decide.
 * @param {import("./review-recommendation.js").RecommendationState} state
 * @returns {import("./review-recommendation.js").ReviewRecommendation | null}
 */
export function recommendNextAction(state) {
  const found = nextAction(state);
  // The work is ready and there is nowhere to open its pull request: said here, before it is pressed.
  if (found?.action === "ship_merge" && state.noRemote && state.pr?.state !== "open") {
    return rec("ship_merge", "This work is ready to ship, but the project is not on GitHub yet, so there is nowhere to open a pull request.", "rule", true);
  }
  // The person already asked for the merge and Meridian is waiting for the checks to make it: that is the
  // state of the task, whatever the rule would otherwise advise next (a review, findings to send). What
  // stands in the way of that merge keeps its own answer: a conflict, or work that cannot be judged.
  const waits = Boolean(found && state.pr?.state === "open" && state.pr.mergeWaiting &&
    found.action !== "resolve_conflicts" && found.action !== "check_work");
  // A merge is never the advice while the pull request's checks are known to have failed. The step is to
  // look at them where they ran; the merge button stays where it is, for a person who decides otherwise.
  const failed = (found?.action === "ship_merge" || waits) && state.pr?.state === "open" ? state.pr.failedChecks : undefined;
  if (failed) {
    const said = checksFailedReason(state.pr?.number ?? 0, failed).replace(" #0", "");
    // Checks that ran to their end and failed this very commit are the task's to fix: they are handed to
    // it, once per commit. Looking at them stays one press away, and is the step when they were already
    // handed over and nothing came of it, or when what failed is not a verdict on the code.
    if (state.pr?.fixableChecks?.length) {
      if (!state.pr.checksSentHere) {
        return rec(
          "send_failed_checks",
          state.pr.mergeWaiting
            ? `${said} Send them to the task: it fixes the cause, the checks run again on the new commit, and Meridian merges it once they pass.`
            : `${said} Send them to the task: it fixes the cause, the checks run again on the new commit, and the fix is reviewed before it merges.`,
        );
      }
      return rec("inspect_checks", `${said} They were sent to the task for this commit and it made no new commit. Open the pull request to see why, then tell the task what to do, or run them again on GitHub.`);
    }
    // Failing on the base branch too, and nothing else that the task could fix: it was not this task's work.
    if (state.pr?.checksOnBase) {
      const base = state.pr.checksOnBase;
      // Meridian is watching the base branch for this task: nothing to press, and not a person's to look at.
      if (state.pr.baseWait === "waiting") {
        return { ...rec("wait_for_checks", `${said} ${baseWaitingReason(base)}`), waits: "base" };
      }
      // The base passes again and the merge is the person's: one press brings the base in and merges.
      if (state.pr.baseWait === "passed") {
        return rec("inspect_checks", `${said} That was while ${base} was failing, and ${base} passes again. Press Merge PR: Meridian brings ${base} in and merges once the checks of the new commit pass.`);
      }
      return rec("inspect_checks", `${said} The same failure is on ${base}, so it is not this task's to fix and was not sent to it. Merge anyway, or merge once ${base} is fixed and the checks pass here.`);
    }
    return rec("inspect_checks", `${said} Open the pull request to see why. Merge once they pass: ask the task for a fix, or run them again on GitHub.`);
  }
  // Nor while they are still running: what would merge has not been checked yet. Nothing is pressed for
  // this one; the merge button stays, unhighlighted, and asks before it merges over them.
  const running = (waits || (found?.action === "ship_merge" && !found.blocked)) && state.pr?.state === "open" ? state.pr.runningChecks : undefined;
  if (waits) return rec("wait_for_checks", `${running ?? MERGE_WAITING_REASON} ${MERGE_WAITING_NEXT}`);
  if (running) return rec("wait_for_checks", `${running} Merge when they have passed.`);
  return found;
}

/**
 * The rule itself, before what the pull request's checks say of a merge.
 * @param {import("./review-recommendation.js").RecommendationState} state
 * @returns {import("./review-recommendation.js").ReviewRecommendation | null}
 */
function nextAction(state) {
  const base = (state.baseBranch && state.baseBranch.trim()) || "main";
  const review = state.review ?? null;
  const prOpen = state.pr?.state === "open";
  const prConflicted = Boolean(prOpen && state.pr?.conflicted);
  const localConflicted = Boolean(state.hasLocalConflicts);
  const conflicted = prConflicted || localConflicted;
  const reviewerAvailable = state.reviewerAvailable !== false;
  const behind = state.behindCount;

  // Nothing to decide: the work is finished, or something is in flight and its buttons are off.
  if (state.merged || state.pr?.state === "merged") return null;
  if (review?.status === "running") return null;
  if (state.taskRunning || state.merging || state.resolvingConflicts) return null;
  if (state.commits <= 0 && !prOpen && !state.hasUncommitted && !localConflicted) return null;
  // The copy is on another branch or on none: a review or a pull request turn would act on the wrong place.
  if (state.offBranch) {
    return rec("check_work", "The task's copy is not on its branch. Return it before reviewing or shipping.");
  }
  if (state.workUnknown) {
    return rec("check_work", "Verify the current commit and review before acting. Refresh task details.");
  }
  if (state.hasUncommitted && !conflicted) {
    return rec("check_work", "Ask the task to commit or discard its edits. Review only checks committed work.");
  }
  if (state.commits <= 0 && !conflicted) {
    // An open pull request with no commit of the task's own: nothing to review or merge, and a row that
    // said only "not reviewed" left the person guessing.
    return prOpen
      ? rec("check_work", "The pull request is open but the task's branch has no commits of its own. Check the pull request before going on.")
      : null;
  }

  /** @param {"run_review" | "re_review"} action @param {string} reason */
  const reviewRec = (action, reason) => {
    if (!reviewerAvailable) {
      return rec(
        action,
        action === "run_review"
          ? "Make a reviewer model available in Settings before reviewing these changes."
          : "Make a reviewer model available in Settings before re-reviewing these changes.",
        "rule",
        true,
      );
    }
    return rec(action, reason);
  };

  const blockers = Math.max(0, review?.blockerCount ?? 0);
  const handled = review?.sentBack && review.verdict === "approve" && blockers === 0 && !review.stale;
  const warnings = handled ? 0 : Math.max(0, review?.warningCount ?? 0);
  const completed = review?.status === "completed";
  const fresh = Boolean(completed && !review?.stale);
  const sentBack = Boolean(review?.sentBack && !handled);
  const hasFindingsToSend = blockers > 0 || review?.verdict === "changes_requested" || (review?.verdict !== "approve" && warnings > 0);

  // A finished, current review with findings nobody has sent yet: send them before anything else,
  // because resolving a conflict changes the code and the findings could no longer be sent.
  if (fresh && !sentBack && hasFindingsToSend) {
    const roundNum = review?.round ?? 0;
    const maxRounds = typeof state.maxRounds === "number" && state.maxRounds > 0 ? state.maxRounds : DEFAULT_MAX_REVIEW_ROUNDS;
    // A re-review of the same commit is not a round: it neither reaches the cap nor counts as a repeat.
    // Nor is a conflict check: it looked at how a merge was resolved, on work that was already approved,
    // so a blocker it finds is sent back like a first finding however many rounds came before it.
    const capReached = !review?.sameCommitRereview && !review?.conflictCheck && roundNum >= maxRounds;
    const repeated = review?.decision === "repeat" || Boolean(review?.repeatedFindings);
    // A finding the reviewer repeats is sent back once more before anyone has to decide: the first fix
    // may have missed the cause. It becomes a decision at the cap, like any finding still open there.
    // A dispute is a decision at once (another round does not settle a disagreement), and "verify" and
    // "changed" keep the triggers of whoever supplied them. A caller that did not say which round this
    // is gets the decision it asked for.
    const repeatedEarly = repeated && roundNum > 0 && !capReached;
    const supplied = review?.decision ?? (repeated ? "repeat" : null);
    const decision = (supplied === "repeat" && repeatedEarly ? null : supplied) ?? (capReached ? "cap" : null);
    const round = review?.conflictCheck ? "The conflict check" : review?.round ? "Round " + review.round : "This review";
    const issue = review?.issue;
    if (decision) {
      const point = issue ? "“" + issue + "”" : "the requested change";
      if (decision === "cap") {
        return rec("decide", `Still unresolved after ${roundNum || maxRounds} rounds (${point}). Choose the next step below.`);
      }
      if (decision === "verify") {
        return rec("decide", round + " still requests changes. Verify the exact trigger before asking for another fix.");
      }
      if (decision === "changed") {
        return rec("decide", round + " raised a different issue. Verify " + point + " is in scope before asking for a fix.");
      }
      if (decision === "dispute") {
        return rec("decide", round + " still flags " + point + ". Check the disputed behavior and tell the task which outcome is required.");
      }
      return rec("decide", round + " still flags " + point + ". Verify the trigger and tell the task whether to fix it or accept the behavior.");
    }
    if (state.sendAvailable === false) {
      return rec("check_work", "Check the open findings in Review. Sending them to the task is unavailable.");
    }
    // Ahead of the reviewer's own wording: what matters now is that the last fix did not work.
    if (repeatedEarly) return rec("send_findings", repeatedFindingReason(round, issue));
    const suggested = review?.recommendation ?? null;
    // On later rounds the current finding is more specific than generic resend wording.
    const preferFinding = issue && (review?.round ?? 0) > 1;
    if (!preferFinding && !conflicted && !behind && suggested && suggested.action === "send_findings" && reviewerRecommendationAllowed("send_findings", {
      verdict: review?.verdict ?? null, blockerCount: blockers, warningCount: warnings,
    }) && suggested.reason) {
      return rec("send_findings", suggested.reason, "reviewer");
    }
    // The reviewer judged its warnings safe to merge with: allowed only on an approved review with
    // no blocker and never over a conflict. Check current distance from base before saved wording.
    if (suggested && suggested.action === "ship_merge" && !conflicted && reviewerRecommendationAllowed("ship_merge", {
      verdict: review?.verdict ?? null, blockerCount: blockers, warningCount: warnings,
    })) {
      if (typeof behind === "number" && behind > 0) {
        return rec(
          "ship_merge",
          `The reviewer judged the remaining warnings safe to merge with. Merging brings in newer work from ${base} first.`,
        );
      }
      return rec(
        "ship_merge",
        suggested.reason ?? "The reviewer judged the remaining warnings safe to merge with.",
        suggested.reason ? "reviewer" : "rule",
      );
    }
    if (issue) return rec("send_findings", round + " flags “" + issue + "” for correction.");
    if (blockers > 0) {
      return rec(
        "send_findings",
        `${count(blockers, "blocker needs", "blockers need")} fixing before this can merge.`,
      );
    }
    if (warnings > 0) {
      return rec(
        "send_findings",
        `${count(warnings, "warning is", "warnings are")} worth fixing before this merges.`,
      );
    }
    return rec("send_findings", "The reviewer asked for changes before this merges.");
  }

  // A conflict blocks every merge and changes the code once resolved, so it comes before a review.
  if (conflicted) {
    if (prConflicted) {
      return rec(
        "resolve_conflicts",
        `This task's changes clash with ${base}, and it cannot merge until that is sorted out.`,
      );
    }
    return rec(
      "resolve_conflicts",
      "This task's copy has unresolved merge conflicts; ask the task in chat to finish resolving them before merging.",
      "rule",
      true,
    );
  }

  if (!review) {
    if (state.lane === "fast") {
      // Screenshots of the current commit are what a person checks on this lane in place of review prose.
      if (state.visualProof) {
        if (typeof behind === "number" && behind > 0) {
          return rec("ship_merge", `Fast lane: check the screenshots in Review, then ship. Merging brings in newer work from ${base} first.`);
        }
        return rec("ship_merge", "Fast lane: check the screenshots in Review, then ship (review optional).");
      }
      if (typeof behind === "number" && behind > 0) {
        return rec("ship_merge", `Fast lane: ready to ship. Merging brings in newer work from ${base} first.`);
      }
      if (behind === 0) {
        return rec("ship_merge", `Fast lane: ready to ship and the branch is up to date with ${base}.`);
      }
      return rec("ship_merge", "Fast lane: ready to ship (review optional).");
    }
    return reviewRec("run_review", "This task has changes that have never been reviewed.");
  }

  if (review.status === "failed" || review.status === "canceled") {
    return reviewRec(
      "re_review",
      review.status === "failed"
        ? "The last review did not finish, so these changes are still unchecked."
        : "The last review was stopped before it finished, so these changes are still unchecked.",
    );
  }

  if (sentBack) {
    if (review.stale && !review.comparedElsewhere) {
      return reviewRec("re_review", "The task changed its work after the findings were sent back, and the new version has not been checked.");
    }
    if (state.repliedAfterSendBack) {
      return reviewRec("re_review", "The task answered the findings without a new commit. Check its reply against the open findings.");
    }
    // How the hand-off stands is a recorded fact the Bridge reads from the sent message and the way its
    // turn ended (`TaskSendBackStanding`). Nothing here is guessed from prose or from how long it has been.
    const standing = review.sendBack?.state;
    if (!review.comparedElsewhere) {
      // The turn that carried the findings failed or was stopped, and nothing came of it: the findings
      // are still open and the task is at rest, so they are sent again. It is the same round.
      if (standing === "stopped") {
        const reason = sendBackStoppedReason(review.sendBack);
        if (state.sendAvailable === false) {
          return rec("check_work", `${reason} Sending them again is unavailable here.`);
        }
        return { ...rec("send_findings", reason), resend: true };
      }
      // At rest with no new commit and no reply that can be tied to the findings.
      if (standing === "idle") return reviewRec("re_review", SEND_BACK_IDLE_REASON);
      // Sent, and the task is working on it (or an older Bridge did not say): the next move is the task's.
      return null;
    }
    // Compared with the wrong base: said below, once the task is at rest.
    if (standing !== "stopped" && standing !== "idle") return null;
  }

  // A finished review of an older state of the copy: kept to be read, never acted on.
  if (review.changedDuring) {
    return reviewRec(
      "re_review",
      review.changedDuring === "task"
        ? "The task changed while the last review ran, so its latest work has not been checked."
        : "The files changed while the last review ran, so it may not match what the copy holds now.",
    );
  }

  if (review.comparedElsewhere) {
    return reviewRec("re_review", "The last review was compared with something other than what this task merges into, so it does not cover the task.");
  }

  if (review.stale) {
    return reviewRec(
      "re_review",
      review.verdict === "approve" && blockers + warnings === 0
        ? "The code changed since the last approved review."
        : "The code changed since the last review.",
    );
  }

  // An inconclusive or incomplete verdict (such as `comment` or a malformed verdict block) never
  // authorizes merging: re-review so the changes actually get checked.
  if (!completed || review.verdict !== "approve") {
    return reviewRec("re_review", "The last review could not be completed, so these changes still need a full check.");
  }

  // Finished, current, approved, nothing blocking to send: ready to merge. Check current distance
  // from base before reusing saved reviewer wording so an older "up to date" claim cannot contradict main.
  const outcome = warnings > 0
    ? "The review approved with advisory warnings"
    : (review.nitCount ?? 0) > 0
      ? "The review approved with only minor notes"
      : "The review approved";
  if (typeof behind === "number" && behind > 0) {
    return rec("ship_merge", `${outcome}. Merging brings in newer work from ${base} first.`);
  }
  const suggested = handled ? null : review.recommendation ?? null;
  if (suggested && suggested.action === "ship_merge" && suggested.reason && reviewerRecommendationAllowed("ship_merge", {
    verdict: review.verdict ?? null, blockerCount: blockers, warningCount: warnings,
  })) {
    return rec("ship_merge", suggested.reason, "reviewer");
  }
  if (behind === 0) {
    return rec("ship_merge", `${outcome} and the branch is up to date with ${base}.`);
  }
  return rec("ship_merge", `${outcome}.`);
}

/**
 * Whether a review is out of date although the task is still on the commit it covered: it was compared
 * with something other than what the task merges into (the pull request was pointed at another branch, or
 * the local copy of the base was wrong).
 * A review whose copy changed while it ran is out of date for that reason, not this one.
 * @param {{ stale?: boolean, headSha?: string | null, commitSha?: string, changedDuring?: string }} summary
 */
export function reviewComparedElsewhere(summary) {
  return Boolean(summary.stale && !summary.changedDuring && summary.headSha && summary.headSha === summary.commitSha);
}

/**
 * Blockers and warnings of a review summary. A summary from an older Bridge has one count only: it is
 * read as the review's verdict says.
 * @param {{ verdict?: string | null, findingCount: number, blockerCount?: number, warningCount?: number }} summary
 */
export function reviewFindingCounts(summary) {
  const hasBreakdown = summary.blockerCount !== undefined || summary.warningCount !== undefined;
  return {
    blockerCount: hasBreakdown
      ? (summary.blockerCount ?? 0)
      : (summary.verdict === "changes_requested" ? summary.findingCount : 0),
    warningCount: hasBreakdown
      ? (summary.warningCount ?? 0)
      : (summary.verdict === "changes_requested" ? 0 : summary.findingCount),
  };
}

/**
 * The rule's input, built from what is known about a task: its row, its status read, its latest review
 * summary and what the rounds say together (`evidence`). The cockpit and the Bridge both build the state
 * here, so a button the cockpit recommends is the button automation presses.
 * @param {import("./review-recommendation.js").TaskRecommendationInput} input
 * @returns {import("./review-recommendation.js").RecommendationState}
 */
export function recommendationStateForTask(input) {
  const review = input.review ?? null;
  const counts = review ? reviewFindingCounts(review) : { blockerCount: 0, warningCount: 0 };
  return {
    commits: input.commits,
    ...(input.lane ? { lane: input.lane } : {}),
    ...(input.visualProof ? { visualProof: true } : {}),
    ...(typeof input.maxRounds === "number" ? { maxRounds: input.maxRounds } : {}),
    workUnknown: Boolean(input.workUnknown || input.evidence?.needsVerification),
    offBranch: Boolean(input.offBranch),
    ...(input.noRemote ? { noRemote: true } : {}),
    sendAvailable: input.sendAvailable !== false,
    merged: Boolean(input.merged),
    taskRunning: Boolean(input.taskRunning),
    merging: Boolean(input.merging),
    resolvingConflicts: Boolean(input.resolvingConflicts),
    pr: input.pr
      ? (() => {
        const failedChecks = knownFailedChecks(input.pr, input.headSha);
        const fixableChecks = failedChecks ? fixableFailedChecks(input.pr, input.headSha) : null;
        const checks = input.pr.state === "open" ? input.pr.checks : null;
        // The task list does not know the commit the copy is on. What was found on the base is then held
        // against the commit the checks ran on: it only ever says "wait" or "look", and sends nothing.
        const checkedAt = input.headSha || (typeof checks?.headSha === "string" ? checks.headSha : null);
        const foundOnBase = failedChecks && !fixableChecks ? failedChecksOnBase(input.pr, checkedAt) : null;
        // Without the task's commit nothing is called fixable above, so here every check that failed the
        // code has to be one of the base's before the failure is said to be the base's alone.
        const allOnBase = Boolean(input.headSha) || !Array.isArray(checks?.fixable) ||
          checks.fixable.every((name) => foundOnBase?.failed.includes(name));
        const onBase = allOnBase ? foundOnBase : null;
        // Running on the commit that would merge; checks of another commit say nothing about this one.
        const running = !failedChecks && checks?.state === "pending" && typeof checks.headSha === "string" && checks.headSha &&
          (!input.headSha || checks.headSha === input.headSha) ? checksRunningReason(checks.headSha) : null;
        return {
          state: input.pr.state, conflicted: Boolean(input.pr.conflicted),
          ...(typeof input.pr.number === "number" ? { number: input.pr.number } : {}),
          ...(failedChecks ? { failedChecks } : {}),
          ...(fixableChecks ? { fixableChecks } : {}),
          ...(fixableChecks && failedChecksSentFor(input.pr, input.headSha) ? { checksSentHere: true } : {}),
          ...(onBase ? { checksOnBase: onBase.base } : {}),
          ...(onBase && baseWaitFor(input.pr, checkedAt) ? { baseWait: baseWaitFor(input.pr, checkedAt) } : {}),
          ...(running ? { runningChecks: running } : {}),
          ...(input.mergeWaiting && input.pr.state === "open" ? { mergeWaiting: true } : {}),
        };
      })()
      : null,
    hasLocalConflicts: Boolean(input.hasLocalConflicts),
    ...(input.reviewerAvailable !== undefined ? { reviewerAvailable: input.reviewerAvailable } : {}),
    baseBranch: input.baseBranch ?? input.pr?.base ?? null,
    behindCount: input.behindCount,
    hasUncommitted: Boolean(input.hasUncommitted),
    repliedAfterSendBack: Boolean(input.repliedAfterSendBack),
    ...(input.replied ? { replied: true } : {}),
    ...(input.lastReplyEnded ? { lastReplyEnded: input.lastReplyEnded } : {}),
    ...(input.done ? { done: true } : {}),
    review: review
      ? {
        status: review.status,
        verdict: review.verdict,
        blockerCount: counts.blockerCount,
        warningCount: counts.warningCount,
        nitCount: review.nitCount ?? 0,
        stale: review.stale,
        ...(review.changedDuring ? { changedDuring: review.changedDuring } : {}),
        ...(reviewComparedElsewhere(review) ? { comparedElsewhere: true } : {}),
        sentBack: Boolean(review.sentBackAt),
        ...(review.sentBackAt && review.sendBack ? { sendBack: review.sendBack } : {}),
        repeatedFindings: Boolean(review.repeatedFindings || input.evidence?.repeated),
        ...(review.round ? { round: review.round } : {}),
        ...(input.evidence?.sameCommitRereview || review.sameCommitRereview ? { sameCommitRereview: true } : {}),
        ...(review.kind === "conflict_check" ? { conflictCheck: true } : {}),
        ...(input.evidence?.issue ? { issue: input.evidence.issue } : {}),
        ...(input.evidence?.decision ? { decision: input.evidence.decision } : {}),
        recommendation: normalizeReviewerRecommendation(review.recommendation),
      }
      : null,
  };
}

/* ------------------------------------------------------------------------------------------------------
 * The one answer for a task: what happened, what is needed from the person, and what happens after they
 * press. It is worked out here, from the recommendation above and from the pause automation or the person
 * made, so that the card at the top of a task's Details, the task's row and the phone's bar all say the
 * same thing. Where a stop and the recommendation disagree, this is where it is settled.
 *
 * Wording only: nothing here presses a button, and nothing here is read by automation.
 * ---------------------------------------------------------------------------------------------------- */

export const RESUME_AUTOMATION_LABEL = "Resume automation";
/** The step of a task no account could serve: it opens Settings → Accounts. */
export const OPEN_ACCOUNTS_LABEL = "Open Accounts";
export const TRY_AGAIN_LABEL = "Try again";
/** The step of finished work in a project with no remote: it opens the form that gives it one. */
export const CONNECT_GITHUB_LABEL = "Connect to GitHub";
export const MERGE_ANYWAY_LABEL = "Merge anyway";
export const NOTHING_NEEDED = "Nothing needed from you.";
/** Sends a refused commit to the task: the button, and what automation presses. */
export const SEND_TO_TASK_LABEL = "Send to task";
export const MARK_DONE_LABEL = "Mark done";
export const CLOSE_TASK_LABEL = "Close task";

/**
 * What the card can ask the task for in one press, because nobody has to decide anything first: the button's
 * name and the message it sends as if the person had typed it. A question the task asked is never one of
 * these: only the person knows the answer.
 */
export const ASK_TO_FINISH = Object.freeze({
  label: "Ask the task to finish",
  message: "Your copy of the project has edits that are not committed, and a review only checks committed work. Finish the work those edits belong to, then commit them. Discard any edit that should not be kept. When you are done, no uncommitted edits should be left.",
});
export const ASK_TO_FIX_CONFLICTS = Object.freeze({
  label: "Ask the task to fix conflicts",
  message: "Your copy of the project has merge conflicts that are not resolved yet. Finish resolving them, keeping what both sides were for, run the checks that cover the files you touched, and commit the result.",
});

/** The answer for merge conflicts left in the task's own copy. */
const LOCAL_CONFLICTS = Object.freeze({
  label: ASK_TO_FIX_CONFLICTS.label, where: "send", message: ASK_TO_FIX_CONFLICTS.message,
  happened: "The task's copy of the project has merge conflicts that are not resolved yet.",
  needed: `Press ${ASK_TO_FIX_CONFLICTS.label}.`,
  after: "The task gets a message asking it to finish resolving them and commit the result. The work can then be reviewed and merged.",
});

/** The start of the one message said when no account is left: the Bridge writes it, and a stop is known by it. */
export const NO_ACCOUNT_LEFT = "No account is left for this request.";

/** Whether a stop's reason is that no account could serve the task's last reply. @param {unknown} reason */
export function isNoAccountStop(reason) {
  return typeof reason === "string" && /^No account is left\b/i.test(reason.trim());
}

/** @param {unknown} text */
function oneSentence(text) {
  const said = String(text ?? "").replace(/\s+/g, " ").trim();
  return !said || /[.!?…]$/.test(said) ? said : `${said}.`;
}

/**
 * How a pause of a task's automation stands against the task as it is now, or `null` when there is none.
 * `stale` is the point of it: a stop is about the work as it was when the stop was made, and its reason
 * must never be shown as the problem of work that has moved on since.
 *
 * - A stop for failed checks names its commit. It is stale once the task is on another commit, once the
 *   checks of that commit have passed, or once the pull request it named is no longer the open one.
 * - A stop because no checks ran names its commit too. It is stale once the task is on another commit, or
 *   once GitHub shows any check for that one.
 * - A stop for a conflict is about the pull request, whichever commit it is on: stale once it no longer
 *   conflicts.
 * - A stop with no saved cause cannot be held against a commit. It is stale when the task has worked
 *   since the stop was made (`workedSince`). One whose reason is failed checks (saved before causes were)
 *   is also stale unless the checks of the commit the task is on are known to have failed.
 * - A pause the person made is theirs and is never stale.
 * @param {{ reason?: unknown, at?: unknown, by?: unknown, cause?: { kind?: unknown, pr?: unknown, head?: unknown } | null } | null | undefined} pause
 * @param {{ headSha?: string | null, pr?: { state?: string, number?: number, conflicted?: boolean, checks?: { state?: string, headSha?: string } | null } | null, workedSince?: boolean }} [about]
 * @returns {import("./review-recommendation.js").StopStanding | null}
 */
export function stopStanding(pause, about = {}) {
  if (!pause || typeof pause.reason !== "string" || !pause.reason.trim()) return null;
  const reason = oneSentence(pause.reason);
  if (pause.by !== "automation") return { by: "person", reason, kind: null, stale: false };
  const cause = pause.cause && typeof pause.cause === "object" ? pause.cause : null;
  const pr = about.pr?.state === "open" ? about.pr : null;
  const head = typeof about.headSha === "string" ? about.headSha : "";
  // What GitHub's checks say of the commit the task is on, when that is known.
  const checks = pr?.checks && (!head || !pr.checks.headSha || pr.checks.headSha === head) ? pr.checks.state ?? null : null;
  if (!cause || (cause.kind !== "checks_failed" && cause.kind !== "checks_timeout" && cause.kind !== "no_checks" && cause.kind !== "conflict")) {
    const aboutChecks = isChecksFailedReason(reason);
    return {
      by: "automation", reason, kind: null,
      stale: Boolean(about.workedSince) || (aboutChecks && checks !== "failed"),
      ...(aboutChecks ? { aboutChecks: true } : {}),
    };
  }
  const kind = cause.kind;
  if (!pr || (typeof pr.number === "number" && pr.number !== cause.pr)) return { by: "automation", reason, kind, stale: true };
  if (kind === "conflict") return { by: "automation", reason, kind, stale: !pr.conflicted };
  const stoppedAt = typeof cause.head === "string" ? cause.head : "";
  const moved = Boolean(head && stoppedAt && head !== stoppedAt);
  const over = kind === "no_checks" ? checks !== null && checks !== "none" : checks === "passed";
  return { by: "automation", reason, kind, aboutChecks: true, stale: moved || over, ...(stoppedAt ? { commit: stoppedAt } : {}) };
}

/** "The check “build”" or "The checks “build” and “lint”", with whether it is more than one. @param {readonly string[] | undefined} names */
function failedInWords(names) {
  const list = (names ?? []).map((name) => String(name).replace(/\s+/g, " ").trim()).filter(Boolean);
  if (!list.length) return { what: "A check", many: false };
  if (list.length === 1) return { what: `The check “${list[0]}”`, many: false };
  const shown = list.slice(0, MAX_CHECK_NAMES).map((name) => `“${name}”`);
  const more = list.length - shown.length;
  const last = more > 0 ? `${more} more` : shown.pop();
  return { what: `The checks ${shown.join(", ")} and ${last}`, many: true };
}

/** @param {string} step @param {string} label @param {string} consequence */
function alt(step, label, consequence) {
  return { step, label, consequence };
}

const MERGE_ANYWAY = alt("merge_anyway", MERGE_ANYWAY_LABEL, "merges with the failed check");

/**
 * The words for one recommendation, before any pause is taken into account.
 * @param {import("./review-recommendation.js").NextStepInput} input
 * @returns {import("./review-recommendation.js").TaskAnswer}
 */
function recommendedAnswer(input) {
  const { state, recommendation } = input;
  const auto = input.automation ?? {};
  const base = (state.baseBranch && state.baseBranch.trim()) || "main";
  const prOpen = state.pr?.state === "open";
  const label = input.label ?? "";
  /** @param {Partial<import("./review-recommendation.js").TaskAnswer>} parts */
  const answer = (parts) => ({
    needsYou: true, step: recommendation?.action ?? null, label: label || null, where: "button",
    happened: "", needed: label ? `Press ${label}.` : "", after: "", alternatives: [], detail: [], ...parts,
  });
  /** What a merge that is not the person's to press comes to. */
  const mergesItself = Boolean(state.pr?.mergeWaiting || auto.merge);
  if (!recommendation) return restingAnswer(input);
  const reason = oneSentence(recommendation.reason);
  switch (recommendation.action) {
    case "run_review":
    case "re_review":
      if (recommendation.blocked) {
        return answer({
          where: "section", label: "Open Review",
          happened: "This task's work has not been checked, and no reviewer model is available.",
          needed: "Add a reviewer model in Settings, then run the review.",
          after: "A reviewer model can then check this work.",
        });
      }
      return answer({
        happened: recommendation.action === "run_review" ? "This task has finished work that nobody has reviewed yet." : reason,
        after: "A reviewer model checks the work as it is now and says what it found.",
      });
    case "send_findings":
      return answer({
        happened: reason,
        after: "The findings are put in the task's message box for you to send. The task then works on a fix, which is reviewed before anything merges.",
      });
    case "ship_merge":
      if (recommendation.blocked) {
        return answer({
          where: "connect", label: CONNECT_GITHUB_LABEL,
          happened: reason,
          needed: `Press ${CONNECT_GITHUB_LABEL} to create a repository for it or link one you have.`,
          after: "The project is pushed to GitHub, and this task can then be shipped. Until then its work stays on its own branch on this computer.",
        });
      }
      return answer({
        happened: reason,
        after: prOpen
          ? `The pull request is merged into ${base} and the task is finished.`
          : `Meridian opens a pull request and merges it into ${base} once its checks pass.`,
      });
    case "resolve_conflicts":
      if (recommendation.blocked) {
        return answer(LOCAL_CONFLICTS);
      }
      return answer({
        happened: `This task's changes clash with newer work on ${base}, so it cannot merge yet.`,
        after: state.pr?.mergeWaiting
          ? "The task brings in the newer work and settles the clashes, and Meridian merges it once the checks pass."
          : "The task brings in the newer work and settles the clashes. How it settled them is checked before anything merges.",
      });
    case "send_failed_checks": {
      const { what } = failedInWords(state.pr?.fixableChecks ?? state.pr?.failedChecks);
      return answer({
        happened: `${what} failed on this pull request.`,
        after: state.pr?.mergeWaiting
          ? "The task fixes the cause, the checks run again, and Meridian merges it once they pass."
          : "The task fixes the cause, the checks run again, and the fix is reviewed before it merges.",
        alternatives: [alt("view_checks", "View failed checks", "opens them on GitHub"), MERGE_ANYWAY],
      });
    }
    case "inspect_checks": {
      const { what, many } = failedInWords(state.pr?.failedChecks);
      const then = mergesItself
        ? "Once the checks pass here, Meridian merges it."
        : "Once the checks pass here, the merge is yours to press.";
      if (state.pr?.checksOnBase && state.pr.baseWait === "passed") {
        // The base branch passes again and the merge is the person's: one press brings it in and merges.
        const onBase = state.pr.checksOnBase;
        return answer({
          step: "ship_merge", where: "merge", label: "Merge PR",
          happened: `${what} failed on this pull request while ${many ? "they" : "it"} failed on ${onBase} as well, and ${onBase} passes again.`,
          needed: "Press Merge PR.",
          after: `Meridian brings ${onBase} into the task's branch and merges once the checks of the new commit pass.`,
          alternatives: [alt("view_checks", "View failed checks", "opens them on GitHub")],
        });
      }
      if (state.pr?.checksOnBase) {
        const onBase = state.pr.checksOnBase;
        return answer({
          where: "link", link: "checks",
          happened: `${what} failed on this pull request, and ${many ? "they fail" : "it fails"} on ${onBase} as well. This task's work did not break ${many ? "them" : "it"}.`,
          needed: `Nothing to fix in this task. Wait until ${onBase} is fixed, or merge anyway. ${label} shows what broke.`,
          after: then,
          alternatives: [MERGE_ANYWAY],
        });
      }
      if (state.pr?.checksSentHere) {
        return answer({
          where: "link", link: "checks",
          happened: `${what} failed on this pull request. ${many ? "They were" : "It was"} sent to the task, and the task made no fix.`,
          needed: `Press ${label} to see why, then tell the task what to do.`,
          after: "When a fix is committed, the checks run again and the fix is reviewed before it merges.",
          alternatives: [MERGE_ANYWAY],
        });
      }
      return answer({
        where: "link", link: "checks",
        happened: `${what} failed on this pull request.`,
        needed: `Press ${label} to see why. Then ask the task for a fix, or run ${many ? "them" : "it"} again on GitHub.`,
        after: then,
        alternatives: [MERGE_ANYWAY],
      });
    }
    case "wait_for_checks": {
      if (input.checksOverdue && !mergesItself) {
        return answer({
          step: "view_checks", where: "link", link: "checks", label: "View checks",
          happened: "This pull request's checks have been running for more than half an hour.",
          needed: "Press View checks to see what they are waiting for.",
          after: "Once they pass, the merge is yours to press.",
          alternatives: [alt("merge_now", "Merge PR", "merges without waiting for the checks")],
        });
      }
      if (recommendation.waits === "base" && state.pr?.checksOnBase) {
        // The failed check fails on the base branch too, and Meridian is watching that branch for this task.
        const onBase = state.pr.checksOnBase;
        const { what, many } = failedInWords(state.pr.failedChecks);
        return answer({
          needsYou: false, where: "none", label: null,
          happened: `${what} failed on this pull request, and ${many ? "they fail" : "it fails"} on ${onBase} as well, so it is not this change.`,
          needed: NOTHING_NEEDED,
          after: `Meridian watches ${onBase} and carries on by itself when its checks pass.`,
          alternatives: [MERGE_ANYWAY],
        });
      }
      return answer({
        needsYou: false, where: "none", label: null,
        happened: "Waiting for this pull request's checks.",
        needed: NOTHING_NEEDED,
        after: mergesItself ? "When they pass, Meridian merges it." : "When they pass, the merge is yours to press.",
        alternatives: [
          ...(state.pr?.mergeWaiting ? [alt("cancel_merge", "Cancel the merge", "stops waiting; nothing merges by itself")] : []),
          alt("merge_now", "Merge PR", "merges without waiting for the checks"),
        ],
      });
    }
    case "decide":
      return answer({
        where: "decision", label: "One more targeted fix",
        happened: oneSentence(reason.replace(/\s*Choose the next step below\.$/, "")),
        needed: "Choose how to go on. One more targeted fix is the usual choice.",
        after: "A precise instruction for the open finding is put in the task's message box for you to send, and the fix is reviewed.",
        alternatives: [
          alt("switch_model", "Switch model & fix", "another model tries the fix"),
          alt("ship_anyway", prOpen ? MERGE_ANYWAY_LABEL : "Ship anyway", "merges with the finding still open"),
          alt("stop_rethink", "Stop & rethink", "drafts a message that changes the approach"),
        ],
      });
    case "check_work":
      if (state.offBranch) {
        return answer({
          happened: "The task's copy of the project is not on the task's own branch.",
          after: "The copy goes back to the task's branch, and reviewing and merging work again.",
        });
      }
      if (state.workUnknown) {
        return answer({
          where: "refresh", label: "Refresh details",
          happened: "Meridian could not confirm which version of the work it is looking at.",
          needed: "Press Refresh details, and check the task's changes before acting on them.",
          after: "Details reads the task again and says what it needs.",
        });
      }
      if (state.hasUncommitted) {
        return answer({
          where: "send", label: ASK_TO_FINISH.label, message: ASK_TO_FINISH.message,
          happened: "The task has edits it has not committed, and a review only checks committed work.",
          needed: `Press ${ASK_TO_FINISH.label}.`,
          after: "The task gets a message asking it to finish, then commit or discard its edits. The work can then be reviewed.",
        });
      }
      if (state.commits <= 0 && prOpen) {
        return answer({
          where: "link", link: "pr", label: "View PR",
          happened: "A pull request is open, but the task's branch has no work of its own.",
          needed: "Press View PR and check it before going on.",
          after: "Nothing changes until you decide what to do with it.",
        });
      }
      return answer({
        where: "section", label: "Open Review",
        happened: reason,
        needed: "Check the open findings in Review, then tell the task what to do.",
        after: "The task works on what you tell it, and the result is reviewed.",
      });
    default:
      return restingAnswer(input);
  }
}

const GO_ON = "Tell it what to do in the conversation whenever you like.";

/**
 * The words for a task the rule recommends nothing for: something is running, or the next move is not
 * the person's.
 * @param {import("./review-recommendation.js").NextStepInput} input
 * @returns {import("./review-recommendation.js").TaskAnswer}
 */
function restingAnswer(input) {
  const { state } = input;
  const auto = input.automation ?? {};
  /** @param {string} happened @param {string} after @param {import("./review-recommendation.js").TaskAnswerAlternative[]} [alternatives] */
  const nothing = (happened, after, alternatives = []) => ({
    needsYou: false, step: null, label: null, where: "none", happened, needed: NOTHING_NEEDED, after, alternatives, detail: [],
  });
  if (state.merging) return nothing("Meridian is merging this task.", "The task is finished when the merge is through.");
  if (state.resolvingConflicts) {
    return nothing(
      "The task is resolving the conflicts.",
      state.pr?.mergeWaiting
        ? "Once the clashes are settled and the checks pass, Meridian merges it."
        : "How it resolved them is checked before anything merges.",
    );
  }
  if (state.taskRunning) {
    return nothing("The task is working.", auto.review ? "When it finishes, Meridian reviews what it did." : "When it finishes, its work is ready to review.");
  }
  if (state.review?.status === "running") {
    return nothing("A review of this task is running.", auto.send ? "Meridian sends what it finds back to the task." : "What it finds is shown here when it finishes.");
  }
  if (state.review?.sentBack) return nothing("The review's findings were sent to the task.", "The next move is the task's: its fix is reviewed when it commits one.");
  if (state.commits <= 0) {
    const ended = state.lastReplyEnded;
    if (
      (state.replied || ended) &&
      !state.merged &&
      state.pr?.state !== "open" &&
      !state.hasUncommitted &&
      !state.hasLocalConflicts &&
      !state.offBranch &&
      !state.workUnknown
    ) {
      const happened = ended
        ? `The last reply ${ended === "stopped" ? "was stopped" : "failed"} before it committed anything.`
        : "Finished without committing code changes.";
      if (state.done) {
        return nothing(
          happened,
          "This task is marked done. Close it to remove its copy and branch, or reply to continue.",
          [alt("close_task", CLOSE_TASK_LABEL, "deletes its copy and branch")],
        );
      }
      // Work that was cut off is not complete, so finishing the task is not offered as what comes next.
      if (ended) return nothing(happened, GO_ON);
      return nothing(
        happened,
        "Mark it done or close it if the task is complete, or reply to continue.",
        [
          alt("mark_done", MARK_DONE_LABEL, "moves the task to Done"),
          alt("close_task", CLOSE_TASK_LABEL, "deletes its copy and branch"),
        ],
      );
    }
    return nothing("This task has not committed any work yet.", GO_ON);
  }
  return nothing("This task is at rest.", GO_ON);
}

/**
 * What the OK does to a plan whose step waits for it, how many steps are left, and that nothing merges
 * until they are finished.
 * @param {import("./commit-failure.js").PlanCommitWait} plan
 */
function afterPlanCommit(plan) {
  if (plan.left === 0) return "The work is committed and the plan is complete, because this is its last step. It can then be reviewed.";
  const next = plan.stopped ? "Another step of the plan still needs you after that."
    : plan.paused ? "You paused this plan, so the next step starts when you press Resume."
    : "The next step then starts by itself.";
  const left = plan.left === 1
    ? "1 step is left, and nothing merges until it is finished."
    : `${plan.left} steps are left, and nothing merges until they are finished.`;
  return `The work is committed and the step is marked done. ${next} ${left}`;
}

/**
 * The words for something that has to be settled before the recommendation means anything: a question the
 * task asked, a permission it waits for, a commit that was held or refused, a merge GitHub refused, a plan
 * that stopped. The cockpit says which one applies, in the order its rows use; the words are here.
 * @param {NonNullable<import("./review-recommendation.js").NextStepInput["block"]>} block
 * @param {import("./review-recommendation.js").RecommendationState | undefined} state
 * @returns {import("./review-recommendation.js").TaskAnswer}
 */
function blockAnswer(block, state) {
  const base = { needsYou: true, alternatives: [], detail: [] };
  const said = oneSentence(block.said);
  switch (block.kind) {
    case "approval":
      return { ...base, step: "answer", label: "Answer", where: "chat", chat: "approval",
        happened: "The task is waiting for your permission before it goes on.",
        needed: "Answer it in the conversation.", after: "The task carries on with what you allowed." };
    case "question":
      return { ...base, step: "reply", label: "Reply", where: "chat", chat: "composer",
        happened: said ? `The task asked you something: ${said}` : "The task asked you something and is waiting for the answer.",
        needed: "Reply in the conversation.", after: "The task carries on with your answer." };
    case "commit_hold":
      return { ...base, step: "allow_commit", label: block.label || "Allow and commit", where: "button",
        happened: block.plan
          ? `Step ${block.plan.number}/${block.plan.total} (“${block.plan.title}”) is finished. It changed a script that runs when it commits, so its work has not been committed yet.`
          : "The task changed a script that runs when it commits, so its work has not been committed yet.",
        needed: `Look at what it changed below, then press ${block.label || "Allow and commit"} if that is what you asked for.`,
        after: block.plan ? afterPlanCommit(block.plan) : "The work is committed as it is, and can then be reviewed.",
        alternatives: [alt("undo_commit_change", "Ask the task to undo it", "drafts a message asking the task to put the files back")] };
    case "commit_refused": {
      const label = block.label || SEND_TO_TASK_LABEL;
      return { ...base, step: "commit_refused", label, where: "send",
        happened: said || "One of the project's own checks refused the task's last commit, so its work is not committed.",
        needed: block.fault
          ? `Put that right on this computer first. Then press ${label}: Meridian commits again when the task's reply ends.`
          : `Press ${label}: it sends what the check said to the task, so it can fix the cause.`,
        after: block.plan ? `${block.fault ? "" : "The task fixes the cause. "}${afterPlanCommit(block.plan)}`
          : block.fault ? "The work is committed as it is, and can then be reviewed."
          : (state?.commits ?? 0) > 0
            ? "The task fixes it and commits again; the uncommitted changes cannot be reviewed or merged until then (earlier commits can still be reviewed)."
            : "The task fixes it and commits again; nothing can be reviewed or merged until then." };
    }
    case "off_branch":
      return { ...base, step: "check_work", label: block.label || "Return to task branch", where: "button",
        happened: "The task's copy of the project is not on the task's own branch.",
        needed: `Press ${block.label || "Return to task branch"}.`,
        after: "The copy goes back to the task's branch, and reviewing and merging work again." };
    case "merge_refused":
      return { ...base, step: "merge_refused", label: "View PR", where: "link", link: "pr",
        happened: said || "GitHub refused to merge this pull request.",
        needed: oneSentence(block.next) || "Open the pull request to see what it needs.",
        after: "Once that is settled, the pull request can be merged.",
        alternatives: [alt("merge_now", "Merge PR", "asks GitHub for the merge again")] };
    case "conflict":
      return { ...base, step: "resolve_conflicts", label: block.label || "Resolve conflicts", where: "button",
        happened: "This task's changes clash with newer work, so it cannot merge yet.",
        needed: `Press ${block.label || "Resolve conflicts"}.`,
        after: state?.pr?.mergeWaiting
          ? "The task brings in the newer work and settles the clashes, and Meridian merges it once the checks pass."
          : "The task brings in the newer work and settles the clashes. How it settled them is checked before anything merges." };
    case "local_conflicts":
      return { ...base, step: "resolve_conflicts", ...LOCAL_CONFLICTS };
    case "plan":
      return { ...base, step: "plan", label: block.label || "Show plan", where: block.label ? "button" : "chat", chat: "plan",
        happened: said || "This task's plan has steps left to run.",
        needed: block.label ? `Press ${block.label}.` : "Use the plan's own controls above the conversation.",
        after: /^start/i.test(block.label ?? "") ? "The plan runs its steps one after another, each on the work of the one before."
          : /^retry/i.test(block.label ?? "") ? "The step runs again, and the plan carries on from there."
          : "The plan carries on from the step it stopped at." };
    default:
      return { ...base, step: null, label: null, where: "none", happened: said, needed: oneSentence(block.next), after: "" };
  }
}

/** Whether an answer names a step the person presses in Meridian for the task's own state. */
/** A text's first sentence, with its full stop. */
function firstSentence(text) {
  const said = String(text ?? "").trim();
  const end = said.search(/[.?!](\s|$)/);
  return end < 0 ? said : said.slice(0, end + 1);
}

/**
 * What happened, for a stop over failed checks that still stands. The stop's reason says what the task's
 * state alone does not: that the task already tried, was stopped, or is waiting for the person. The plain
 * sentence about the checks stays the rule's; what the reason adds follows it. A reason that is one whole
 * account of its own (the task tried twice) is said as it is. One about the base branch adds nothing to
 * the rule's sentence, which says the same from the pull request's own record.
 */
function checksStopHappened(reason, happened) {
  const said = String(reason ?? "").trim();
  if (!said || /\balready fails? on\b/.test(said)) return happened;
  const plain = /^Checks? failed on pull request #\d+: [^\n]*?\.(?=\s|$)/.exec(said);
  if (!plain) return said;
  const more = said.slice(plain[0].length).trim();
  return more ? `${happened} ${more}` : happened;
}

const GENERIC_PERSON_PAUSE = /^(?:paused(?:\s+by\s+you)?|you\s+paused\s+automation(?:\s+for\s+this\s+task)?)[.!?…]?$/i;
const STOPPED_TASK_PAUSE = /^you\s+stopped\s+the\s+task[.!?…]?$/i;

/** Plain lead sentence for a pause a person caused (Pause, Stop, or a custom reason). @param {string} reason */
function personPauseLead(reason) {
  if (GENERIC_PERSON_PAUSE.test(reason)) return "You paused automation for this task.";
  if (STOPPED_TASK_PAUSE.test(reason)) return "You stopped the task, so automation is paused.";
  if (/^automation\s+is\s+paused\b/i.test(reason)) return reason.charAt(0).toUpperCase() + reason.slice(1);
  return `Automation is paused for this task: ${reason}`;
}

/** Accurate Technical detail line for a person pause. @param {string} reason */
function personPauseDetail(reason) {
  if (/^you\s+paused\s+automation(?:\s+for\s+this\s+task)?[.!?…]?$/i.test(reason)) return "You paused automation for this task.";
  if (/^automation\s+is\s+paused\b/i.test(reason)) return reason.charAt(0).toUpperCase() + reason.slice(1);
  return `Automation is paused for this task: ${reason}`;
}

function pressable(answer) {
  return answer.needsYou && Boolean(answer.label) && answer.where !== "none";
}

/**
 * The one answer for a task.
 *
 * Order: what must be settled first (`block`), then the recommendation, then the pause, which changes the
 * answer only where it has to:
 *
 * - A stop whose reason is about work that has moved on (`stopStanding().stale`) is never said as the
 *   problem. The recommendation for the present commit is the answer, and the old reason is kept as a
 *   detail. When that recommendation names nothing to press, the step is Resume automation, because the
 *   stop is still in force and nothing else will carry the task on.
 * - A pause holds nothing back when nothing is automatic for the task: it then changes only the details.
 * - A stop that is about the present work keeps the recommendation's step when there is one: the same
 *   failed checks or conflict are what both are about, and pressing a task's own button resumes automation.
 *   A stop because no checks ran says so first, and always offers the merge: nothing is coming that would
 *   make it, so it is the person's.
 *   When there is nothing to press, the checks that failed are either running again (nothing needed, if
 *   automation can see them pass) or the step is Resume automation.
 * - A stop because no account could serve the task is the exception: the step is Settings → Accounts, with
 *   trying again beside it, whatever the recommendation is.
 * - A pause the person made keeps the recommendation too, with Resume automation as the alternative. When
 *   nothing else can be pressed it asks for nothing: the pause is their choice, and resuming is offered.
 * @param {import("./review-recommendation.js").NextStepInput} input
 * @returns {import("./review-recommendation.js").TaskAnswer}
 */
export function answerNextStep(input) {
  const auto = input.automation ?? {};
  const stop = stopStanding(input.pause, { headSha: input.headSha ?? null, pr: input.pr ?? input.state.pr ?? null, workedSince: Boolean(input.workedSince) });
  const answer = input.block ? blockAnswer(input.block, input.state) : recommendedAnswer(input);
  const detail = [...answer.detail];
  if (!input.block && input.recommendation?.reason) detail.push(oneSentence(input.recommendation.reason));
  if (!stop) return { ...answer, detail };

  const busy = Boolean(input.state.taskRunning || input.state.merging || input.state.resolvingConflicts || input.state.review?.status === "running");
  /** Something is on that could carry the task on once the pause ends. */
  const carries = Boolean(auto.anyOn || input.state.pr?.mergeWaiting);
  const resume = alt("resume_automation", RESUME_AUTOMATION_LABEL, "Meridian carries on with what is automatic");
  const resumeStep = (happened, needed, after) => ({
    ...answer, needsYou: true, step: "resume_automation", label: RESUME_AUTOMATION_LABEL, where: "resume",
    happened, needed, after, alternatives: answer.alternatives.filter((choice) => choice.step !== "resume_automation"),
  });
  const next = answer.needsYou ? "" : ` ${oneSentence(answer.happened)}`;

  if (stop.by === "person") {
    const lead = personPauseLead(stop.reason);
    detail.push(personPauseDetail(stop.reason));
    if (pressable(answer) || busy || !carries) {
      // The step is still theirs to press. The card says first why Meridian is not pressing it for them.
      const told = carries && !busy && pressable(answer) ? { happened: `${lead} ${answer.happened}`.trim() } : {};
      return { ...answer, ...told, detail, alternatives: carries && !busy ? [...answer.alternatives, resume] : answer.alternatives };
    }
    // Their pause is their choice, not something owed: the card says where things stand and offers the way on.
    return {
      ...answer, needsYou: false, step: null, label: null, where: "none", detail,
      happened: `${lead}${next}`, needed: NOTHING_NEEDED,
      after: `Meridian carries on when you press ${RESUME_AUTOMATION_LABEL}.`,
      alternatives: [...answer.alternatives.filter((choice) => choice.step !== "resume_automation"), resume],
    };
  }

  if (stop.stale) {
    detail.push(`Automation paused itself earlier, for something that has changed since: ${stop.reason}`);
    if (pressable(answer)) {
      // Pressing one of the task's own buttons ends the pause; a link or the conversation does not.
      const ends = (answer.where === "button" || answer.step === "commit_refused") && carries;
      return {
        ...answer, detail, after: `${answer.after}${ends ? " Automation carries on from there." : ""}`.trim(),
        alternatives: carries && !ends ? [...answer.alternatives, resume] : answer.alternatives,
      };
    }
    // Nothing is automatic for the task, so the pause holds nothing back.
    if (busy || !carries) return { ...answer, detail };
    return { ...resumeStep(`Meridian paused itself earlier, over something that has changed since.${next}`,
      `Press ${RESUME_AUTOMATION_LABEL}.`, "Meridian looks at the work as it is now, from the start."), detail };
  }

  // The stop is about the work as it is.
  detail.push(`Automation paused itself: ${stop.reason}`);
  if (input.block?.kind === "commit_refused" && input.pause?.commitRefused) {
    // The stop is the question this card answers, so the card asks it. A fault is said once, as it is.
    return { ...answer, detail, ...(input.block.fault ? {} : { happened: stop.reason }), after: `${answer.after}${carries ? " Automation carries on from there." : ""}` };
  }
  if (input.block) return { ...answer, detail };
  if (stop.kind === null && isNoAccountStop(stop.reason) && !busy) {
    // The task's reply was lost, and every other step would need an account as well: that is put right first.
    // Lifting the pause alone brings nothing back, so trying again is a message that asks the task to go on.
    return {
      needsYou: true, step: "open_accounts", label: OPEN_ACCOUNTS_LABEL, where: "accounts", detail,
      happened: stop.reason.replace(/\s*Fix one in Settings\b.*$/i, ""),
      needed: `Press ${OPEN_ACCOUNTS_LABEL} and fix one, or change this task's model below the conversation. Then press ${TRY_AGAIN_LABEL}.`,
      after: `The task goes on from where it stopped.${carries ? " Automation carries on from there." : ""}`,
      alternatives: [alt("try_again", TRY_AGAIN_LABEL, "asks the task to go on")],
    };
  }
  if (pressable(answer)) {
    const happened = stop.kind === "conflict" ? `Meridian asked the task to settle the clash with newer work and it still clashes. ${answer.happened}`
      : stop.kind === "checks_failed" ? checksStopHappened(stop.reason, answer.happened)
      : stop.kind === "no_checks" || (stop.kind === "checks_timeout" && answer.step === "ship_merge") ? `${stop.reason} ${answer.happened}`.trim()
      // Said once: the rule's own sentence may already be the stop's.
      : stop.kind === null && !stop.aboutChecks && !answer.happened.includes(firstSentence(stop.reason)) ? `${stop.reason} ${answer.happened}`.trim() : answer.happened;
    // A stop with a saved cause ends by itself when its cause does.
    const merges = stop.kind === "no_checks" && answer.step === "ship_merge";
    if (stop.kind === "no_checks") detail.push(`To have Meridian merge without checks here, turn on “${AUTOMATION_SETTING_NAMES.mergeWithoutChecks}” in this project's automation settings.`);
    const after = !carries || merges ? answer.after
      : stop.kind === "checks_failed" || (stop.kind === "checks_timeout" && answer.step !== "ship_merge")
        ? `${answer.where === "button" ? `${answer.after} ` : ""}When the checks pass, Meridian carries on by itself.`
      : stop.kind === "conflict" ? `${answer.after} Meridian carries on by itself once the clash is settled.`
      : answer.where === "button" ? `${answer.after} Automation carries on from there.` : answer.after;
    const alternatives = carries && !stop.kind && answer.where !== "button" ? [...answer.alternatives, resume]
      : stop.kind === "no_checks" && !merges && !answer.alternatives.some((choice) => choice.step === "merge_now" || choice.step === "ship_anyway")
        ? [...answer.alternatives, alt("merge_now", "Merge PR", "merges although no checks ran")]
      : answer.alternatives;
    return { ...answer, happened, detail, after: after.trim(), alternatives };
  }
  if (busy || !carries) return { ...answer, detail };
  if (stop.kind === "checks_failed" && input.recommendation?.action === "wait_for_checks") {
    return { ...answer, needsYou: false, happened: "The checks that failed are running again.", needed: NOTHING_NEEDED,
      after: "When they pass, Meridian carries on by itself.", detail };
  }
  if (stop.kind === "checks_timeout") {
    return {
      ...resumeStep(
        stop.reason,
        `Press ${RESUME_AUTOMATION_LABEL} to keep watching, or open the pull request to see what the checks are waiting for.`,
        "Meridian watches for another 30 minutes and also carries on by itself once the checks pass.",
      ),
      detail,
    };
  }
  return { ...resumeStep(stop.kind === "checks_failed" ? "Meridian paused itself when this pull request's checks failed, and they are no longer failing."
    : stop.kind === "conflict" ? "Meridian paused itself over a clash with newer work." : stop.reason,
    stop.kind ? `Press ${RESUME_AUTOMATION_LABEL}.` : `When that is put right, press ${RESUME_AUTOMATION_LABEL}.`,
    "Meridian carries on with what is automatic for this task."), detail };
}
