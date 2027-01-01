import type { AutomationSettings, MergeHoldingSetting, ResolvedAutomation, TaskAutomationPause, TaskAutomationStatus } from "./contracts/automation.js";
import type { ReviewNextAction } from "./review-recommendation.js";

export declare const AUTOMATION_ACTIONS: readonly ["autoReview", "autoSendFindings", "autoResolveConflicts", "autoMerge"];
export declare const AUTOMATION_SHORT_NAMES: Readonly<Record<(typeof AUTOMATION_ACTIONS)[number], string>>;

export declare function readResolvedAutomation(raw: unknown): ResolvedAutomation | null;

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

export interface AutomationFacts {
  automation?: unknown;
  automationPaused?: TaskAutomationPause | null | undefined;
  automationStatus?: TaskAutomationStatus | undefined;
  /** A merge the person asked for is waiting for the pull request's checks. */
  mergeWhenChecksPass?: { since: string; head?: string | undefined } | null | undefined;
  /** What the shared rule recommends next for the task at rest. Only Details knows it; without it the line
   *  says what is automatic and nothing about what is not. */
  next?: AutomationNextStep | null | undefined;
}

export declare function mergeLeftBySetting(resolved: ResolvedAutomation, setting: MergeHoldingSetting): string;
export declare function afterColon(reason: string): string;
export declare function automationLine(task: AutomationFacts): AutomationLine;
export declare function automationStopRowLabel(reason: string): string;
export declare function automationActive(task: AutomationFacts): boolean;
