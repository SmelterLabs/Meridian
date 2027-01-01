// @ts-check
/**
 * The one answer for a task, worked out from its row: what happened, what is needed from the person and what
 * happens after they press. The answer itself is the rule's (`answerNextStep`); this file only gathers what the
 * rule is told. The card at the top of Details, the task's row, the phone's bar and a notification all read the
 * answer from here, so they name the same step. Plain JavaScript with a hand-written `task-answer.d.ts`
 * beside it, like `task-turn.js`.
 *
 * It does not read the row's own words: those are worked out from the answer, not the other way round.
 */
import { anyAutomationOn, AUTOMATION_SETTING_NAMES, leavesMergeHereOnly } from "./automation-settings.js";
import { automationActive, automationLine, automationStopRowLabel, readResolvedAutomation } from "./automation-text.js";
import { ALLOW_COMMIT_LABEL, commitFailureSentence, isCommitHold, planCommitRefused, planCommitWait } from "./commit-failure.js";
import { explainMergeRefusal } from "./merge-refusal.js";
import {
  answerNextStep, ASK_TO_FINISH, ASK_TO_FIX_CONFLICTS, CONNECT_GITHUB_LABEL, NOTHING_NEEDED, recommendationStateForTask,
  recommendNextAction, RESUME_AUTOMATION_LABEL, reviewComparedElsewhere, reviewFindingCounts, SEND_FAILED_CHECKS_LABEL,
} from "./review-recommendation.js";
import { RETURN_TO_BRANCH_LABEL } from "./task-branch.js";
import { rowHeadSha, rowRecommendationInput, rowWorkedSince, taskTurn } from "./task-turn.js";

/** The worst finding the latest review round left open.
 *  @param {import("./contracts/review.js").TaskReviewSummary | null | undefined} summary @returns {import("./task-answer.js").ReviewSeverity} */
export function reviewSeverity(summary) {
  if (!summary || summary.status !== "completed") return "none";
  const { blockerCount, warningCount } = reviewFindingCounts(summary);
  return blockerCount > 0 ? "blocker" : warningCount > 0 ? "warning" : "none";
}

/** The link that shows a pull request's failed checks, where they ran. */
export const VIEW_CHECKS_LABEL = "View failed checks";

/** What is advised while a pull request's checks have not finished. It names no button: there is nothing to press. */
export const WAIT_FOR_CHECKS_LABEL = "Wait for the checks";

/** What is advised while a task waits for its base branch: "Wait for main". Nothing to press here either.
 *  @param {string | null | undefined} base */
export function waitForBaseLabel(base) {
  return `Wait for ${(base ?? "").trim() || "the base branch"}`;
}

/** The send button of findings that were sent before, when the task stopped before it worked on them. */
export const SEND_AGAIN_LABEL = "Send findings again";

/** The button that clears the one setting of the task's own that leaves its merge to the person. */
export const USE_PROJECT_SETTING_LABEL = "Use the project’s setting";

/** The label of the button an action points at, in the state the rail is showing.
 *  @param {import("./review-recommendation.js").ReviewNextAction} action @param {import("./task-answer.js").ShownRecommendationInput} input */
export function recommendedButtonLabel(action, input, blocked = false, resend = false) {
  if (blocked) {
    if (action === "run_review" || action === "re_review") return "Add a reviewer model";
    if (action === "resolve_conflicts") return ASK_TO_FIX_CONFLICTS.label;
    if (action === "ship_merge") return CONNECT_GITHUB_LABEL;
  }
  switch (action) {
    case "decide":
      return "Decide in chat";
    case "check_work":
      if (input.offBranch) return RETURN_TO_BRANCH_LABEL;
      return input.hasUncommitted && !input.workUnknown ? ASK_TO_FINISH.label : "Check task changes";
    case "run_review":
      return "Run Review";
    case "re_review": {
      const review = input.review;
      // Mirrors the Review banner's own button wording for the same states.
      if (review?.sentBackAt) {
        return review.stale || input.hasUncommitted ? "Review fixes" : "Review updates";
      }
      return !review?.stale || review.changedDuring ? "Re-review" : reviewComparedElsewhere(review) ? "Review again" : "Review updates";
    }
    case "send_findings":
      return resend ? SEND_AGAIN_LABEL : "Send findings to task";
    case "ship_merge":
      if (input.queued) return input.pr?.state === "open" ? "Queue merge PR" : "Queue ship & merge";
      return input.pr?.state === "open" ? "Merge PR" : "Ship & Merge";
    case "resolve_conflicts":
      return "Resolve conflicts";
    case "inspect_checks":
      return VIEW_CHECKS_LABEL;
    case "send_failed_checks":
      return SEND_FAILED_CHECKS_LABEL;
    case "wait_for_checks":
      return WAIT_FOR_CHECKS_LABEL;
  }
}

