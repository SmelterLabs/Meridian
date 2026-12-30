import { commitFaultSentence, commitRefuser, isCommitHold } from "../../../../shared/commit-failure.js";
import { MAX_AUTOMATION_PAUSE_REASON } from "../../../../shared/automation-settings.js";
import { MAX_AUTOMATIC_COMMIT_SENDS } from "../../../../shared/review-recommendation.js";
import type { TaskCommitFailure, TaskCommitFault } from "../../../../shared/contracts/project-chat.js";

/**
 * A refused end-of-reply commit as it is kept on the task's row, how often it was sent to the task, and what
 * automation may do about it.
 *
 * Everything here is pure. The one caller that sends (`ProjectChat.sendCommitFailure`) is what the Send to task
 * button and automation both use. A check that can never pass must not cost more than two replies, so sends are
 * counted until a commit goes through, and work that did not change is never sent again.
 */

/** The record with what only the Bridge needs of it. */
export interface KeptCommitFailure extends TaskCommitFailure {
  /** The reply behind this commit ended by itself with nothing else open: not cut short, stopped or failed, and
   *  it neither asked something nor said its step was blocked. Absent on a record from before it was kept. */
  finished?: true;
  /** The commit the copy was on, and one value for the work that was refused (`workFingerprint`). */
  head?: string;
  work?: string;
  /** The refused commit was itself a repair for a pull request that waits to be merged, so its fix is one too. */
  repair?: true;
}

/** One time a refusal was sent to the task as a message of its own. */
export interface CommitSend {
  at: string;
  by: "person" | "automation";
  /** The refused work, as the record had it. */
  work?: string;
  /** The message reached the task's conversation. Until then nothing was sent. */
  delivered?: true;
}

/** Most sends kept on a row. Only the first two matter to the limit. */
export const MAX_COMMIT_SENDS_KEPT = 10;

/**
 * What automation does about a refused commit.
 *
 * - `send`: presses Send to task.
 * - `fault`: the task cannot settle it, so the person is asked at once.
 * - `limit`: the task had its tries. `unchanged`: it was told already and the work is the same.
 * - `person`: not automation's at all. A commit that waits for the person's OK is a question to them, and a
 *   reply that did not end cleanly has something else to look at first.
 */
export type CommitRefusalNext = "send" | "fault" | "limit" | "unchanged" | "person";

export const deliveredSends = (sends: readonly CommitSend[] | undefined): CommitSend[] =>
  (sends ?? []).filter((send) => send.delivered);

export function commitRefusalNext(failure: KeptCommitFailure, sends: readonly CommitSend[] | undefined): CommitRefusalNext {
  if (isCommitHold(failure) || !failure.finished) return "person";
  if (failure.fault) return "fault";
  const sent = deliveredSends(sends);
  if (sent.length >= MAX_AUTOMATIC_COMMIT_SENDS) return "limit";
  // Work that could not be compared counts as unchanged once it has been sent.
  if (sent.length && (!failure.work || sent.some(({ work }) => !work || work === failure.work))) return "unchanged";
  return "send";
}

/** The record as a client gets it: without what only the Bridge needs, and with whether automation would send it. */
export function shownCommitFailure(
  { finished: _finished, head: _head, work: _work, repair: _repair, ...failure }: KeptCommitFailure,
  next: CommitRefusalNext,
): TaskCommitFailure {
  return { ...failure, ...(next === "send" ? { automatic: true as const } : {}) };
}

/** The one plain question a stop over a refused commit asks, cut to what a pause keeps. */
export function commitStopQuestion(failure: TaskCommitFailure, next: "fault" | "limit" | "unchanged", sent: number): string {
  if (next === "fault") return `${commitFaultSentence(failure)} Can you put that right, then press Send to task?`;
  const start = failure.step === "left-changed" ? "Files are still changed after the task's commit" : `${commitRefuser(failure)} still refuses the commit`;
  const tried = next === "limit" ? ` after the task tried to fix it ${sent === 2 ? "twice" : `${sent} times`}` : ", and the task changed nothing when it was told";
  const end = " Let it try again, or look yourself?";
  const room = MAX_AUTOMATION_PAUSE_REASON - `${start}${tried}: “…”${end}`.length;
  const said = failure.reason.replace(/\s+/g, " ").trim();
  return `${start}${tried}: “${said.length > room ? `${said.slice(0, room).trimEnd()}…` : said}”${end}`;
}

/** Why a refusal was sent, for the transcript's one line. */
export function commitSentBecause(failure: TaskCommitFailure): string {
  return failure.step === "left-changed" ? "files were still changed after it" : `${commitRefuser(failure).replace(/^The /, "the ")} refused it`;
}

/** What is said after the question in the transcript. */
export const COMMIT_STOP_NEXT =
  "Press Send to task to let the task try again. Automation also carries on by itself once the changes are committed.";

const fields = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const HEX = /^[0-9a-f]{40,64}$/;

/** What of a saved record only the Bridge uses. A part that cannot be read is left out, which can only leave
 *  more to the person. */
export function readKeptCommitFailure(saved: Record<string, unknown>): Pick<KeptCommitFailure, "fault" | "finished" | "head" | "work" | "repair"> {
  const fault = fields(saved.fault);
  const kinds: readonly TaskCommitFault["kind"][] = ["timeout", "missing-program", "crashed", "identity"];
  const kind = kinds.find((name) => name === fault?.kind);
  return {
    ...(kind ? { fault: { kind, ...(typeof fault?.program === "string" && fault.program ? { program: fault.program.slice(0, 80) } : {}) } } : {}),
    ...(saved.finished === true ? { finished: true as const } : {}),
    ...(typeof saved.head === "string" && HEX.test(saved.head) ? { head: saved.head } : {}),
    ...(typeof saved.work === "string" && HEX.test(saved.work) ? { work: saved.work } : {}),
    ...(saved.repair === true ? { repair: true as const } : {}),
  };
}

/** The saved sends. One that cannot be read still counts as a send: a damaged record never buys another try. */
export function readCommitSends(saved: unknown): CommitSend[] | undefined {
  if (saved === undefined) return undefined;
  const used: CommitSend = { at: new Date(0).toISOString(), by: "automation", delivered: true };
  if (!Array.isArray(saved)) return [used, used];
  const sends = saved.slice(-MAX_COMMIT_SENDS_KEPT).map((item): CommitSend => {
    const send = fields(item);
    if (!send || typeof send.at !== "string" || send.at.length > 64 || Number.isNaN(Date.parse(send.at))) return used;
    return {
      at: send.at, by: send.by === "person" ? "person" : "automation",
      ...(typeof send.work === "string" && HEX.test(send.work) ? { work: send.work } : {}),
      ...(send.delivered === true ? { delivered: true as const } : {}),
    };
  });
  return sends.length ? sends : undefined;
}
