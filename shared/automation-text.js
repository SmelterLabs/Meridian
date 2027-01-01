// @ts-check
/**
 * What a task's automation is, in words: the line that names it, and the few words a stop has on a row. Read by
 * the cockpit and by the Bridge, whose notifications say what the task's card says. Plain JavaScript with a
 * hand-written `automation-text.d.ts` beside it, like `task-turn.js`.
 */
import { AUTOMATION_DEFAULTS, AUTOMATION_KEYS, AUTOMATION_SETTING_NAMES, anyAutomationOn, isAutomationValue, leavesMergeHereOnly } from "./automation-settings.js";
import { isNoAccountStop } from "./review-recommendation.js";

/** The four things automation can do, in the order they happen to a task.
 *  @type {typeof import("./automation-text.js").AUTOMATION_ACTIONS} */
export const AUTOMATION_ACTIONS = ["autoReview", "autoSendFindings", "autoResolveConflicts", "autoMerge"];

/** The settings as a task row carries them, or null when the row has none or they cannot be read.
 *  The list is polled from a Bridge that may be older or newer than this page.
 *  @param {any} raw @returns {import("./contracts/automation.js").ResolvedAutomation | null} */
export function readResolvedAutomation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { values, sources } = raw;
  if (!values || typeof values !== "object" || !sources || typeof sources !== "object") return null;
  for (const key of AUTOMATION_KEYS) {
    if (!isAutomationValue(key, values[key])) return null;
  }
  return raw;
}

/**
 * “Hold UI changes” is on for this task only: which setting leaves a merge to the person, and where it was
 * set. "Only" is said where it is true: a task whose own choice is what it would follow anyway is not told so.
 * @param {import("./contracts/automation.js").ResolvedAutomation} resolved
 * @param {import("./contracts/automation.js").MergeHoldingSetting} setting
 */
export function mergeLeftBySetting(resolved, setting) {
  const from = resolved.sources[setting];
  const where = from === "task" ? ` for this task${leavesMergeHereOnly(resolved, setting) ? " only" : ""}`
    : from === "project" ? " for this project" : " in the general settings";
  return `“${AUTOMATION_SETTING_NAMES[setting]}” is ${resolved.values[setting]}${where}`;
}

const STATUS_WORDS = {
  looking: "Looking at the finished work",
  review_queue: "In line for a review",
  reviewing: "Reviewing automatically",
  sending: "Sending findings back",
  sending_checks: "Sending failed checks back",
  sending_commit: "Sending the refused commit back",
  resolving: "Resolving conflicts",
  opening_pr: "Opening the pull request",
  waiting_checks: "Waiting for checks",
  waiting_base: "Waiting for the base branch",
  merging: "Merging",
  held: "Ready to merge, held",
  stalled: "Stopped",
};

/** What each of them is called in a list. */
export const AUTOMATION_SHORT_NAMES = {
  autoReview: "review", autoSendFindings: "send findings back", autoResolveConflicts: "resolve conflicts", autoMerge: "merge",
};

/** The steps automation can take, each with the setting that takes it and what the step is called when that
 *  setting is off. Every other recommendation (decide, check the work, the checks) is never automatic, and
 *  its own card says so.
 *  @type {Partial<Record<import("./review-recommendation.js").ReviewNextAction, { setting: (typeof AUTOMATION_ACTIONS)[number], words: string }>>} */
const MANUAL_STEPS = {
  run_review: { setting: "autoReview", words: "Review is manual" },
  re_review: { setting: "autoReview", words: "Review is manual" },
  send_findings: { setting: "autoSendFindings", words: "Sending findings is manual" },
  resolve_conflicts: { setting: "autoResolveConflicts", words: "Resolving conflicts is manual" },
  ship_merge: { setting: "autoMerge", words: "Merge is manual" },
};

/** “Review is manual: press Run Review”, when the recommended step is one the settings leave to the person.
 *  Null when the step's setting is on in any form (automation may be about to take it, or has a reason of
 *  its own not to), and when the button to press is not the step's own.
 *  @param {import("./contracts/automation.js").AutomationSettings} values @param {import("./automation-text.js").AutomationNextStep | null | undefined} next */
function manualStep(values, next) {
  const step = next && !next.blocked ? MANUAL_STEPS[next.action] : undefined;
  if (!next || !step || !next.label || values[step.setting] !== "off") return null;
  // An unreviewed Fast-lane task may be shipped by a person, but automatic review reviews it first.
  if (next.action === "ship_merge" && next.unreviewed && values.autoReview !== "off") return null;
  return `${step.words}: press ${next.label}`;
}

/** “You stopped the task.” → “you stopped the task”, to follow “Paused:”.
 *  @param {string} reason */
