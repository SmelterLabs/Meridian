// @ts-check
/**
 * Whether a draft that waits for other tasks starts by itself, and what to tell the person about it. One
 * answer for the Bridge, which starts it, and the cockpit, which shows it; plain JavaScript with a
 * hand-written `draft-start.d.ts` beside it, like `automation-settings.js`.
 *
 * The rule: a person decides every piece of work and its order. With “Start waiting drafts automatically” on,
 * Meridian starts a draft that was filed to wait for other tasks when the last of them merges, and nothing
 * else: not a draft that waits for nothing, not one with a condition only a person can judge, not one that is
 * held, and not one that was ready already when the setting was turned on.
 */
import { AUTOMATION_SETTING_NAMES } from "./automation-settings.js";
import { DRAFT_READY } from "./task-preview.js";

/** How long one report that a draft has unsaved changes keeps it from being started. The editor reports again
 *  well within it, so a closed window stops counting by itself. */
export const DRAFT_EDIT_MS = 20_000;

/** Longest reason kept for a start that failed. */
export const MAX_DRAFT_START_REASON = 400;

/** What a row has room for when the start failed. */
export const DRAFT_START_FAILED = "Could not start";

const RELEASES = /(?<![a-z])(?:re|pre)?(?:releas(?:e|es|ed|ing)|deploy(?:s|ed|ing|ment|ments)?)(?![a-z])/i;

/** The safety net for a forgotten hold: a title that says release or deploy. It may hold a draft that only
 *  writes release notes, which costs one click; the other way round something is published unasked.
 *  @param {string | undefined} title */
export function titleHoldsDraft(title) {
  return RELEASES.test(title ?? "");
}

/** Whether a draft waits for the person, and who said so. A saved choice always wins over the title.
 *  @param {{ title?: string | undefined, draftHold?: boolean | undefined }} draft
 *  @returns {{ hold: boolean, holdBy: "choice" | "title" }} */
export function draftHold(draft) {
  return draft.draftHold === undefined ? { hold: titleHoldsDraft(draft.title), holdBy: "title" } : { hold: draft.draftHold, holdBy: "choice" };
}

/** What keeps a draft with the person whatever its tasks do; null when nothing does.
 *  @param {{ setting?: string | undefined, hold: boolean, paused: boolean }} facts
 *  @returns {"off" | "held" | "paused" | null} */
export function draftKeptBy({ setting, hold, paused }) {
  if (setting !== "on") return "off";
  return hold ? "held" : paused ? "paused" : null;
}

/** @param {"meridian" | "person"} who @param {string} label @param {string} says */
const answer = (who, label, says) => ({ who, label, says });

/**
 * Who starts a waiting draft, in a few words and in one sentence. Null for a row that is no draft, a draft
 * that waits for nothing, and a row that does not carry its settings yet.
 * @param {import("./draft-start.js").DraftStartRow} row
 * @returns {import("./draft-start.js").DraftStartAnswer | null}
 */
export function draftStart(row) {
  const start = row.draftStart;
  if (!row.draft || !start) return null;
  if (start.stayed?.why === "failed") {
    return answer("person", DRAFT_START_FAILED, start.stayed.reason || "Meridian could not start this draft.");
  }
  if (start.state === "starting") return answer("meridian", "Starting", "Everything it waited for has merged. Meridian is starting it.");
  const name = `“${AUTOMATION_SETTING_NAMES.autoStartDrafts}”`;
  if (start.state === "ready" || row.draftDependency === DRAFT_READY) {
    switch (start.stayed?.why) {
      case "off": return answer("person", "Start it yourself", `It became ready while ${name} was off, so you start it.`);
      case "held": return answer("person", "Held for you", "It became ready while it was held for you, so you start it.");
      case "paused": return answer("person", "Start it yourself", "It became ready while its automation was paused, so you start it.");
      case "edited": return answer("person", "Start it yourself", "It became ready while it was being edited, so you start it.");
      default: return answer("person", "Start it yourself", start.able
        ? "It was ready before Meridian could start it, so you start it."
        : "You start it: only a draft that was filed to wait for other tasks starts by itself.");
    }
  }
  if (!start.able) return answer("person", "Start it yourself", "Meridian cannot confirm everything it waits for, so you start it.");
  if (!row.automation) return null;
  switch (draftKeptBy({ setting: row.automation.values.autoStartDrafts, hold: start.hold, paused: Boolean(row.automationPaused) })) {
    case "off": return answer("person", "Start it yourself", `You start it: ${name} is off.`);
    case "held": return answer("person", "Held for you", start.holdBy === "title"
      ? "You start it: its title says release or deploy, so it is held for you."
      : "You start it: it is held for you.");
    case "paused": return answer("person", "Start it yourself", "You start it: automation is paused for this draft.");
    default: return answer("meridian", "Starts by itself", "Starts by itself once everything it waits for has merged.");
  }
}