/** The one recommendation for a task's Pull Request and Review sections, or `null` when there is
 *  nothing to decide. Deterministic: the only model-written part is a reviewer's own suggestion
 *  that arrived with its finished review, and the shared rule decides whether that may stand.
 *  @param {import("./task-answer.js").ShownRecommendationInput} input @returns {import("./task-answer.js").ShownRecommendation | null} */
export function recommendForTask(input) {
  const review = input.review ?? null;
  const recommendation = recommendNextAction(recommendationStateForTask(input));
  if (!recommendation) return null;
  const label = recommendation.waits === "base"
    ? waitForBaseLabel(input.pr?.checksOnBase?.base)
    : recommendedButtonLabel(recommendation.action, input, Boolean(recommendation.blocked), Boolean(recommendation.resend));
  const open = recommendation.action === "decide" || recommendation.action === "send_findings"
    ? reviewSeverity(review) : "none";
  // Findings that were sent and not worked on are amber: the blocker is said in words, and red is kept
  // for findings nobody has sent yet.
  const severity = recommendation.resend && open === "blocker" ? "warning" : open;
  return { ...recommendation, label, text: `Recommended: ${label}. ${recommendation.reason}`, severity };
}

/**
 * Meridian's next step for a task it is handling, or `null`: the task is at work, it is the person's turn, or
 * nothing is automatic for it. The row, the card, the plan, Pull Request, Review and the phone's bar all ask
 * this, so while it answers they say the same and none of them asks for a press.
 *
 * A review somebody started, and checks that merely run, are not Meridian's step on a task nothing is
 * automatic for: that task keeps the words it always had. A merge the person asked for is, once its checks
 * are done with.
 * @param {import("./task-answer.js").AnswerRow} row
 */
export function meridianStep(row) {
  const turn = taskTurn(row);
  if (turn.who !== "meridian") return null;
  if (automationActive(row)) return turn;
  const status = row.automationPaused || row.merging || row.latestReview?.status === "running" ? undefined : row.automationStatus?.state;
  return status && status !== "waiting_checks" && status !== "waiting_base" && recommendForTask(rowRecommendationInput(row))?.action !== "wait_for_checks" ? turn : null;
}

/** Why Meridian gave a task back that it was handling, while that is what the task waits for.
 *  @param {import("./task-answer.js").AnswerRow} row */
export function stalledReason(row) {
  if (row.automationPaused || row.automationStatus?.state !== "stalled") return null;
  const turn = taskTurn(row);
  if (turn.who !== "person" || row.needsAttention || row.waitingFor?.trim()) return null;
  return { ...turn, label: turn.label || automationStopRowLabel(turn.says) };
}

/** What the plan's own state says, in a sentence.
 *  @param {import("./task-answer.js").AnswerRow} row */
function planSaid(row) {
  const plan = row.plan;
  const failed = plan?.steps.find((step) => step.status === "failed");
  if (failed?.blocked) return `The plan stopped at “${failed.title}”: ${failed.error ?? "the step could not be done from here"}`;
  if (failed || plan?.state === "failed") return failed ? `The plan's step “${failed.title}” failed.` : "A step of this task's plan failed.";
  if (plan?.state === "paused") return "This task's plan is paused, with steps left to run.";
  if (plan?.state === "idle") return "This task's plan has not been started.";
  return "This task's plan has steps left to run.";
}