export function afterColon(reason) {
  const text = reason.trim().replace(/\.$/, "");
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** What is automatic for a task, said in one line: off, what is on, what it is doing or waiting for,
 *  why it is not going on, or which step is left to the person.
 *  @param {import("./automation-text.js").AutomationFacts} task @returns {import("./automation-text.js").AutomationLine} */
export function automationLine(task) {
  const resolved = readResolvedAutomation(task.automation);
  const values = resolved?.values ?? AUTOMATION_DEFAULTS;
  const paused = task.automationPaused;
  if (paused && paused.by === "automation") return { tone: "stopped", text: `Stopped: ${paused.reason}`, reason: paused.reason };
  // A merge the person asked for waits whatever the settings are: it is theirs, not a setting's.
  const waitsToMerge = Boolean(task.mergeWhenChecksPass) && !paused;
  if (!anyAutomationOn(values) && !waitsToMerge) return { tone: "off", text: "Automation off" };
  if (paused) return { tone: "paused", text: `Paused: ${afterColon(paused.reason)}`, reason: paused.reason };
  const status = task.automationStatus;
  if (status && STATUS_WORDS[status.state]) {
    if (status.state === "held") {
      return { tone: "held", text: `Ready to merge, held: ${status.detail ?? "a hold is on"}`, ...(status.detail ? { reason: status.detail } : {}) };
    }
    if (status.state === "stalled") {
      return { tone: "stopped", text: `Stopped: ${status.detail ?? "Meridian could not go on."}`, ...(status.detail ? { reason: status.detail } : {}) };
    }
    if (status.state === "waiting_checks") {
      return { tone: "waiting", text: STATUS_WORDS.waiting_checks, ...(status.detail ? { reason: status.detail } : {}) };
    }
    // The failed check fails on the base too: the task waits for that branch, and nobody is asked anything.
    if (status.state === "waiting_base") {
      const branch = status.detail ?? "the base branch";
      return {
        tone: "waiting", text: status.detail ? `Waiting for ${status.detail}` : STATUS_WORDS.waiting_base, reason: "the failed check fails there too",
        detail: `The failed check fails on ${branch} too, so it is not this change. Carries on by itself once ${branch} passes.`,
      };
    }
    return { tone: "busy", text: STATUS_WORDS[status.state] };
  }
  if (waitsToMerge) return { tone: "waiting", text: STATUS_WORDS.waiting_checks, reason: "its checks are still running" };
  const on = AUTOMATION_ACTIONS.filter((key) => values[key] !== "off").map((key) => AUTOMATION_SHORT_NAMES[key]);
  const automatic = `Automatic: ${on.join(", ")}`;
  // Something is on, and the step the task waits for is not: say whose move it is before what is automatic,
  // or the line reads as if Meridian were about to carry on.
  const manual = on.length ? manualStep(values, task.next) : null;
  return manual ? { tone: "manual", text: manual, also: automatic } : { tone: "on", text: automatic };
}

/** The longest words a task's row shows whole at the sidebar's usual width. */
const ROW_WORDS_MAX = 34;
/**
 * What a task's row says for a stop automation made for a reason the task's own state does not show.
 * A row has room for a few words, and a stop's reason is a sentence or several (which account ran out,
 * and what to do about each). The row names the trouble in the few words that fit; the whole reason is the
 * row's tooltip and the first thing the card in Details says. A reason that is short enough is said as it is.
 * @param {string} reason
 */
export function automationStopRowLabel(reason) {
  const said = reason.trim().replace(/\.$/, "");
  if (isNoAccountStop(said)) return "No account left";
  if (/^The review could not run\b/i.test(said)) return "Review could not run";
  if (/^The review was cancell?ed\b/i.test(said)) return "Review cancelled";
  if (/^The checks of pull request #\d+ had not finished\b/i.test(said)) return "Checks did not finish";
  if (/^The checks of pull request #\d+ could not be read\b/i.test(said)) return "Checks could not be read";
  if (/^No checks ran on pull request #\d+\b/i.test(said)) return "No checks ran";
  if (/\banswered the findings without a new commit\b/i.test(said)) return "Task replied · no new commit";
  if (/^The review failed twice\b/i.test(said)) return "Review failed twice";
  const whole = `Automation stopped: ${said}`;
  return whole.length <= ROW_WORDS_MAX ? whole : "Automation stopped";
}

/** Whether automation may act for the task: something is on and nothing has paused or stopped it.
 *  @param {import("./automation-text.js").AutomationFacts} task */
export function automationActive(task) {
  const resolved = readResolvedAutomation(task.automation);
  return Boolean(resolved && anyAutomationOn(resolved.values) && !task.automationPaused);
}
