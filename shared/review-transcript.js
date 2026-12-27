// @ts-check
/**
 * The short form of a task's review history: every round with everything the Review section shows before a
 * transcript is opened, and without the reviewer's own transcript, which is most of the bytes and is read
 * only when its toggle is opened. Used by the Bridge, which sends it, and by the cockpit, which puts a
 * transcript it has loaded back in front of what a later short form carries. One copy, so the two cannot
 * disagree about where a transcript is cut.
 *
 * Plain JavaScript with a hand-written `review-transcript.d.ts` beside it, like `review-evidence.js`.
 */

/** @typedef {import("./contracts/review.js").TaskReviewRun} Run */
/** @typedef {import("./contracts/review.js").TaskReviewSnapshot} Snapshot */

/**
 * How many messages open a run before its first follow-up question: the reviewer's own transcript. The
 * follow-up questions and answers after it are drawn without the toggle, so they are never left out.
 * @param {readonly { role?: string }[]} messages
 */
export function reviewTranscriptLead(messages) {
  const firstQuestion = messages.findIndex((message) => message?.role === "user");
  return firstQuestion === -1 ? messages.length : firstQuestion;
}

/**
 * A fingerprint of the first `count` messages: their ids, roles, states, titles and every character of their
 * text. Two transcripts with the same fingerprint are the same transcript, so a held one is kept only while
 * the Bridge still describes the one it holds; a message edited in place changes it even when no count does.
 * FNV-1a over UTF-16 units: a few milliseconds for the largest transcripts, and no hash library in the page.
 * @param {readonly { id?: string, role?: string, status?: string, title?: string, text?: string }[]} messages
 * @param {number} count
 */
export function reviewTranscriptKey(messages, count) {
  let hash = 0x811c9dc5;
  let length = 0;
  const add = (/** @type {unknown} */ value) => {
    const text = typeof value === "string" ? value : "";
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    // A separator, so moving a character from one field to the next is a different transcript.
    hash = Math.imul(hash ^ 0x1f, 0x01000193);
    length += text.length;
  };
  for (let i = 0; i < count && i < messages.length; i++) {
    const message = messages[i];
    add(message?.id); add(message?.role); add(message?.status); add(message?.title); add(message?.text);
  }
  return `${Math.min(count, messages.length)}:${length}:${(hash >>> 0).toString(16)}`;
}

// What the page holds does not change in place, so its fingerprints are worked out once.
/** @type {WeakMap<object, { count: number, key: string }>} */
const heldKeys = new WeakMap();
/** @param {Run["messages"]} messages @param {number} count */
function heldKey(messages, count) {
  const known = heldKeys.get(messages);
  if (known?.count === count) return known.key;
  const key = reviewTranscriptKey(messages, count);
  heldKeys.set(messages, { count, key });
  return key;
}

/** How many messages the run has in all, whether or not they were all sent. @param {Run} run */
export function reviewMessageCount(run) {
  return (run.messagesOmitted ?? 0) + run.messages.length;
}

/**
 * The run without the reviewer's own transcript. A run that is still reviewing keeps every message: they
 * are drawn as they arrive.
 * @param {Run} run
 * @returns {Run}
 */
export function lazyTranscriptRun(run) {
  if (run.status === "running" || run.messagesOmitted || !Array.isArray(run.messages)) return run;
  const lead = reviewTranscriptLead(run.messages);
  if (lead === 0) return run;
  return { ...run, messages: run.messages.slice(lead), messagesOmitted: lead, messagesOmittedKey: reviewTranscriptKey(run.messages, lead) };
}

/**
 * The snapshot in its short form. The newest run is sent once, as `history[0]`.
 * @param {Snapshot} snapshot
 * @returns {Snapshot}
 */
export function lazyTranscriptSnapshot(snapshot) {
  if (!Array.isArray(snapshot.history) || snapshot.history.length === 0) return snapshot;
  // Only when the newest run is the first of the history is it safe to leave out.
  const repeated = !snapshot.latest || snapshot.latest.id === snapshot.history[0]?.id;
  return {
    ...snapshot,
    latest: repeated ? null : lazyTranscriptRun(snapshot.latest),
    history: snapshot.history.map(lazyTranscriptRun),
  };
}

/**
 * `next` with the transcript `held` already has, when `next` is a short form of the same run and the
 * messages left out of it are the ones `held` opens with: the same count and the same fingerprint
 * (`messagesOmittedKey`). A short form without a fingerprint is matched on the count alone.
 * @param {Run | null | undefined} held
 * @param {Run} next
 * @returns {Run}
 */
export function keepLoadedTranscript(held, next) {
  const omitted = next.messagesOmitted ?? 0;
  if (!omitted || !held || held.id !== next.id || held.messagesOmitted) return next;
  if (reviewTranscriptLead(held.messages) !== omitted) return next;
  if (next.messagesOmittedKey && heldKey(held.messages, omitted) !== next.messagesOmittedKey) return next;
  const { messagesOmitted: _omitted, messagesOmittedKey: _key, ...rest } = next;
  return { ...rest, messages: [...held.messages.slice(0, omitted), ...next.messages] };
}

/**
 * `run` with the whole transcript that was fetched for it. The messages `run` already shows are kept as
 * they are, because they may have moved on since the fetch was answered. When the fetched transcript does
 * not open with the messages `run` left out (the run lost or changed some meanwhile), it is taken as it came.
 * @param {Run} run
 * @param {readonly Run["messages"][number][]} messages
 * @returns {Run}
 */
export function withLoadedTranscript(run, messages) {
  const omitted = run.messagesOmitted ?? 0;
  if (!omitted) return run;
  const { messagesOmitted: _omitted, messagesOmittedKey: key, ...rest } = run;
  const same = reviewTranscriptLead(messages) === omitted && (!key || reviewTranscriptKey(messages, omitted) === key);
  return same
    ? { ...rest, messages: [...messages.slice(0, omitted), ...run.messages] }
    : { ...rest, messages: [...messages] };
}
