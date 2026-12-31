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
import { DRAFT_READY, parseTaskStep } from "./task-preview.js";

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

/** What a row says once everything has merged and the start is the person's. */
export const DRAFT_READY_LABEL = "Ready, waiting for you";

/** The name of a task a draft waits for, as short as a row needs it: a step of the draft's own work by its
 *  number, anything else by its title, cut before it can push the rest of the sentence off the row.
 *  @param {string} title @param {string | undefined} draftTitle */
function shortName(title, draftTitle) {
  const step = parseTaskStep(title);
  if (step && step.name === parseTaskStep(draftTitle ?? "")?.name) return step.label;
  const name = title.replace(/\s+/g, " ").trim();
  return name.length > 28 ? `${name.slice(0, 27).trimEnd()}…` : name;
}

/** “A”, “B” and “C”. @param {readonly { title: string }[]} tasks */
function fullNames(tasks) {
  const names = tasks.map(({ title }) => `“${title}”`);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
}

/** @param {"meridian" | "person"} who @param {string} label @param {string} says */
const answer = (who, label, says) => ({ who, label, says });

/**
 * Who starts a waiting draft, in a few words and in one sentence that names every task in full. The row, its
 * menu, the draft's editor and Details all show this answer, so they cannot differ. Null for a row that is no
 * draft, a draft that waits for nothing, and a row that does not carry its settings yet.
 * @param {import("./draft-start.js").DraftStartRow} row
 * @returns {import("./draft-start.js").DraftStartAnswer | null}
 */
export function draftStart(row) {
  const start = row.draftStart;
  if (!row.draft || !start) return null;
  if (start.stayed?.why === "failed") {
    return answer("person", DRAFT_START_FAILED, start.stayed.reason || "Meridian could not start this draft.");
  }
  const name = `“${AUTOMATION_SETTING_NAMES.autoStartDrafts}”`;
  const all = fullNames(start.after ?? []);
  const merged = all ? `${all} merged` : "Nothing stands in its way";
  const kept = row.automation && draftKeptBy({ setting: row.automation.values.autoStartDrafts, hold: start.hold, paused: Boolean(row.automationPaused) });
  // Everything has merged and nothing keeps it: Meridian has it in hand. One that is kept is about to be left to the person.
  if (start.state === "starting" && !kept) return answer("meridian", "Starting", `${merged}. Meridian is starting this draft.`);
  if (start.state !== "waiting" || row.draftDependency === DRAFT_READY) {
    const reasons = {
      off: `It became ready while ${name} was off, so you start it.`,
      held: "It is held for you, so you start it.",
      paused: "It became ready while its automation was paused, so you start it.",
      edited: "It became ready while it was being edited, so you start it.",
    };
    const cause = start.stayed?.why ?? (start.state === "starting" ? kept : null);
    const why = cause ? reasons[cause] : start.able
      ? "It was ready before Meridian could start it, so you start it."
      : "You start it: only a draft that was filed to wait for other tasks starts by itself.";
    return answer("person", DRAFT_READY_LABEL, `${merged}. ${why}`);
  }
  const pending = (start.after ?? []).filter((task) => !task.merged);
  const names = pending.length === 1 ? shortName(pending[0]?.title ?? "", row.title) : `${pending.length} tasks`;
  // What stands in the way is a person's to settle (a check, a task that closed or is gone), so it is said itself.
  if (!start.able && (start.check || !pending.length)) {
    return answer("person", `You start it · ${row.draftDependency ?? "Check what it waits for"}`,
      `${row.draftDependency ?? "Meridian cannot confirm what this draft waits for"}. Meridian cannot confirm that by itself, so you start it.`);
  }
  if (start.able && !row.automation) return null;
  const waits = `It waits for ${fullNames(pending)} to merge.`;
  const forPerson = (/** @type {string} */ why) => answer("person", `Waiting for ${names}, then for you`, `${waits} Then you start it: ${why}`);
  if (!start.able) return forPerson("only a draft that was filed to wait for other tasks starts by itself.");
  switch (kept) {
    case "off": return forPerson(`${name} is off.`);
    case "held": return forPerson(start.holdBy === "title" ? "its title says release or deploy, so it is held for you." : "it is held for you.");
    case "paused": return forPerson("its automation is paused.");
    default: return answer("meridian", `Starts after ${names} ${pending.length === 1 ? "merges" : "merge"}`, `${waits} Then it starts by itself.`);
  }
}

/** Whether “start by itself” or “wait for me” still decides anything for a draft: it waits for tasks, and only
 *  for them. @param {import("./draft-start.js").DraftStartRow} row */
export function draftHasChoice(row) {
  return Boolean(row.draft && row.draftStart?.able && row.draftStart.state === "waiting");
}

/**
 * What follows a task: the drafts that were filed to wait for it, each with who starts it. Empty when nothing is.
 * @param {string} id @param {readonly (import("./draft-start.js").DraftStartRow & { title: string })[]} rows
 */
export function draftsAfter(id, rows) {
  return rows.flatMap((row) => {
    const start = row.draftStart?.after?.some((task) => task.session === id) ? draftStart(row) : null;
    return start ? [{ title: row.title, start }] : [];
  });
}
