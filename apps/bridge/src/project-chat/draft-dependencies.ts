import { draftHold, MAX_DRAFT_START_REASON } from "../../../../shared/draft-start.js";
import type { DraftStayedReason, ProjectChatDraftStart } from "../../../../shared/contracts/project-chat.js";
import { DRAFT_READY, parseTaskStep } from "../../../../shared/task-preview.js";
import type { PersistedSessionMeta as Row } from "./store.js";
import { fields, limitedString } from "./acp.js";

type Index = Map<string, Row>;
/** `commit`: what the task merged as, kept because the task may be cleared before this draft starts. */
type Link = { label: string; session?: string; merged?: boolean; ambiguous?: boolean; commit?: string };
export type DraftWait = {
  after?: string[];
  condition?: string;
  // A legacy reference binds to one session, never a replacement with the same step number.
  links?: Link[];
  series?: string;
};

/**
 * Where a draft with explicit prerequisites stands, saved with it, so that the change from waiting to ready is
 * seen once and is not lost in a restart. `waiting`: this Bridge saw that not all of them had merged. `due`: the
 * last of them merged since, and whether the draft starts by itself has not been settled yet. `ready`: the
 * start is the person's, and `stayed` says why when Meridian had been able to start it.
 */
export type DraftStartRecord = {
  state: "waiting" | "due" | "ready";
  stayed?: { why: DraftStayedReason; at: string; reason?: string };
};

/** A record that cannot be read leaves the start to the person. */
export function readDraftStart(raw: unknown): DraftStartRecord {
  const obj = fields(raw);
  if (obj?.state === "waiting" || obj?.state === "due") return { state: obj.state };
  const stayed = fields(obj?.stayed);
  const why = (["off", "held", "paused", "edited", "failed"] as const).find((known) => known === stayed?.why);
  if (!why || !limitedString(stayed?.at, 64)) return { state: "ready" };
  return {
    state: "ready",
    stayed: { why, at: stayed.at, ...(limitedString(stayed.reason, MAX_DRAFT_START_REASON) ? { reason: stayed.reason } : {}) },
  };
}

export function validPrerequisites(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 100 &&
    value.every(id => typeof id === "string" && /^[\w-]{1,128}$/.test(id) && id !== "main");
}

export function readDraftWait(raw: unknown): DraftWait {
  const obj = fields(raw);
  const invalid = { condition: "Saved prerequisites could not be verified" };
  if (!obj) return invalid;
  const wait: DraftWait = {};
  if (obj.after !== undefined) {
    if (!validPrerequisites(obj.after)) return invalid;
    wait.after = obj.after;
  }
  if (obj.condition !== undefined) {
    if (!limitedString(obj.condition, 512) || !obj.condition.trim()) return invalid;
    wait.condition = obj.condition;
  }
  if (limitedString(obj.series, 120)) wait.series = obj.series;
  if (obj.links !== undefined) {
    if (!Array.isArray(obj.links)) return invalid;
    wait.links = [];
    for (const item of obj.links) {
      const ref = fields(item);
      if (!ref || !limitedString(ref.label, 128) ||
          (ref.session !== undefined && !validPrerequisites([ref.session])) ||
          (ref.merged === true && !ref.session)) return invalid;
      wait.links.push({
        label: ref.label,
        ...(typeof ref.session === "string" ? { session: ref.session } : {}),
        ...(ref.merged === true ? { merged: true } : {}),
        ...(ref.ambiguous === true ? { ambiguous: true } : {}),
        ...(limitedString(ref.commit, 64) && /^[0-9a-f]{7,64}$/.test(ref.commit) ? { commit: ref.commit } : {}),
      });
    }
  }
  return wait;
}

type Statement = { labels: string[]; check?: string; independent?: boolean };

