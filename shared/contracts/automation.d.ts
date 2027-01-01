/** Settings that let Meridian finish a task a person started, and start a draft that waited for others. Rules: `shared/automation-settings.js`. */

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
  /** Start a draft once every task it was filed to wait for has merged. Rules: `shared/draft-start.js`. */
  autoStartDrafts: AutomationToggle;
  /** With `autoMerge` on: leave a task that changed UI files for a person to merge. */
  holdUiChanges: AutomationToggle;
  /** With `autoMerge` on: leave a task on the Deep review lane for a person to merge. */
  holdDeepLane: AutomationToggle;
  /** Let a merge nobody is watching go ahead when GitHub reports no checks for the pull request. Only a
   *  project can turn it on: an install and a task always have it `off`. */
  mergeWithoutChecks: AutomationToggle;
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
  /** For each setting the task chose itself: what it would follow without that choice. Absent when it chose none. */
  inherited?: Partial<AutomationSettings>;
}

/** The settings that can leave an approved task's merge to a person. */
export type MergeHoldingSetting = "autoMerge" | "holdUiChanges" | "holdDeepLane";

/**
 * Why automation stopped itself, saved only for the stops GitHub can later show to be over, with the
 * pull request and the commit they were about. A pause that has one is lifted by Meridian when GitHub
 * shows, for the same pull request at the task's latest commit, that the cause is gone. A pause without
 * one is never lifted by anything but a person.
 */
export type TaskAutomationPauseCause =
  /** Checks of the pull request finished and at least one did not succeed. `failed` names them. */
  | { kind: "checks_failed"; pr: number; head: string; failed: string[] }
  /** Checks of the pull request had not finished within the wait limit. */
  | { kind: "checks_timeout"; pr: number; head: string }
  /** GitHub reported no checks at all for the commit, and the project does not allow a merge without them. */
  | { kind: "no_checks"; pr: number; head: string }
  /** The pull request still conflicted with its base after the automatic attempts to resolve it. */
  | { kind: "conflict"; pr: number; head: string };

/** Automation is stopped for one task until it is resumed. */
export interface TaskAutomationPause {
  /** One line saying why. */
  reason: string;
  /** ISO time the pause was set. */
  at: string;
  /** `automation`: it stopped itself because it could not go on, and the reason says why. Absent or
   *  `person`: the person paused it, by a message, Stop or the Pause button. */
  by?: "person" | "automation";
  /** Only with `by: "automation"`: the cause, when it is one that can be seen to be over. */
  cause?: TaskAutomationPauseCause;
  /** Only with `by: "automation"`: it stopped over a commit that was refused. Meridian lifts it when the task's
   *  changes are committed, or when nothing is left to commit. */
  commitRefused?: true;
}

/** What automation is doing for a task right now, or that it stopped doing it. While a task has one, and it
 *  is neither `held` nor `stalled`, the next step is Meridian's and nothing is asked of a person
 *  (`shared/task-turn.js`). Not saved: it is what the running Bridge last did or is waiting for. After a
 *  restart every task that automation will look at is `looking` until it has been looked at. */
export interface TaskAutomationStatus {
  state:
    /** A reply, a review or a check ended and automation has not decided the next step yet. */
    | "looking"
    /** In line for a review: as many run at once as automation allows. `ahead` says how many joined before it. */
    | "review_queue"
    /** Starting a review; the review itself shows on the task once it runs. */
    | "reviewing"
    /** Sending a review's findings, a pull request's failed checks, or a refused commit back to the task. */
    | "sending" | "sending_checks" | "sending_commit"
    | "resolving" | "opening_pr" | "waiting_checks" | "waiting_base" | "merging"
    /** Ready to merge, and a hold, or automatic merging being off, leaves the merge to the person. */
    | "held"
    /** Automation could not go on, or made no progress: the next step is the person's. `detail` says why. */
    | "stalled";
  /** One short line for `waiting_checks` (what it waits for), `waiting_base` (the branch) and `held` (why,
   *  with the setting and where it was set); a whole sentence for `stalled` (why it is the person's now). */
  detail?: string;
  /** Only with `held`: the setting that leaves the merge to the person, when it is a setting. */
  setting?: MergeHoldingSetting;
  /** Only with `stalled`: the same reason in the few words a task's row has room for. */
  brief?: string;
  /** Only with `review_queue`: the tasks in line before this one. 0 is next. */
  ahead?: number;
  /** Only with `looking`: the step the look is about to take, where the task's row settles it. `checks` is
   *  looking into failed checks, which may be run again, sent back or left to the person. */
  next?: "review" | "send" | "send_commit" | "resolve" | "checks" | "merge";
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
