/** The words for a review that does not cover what the task holds now, and for a task that is busy. The
 *  Bridge, the cockpit and a posted pull request comment say the same thing, so they are written once. */

/** How the Bridge used to report any change in a task's copy during a review, whoever made it. */
export const OLD_REVIEWER_BLAME = "Reviewer violated read-only rule";

/** The one quiet line a task's chat gets when a message is sent while its review runs. */
export const REVIEW_RUNNING_NOTICE = "A review is running. It will cover the work before this message.";

function short(sha) {
  return String(sha ?? "").slice(0, 7) || "its commit";
}

/**
 * A finished review whose copy changed while it ran. `task`: Meridian was at work in the copy (a turn, a
 * plan step, its own commit, sync or merge). `files`: something Meridian did not start changed them.
 */
export function reviewChangedDuringSentence(by, commitSha) {
  return by === "task"
    ? `The task changed while this review ran, so it covers ${short(commitSha)}, not the latest work.`
    : `The files changed while the review ran, so it covers ${short(commitSha)}, not what the copy holds now.`;
}

/** Files that were uncommitted before the review started: the task's own, and outside what was reviewed. */
export function looseFilesSentence(files, commitSha) {
  const list = `${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}`;
  return `The task has uncommitted changes (${list}). This review covers only ${short(commitSha)}.`;
}

/** Why the review and pull request buttons are off while a task's tool is working. */
export function taskWorkingReason(toolName) {
  return `${toolName || "The task"} is working. You can review or ship when it finishes.`;
}