/** What has to be settled before the recommendation means anything, in the order the task's row uses.
 *  @param {import("./task-answer.js").AnswerRow} row @param {import("./task-answer.js").ShownRecommendation | null} recommendation @param {{ planAction?: string | undefined }} [details]
 *  @returns {import("./review-recommendation.js").NextStepInput["block"]} */
export function answerBlock(row, recommendation, details) {
  if (row.merging) return null;
  // The task's turn is still open while it waits for permission: the approval is asked before "working" is said.
  if (row.needsAttention) return { kind: "approval" };
  if (row.running) return null;
  if (row.latestReview?.status === "running") return null;
  if (typeof row.waitingFor === "string" && row.waitingFor.trim()) return { kind: "question", said: row.waitingFor.trim() };
  if (meridianStep(row)) return null;
  const open = row.pr?.state === "open" ? row.pr : null;
  // A conflict is the rule's own step. Where the rule is held back (an unfinished plan) or looks elsewhere,
  // the conflict is still what stands in the way, as the row says, and its button is still there.
  if (open?.conflicted) return recommendation?.action === "resolve_conflicts" ? null : { kind: "conflict" };
  if (row.hasLocalConflicts) return recommendation?.action === "resolve_conflicts" ? null : { kind: "local_conflicts" };
  // Failed checks are the likeliest reason GitHub refused, and the step that puts it right. Checks that are
  // only unfinished are not: the refusal is said, with asking again as the second choice.
  const aboutChecks = recommendation?.action === "inspect_checks" || recommendation?.action === "send_failed_checks";
  if (open?.mergeError && !aboutChecks) {
    const why = explainMergeRefusal(open.mergeError, { pr: open.number, base: open.base });
    return { kind: "merge_refused", said: why.said, next: why.next };
  }
  // A plan step that waits for the OK is the same question, asked with what it does to the plan.
  const plan = planCommitWait(row.plan);
  if (isCommitHold(row.commitFailure) || (plan && !row.commitFailure)) {
    return { kind: "commit_hold", label: ALLOW_COMMIT_LABEL, ...(plan ? { plan } : {}) };
  }
  if (row.commitFailure) {
    return {
      kind: "commit_refused", said: commitFailureSentence(row.commitFailure), fault: Boolean(row.commitFailure.fault), plan: planCommitRefused(row.plan),
    };
  }
  if (row.offBranch) return { kind: "off_branch" };
  if (row.plan && row.plan.state !== "completed" && row.plan.state !== "running") {
    return { kind: "plan", said: planSaid(row), ...(details?.planAction ? { label: details.planAction } : {}) };
  }
  return null;
}

/** The one answer for a task: from its row, and from what Details read when it has.
 *  @param {import("./task-answer.js").AnswerRow} row @param {import("./task-answer.js").AnswerDetails} [details] @returns {import("./review-recommendation.js").TaskAnswer} */
