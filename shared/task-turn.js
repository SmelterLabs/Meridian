// @ts-check
/**
 * Whose turn it is on a task: the agent's, Meridian's or the person's. One answer from a task's row, for
 * every place that has to know: the sidebar's groups, the card, the phone and the sound. Plain JavaScript
 * with a hand-written `task-turn.d.ts` beside it, like `review-recommendation.js`.
 *
 * It holds no rule of automation's own. What automation will do is decided in the Bridge, which says so in
 * the row's `automationStatus` from the moment a reply, a review or a check ends until the next step runs or
 * is known to be the person's. Everything else here is the recommendation (`recommendNextAction`).
 */
import { anyAutomationOn } from "./automation-settings.js";
import { draftStart } from "./draft-start.js";
import { recommendationStateForTask, recommendNextAction, stopStanding } from "./review-recommendation.js";

/** The commit a task is on as far as its row knows: the pull request's head as GitHub last gave it, or the
 *  head its latest review was read against.
 *  @param {import("./task-turn.js").TurnRow} row */
export function rowHeadSha(row) {
  const open = row.pr?.state === "open" ? row.pr : null;
  return open?.checks?.headSha || row.latestReview?.headSha || null;
}

/** How the task's pause stands against the task as it is now (`stopStanding`), from its row.
 *  @param {import("./task-turn.js").TurnRow} row @param {string | null} [headSha] */
export function rowStopStanding(row, headSha = rowHeadSha(row)) {
  return stopStanding(row.automationPaused, { headSha, pr: row.pr?.state === "open" ? row.pr : null, workedSince: rowWorkedSince(row) });
}

/** Whether a merge the person asked for is still waiting for the pull request's checks. One that stopped
 *  because no checks ran is not: nothing is coming that would make it, so the merge is theirs to press. It
 *  stays remembered, and waits again as soon as GitHub shows a check.
 *  @param {import("./task-turn.js").TurnRow} row @param {string | null} [headSha] */
export function mergeAwaitsChecks(row, headSha = rowHeadSha(row)) {
  if (!row.mergeWhenChecksPass) return false;
  const stop = rowStopStanding(row, headSha);
  return stop?.kind !== "no_checks" || stop.stale;
}

/** Whether the task finished a turn after its automation was paused: what makes a stop with no saved cause
 *  a thing of the past.
 *  @param {import("./task-turn.js").TurnRow} row */
export function rowWorkedSince(row) {
  const paused = Date.parse(row.automationPaused?.at ?? "");
  const turned = Date.parse(row.lastTurnAt ?? "");
  return !row.running && Number.isFinite(paused) && Number.isFinite(turned) && turned > paused;
}

/** Whether the task has answered at all: what an unread reply needs before it can be one. An older row has no
 *  count, and then a saved change stands for it.
 *  @param {Pick<import("./task-turn.js").TurnRow, "lastAssistantMessageId" | "messageCount" | "updatedAt">} row */
export function rowHasReply(row) {
  return Boolean(row.lastAssistantMessageId) || (row.messageCount ?? 0) > 0 || (row.messageCount === undefined && Boolean(row.updatedAt));
}

/** The recommendation's input as a task's row alone gives it.
 *  @param {import("./task-turn.js").TurnRow} row */
export function rowRecommendationInput(row) {
  const open = row.pr?.state === "open" ? row.pr : null;
  return {
    commits: row.commits ?? 0, pr: open, review: row.latestReview, lane: row.reviewLaneOverride ?? row.suggestedLane,
    workUnknown: Boolean(row.workUnknown), hasUncommitted: row.hasUncommitted, hasLocalConflicts: row.hasLocalConflicts,
    offBranch: Boolean(row.offBranch), taskRunning: row.running, merging: Boolean(row.merging),
    repliedAfterSendBack: row.latestReview?.repliedAfterSendBack, mergeWaiting: mergeAwaitsChecks(row),
    replied: typeof row.lastAssistantMessageId === "string" && row.lastAssistantMessageId.trim().length > 0,
    lastReplyEnded: row.lastReplyEnded,
    done: row.done === true || (Boolean(row.landed) && row.done !== false),
  };
}

