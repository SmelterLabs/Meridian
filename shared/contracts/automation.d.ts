/** Settings that let Meridian finish a task a person started. Rules: `shared/automation-settings.js`. */

export type AutomationToggle = "off" | "on";

/** Which findings of a finished review are sent back to the task unasked. Nits never are. */
export type AutoSendFindings = "off" | "blockers" | "blockers_and_warnings";

export interface AutomationSettings {
  /** Review a task's committed work when a review is the recommended next step. */
  autoReview: AutomationToggle;
  autoSendFindings: AutoSendFindings;
  /** Resolve a pull request's conflicts with its base when that is the recommended next step. */
  autoResolveConflicts: AutomationToggle;
  /** Merge a task when merging is the recommended next step. */
  autoMerge: AutomationToggle;
  /** With `autoMerge` on: leave a task that changed UI files for a person to merge. */
  holdUiChanges: AutomationToggle;
  /** With `autoMerge` on: leave a task on the Deep review lane for a person to merge. */
  holdDeepLane: AutomationToggle;
}

/** What one level saved. A missing key inherits from the level above. */
export type AutomationOverrides = Partial<AutomationSettings>;

/** A write to a project's or task's overrides: a missing key is unchanged, `null` inherits again. */
export type AutomationPatch = { [K in keyof AutomationSettings]?: AutomationSettings[K] | null };

/** Where a resolved value was saved. `global` also covers the built-in default. */
export type AutomationSource = "task" | "project" | "global";

export interface ResolvedAutomation {
  values: AutomationSettings;
  sources: { [K in keyof AutomationSettings]: AutomationSource };
}

/** Automation is stopped for one task until it is resumed. */
export interface TaskAutomationPause {
  /** One line saying why. */
  reason: string;
  /** ISO time the pause was set. */
  at: string;
  /** `automation`: it stopped itself because it could not go on, and the reason says why. Absent or
   *  `person`: the person paused it, by a message, Stop or the Pause button. */
  by?: "person" | "automation";
}

/** What automation is doing for a task right now, for the task's own screen. Not saved: it is what the
 *  running Bridge last did or is waiting for, and is gone after a restart until the task is looked at again. */
export interface TaskAutomationStatus {
  state: "reviewing" | "sending" | "resolving" | "opening_pr" | "waiting_checks" | "merging" | "held";
  /** One short line for `waiting_checks` (what it waits for) and `held` (which hold). */
  detail?: string;
}

/** `POST /project-chat/automation`. */
export interface TaskAutomationRequest {
  project: string;
  session: string;
  automation: AutomationPatch;
}

/** `POST /project-chat/automation/pause`. `paused: false` resumes. */
export interface TaskAutomationPauseRequest {
  project: string;
  session: string;
  paused: boolean;
  reason?: string;
}

/** The names the settings go by wherever a person reads them: Settings, a task's screen, the transcript. */
export type AutomationSettingName = Record<keyof AutomationSettings, string>;

/** Answer of both task routes. */
export interface TaskAutomationResponse {
  ok: true;
  /** The task's own overrides after the write. */
  overrides: AutomationOverrides;
  automation: ResolvedAutomation;
  automationPaused: TaskAutomationPause | null;
}
