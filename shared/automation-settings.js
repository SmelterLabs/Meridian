// @ts-check
/**
 * The settings that let Meridian finish a task a person started, and start a draft a person filed to wait
 * for other tasks once those have merged: what each may be, what it is when nothing is saved, and how the
 * three places it can be saved (a task, its project, the install) resolve to one value. Imported by the Bridge and the cockpit alike; plain JavaScript with a
 * hand-written `automation-settings.d.ts` beside it, like `review-recommendation.js`.
 *
 * Nothing here acts. This file only answers "what is this setting for this task, and who said so".
 *
 * Three rules hold everywhere:
 * - Nothing saved means nothing is automated: the five actions are off, the two holds are on, and a pull
 *   request without checks is not merged.
 * - A saved value that cannot be read is the safe one, never an inherited one. A task whose
 *   override is damaged must not pick up "on" from its project.
 * - `mergeWithoutChecks` is a fact about one repository, so only a project can turn it on. What the install
 *   or a task says of it is not read (`PROJECT_ONLY_AUTOMATION_KEYS`).
 */

/** Every setting, with its allowed values. The first value of each list is the safe one. */
export const AUTOMATION_VALUES = Object.freeze({
  autoReview: Object.freeze(["off", "on"]),
  autoSendFindings: Object.freeze(["off", "blockers", "blockers_and_warnings"]),
  autoResolveConflicts: Object.freeze(["off", "on"]),
  autoMerge: Object.freeze(["off", "on"]),
  autoStartDrafts: Object.freeze(["off", "on"]),
  // A hold stops an automatic merge, so the safe value of a hold is "on".
  holdUiChanges: Object.freeze(["on", "off"]),
  holdDeepLane: Object.freeze(["on", "off"]),
  mergeWithoutChecks: Object.freeze(["off", "on"]),
});

export const AUTOMATION_KEYS = Object.freeze(
  /** @type {(keyof typeof AUTOMATION_VALUES)[]} */ (Object.keys(AUTOMATION_VALUES)),
);

/** The settings only a project can change. Everywhere else they are at their default. */
export const PROJECT_ONLY_AUTOMATION_KEYS = Object.freeze(
  /** @type {(keyof typeof AUTOMATION_VALUES)[]} */ (["mergeWithoutChecks"]),
);

/** @param {string} key */
function isProjectOnly(key) {
  return /** @type {readonly string[]} */ (PROJECT_ONLY_AUTOMATION_KEYS).includes(key);
}

/** What every setting is on an install that has saved nothing. Also the safe value of each. */
export const AUTOMATION_DEFAULTS = Object.freeze({
  autoReview: "off",
  autoSendFindings: "off",
  autoResolveConflicts: "off",
  autoMerge: "off",
  autoStartDrafts: "off",
  holdUiChanges: "on",
  holdDeepLane: "on",
  mergeWithoutChecks: "off",
});

/** What each setting is called wherever a person reads it: Settings, a task's screen and the line the
 *  Bridge adds to a transcript when it acts. One list, so the three cannot drift apart. */
export const AUTOMATION_SETTING_NAMES = Object.freeze({
  autoReview: "Review automatically",
  autoSendFindings: "Send findings automatically",
  autoResolveConflicts: "Resolve conflicts automatically",
  autoMerge: "Merge automatically",
  autoStartDrafts: "Start waiting drafts automatically",
  holdUiChanges: "Hold UI changes",
  holdDeepLane: "Hold Deep-lane tasks",
  mergeWithoutChecks: "Merge when no checks run",
});

/** The choice offered first when a person turns sending findings on. It is never a default. */
export const AUTO_SEND_FINDINGS_FIRST_CHOICE = "blockers_and_warnings";

/** Longest reason kept for a paused task. */
export const MAX_AUTOMATION_PAUSE_REASON = 200;

/** @param {string} key @param {unknown} value */
export function isAutomationValue(key, value) {
  const allowed = allowedValues(key);
  return Boolean(allowed) && typeof value === "string" && /** @type {readonly string[]} */ (allowed).includes(value);
}

