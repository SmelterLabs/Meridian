import { isCommitFailureMessage } from "../../../../shared/commit-failure.js";
import type { ProjectChatMessage, TaskPlanRun } from "../../../../shared/contracts/project-chat.js";
import { RESUME_INTERRUPTED_PROMPT, REVIEW_SEND_BACK_PREFIX, sentReviewHeader } from "../../../../shared/review-recommendation.js";
import { fields, limitedString } from "./acp.js";
import { FAILED_CHECKS_SEND_PREFIX } from "./failed-checks.js";
import { planStepBrief, planStepRequest } from "./plan-run.js";

/**
 * What a person asked a task to do, kept apart from its conversation.
 *
 * A saved conversation holds only its newest messages, so the message a task began with leaves it in a long
 * task, and a reviewer judging the work against "the original request" would be handed whichever message was
 * then first. These are kept instead: the opening request whole, and the later ones within a size limit. Where
 * the opening request is gone already, that is recorded, and no later message ever takes its place.
 */
export interface KeptRequest { id: string; text: string }

export interface KeptRequests {
  /** The person's first message. Absent while nothing was asked yet, and when it is gone (`openingLost`). */
  opening?: KeptRequest;
  /** The conversation had lost its beginning before its requests were kept. */
  openingLost?: true;
  /** What the person asked after it, oldest first. */
  later: KeptRequest[];
  /** How many later ones were let go, oldest first, to stay within `MAX_LATER_REQUESTS_CHARS`. */
  dropped?: number;
  /** How many of `dropped` were `[Plan Step k/N: ...]` briefs that `planRequests` recovers from the saved plan. */
  droppedPlanSteps?: number;
}

/** How much of the opening request a prompt shows. The whole of it is kept. */
export const MAX_FIRST_REQUEST_CHARS = 4_000;
export const MAX_LATER_REQUEST_CHARS = 2_000;
/** All the later requests together. Every one that is kept is shown to the reviewer. */
export const MAX_LATER_REQUESTS_CHARS = 12_000;
/** What one entry costs besides its words, so very short messages are bounded too. */
const ENTRY_CHARS = 10;

/** The role of the record's own entry at the head of a saved transcript. It is no message: every reader of a
 *  transcript, older versions included, skips a role it does not know. */
const KEPT_ROLE = "requests";

