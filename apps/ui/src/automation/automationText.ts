import { AUTOMATION_DEFAULTS, AUTOMATION_KEYS, AUTOMATION_SETTING_NAMES, anyAutomationOn, isAutomationValue } from "../../../../shared/automation-settings.js";
import type {
  AutomationSettings, ResolvedAutomation, TaskAutomationPause, TaskAutomationStatus,
} from "../../../../shared/contracts/automation";
import { isNoAccountStop, type ReviewNextAction } from "../../../../shared/review-recommendation.js";

/* What a task's automation is, in words. One place, read by the task's Details line, the sidebar row and
 * their tests, so the two can never say different things about the same task. No React here. */

export { AUTOMATION_SETTING_NAMES };

/** The four things automation can do, in the order they happen to a task. */
export const AUTOMATION_ACTIONS = ["autoReview", "autoSendFindings", "autoResolveConflicts", "autoMerge"] as const;
export const AUTOMATION_HOLDS = ["holdUiChanges", "holdDeepLane"] as const;

/** One plain sentence per setting. */
export const AUTOMATION_SENTENCES: Record<keyof AutomationSettings, string> = {
  autoReview: "Starts a review when a task finishes a reply that committed work, and again after each fix.",
  autoSendFindings: "Sends a finished review’s findings back to the task. Blockers and warnings also sends warnings, until the third review; Blockers only sends when a blocker is open, with its warnings. Also sends back a commit that the project’s own checks refused, at most twice in a row.",
  autoResolveConflicts: "When a task’s pull request conflicts with its base, asks the task to resolve it, then reviews how it was resolved.",
  autoMerge: "Opens the pull request, waits for its checks, and merges a commit that a review approved.",
  autoStartDrafts: "A draft that waits for other tasks starts once they have merged; other drafts and releases wait for you. A chain of drafts can run while you are away, and it uses your accounts’ limits.",
  holdUiChanges: "Leaves a task that changed UI files for you to merge.",
  holdDeepLane: "Leaves a task on the Deep review lane for you to merge.",
  mergeWithoutChecks: "For a project that has no checks on GitHub. Off, Meridian does not merge a pull request that no checks ran on, and leaves it to you. On, it merges anyway, and a project whose checks failed to start merges too. Also applies to Ship & Merge.",
};

const VALUE_LABELS: Record<string, string> = {
  off: "Off", on: "On", blockers: "Blockers only", blockers_and_warnings: "Blockers and warnings",
};

export function automationValueLabel(value: string): string {
  return VALUE_LABELS[value] ?? value;
}

/** The choices of one setting, in the order they are offered. Turning sending on offers blockers and
 *  warnings first; a hold offers On first, because On is what it is unless someone changes it. */
export function automationChoices(key: keyof AutomationSettings): readonly string[] {
  if (key === "autoSendFindings") return ["off", "blockers_and_warnings", "blockers"];
  return key === "holdUiChanges" || key === "holdDeepLane" ? ["on", "off"] : ["off", "on"];
}

/** The settings as a task row carries them, or null when the row has none or they cannot be read.
 *  The list is polled from a Bridge that may be older or newer than this page. */
export function readResolvedAutomation(raw: unknown): ResolvedAutomation | null {
  if (!raw || typeof raw !== "object") return null;
  const { values, sources } = raw as { values?: unknown; sources?: unknown };
  if (!values || typeof values !== "object" || !sources || typeof sources !== "object") return null;
  for (const key of AUTOMATION_KEYS) {
    if (!isAutomationValue(key, (values as Record<string, unknown>)[key])) return null;
  }
  return raw as ResolvedAutomation;
}

export type AutomationTone = "off" | "on" | "manual" | "busy" | "waiting" | "paused" | "stopped" | "held";

export interface AutomationLine {
  readonly tone: AutomationTone;
  /** The one compact line. */
  readonly text: string;
  /** A stop's or a pause's reason, in full. */
  readonly reason?: string;
  /** What is automatic, when the line itself names the step that is left to the person. */
  readonly also?: string;
  /** A waiting line's own second sentence, when "merges once … is settled" would not say it. */
  readonly detail?: string;
}

/** The task's recommended next step, as the shared rule gave it and as its button is labelled on screen. */
export interface AutomationNextStep {
  readonly action: ReviewNextAction;
  /** The recommended button's own label, e.g. `Run Review`. */
  readonly label: string;
  /** The step cannot be taken yet (no reviewer model, conflicts in the copy): the button is another one. */
  readonly blocked?: boolean | undefined;
  /** No review has been made of the task at all. */
  readonly unreviewed?: boolean | undefined;
}

interface AutomationFacts {
  automation?: unknown;
  automationPaused?: TaskAutomationPause | null | undefined;
  automationStatus?: TaskAutomationStatus | undefined;
  /** A merge the person asked for is waiting for the pull request's checks. */
  mergeWhenChecksPass?: { since: string; head?: string | undefined } | null | undefined;
  /** What the shared rule recommends next for the task at rest. Only Details knows it; without it the line
   *  says what is automatic and nothing about what is not. */
  next?: AutomationNextStep | null | undefined;
}