/** What a row and a plan say while a refused commit is being put right. */
export const COMMIT_FIXING_LABEL = "Fixing the commit";

/** The settings that may act for the row: none while it is paused, whatever is switched on.
 *  @param {import("./task-turn.js").TurnRow} row */
function actingSettings(row) {
  return row.automationPaused ? {} : row.automation?.values ?? {};
}

/** Whether Meridian merges the task once its checks have passed.
 *  @param {import("./task-turn.js").TurnRow} row */
function mergesItself(row) {
  return Boolean(row.mergeWhenChecksPass) || actingSettings(row).autoMerge === "on";
}

/** "a", then "b", then "c" as one sentence. @param {string[]} steps */
function then(steps) {
  return steps.length ? `Then ${steps.join(", then ")}.` : "";
}

/** The steps from an approval to the end. `settled`: the holds were looked at already, and none applies.
 *  @param {import("./task-turn.js").TurnRow} row @param {boolean} [settled] */
function mergeSteps(row, settled = false) {
  const on = actingSettings(row);
  if (row.mergeWhenChecksPass || (settled && on.autoMerge === "on")) return ["checks", "merge"];
  const lane = row.reviewLaneOverride ?? row.suggestedLane;
  if (on.autoMerge !== "on" || (on.holdDeepLane === "on" && lane === "deep")) return ["you merge"];
  // The row does not know which files the task changed, so the hold is named and not guessed at.
  return ["checks", on.holdUiChanges === "on" ? "merge unless UI files changed" : "merge"];
}

/** What follows a review. Where nothing sends its findings back, what it finds is the person's to act on.
 *  @param {import("./task-turn.js").TurnRow} row */
function afterReview(row) {
  const on = actingSettings(row);
  const merge = mergeSteps(row);
  if ((on.autoSendFindings ?? "off") !== "off" || (on.autoReview ?? "off") === "off") return then(merge);
  return merge[0] === "checks" ? `If it approves, ${merge.join(", then ")}.` : "Then you act on what it finds.";
}

/** What follows a message to the task that asks for a fix. @param {import("./task-turn.js").TurnRow} row */
function afterFix(row) {
  if (row.plan?.steps.some((step) => step.status !== "done" && step.status !== "skipped" && !step.commitRefused)) return then(["the fix", "the rest of the plan"]);
  if (actingSettings(row).autoReview !== "on") return then(["the fix", "you review"]);
  const after = afterReview(row);
  return after.startsWith("Then ") ? `Then the fix, then review, ${after.replace(/^Then/, "then")}` : `Then the fix, then review. ${after}`;
}

/** What is done, in a few words. @param {import("./task-turn.js").TurnRow} row */
function doneWords(row) {
  const review = row.latestReview;
  if (row.commitFailure) return "Built, but its commit was refused.";
  if (row.pr?.state === "open" && row.pr.conflicted) return "Built, but it clashes with newer work.";
  if (!review || review.status === "running") return "Built.";
  if (review.status !== "completed") return "Built, but the review did not finish.";
  if (review.stale) return "Changed since its review.";
  return review.verdict === "approve" ? "Built and approved." : "Built and reviewed.";
}

/** The row's few words, what is happening as a sentence, and what follows it.
 *  @typedef {{ label: string, now: string, after: string }} Step */

/** "Next: review (2 ahead)" and its path. @param {import("./task-turn.js").TurnRow} row @param {number} [ahead] @returns {Step} */
function reviewNext(row, ahead = 0) {
  return { label: `Next: review${ahead ? ` (${ahead} ahead)` : ""}`, now: `In line for review${ahead ? `, ${ahead} ahead` : ""}.`, after: afterReview(row) };
}

/** @param {import("./task-turn.js").TurnRow} row @returns {Step} */
function checksWait(row) {
  const steps = mergeSteps(row, true).filter((step) => step !== "checks");
  return { label: mergesItself(row) ? "Waiting for checks, then merges" : "Waiting for checks", now: "Waiting for checks.", after: then(steps) };
}

