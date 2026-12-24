/** The words for a refused end-of-reply commit. The cockpit's callout, the message it drafts for the task
 *  and the note the Bridge puts before the task's next prompt all say the same thing, so they are written once. */

/** Longest hook output kept on a task's record. */
export const COMMIT_OUTPUT_MAX = 16000;
/** Longest hook output quoted in a message to the task: enough to hold the refusal, short enough to read. */
export const COMMIT_OUTPUT_MESSAGE_MAX = 6000;

/** What the empty commit and review states say while a task's commits are refused. */
export const NOTHING_COMMITTED = "Nothing committed: the last commit was refused (see Pull Request).";

/** Cuts long output in the middle: a hook names what it is at the start and gives its verdict at the end. */
export function clipCommitOutput(text, max = COMMIT_OUTPUT_MAX) {
  const said = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (said.length <= max) return said;
  const head = Math.floor(max / 4);
  const tail = max - head;
  return `${said.slice(0, head).trimEnd()}\n… (${said.length - max} characters left out) …\n${said.slice(-tail).trimStart()}`;
}

function waiting(files) {
  if (!files) return "its changes are not on the branch";
  return files === 1 ? "1 changed file is not on the branch" : `${files} changed files are not on the branch`;
}

/** One plain sentence: what refused the commit and how much is waiting behind it. */
export function commitFailureSentence(failure) {
  const left = waiting(failure.files);
  if (failure.step === "pre-commit" || failure.step === "commit-msg") {
    return `The project's ${failure.step} check refused the last commit, so ${left}.`;
  }
  if (failure.step === "left-changed") {
    return `The last commit went through, but files were still changed after it (a commit hook may have rewritten them), so ${left}.`;
  }
  if (failure.step === "checks-changed") {
    return `This task changed the project's own commit checks, so ${left} until you allow it.`;
  }
  return `The last commit was refused, so ${left}.`;
}

/** What the commit wrote, or the short reason when it wrote nothing more. */
export function commitFailureOutput(failure) {
  return (failure.output ?? "").trim() || failure.reason;
}

function instruction(step) {
  if (step === "pre-commit" || step === "commit-msg") {
    return "Fix the cause in the changed files; do not edit or bypass the check (no --no-verify).";
  }
  if (step === "left-changed") {
    return "Find what changes the files after a commit and fix the cause; do not edit or bypass the project's checks (no --no-verify).";
  }
  if (step === "checks-changed") {
    return "Only the person can allow this, with the button in the task's Pull Request card. If nobody asked for the checks to be changed, put them back; otherwise carry on.";
  }
  return "Fix the cause; do not bypass the project's checks (no --no-verify).";
}

/** The message for the task's own session: the refusal, its output, and what to do about it. */
export function commitFailureMessage(failure) {
  const output = clipCommitOutput(commitFailureOutput(failure), COMMIT_OUTPUT_MESSAGE_MAX);
  return [
    commitFailureSentence(failure),
    "",
    "What the commit said:",
    ...output.split("\n").map((line) => `    ${line}`),
    "",
    `${instruction(failure.step)} Meridian commits again when your reply ends.`,
  ].join("\n");
}
