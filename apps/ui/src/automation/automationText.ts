import { AUTOMATION_DEFAULTS, AUTOMATION_SETTING_NAMES, anyAutomationOn } from "../../../../shared/automation-settings.js";
import {
  afterColon, AUTOMATION_ACTIONS, AUTOMATION_SHORT_NAMES, automationActive, automationLine, automationStopRowLabel, readResolvedAutomation,
  type AutomationFacts,
} from "../../../../shared/automation-text.js";
import type { AutomationSettings } from "../../../../shared/contracts/automation";

/* What a task's automation is, in words. One place, read by the task's Details line, the sidebar row and
 * their tests, so the two can never say different things about the same task. What the Bridge says too (the
 * line, and a stop's few words) is shared code. No React here. */

export { AUTOMATION_ACTIONS, AUTOMATION_SETTING_NAMES, automationActive, automationLine, automationStopRowLabel, readResolvedAutomation };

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

/** What the settings come to for a task, and nothing about what the task is doing: the strip under the
 *  answer card in Details. Why automation is not going on, and what to press, are the card's to say. */
export function automationSettingsLine(task: Pick<AutomationFacts, "automation" | "automationPaused">): { tone: "off" | "on" | "paused"; text: string } {
  const resolved = readResolvedAutomation(task.automation);
  const values = resolved?.values ?? AUTOMATION_DEFAULTS;
  const on = AUTOMATION_ACTIONS.filter((key) => values[key] !== "off").map((key) => AUTOMATION_SHORT_NAMES[key]);
  if (!on.length) return { tone: "off", text: "Automation off" };
  if (task.automationPaused) return { tone: "paused", text: "Automation paused" };
  return { tone: "on", text: `Automatic: ${on.join(", ")}` };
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