/** Only consume a complete merge clause. Leave any other requirement visible for human confirmation. */
function statement(draft: Row): Statement | undefined {
  const line = draft.draftPrompt?.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const step = parseTaskStep(draft.title ?? "");
  const prefix = /^Step\s+(\d+[a-z]?)(?:\s+of\s+|\/)(\d+)[.:]\s*/i.exec(line);
  const text = line.slice(prefix?.[0].length ?? 0);
  const unknown = { labels: [], check: text || "Check prerequisites" };
  if (prefix && (prefix[1] + "/" + prefix[2]).toLowerCase() !== step?.label.toLowerCase()) return unknown;
  if (/^No dependenc(?:y|ies)(?:[;.,]\s*can run now)?[.!]?$/i.test(text)) {
    return { labels: [], independent: true };
  }
  const lead = /^(?:do not start until|wait(?:ing)? (?:for|on)|start (?:when|after)|depends on|requires?|after(?= steps? ))\s+/i.exec(text);
  const declaration = /^(?:dependenc(?:y|ies)\s*:|depends on\b|no dependenc(?:y|ies)\b)/i.test(text);
  if (!lead && !declaration) return;
  // Outside a series, ordinary instructions like "Wait for the page to load" are not prerequisites.
  if (!step && !prefix && !declaration) {
    const reference = /\b(?:steps?\s+\d+[a-z]?|tasks?|PR\s*#?\d+|\d+[a-z]?\/\d+)\b/i;
    if (!reference.test(text) || !/\bmerg(?:e[sd]?|ing)\b/i.test(text)) return;
  }
  if (!lead || !step) return unknown;

  const total = step.label.split("/")[1]!;
  let rest = text.slice(lead[0].length);
  const labels: string[] = [];
  do {
    const part = /^(steps?\s+)?(\d+[a-z]?)(?:\/(\d+))?(?:\s+\(([^()]+)\))?/i.exec(rest);
    if (!part || (!part[1] && !part[3] && !labels.length) || (part[3] && part[3] !== total)) return unknown;
    // A short parenthetical description can identify a step. Never discard a possible extra gate.
    if (part[4] && (!/^[\w./ -]+$/.test(part[4]) ||
        /\b(?:and|or|after|before|must|until|if|once|also|approv\w*|requir\w*|pending|needs?|plus|when|then|unless|deploy\w*|signoff|check|confirm|wait)\b/i.test(part[4]))) return unknown;
    labels.push(part[2]!.toLowerCase() + "/" + total);
    rest = rest.slice(part[0].length);
    const join = /^(?:,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)/i.exec(rest);
    if (!join) break;
    rest = rest.slice(join[0].length);
  } while (labels.length < 100);
  const merge = /^\s+(?:(?:is|are|has|have|has been|have been)\s+merged|to merge|merges?)\b/i.exec(rest);
  if (!merge && !(/^depends on/i.test(lead[0]) && /^\.?$/.test(rest))) return unknown;
  const extra = rest.slice(merge?.[0].length ?? 0).replace(/^[.;,\s]+/, "");
  // Older briefs often explain why two steps touch the same file or UI.
  const rationale = /^(?:(?:both|these edits|they) (?:touch|share) |same )[\w/-]+(?:\.[\w-]+)*(?: [\w/-]+){0,11}\.?$/i.test(extra) &&
    !/\b(?:then|after|must|until|if|once|also|approv\w*|required|wait|requires?|before|when|only|needs?|confirm|check|pending|unless|plus|manual|signoff|deploy\w*)\b/i.test(extra);
  return { labels: [...new Set(labels)], ...(extra && !rationale ? { check: extra } : {}) };
}

function task(index: Index, project: string, id: string) {
  const row = index.get(project + "\0" + id);
  return row?.project === project && row.session === id && row.kind !== "project-chat" ? row : undefined;
}

function confirmedMerge(row: Row) {
  return !row.draft && !row.creating && (row.pr?.state === "merged" || (row.landed && !row.pr));
}

/** Run with the complete index, including hidden siblings, before persisting or clearing a row. */
export function refreshDraftWaits(index: Index): boolean {
  let changed = false;
  // Build at most one lookup for legacy statements, even when many drafts share a prerequisite.
  const byStep = new Map<string, string[]>();
  function matchingSessions(project: string, name: string, label: string) {
    if (!byStep.size) {
      for (const row of index.values()) {
        if (!row.project || !row.session || task(index, row.project, row.session) !== row) continue;
        const step = parseTaskStep(row.title ?? "");
        if (!step) continue;
        const key = JSON.stringify([row.project, step.name, step.label.toLowerCase()]);
        const sessions = byStep.get(key) ?? [];
        sessions.push(row.session);
        byStep.set(key, sessions);
      }
    }
    return byStep.get(JSON.stringify([project, name, label])) ?? [];
  }
  for (const draft of index.values()) {
    if (!draft.draft || !draft.project) continue;
    const project = draft.project;
    const parsed = draft.draftWait?.after?.length ? undefined : statement(draft);
    if (!parsed?.labels.length && !draft.draftWait) continue;
    const wait = { ...draft.draftWait };
    const before = JSON.stringify(draft.draftWait);
    const previous = wait.links ?? [];
    if (wait.after?.length) {
      wait.links = [...new Set(wait.after)].map(session => {
        const row = task(index, project, session);
        const label = parseTaskStep(row?.title ?? "")?.label ?? row?.title ?? session;
        const old = previous.find(link => link.session === session);
        return { ...old, session, label: old && old.label !== session ? old.label : label };
      });
      delete wait.series;
    } else if (parsed?.labels.length) {
      const name = parseTaskStep(draft.title!)!.name;
      wait.links = parsed.labels.map(label => {
        // Once bound, the ID survives number reuse and clearing. Only unresolved labels need a fresh lookup.
        const old = wait.series === name ? previous.find(link => link.label === label) : undefined;
        if (old?.session) return { label, session: old.session, ...(old.merged ? { merged: true } : {}) };
        const matches = matchingSessions(project, name, label);
        if (matches.length > 1) return { label, ambiguous: true };
        return matches[0] ? { label, session: matches[0] } : { label };
      });
      wait.series = name;
    } else {
      delete wait.links;
      delete wait.series;
    }
    for (const link of wait.links ?? []) {
      const row = link.session && task(index, project, link.session);
      if (!row) continue; // Only an earlier positive observation survives removal.
      if (confirmedMerge(row)) {
        link.merged = true;
        if (row.pr?.mergeCommitSha) link.commit = row.pr.mergeCommitSha;
      } else {
        delete link.merged;
        delete link.commit;
      }
    }
    if (wait.after || wait.condition || wait.links) draft.draftWait = wait;
    else delete draft.draftWait;
    if (before !== JSON.stringify(draft.draftWait)) changed = true;
    if (noteReadiness(index, draft)) changed = true;
  }
  return changed;
}

/** Only a draft that was told which tasks it waits for can start by itself, never one whose wait was read from
 *  its text. The change is written in the save that saw the merge. */
function noteReadiness(index: Index, draft: Row): boolean {
  const before = draft.draftStart?.state;
  if (!draft.draftWait?.after?.length) {
    delete draft.draftStart;
    return before !== undefined;
  }
  const state = draftDependency(index, draft) !== DRAFT_READY ? "waiting" : before === "waiting" ? "due" : before ?? "ready";
  if (state === before) return false;
  draft.draftStart = { state };
  return true;
}

/** What the task list is told about the start of a draft that waits for something; undefined for one that does not. */
export function draftStartSummary(index: Index, draft: Row): ProjectChatDraftStart | undefined {
  if (!draft.draft || !draft.project || draftDependency(index, draft) === undefined) return undefined;
  const { links = [], after, condition } = draft.draftWait ?? {};
  const able = Boolean(after?.length) && !condition && after!.every((id) => {
    const link = links.find((item) => item.session === id);
    const row = task(index, draft.project!, id);
    return link && !link.ambiguous && row !== draft && (row ? row.pr?.state !== "closed" : link.merged);
  });
  const state = draft.draftStart?.state;
  return {
    able, ...draftHold(draft),
    ...(links.length ? { after: links.map((link) => {
      const row = link.session ? task(index, draft.project!, link.session) : undefined;
      return {
        title: row?.title || link.label, merged: Boolean(row ? confirmedMerge(row) : link.merged),
        ...(link.session ? { session: link.session } : {}),
      };
    }) } : {}),
    ...(prerequisites(index, draft)?.checks.length ? { check: true } : {}),
    state: state === "due" ? "starting" : state ?? (draftDependency(index, draft) === DRAFT_READY ? "ready" : "waiting"),
    ...(draft.draftStart?.stayed ? { stayed: { ...draft.draftStart.stayed } } : {}),
  };
}

/** What a draft still waits for: the tasks that can merge by themselves, and what only a person can settle. */
function prerequisites(index: Index, draft: Row): { pending: string[]; checks: string[] } | undefined {
  if (!draft.draft || !draft.project) return;
  const { links = [], after, condition } = draft.draftWait ?? {};
  // Explicit --after prerequisites are the source of truth; do not parse line 1 of draftPrompt.
  const parsed = after?.length ? undefined : statement(draft);
  if (!parsed && !after && !condition) return;
  const checks: string[] = [];
  const pending: string[] = [];
  for (const link of links) {
    const row = link.session && task(index, draft.project, link.session);
    if (link.ambiguous || row === draft) checks.push("Ambiguous step " + link.label);
    else if (row ? confirmedMerge(row) : link.merged) continue;
    else if (!row) checks.push("Cannot find " + link.label);
    else if (row.pr?.state === "closed") checks.push(link.label + " closed without merging");
    else pending.push(link.label);
  }
  if (condition) checks.push("Check: " + condition);
  if (parsed?.check && parsed.check !== condition) checks.push("Check: " + parsed.check);
  if (after?.some(id => !links.some(link => link.session === id)) ||
      parsed?.labels.some(label => !links.some(link => link.label.toLowerCase() === label))) {
    checks.push("Check draft prerequisites");
  }
  if (!checks.length && !links.length && !parsed?.independent) checks.push("Check draft prerequisites");
  return { pending, checks };
}

export function draftDependency(index: Index, draft: Row): string | undefined {
  const found = prerequisites(index, draft);
  if (!found) return;
  const { pending, checks } = found;
  return [...(pending.length ? ["Waiting for " + pending.join(" and ") + " to merge"] : []), ...checks].join(" · ") || DRAFT_READY;
}