const STATUS_WORDS: Record<TaskAutomationStatus["state"], string> = {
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

const SHORT_NAMES: Record<(typeof AUTOMATION_ACTIONS)[number], string> = {
  autoReview: "review", autoSendFindings: "send findings back", autoResolveConflicts: "resolve conflicts", autoMerge: "merge",
};

/** The steps automation can take, each with the setting that takes it and what the step is called when that
 *  setting is off. Every other recommendation (decide, check the work, the checks) is never automatic, and
 *  its own card says so. */
const MANUAL_STEPS: Partial<Record<ReviewNextAction, { setting: (typeof AUTOMATION_ACTIONS)[number]; words: string }>> = {
  run_review: { setting: "autoReview", words: "Review is manual" },
  re_review: { setting: "autoReview", words: "Review is manual" },
  send_findings: { setting: "autoSendFindings", words: "Sending findings is manual" },
  resolve_conflicts: { setting: "autoResolveConflicts", words: "Resolving conflicts is manual" },
  ship_merge: { setting: "autoMerge", words: "Merge is manual" },
};

/** “Review is manual: press Run Review”, when the recommended step is one the settings leave to the person.
 *  Null when the step's setting is on in any form (automation may be about to take it, or has a reason of
 *  its own not to), and when the button to press is not the step's own. */
function manualStep(values: AutomationSettings, next: AutomationNextStep | null | undefined): string | null {
  const step = next && !next.blocked ? MANUAL_STEPS[next.action] : undefined;
  if (!next || !step || !next.label || values[step.setting] !== "off") return null;
  // An unreviewed Fast-lane task may be shipped by a person, but automatic review reviews it first.
  if (next.action === "ship_merge" && next.unreviewed && values.autoReview !== "off") return null;
  return `${step.words}: press ${next.label}`;
}

/** “You stopped the task.” → “you stopped the task”, to follow “Paused:”. */
function afterColon(reason: string): string {
  const text = reason.trim().replace(/\.$/, "");
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** What is automatic for a task, said in one line: off, what is on, what it is doing or waiting for,
 *  why it is not going on, or which step is left to the person. */
export function automationLine(task: AutomationFacts): AutomationLine {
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
  const on = AUTOMATION_ACTIONS.filter((key) => values[key] !== "off").map((key) => SHORT_NAMES[key]);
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
 */
export function automationStopRowLabel(reason: string): string {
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

/** What the settings come to for a task, and nothing about what the task is doing: the strip under the
 *  answer card in Details. Why automation is not going on, and what to press, are the card's to say. */
export function automationSettingsLine(task: Pick<AutomationFacts, "automation" | "automationPaused">): { tone: "off" | "on" | "paused"; text: string } {
  const resolved = readResolvedAutomation(task.automation);
  const values = resolved?.values ?? AUTOMATION_DEFAULTS;
  const on = AUTOMATION_ACTIONS.filter((key) => values[key] !== "off").map((key) => SHORT_NAMES[key]);
  if (!on.length) return { tone: "off", text: "Automation off" };
  if (task.automationPaused) return { tone: "paused", text: "Automation paused" };
  return { tone: "on", text: `Automatic: ${on.join(", ")}` };
}

/** Whether automation may act for the task: something is on and nothing has paused or stopped it. */
export function automationActive(task: AutomationFacts): boolean {
  const resolved = readResolvedAutomation(task.automation);
  return Boolean(resolved && anyAutomationOn(resolved.values) && !task.automationPaused);
}

/** The row and Details use the same conditions as the executor. Holds alone cannot wake a stop. */
export function automationRecoveryText(task: AutomationFacts, openPr: number | undefined): string | null {
  const pause = task.automationPaused;
  const cause = pause?.cause;
  if (pause?.by === "automation" && pause.commitRefused) return "Automation resumes once the task’s changes are committed.";
  if (pause?.by !== "automation" || !cause || cause.pr !== openPr) return null;
  const resolved = readResolvedAutomation(task.automation);
  if (!resolved) return null;
  // The merge the person asked for goes on when the checks pass, whatever the settings are.
  if (cause.kind === "checks_failed" && task.mergeWhenChecksPass) return "The merge you asked for goes on once Meridian confirms that each failed check has passed.";
  if (cause.kind === "checks_timeout" && task.mergeWhenChecksPass) return "The merge you asked for goes on once Meridian confirms the checks have passed.";
  if (cause.kind === "no_checks" && task.mergeWhenChecksPass) return "The merge you asked for goes on if checks appear and pass.";
  if (!anyAutomationOn(resolved.values)) return "Automation is off. Turn on an automatic action to check again.";
  if (cause.kind === "conflict") return "Automation resumes once GitHub confirms this pull request has no conflicts.";
  if (cause.kind === "checks_failed") return "Automation resumes once Meridian confirms that each failed check has passed.";
  if (cause.kind === "checks_timeout") return "Automation resumes once Meridian confirms the checks have passed.";
  if (cause.kind === "no_checks") return "Automation resumes if checks appear on this pull request.";
  return null;
}

/** The words for a task's row when a person paused its automation (Stop, or Pause in Details): the reason,
 *  short enough for the row, and the whole of it for the tooltip. Null when nothing is paused that way, or
 *  when every setting is off and there is nothing for the pause to hold. */
export function automationPauseWords(task: AutomationFacts): { label: string; detail: string } | null {
  const line = automationLine(task);
  if (line.tone !== "paused" || !line.reason) return null;
  const words = afterColon(line.reason);
  return {
    // The words of the line in Details, which fit a row. “Paused by you.” is already the whole sentence.
    label: /^paused\b/i.test(words) ? words.charAt(0).toUpperCase() + words.slice(1) : `Paused: ${words}`,
    detail: `Automation is paused for this task. ${line.reason.trim().replace(/\.?$/, ".")} Resume it in Details when you want it to carry on.`,
  };
}

/** The reason automation stopped itself for a task, when it did. A pause the person made is not a stop. */
export function automationStopReason(task: AutomationFacts): string | null {
  return task.automationPaused?.by === "automation" ? task.automationPaused.reason : null;
}