/**
 * The choices of a setting, or undefined for a name that is not one. Only the list’s own keys count:
 * `toString` and `constructor` are on every object, and a request that names one is naming an unknown
 * setting, not asking for a method.
 * @param {string} key @returns {readonly string[] | undefined}
 */
function allowedValues(key) {
  return Object.hasOwn(AUTOMATION_VALUES, key) ? /** @type {Record<string, readonly string[]>} */ (AUTOMATION_VALUES)[key] : undefined;
}

/**
 * Strict check of overrides sent by a client. `null` for a key means "inherit again" and is allowed
 * only when `allowNull` is set. `project` says the overrides are a project's: only there may a setting of
 * `PROJECT_ONLY_AUTOMATION_KEYS` be anything but its default. The default is let through elsewhere, because
 * the install's settings are saved as one whole object. Returns an error sentence, or `null` when the input
 * is acceptable.
 * @param {unknown} raw @param {{ allowNull?: boolean, project?: boolean }} [options]
 * @returns {string | null}
 */
export function automationInputError(raw, options = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "automation must be an object of settings.";
  for (const [key, value] of Object.entries(raw)) {
    const allowed = allowedValues(key);
    if (!allowed) return `Unknown automation setting "${key.slice(0, 64)}".`;
    if (value === null && options.allowNull) continue;
    if (!isAutomationValue(key, value)) return `${key} must be one of: ${allowed.join(", ")}.`;
    if (!options.project && isProjectOnly(key) && value !== /** @type {Record<string, string>} */ (AUTOMATION_DEFAULTS)[key]) {
      return `“${/** @type {Record<string, string>} */ (AUTOMATION_SETTING_NAMES)[key]}” can only be turned on for a project.`;
    }
  }
  return null;
}

/**
 * Overrides as they were saved, read leniently. A key that is absent stays absent (inherit). A key
 * whose value cannot be read becomes the safe value, and so does every key when the whole record
 * is not an object. `undefined` and `null` mean nothing was saved.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
export function readStoredAutomation(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { ...AUTOMATION_DEFAULTS };
  const source = /** @type {Record<string, unknown>} */ (raw);
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of AUTOMATION_KEYS) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    out[key] = isAutomationValue(key, value) ? /** @type {string} */ (value) : AUTOMATION_DEFAULTS[key];
  }
  return out;
}

/** Overrides without the settings that only a project can change.
 *  @template {Record<string, string>} T @param {T} overrides @returns {T} */
export function withoutProjectOnly(overrides) {
  return /** @type {T} */ (Object.fromEntries(Object.entries(overrides).filter(([key]) => !isProjectOnly(key))));
}

/**
 * The install-wide values: every key present, an absent or unreadable one at its default, and so is one
 * that only a project can change.
 * @param {unknown} raw
 */
export function readGlobalAutomation(raw) {
  return { ...AUTOMATION_DEFAULTS, ...withoutProjectOnly(readStoredAutomation(raw)) };
}

/** The value with which each of these leaves an approved task's merge to the person.
 *  @type {Readonly<Record<import("./contracts/automation.js").MergeHoldingSetting, string>>} */
const LEAVES_MERGE = Object.freeze({ autoMerge: "off", holdUiChanges: "on", holdDeepLane: "on" });

/**
 * Whether a merge is left to the person by the task's own choice alone: the task has the setting at the value
 * that leaves it, and what the task would follow without its own choice would not.
 * @param {import("./contracts/automation.js").ResolvedAutomation | null | undefined} resolved
 * @param {import("./contracts/automation.js").MergeHoldingSetting} setting
 */
export function leavesMergeHereOnly(resolved, setting) {
  const usual = resolved?.inherited?.[setting];
  return resolved?.sources[setting] === "task" && resolved.values[setting] === LEAVES_MERGE[setting] &&
    usual !== undefined && usual !== LEAVES_MERGE[setting];
}

/**
 * One value per setting and where it came from. The task's override wins, then the project's, then
 * the install's. Each level is read leniently first, so this never returns a value outside
 * `AUTOMATION_VALUES` and never turns an unreadable value into "on". A setting that only a project can
 * change is read from the project alone. `inherited` has what the task would follow without each choice of its
 * own, and is left out when it has none.
 * @param {{ global?: unknown, project?: unknown, task?: unknown }} levels
 */
