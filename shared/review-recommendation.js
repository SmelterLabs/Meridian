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
 * No imports and no model call.
 */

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
        return rec("send_failed_checks", `${said} Send them to the task: it fixes the cause, the checks run again on the new commit, and the fix is reviewed before it merges.`);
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
  if (state.commits <= 0 && !prOpen) return null;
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
      return reviewRec("re_review", "The task answered without a new commit. Check its reply against the open findings.");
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
