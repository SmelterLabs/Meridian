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

/** Whether the task finished a turn after its automation was paused: what makes a stop with no saved cause
 *  a thing of the past.
 *  @param {import("./task-turn.js").TurnRow} row */
export function rowWorkedSince(row) {
  const paused = Date.parse(row.automationPaused?.at ?? "");
  const turned = Date.parse(row.lastTurnAt ?? "");
  return !row.running && Number.isFinite(paused) && Number.isFinite(turned) && turned > paused;
}

/** The recommendation's input as a task's row alone gives it.
 *  @param {import("./task-turn.js").TurnRow} row */
export function rowRecommendationInput(row) {
  const open = row.pr?.state === "open" ? row.pr : null;
  return {
    commits: row.commits ?? 0, pr: open, review: row.latestReview, lane: row.reviewLaneOverride ?? row.suggestedLane,
    workUnknown: Boolean(row.workUnknown), hasUncommitted: row.hasUncommitted, hasLocalConflicts: row.hasLocalConflicts,
    offBranch: Boolean(row.offBranch), taskRunning: row.running, merging: Boolean(row.merging),
    repliedAfterSendBack: row.latestReview?.repliedAfterSendBack, mergeWaiting: Boolean(row.mergeWhenChecksPass),
    replied: typeof row.lastAssistantMessageId === "string" && row.lastAssistantMessageId.trim().length > 0,
    done: row.done === true || (Boolean(row.landed) && row.done !== false),
  };
}

/** What Meridian is doing in each state it can be in, and what comes after it. `held` and `stalled` are not
 *  here: they are the person's. */
const PHASES = Object.freeze({
  looking: ["Meridian is looking at the finished work.", "It then takes the next step, or leaves it to you."],
  review_queue: ["", "The review starts when a running one ends."],
  reviewing: ["Meridian is starting a review of this task.", "What the review finds is shown here when it finishes."],
  sending: ["Meridian is sending the review's findings back to the task.", "The task works on them, and its fix is reviewed."],
  sending_checks: ["Meridian is sending the failed checks back to the task.", "The task fixes the cause, and the checks run again."],
  sending_commit: ["Meridian is sending the refused commit back to the task.", "The task fixes the cause and commits again."],
  resolving: ["Meridian is asking the task to settle the clash with newer work.", "How it settled it is checked before anything merges."],
  opening_pr: ["Meridian is opening the pull request.", "It merges once the checks pass."],
  waiting_checks: ["Waiting for this pull request's checks.", "When they pass, Meridian merges it."],
  waiting_base: ["", "Meridian carries on when its checks pass."],
  merging: ["Meridian is merging this task.", "The task is finished when the merge is through."],
});

/** "Next in line for a review." or "In line for a review, 2 tasks ahead." @param {number | undefined} ahead */
export function reviewLineText(ahead) {
  return ahead ? `In line for a review, ${ahead} task${ahead === 1 ? "" : "s"} ahead.` : "Next in line for a review.";
}

/**
 * What Meridian is doing for the task and what comes next, or `null` when the status leaves the next step to
 * the person, or is one this version does not know.
 * @param {import("./contracts/automation.js").TaskAutomationStatus | null | undefined} status
 * @param {boolean} [merges] whether Meridian merges once the checks it waits for have passed
 * @returns {{ doing: string, next: string } | null}
 */
export function automationPhase(status, merges = true) {
  if (!status || !Object.hasOwn(PHASES, status.state)) return null;
  const [doing, next] = /** @type {Record<string, [string, string]>} */ (/** @type {unknown} */ (PHASES))[status.state];
  if (status.state === "review_queue") return { doing: reviewLineText(status.ahead), next };
  if (status.state === "waiting_base") return { doing: `Waiting for ${status.detail || "the base branch"} to pass.`, next };
  if (status.state === "waiting_checks" && !merges) return { doing, next: "Meridian carries on when they finish." };
  return { doing, next };
}

/** @param {"agent" | "meridian" | "person" | null} who @param {string} [says] @returns {import("./task-turn.js").TaskTurn} */
function turn(who, says = "") {
  return { who, says };
}

/**
 * Whose turn it is. `person` means that nothing will happen until the person acts; `null` that nothing is
 * owed by anyone (a draft, a finished task, a chat at rest). `says` is what comes next for `meridian`, and
 * for `person` the reason where Meridian gave the task back.
 *
 * Order: what is running now, then a question only the person can answer, then what automation says it has
 * in hand, then what the task's own state needs.
 * @param {import("./task-turn.js").TurnRow} row
 * @param {{ unread?: boolean }} [opts] `unread`: the last reply of a task with no work to act on was not read
 * @returns {import("./task-turn.js").TaskTurn}
 */
export function taskTurn(row, opts = {}) {
  if (row.done === true || (row.landed && row.done !== false)) return turn(null);
  if (row.merging) return turn("meridian", "Meridian is merging this task. The task is finished when the merge is through.");
  if (row.needsAttention) return turn("person", "The task is waiting for your permission before it goes on.");
  if (row.running || row.runningTests || row.waitingForTests || (!row.draft && row.plan?.state === "running")) return turn("agent");
  if (row.latestReview?.status === "running") return turn("meridian", "A review of this task is running. What it finds is shown here when it finishes.");
  if (row.draft || row.landed || row.pr?.state === "merged") return turn(null);
  const resting = () => opts.unread ? turn("person", "The task replied.") : turn(null);
  if (row.id === "main" || row.kind === "project-chat") return resting();
  const asked = typeof row.waitingFor === "string" ? row.waitingFor.trim() : "";
  if (asked) return turn("person", asked);

  const status = row.automationPaused ? undefined : row.automationStatus;
  const phase = automationPhase(status, Boolean(row.mergeWhenChecksPass || row.automation?.values.autoMerge === "on"));
  if (phase) return turn("meridian", `${phase.doing} ${phase.next}`);
  if (status?.state === "stalled") return turn("person", status.detail ?? "Meridian could not go on with this task.");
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
    if (carries ? !rerun : !stop.stale && stop.kind === null && !stop.aboutChecks) return turn("person", stop.stale ? "" : stop.reason);
  }
  if (waits) {
    if (base) return turn("meridian", `Waiting for ${open?.checksOnBase?.base || "the base branch"} to pass. Meridian carries on when its checks pass.`);
    return turn("meridian", `Waiting for this pull request's checks. ${row.mergeWhenChecksPass ? "When they pass, Meridian merges it." : "When they pass, the merge is yours to press."}`);
  }
  if (open || (row.commits ?? 0) > 0) return turn("person");
  return resting();
}