export function resolveAutomation(levels) {
  const task = withoutProjectOnly(readStoredAutomation(levels.task));
  const project = readStoredAutomation(levels.project);
  const global = readGlobalAutomation(levels.global);
  /** @type {Record<string, string>} */
  const values = {};
  /** @type {Record<string, string>} */
  const sources = {};
  /** @type {Record<string, string>} */
  const inherited = {};
  for (const key of AUTOMATION_KEYS) {
    if (project[key] !== undefined) { values[key] = project[key]; sources[key] = "project"; }
    else { values[key] = global[key]; sources[key] = "global"; }
    if (task[key] !== undefined) { inherited[key] = values[key]; values[key] = task[key]; sources[key] = "task"; }
  }
  return { values, sources, ...(Object.keys(inherited).length ? { inherited } : {}) };
}

/**
 * A saved pause, or `undefined` when there is none or it cannot be read. The reason is one line.
 * @param {unknown} raw
 * @returns {import("./contracts/automation.js").TaskAutomationPause | undefined}
 */
export function readAutomationPause(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { reason, at } = /** @type {Record<string, unknown>} */ (raw);
  if (typeof at !== "string" || !at || at.length > 64 || Number.isNaN(Date.parse(at))) return undefined;
  const { by, cause, commitRefused } = /** @type {Record<string, unknown>} */ (raw);
  if (by !== "automation") return { reason: automationPauseReason(reason), at };
  // A cause that cannot be read is dropped and the pause kept: without one it is a person's to lift.
  const known = readAutomationPauseCause(cause);
  return { reason: automationPauseReason(reason), at, by: /** @type {const} */ ("automation"), ...(known ? { cause: known } : {}),
    ...(commitRefused === true ? { commitRefused: /** @type {const} */ (true) } : {}) };
}

/** Most failed checks kept with a pause, and the longest name of one. */
export const MAX_PAUSE_CAUSE_CHECKS = 50;
const MAX_PAUSE_CAUSE_CHECK_NAME = 120;

/**
 * The saved cause of a stop automation made, or `undefined` when there is none or any part of it cannot
 * be read. Strict on purpose: a cause is what lets a pause be lifted without a person, so one that is
 * not exactly a known kind, a pull request number and a commit is no cause at all.
 * @param {unknown} raw
 * @returns {import("./contracts/automation.js").TaskAutomationPauseCause | undefined}
 */
export function readAutomationPauseCause(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { kind, pr, head, failed } = /** @type {Record<string, unknown>} */ (raw);
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) return undefined;
  if (typeof head !== "string" || !/^[0-9a-f]{7,64}$/i.test(head)) return undefined;
  if (kind === "conflict" || kind === "checks_timeout" || kind === "no_checks") return { kind, pr, head };
  if (kind !== "checks_failed" || !Array.isArray(failed) || failed.length === 0 || failed.length > MAX_PAUSE_CAUSE_CHECKS) return undefined;
  if (!failed.every((name) => typeof name === "string" && name.length > 0 && name.length <= MAX_PAUSE_CAUSE_CHECK_NAME)) return undefined;
  return { kind, pr, head, failed: [...failed] };
}

/** @param {unknown} raw */
export function automationPauseReason(raw) {
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, MAX_AUTOMATION_PAUSE_REASON) : "";
  return text || "Paused.";
}

/** Whether any setting is on that could make Meridian act for a task that has started. The holds do nothing by
 *  themselves, `autoStartDrafts` ends where the task begins (`draft-start.js`), and `mergeWithoutChecks` only
 *  says how a merge that something else asked for treats a pull request without checks.
 *  @param {{ autoReview?: string, autoSendFindings?: string, autoResolveConflicts?: string, autoMerge?: string }} settings */
export function anyAutomationOn(settings) {
  return settings.autoReview === "on" || (settings.autoSendFindings !== undefined && settings.autoSendFindings !== "off") ||
    settings.autoResolveConflicts === "on" || settings.autoMerge === "on";
}
