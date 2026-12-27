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
  return lead === 0 ? run : { ...run, messages: run.messages.slice(lead), messagesOmitted: lead };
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
 * messages left out of it are the ones `held` opens with. A transcript only ever loses messages from its
 * front (the cap on a run's messages, the tool rows of old rounds), so an equal count is the same messages.
 * @param {Run | null | undefined} held
 * @param {Run} next
 * @returns {Run}
 */
export function keepLoadedTranscript(held, next) {
  const omitted = next.messagesOmitted ?? 0;
  if (!omitted || !held || held.id !== next.id || held.messagesOmitted) return next;
  if (reviewTranscriptLead(held.messages) !== omitted) return next;
  const { messagesOmitted: _omitted, ...rest } = next;
  return { ...rest, messages: [...held.messages.slice(0, omitted), ...next.messages] };
}

/**
 * `run` with the whole transcript that was fetched for it. The messages `run` already shows are kept as
 * they are, because they may have moved on since the fetch was answered. When the fetched transcript does
 * not open with the messages `run` left out (the run lost some meanwhile), it is taken as it came.
 * @param {Run} run
 * @param {readonly Run["messages"][number][]} messages
 * @returns {Run}
 */
export function withLoadedTranscript(run, messages) {
  const omitted = run.messagesOmitted ?? 0;
  if (!omitted) return run;
  const { messagesOmitted: _omitted, ...rest } = run;
  return reviewTranscriptLead(messages) === omitted
    ? { ...rest, messages: [...messages.slice(0, omitted), ...run.messages] }
    : { ...rest, messages: [...messages] };
}