export function clipRequest(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)} [cut]` : trimmed;
}

/** Messages Meridian wrote, sent in the person's place. Marked as such (`automatic`, `reviewId`) since the
 *  marks exist; in an older conversation they are known by their fixed words. */
function writtenByMeridian(message: ProjectChatMessage): boolean {
  if (message.automatic || message.reviewId) return true;
  const text = message.text.trim();
  return Boolean(sentReviewHeader(text)) || text.startsWith(REVIEW_SEND_BACK_PREFIX) || text.startsWith(FAILED_CHECKS_SEND_PREFIX) ||
    isCommitFailureMessage(text) || text === RESUME_INTERRUPTED_PROMPT ||
    text === "Open a pull request." || text === "Ship and merge this task.";
}

/** What the person asked in one message, or null when it is not a request of theirs. */
function requestText(message: ProjectChatMessage): string | null {
  if (message.role !== "user" || writtenByMeridian(message)) return null;
  const text = planStepRequest(message.text).trim();
  if (text) return text;
  // Said with attachments only. It still is the request it is: the next message must not be taken for it.
  const names = [...(message.images ?? []), ...(message.files ?? [])].map(({ name }) => name);
  return names.length ? `(No text, only attachments: ${names.join(", ")})` : "(No text, only attachments)";
}

const PLAN_STEP_TAG = /^\[Plan Step (\d+)\/(\d+): [^\n]*\]/;

/** Identifies a plan step brief (`[Plan Step k/N: ...]`) so retries are never recorded twice and saved plan
 *  steps merge cleanly with follow-up messages. */
function planStepTag(text: string): { stepIndex: number; total: number; key: string } | null {
  const match = PLAN_STEP_TAG.exec(text.trim());
  if (!match) return null;
  const stepNum = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(stepNum) || !Number.isInteger(total) || stepNum < 1 || stepNum > total) return null;
  return { stepIndex: stepNum - 1, total, key: `${stepNum}/${total}` };
}

/** Keeps the newest `later` requests that fit within `MAX_LATER_REQUESTS_CHARS`, counting any dropped
 *  (and separately how many of those were plan step briefs so `planRequests` never hides dropped user messages). */
function boundLaterRequests(
  later: readonly KeptRequest[],
  priorDropped = 0,
  priorDroppedPlanSteps = 0,
): { kept: KeptRequest[]; dropped: number; droppedPlanSteps: number } {
  let from = later.length;
  for (let chars = 0; from > 0; from--) {
    chars += later[from - 1]!.text.length + ENTRY_CHARS;
    if (chars > MAX_LATER_REQUESTS_CHARS) break;
  }
  let droppedPlan = 0;
  for (let i = 0; i < from; i++) {
    if (planStepTag(later[i]!.text)) droppedPlan++;
  }
  return {
    kept: later.slice(from),
    dropped: priorDropped + from,
    droppedPlanSteps: priorDroppedPlanSteps + droppedPlan,
  };
}

/** The record with a conversation's requests added. `messages` may be any newest part of the conversation. */
export function addRequests(kept: KeptRequests, messages: readonly ProjectChatMessage[]): KeptRequests {
  const asked = messages.flatMap((message) => {
    const text = requestText(message);
    return text === null ? [] : [{ id: message.id, text }];
  });
  const byId = new Map(asked.map((request) => [request.id, request.text]));
  // A message's words can still be completed after it was first saved.
  const current = (request: KeptRequest, max?: number): KeptRequest => {
    const text = byId.get(request.id);
    return text === undefined ? request : { id: request.id, text: max ? clipRequest(text, max) : text };
  };
  let opening = kept.opening && current(kept.opening);
  const later = kept.later.map((request) => current(request, MAX_LATER_REQUEST_CHARS));
  // Only what came after the newest one held is new: an older one that is not held was let go before.
  const known = new Set([...(opening ? [opening.id] : []), ...later.map(({ id }) => id)]);
  const seenPlanTags = new Set<string>();
  for (const existing of [...(opening ? [opening] : []), ...later]) {
    const tag = planStepTag(existing.text);
    if (tag) seenPlanTags.add(tag.key);
  }
  let fresh = asked.length;
  while (fresh > 0 && !known.has(asked[fresh - 1]!.id)) fresh--;
  for (const request of asked.slice(fresh)) {
    const tag = planStepTag(request.text);
    if (tag) {
      if (seenPlanTags.has(tag.key)) continue;
      seenPlanTags.add(tag.key);
    }
    if (!opening && !kept.openingLost) opening = request;
    else later.push({ id: request.id, text: clipRequest(request.text, MAX_LATER_REQUEST_CHARS) });
  }
  const { kept: bounded, dropped, droppedPlanSteps } = boundLaterRequests(later, kept.dropped ?? 0, kept.droppedPlanSteps ?? 0);
  return {
    ...(opening ? { opening } : {}),
    ...(kept.openingLost ? { openingLost: true as const } : {}),
    later: bounded,
    // Always record `droppedPlanSteps` alongside `dropped` (including 0) so `planRequests` can tell
    // new exact records apart from older records saved before `droppedPlanSteps` existed.
    ...(dropped ? { dropped, droppedPlanSteps } : {}),
  };
}

/**
 * Combines a task's kept conversation requests with its saved Grouped Plan Run so that every step that ran
 * — sequentially or in parallel, including on plans saved before this change — appears once, in step order,
 * ahead of any follow-up user messages, within the existing size limits.
 */
export function planRequests(
  kept: KeptRequests,
  plan: TaskPlanRun | undefined,
  loggedSteps?: ReadonlySet<number>,
): KeptRequests {
  if (!plan || plan.steps.length === 0) return kept;
  const total = plan.steps.length;
  const seenInKept = new Set<number>();
  const seenInLater = new Set<number>();
  const followUps: KeptRequest[] = [];
  if (kept.opening) {
    const tag = planStepTag(kept.opening.text);
    if (tag && tag.total === total) seenInKept.add(tag.stepIndex);
    else followUps.push(kept.opening);
  }
  for (const request of kept.later) {
    const tag = planStepTag(request.text);
    if (tag && tag.total === total) {
      seenInKept.add(tag.stepIndex);
      seenInLater.add(tag.stepIndex);
    } else {
      followUps.push(request);
    }
  }
  const ranSteps: number[] = [];
  const stepEntries: KeptRequest[] = [];
  for (let i = 0; i < total; i++) {
    const step = plan.steps[i]!;
    const ran = step.status === "done" || step.status === "running" || step.status === "failed"
      || Boolean(step.commitSha) || Boolean(loggedSteps?.has(i)) || seenInKept.has(i);
    if (!ran) continue;
    const text = planStepBrief(plan, i);
    if (text) {
      ranSteps.push(i);
      stepEntries.push({ id: `plan-step:${i}`, text });
    }
  }
  if (stepEntries.length === 0) return kept;
  const [opening, ...laterSteps] = stepEntries;
  const combinedLater = [
    ...laterSteps.map((req) => ({ id: req.id, text: clipRequest(req.text, MAX_LATER_REQUEST_CHARS) })),
    ...followUps.map((req) => ({ id: req.id, text: clipRequest(req.text, MAX_LATER_REQUEST_CHARS) })),
  ];
  // Every ran plan step brief is rebuilt from the saved plan above, so only plan step briefs that were
  // actually dropped from `kept.later` are subtracted; any dropped user message stays counted even when
  // no follow-up message survived in `kept.later`, and parallel briefs (never in `kept.later`) are never subtracted.
  // For records saved by an older version (which stored `dropped` without `droppedPlanSteps`), estimate
  // dropped sequential briefs as ran sequential steps missing from `kept` before the earliest step still in `later`.
  let droppedPlanSteps = kept.droppedPlanSteps;
  if (droppedPlanSteps === undefined && (kept.dropped ?? 0) > 0) {
    const earliestLaterStep = seenInLater.size > 0 ? Math.min(...seenInLater) : total;
    const missingSequential = ranSteps.filter((i) =>
      i > 0 && i < earliestLaterStep && !seenInKept.has(i) && plan.steps[i]!.dependsOn === undefined,
    ).length;
    droppedPlanSteps = Math.min(kept.dropped!, missingSequential);
  }
  const priorDropped = Math.max(0, (kept.dropped ?? 0) - (droppedPlanSteps ?? 0));
  const { kept: bounded, dropped } = boundLaterRequests(combinedLater, priorDropped);
  return {
    opening: opening!,
    later: bounded,
    ...(dropped ? { dropped } : {}),
  };
}

/** The entry a transcript file begins with when its messages no longer say all of this by themselves. */
export function requestsEntry(kept: KeptRequests): Record<string, unknown> {
  return { role: KEPT_ROLE, ...kept };
}

/** The record a parsed transcript file begins with. Null when it has none, or one that cannot be read. */
export function readRequestsEntry(transcript: unknown): KeptRequests | null {
  const entry = Array.isArray(transcript) ? fields(transcript[0]) : undefined;
  if (entry?.role !== KEPT_ROLE || !Array.isArray(entry.later)) return null;
  const read = (value: unknown): KeptRequest | null => {
    const request = fields(value);
    return request && limitedString(request.id, 256) && typeof request.text === "string" ? { id: request.id, text: request.text } : null;
  };
  const opening = read(entry.opening);
  const dropped = typeof entry.dropped === "number" && Number.isSafeInteger(entry.dropped) && entry.dropped > 0 ? entry.dropped : 0;
  const hasDroppedPlanSteps = dropped > 0 && typeof entry.droppedPlanSteps === "number"
    && Number.isSafeInteger(entry.droppedPlanSteps) && entry.droppedPlanSteps >= 0;
  const droppedPlanSteps = hasDroppedPlanSteps ? Math.min(dropped, entry.droppedPlanSteps as number) : undefined;
  return {
    ...(opening ? { opening } : {}),
    // A record that names no opening request, and does not say why, cannot vouch for the next message.
    ...(opening ? {} : { openingLost: true as const }),
    later: entry.later.flatMap((value) => read(value) ?? []),
    ...(dropped ? { dropped } : {}),
    ...(droppedPlanSteps !== undefined ? { droppedPlanSteps } : {}),
  };
}
