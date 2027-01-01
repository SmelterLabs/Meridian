import type {
  AutomationOverrides,
  AutomationSettings,
  MergeHoldingSetting,
  ResolvedAutomation,
  TaskAutomationPause,
  TaskAutomationPauseCause,
} from "./contracts/automation.js";

export declare const AUTOMATION_VALUES: { readonly [K in keyof AutomationSettings]: readonly AutomationSettings[K][] };
export declare const AUTOMATION_KEYS: readonly (keyof AutomationSettings)[];
/** The settings only a project can change. Everywhere else they are at their default. */
export declare const PROJECT_ONLY_AUTOMATION_KEYS: readonly (keyof AutomationSettings)[];
export declare const AUTOMATION_DEFAULTS: Readonly<AutomationSettings>;
export declare const AUTO_SEND_FINDINGS_FIRST_CHOICE: "blockers_and_warnings";
export declare const AUTOMATION_SETTING_NAMES: Readonly<Record<keyof AutomationSettings, string>>;
export declare const MAX_AUTOMATION_PAUSE_REASON: number;

export declare function isAutomationValue(key: string, value: unknown): boolean;
/** An error sentence for overrides a client sent, or `null` when they are acceptable. `project`: they are a
 *  project's, the only place a setting of `PROJECT_ONLY_AUTOMATION_KEYS` may be turned on. */
export declare function automationInputError(raw: unknown, options?: { allowNull?: boolean; project?: boolean }): string | null;
/** Saved overrides, read leniently: absent stays absent, unreadable becomes the safe value. */
export declare function readStoredAutomation(raw: unknown): AutomationOverrides;
/** Overrides without the settings that only a project can change. */
export declare function withoutProjectOnly(overrides: AutomationOverrides): AutomationOverrides;
/** The install-wide values with every key present. */
export declare function readGlobalAutomation(raw: unknown): AutomationSettings;
/** Task, then project, then install. */
export declare function resolveAutomation(levels: { global?: unknown; project?: unknown; task?: unknown }): ResolvedAutomation;
/** Whether the task's own choice alone leaves its merge to the person. */
export declare function leavesMergeHereOnly(resolved: ResolvedAutomation | null | undefined, setting: MergeHoldingSetting): boolean;
export declare function readAutomationPause(raw: unknown): TaskAutomationPause | undefined;
export declare const MAX_PAUSE_CAUSE_CHECKS: number;
/** The saved cause of a stop automation made; `undefined` unless every part of it can be read. */
export declare function readAutomationPauseCause(raw: unknown): TaskAutomationPauseCause | undefined;
export declare function automationPauseReason(raw: unknown): string;
/** Whether any setting is on that could make Meridian act for a task that has started. */
export declare function anyAutomationOn(settings: AutomationOverrides): boolean;