/** @param {import("./task-turn.js").TurnRow} row @param {string | undefined} branch @returns {Step} */
function baseWait(row, branch) {
  const said = (branch ?? "").replace(/\s+/g, " ").trim();
  const name = said.length > 23 ? `${said.slice(0, 22)}…` : said || "the base branch";
  return { label: `Waiting on ${name}`, now: `A failed check fails on ${name} too, so this waits for ${name} to pass.`, after: then(mergeSteps(row, true).filter((step) => step !== "checks")) };
}

/** What a look that is about to be made will do, where the Bridge can tell (`TaskAutomationStatus.next`).
 *  @param {import("./task-turn.js").TurnRow} row @param {import("./contracts/automation.js").TaskAutomationStatus["next"]} next @returns {Step} */
function lookStep(row, next) {
  switch (next) {
    case "review": return reviewNext(row);
    case "send": return { label: "Next: send findings back", now: "The findings go back to the task next.", after: afterFix(row) };
    case "send_commit": return { label: COMMIT_FIXING_LABEL, now: "The refused commit goes back to the task next.", after: afterFix(row) };
    case "resolve": return { label: "Next: resolve conflicts", now: "The task is asked to settle the clash next.", after: afterFix(row) };
    case "checks": return {
      label: "Looking into failed checks", now: "Looking into the failed checks.",
      after: (actingSettings(row).autoSendFindings ?? "off") !== "off" ? "Then they run again, go back to the task, or are left to you." : "Then they run again or are left to you.",
    };
    case "merge": return row.pr?.state === "open"
      ? { label: "Next: merge", now: "Its checks are read next.", after: then(mergeSteps(row).filter((step) => step !== "checks")) }
      : { label: "Next: open pull request", now: "Its pull request is opened next.", after: then(mergeSteps(row)) };
    default: return { label: "Working out the next step", now: "Meridian is working out the next step.", after: "" };
  }
}

/**
 * What Meridian is doing for the task and what follows, or `null` when the status leaves the next step to the
 * person, or is one this version does not know. Only what the settings do by themselves is promised; the first
 * step that is the person's is named as theirs, and nothing after it.
 * @param {import("./task-turn.js").TurnRow} row
 * @param {import("./contracts/automation.js").TaskAutomationStatus | null | undefined} status @returns {Step | null}
 */
function automationStep(row, status) {
  switch (status?.state) {
    case "looking": return lookStep(row, status.next);
    case "review_queue": return reviewNext(row, status.ahead);
    case "reviewing": return { label: "Starting review", now: "Starting the review.", after: afterReview(row) };
    case "sending": return { label: "Sending findings back", now: "Sending the findings back.", after: afterFix(row) };
    case "sending_checks": return { label: "Sending failed checks back", now: "Sending the failed checks back.", after: afterFix(row) };
    case "sending_commit": return { label: COMMIT_FIXING_LABEL, now: "Sending the refused commit back to the task.", after: afterFix(row) };
    case "resolving": return { label: "Resolving conflicts", now: "Asking the task to settle the clash.", after: afterFix(row) };
    case "opening_pr": return { label: "Opening pull request", now: "Opening the pull request.", after: then(mergeSteps(row, true)) };
    case "waiting_checks": return checksWait(row);
    case "waiting_base": return baseWait(row, status.detail);
    case "merging": return MERGING;
    default: return null;
  }
}
const MERGING = Object.freeze({ label: "Merging", now: "Merging.", after: "" });

/** @param {"agent" | "meridian" | "person" | null} who @param {string} [says] @param {string} [label] @returns {import("./task-turn.js").TaskTurn} */
function turn(who, says = "", label = "") {
  return { who, says, label };
}

/** Meridian's turn: the row's words, and the whole path in one line. @param {import("./task-turn.js").TurnRow} row @param {Step} step */
function meridians(row, step) {
  return turn("meridian", [doneWords(row), step.now, step.after].filter(Boolean).join(" "), step.label);
}