export function taskAnswer(row, details) {
  const input = details?.input ?? rowRecommendationInput(row);
  const open = row.pr?.state === "open" ? row.pr : null;
  const planOpen = Boolean(row.plan && row.plan.state !== "completed");
  // Details shows no recommendation over an unfinished plan or a refused merge; the row's own follows it.
  const refused = Boolean(open?.mergeError && !open.conflicted);
  const ruled = details?.input ? details.recommendation ?? null : planOpen ? null : recommendForTask(input);
  const aboutChecks = ruled?.action === "inspect_checks" || ruled?.action === "send_failed_checks" || ruled?.action === "wait_for_checks";
  const recommendation = refused && !aboutChecks ? null : ruled;
  const resolved = readResolvedAutomation(row.automation);
  const values = resolved?.values;
  const active = Boolean(values && anyAutomationOn(values) && !row.automationPaused);
  const headSha = details?.headSha ?? input.headSha ?? rowHeadSha(row);
  const answer = answerNextStep({
    state: recommendationStateForTask({
      ...input,
      replied: input.replied ?? rowRecommendationInput(row).replied,
      lastReplyEnded: input.lastReplyEnded ?? rowRecommendationInput(row).lastReplyEnded,
      done: input.done ?? rowRecommendationInput(row).done,
      review: input.review ?? null,
    }),
    recommendation,
    label: recommendation?.label ?? null,
    pause: row.automationPaused ?? null,
    headSha,
    pr: open,
    workedSince: rowWorkedSince(row),
    checksOverdue: Boolean(open?.checks?.overdue && row.automationStatus?.state !== "waiting_checks"),
    automation: {
      anyOn: Boolean(values && anyAutomationOn(values)),
      review: active && values?.autoReview === "on",
      send: active && values?.autoSendFindings !== "off",
      merge: active && values?.autoMerge === "on" && row.automationStatus?.state !== "held",
    },
    block: answerBlock(row, recommendation, details),
  });
  // Meridian has the next step: the card says the path the row does, and asks for nothing. What the person could
  // do instead of waiting for it is still offered; a step that is Meridian's now is not offered twice.
  const step = meridianStep(row);
  if (step) {
    return {
      ...answer, needsYou: false, step: null, label: null, where: "none", alternatives: answer.needsYou ? [] : answer.alternatives,
      happened: step.says, needed: NOTHING_NEEDED, after: "",
    };
  }
  // Meridian could not go on: why comes first, then the step as the task's own state has it. Where that names
  // nothing to press, the way on is to have Meridian look again.
  const stalled = stalledReason(row);
  if (stalled) {
    const plain = answer.alternatives.filter((choice) => choice.step !== "resume_automation");
    if (answer.needsYou && answer.label) return { ...answer, alternatives: plain, happened: `${stalled.says} ${answer.happened}`.trim() };
    return {
      ...answer, needsYou: true, step: "resume_automation", label: RESUME_AUTOMATION_LABEL, where: "resume", alternatives: plain,
      happened: stalled.says, needed: `Press ${RESUME_AUTOMATION_LABEL}.`, after: "Meridian looks at the task again and carries on with what is automatic.",
    };
  }
  if (!recommendation || answer.step !== recommendation.action || !answer.needsYou) return answer;
  // Automation would have merged it, and a hold or a setting left the merge to the person. Where that is the
  // task's own setting alone, the card can put it back. A task with nothing else automatic is told too.
  const held = !row.automationPaused && row.automationStatus?.state === "held" ? row.automationStatus : null;
  if (held && answer.step === "ship_merge" && !recommendation.blocked) {
    const own = held.setting && leavesMergeHereOnly(resolved, held.setting) ? held.setting : null;
    return {
      ...answer, happened: `${answer.happened} Meridian left the merge to you: ${held.detail ?? "a hold is on"}.`,
      ...(own ? { alternatives: [...answer.alternatives, {
        step: /** @type {const} */ ("use_project_setting"), label: USE_PROJECT_SETTING_LABEL, setting: own,
        consequence: `“${AUTOMATION_SETTING_NAMES[own]}” goes back to ${resolved?.inherited?.[own]}, and Meridian carries on by itself`,
      }] } : {}),
    };
  }
  if (!active) return answer;
  // Something is automatic and this step is not: the card says whose move it is, in the settings' own words.
  const line = automationLine({
    automation: row.automation, automationStatus: row.automationStatus, mergeWhenChecksPass: row.mergeWhenChecksPass,
    next: { action: recommendation.action, label: recommendation.label, blocked: Boolean(recommendation.blocked), unreviewed: !input.review },
  });
  return line.tone === "manual" ? { ...answer, needed: `${line.text}.` } : answer;
}

/** The answer's three sentences as one line, for a tooltip.
 *  @param {import("./review-recommendation.js").TaskAnswer} answer */
export function answerLine(answer) {
  return [answer.needsYou ? answer.happened : answer.needed, answer.needsYou ? answer.needed : answer.happened, answer.after]
    .map((part) => part.trim()).filter(Boolean).join(" ");
}
