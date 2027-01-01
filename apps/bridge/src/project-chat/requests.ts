import { isCommitFailureMessage } from "../../../../shared/commit-failure.js";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat.js";
import { RESUME_INTERRUPTED_PROMPT, REVIEW_SEND_BACK_PREFIX, sentReviewHeader } from "../../../../shared/review-recommendation.js";
import { fields, limitedString } from "./acp.js";
import { FAILED_CHECKS_SEND_PREFIX } from "./failed-checks.js";
import { planStepRequest } from "./plan-run.js";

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
  let fresh = asked.length;
  while (fresh > 0 && !known.has(asked[fresh - 1]!.id)) fresh--;
  for (const request of asked.slice(fresh)) {
    if (!opening && !kept.openingLost) opening = request;
    else later.push({ id: request.id, text: clipRequest(request.text, MAX_LATER_REQUEST_CHARS) });
  }
  let from = later.length;
  for (let chars = 0; from > 0; from--) {
    chars += later[from - 1]!.text.length + ENTRY_CHARS;
    if (chars > MAX_LATER_REQUESTS_CHARS) break;
  }
  const dropped = (kept.dropped ?? 0) + from;
  return {
    ...(opening ? { opening } : {}),
    ...(kept.openingLost ? { openingLost: true as const } : {}),
    later: later.slice(from),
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
  return {
    ...(opening ? { opening } : {}),
    // A record that names no opening request, and does not say why, cannot vouch for the next message.
    ...(opening ? {} : { openingLost: true as const }),
    later: entry.later.flatMap((value) => read(value) ?? []),
    ...(typeof entry.dropped === "number" && Number.isSafeInteger(entry.dropped) && entry.dropped > 0 ? { dropped: entry.dropped } : {}),
  };
}