/**
 * Whose turn it is. `person` means that nothing will happen until the person acts; `null` that nothing is
 * owed by anyone (a draft at rest, a finished task, a chat at rest). For `meridian`, `label` is what is happening in the
 * few words a row has room for and `says` the whole path in one line: what is done, what is happening and what
 * follows. For `person` they are the reason, short and whole, where Meridian gave the task back.
 *
 * Order: what is running now, then a question only the person can answer, then what automation says it has
 * in hand, then what the task's own state needs.
 * @param {import("./task-turn.js").TurnRow} row
 * @param {{ unread?: boolean }} [opts] `unread`: the last reply of a task with no work to act on was not read
 * @returns {import("./task-turn.js").TaskTurn}
 */
export function taskTurn(row, opts = {}) {
  if (row.done === true || (row.landed && row.done !== false)) return turn(null);
  if (row.merging) return meridians(row, MERGING);
  if (row.needsAttention) return turn("person", "The task is waiting for your permission before it goes on.");
  if (row.running || row.runningTests || row.waitingForTests || (!row.draft && row.plan?.state === "running")) return turn("agent");
  if (row.latestReview?.status === "running") {
    return meridians(row, { label: "Reviewing…", now: "In review.", after: afterReview(row) });
  }
  // A draft at rest is nobody's turn, ready or not: it keeps until the person wants it. Two are not at rest: one
  // Meridian is starting, and one it took on and could not start, which nothing happens to until the person acts.
  const start = row.draft ? draftStart(row) : null;
  if (start && row.draftStart?.stayed?.why === "failed") return turn("person", start.says, start.label);
  if (start?.who === "meridian" && row.draftStart?.state === "starting") return turn("meridian", start.says, start.label);
  if (row.draft || row.landed || row.pr?.state === "merged") return turn(null);
  const resting = () => opts.unread ? turn("person", "The task replied.") : turn(null);
  if (row.id === "main" || row.kind === "project-chat") return resting();
  const asked = typeof row.waitingFor === "string" ? row.waitingFor.trim() : "";
  if (asked) return turn("person", asked);

  const status = row.automationPaused ? undefined : row.automationStatus;
  const step = automationStep(row, status);
  if (step) return meridians(row, step);
  if (status?.state === "stalled") return turn("person", status.detail ?? "Meridian could not go on with this task.", status.brief);
  if (status?.state === "held") return turn("person", `Meridian left the merge to you${status.detail ? `: ${status.detail}` : ""}.`);

  const open = row.pr?.state === "open" ? row.pr : null;
  // Each of these is settled before the recommendation means anything, and only by the person. A refused
  // commit is one of them here: while automation is about to send it back, the status above says so.
  if (open?.conflicted || open?.mergeError || row.hasLocalConflicts || row.commitFailure || row.offBranch) return turn("person");
  if (row.plan && (row.plan.state !== "completed" || row.plan.steps.some((step) => step.status === "failed"))) return turn("person");

  const action = recommendNextAction(recommendationStateForTask(rowRecommendationInput(row)));
  const base = action?.waits === "base";
  const waits = action?.action === "wait_for_checks" && (base || row.mergeWhenChecksPass || !open?.checks?.overdue);
  const stop = rowStopStanding(row);
  if (stop?.by === "automation") {
    const carries = Boolean(row.mergeWhenChecksPass || anyAutomationOn(row.automation?.values ?? {}));
    // The checks it stopped for are running again: the stop ends by itself when they pass.
    const rerun = waits && stop.kind === "checks_failed" && !stop.stale;
    if (carries ? !rerun : !stop.stale && (stop.kind === "no_checks" || (stop.kind === null && !stop.aboutChecks))) return turn("person", stop.stale ? "" : stop.reason);
  }
  if (waits) {
    return meridians(row, base ? baseWait(row, open?.checksOnBase?.base) : checksWait(row));
  }
  if (open || (row.commits ?? 0) > 0 || row.hasUncommitted) return turn("person");
  return resting();
}
