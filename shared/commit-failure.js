/** The words for an end-of-reply commit that was not made. The cockpit's callout, the message it drafts for the
 *  task and the note the Bridge puts before the task's next prompt all say the same thing, so they are written
 *  once.
 *
 *  Two different things are kept in the same record. A refusal: a check of the project said no, or git did.
 *  That is an error, and it is worded and coloured as one. A hold (`checks-changed`, `isCommitHold`): the task
 *  changed a script that runs with the person's rights at a commit, so Meridian asks first. Nothing failed
 *  there, so nothing about it says refused, blocked or failed, and the task is told nothing: it cannot answer. */

/** Longest hook output kept on a task's record. */
export const COMMIT_OUTPUT_MAX = 16000;
/** Longest hook output quoted in a message to the task: enough to hold the refusal, short enough to read. */
export const COMMIT_OUTPUT_MESSAGE_MAX = 6000;

/** What the empty commit and review states say while a task's commits are refused. */
export const NOTHING_COMMITTED = "Nothing committed: the last commit was refused (see Pull Request).";

/** Whether a commit that was not made is waiting for the person's OK, as against refused. */
export function isCommitHold(failure) {
  return failure?.step === "checks-changed";
}

/** The line under the reply while a commit waits for the person's OK. */
export const COMMIT_WAITING = "Waiting for your OK to commit (see Pull Request).";
/** What the empty commit and review states say meanwhile. */
export const COMMIT_WAITING_SHORT = "Waiting for your OK to commit.";
/** The task's row meanwhile. */
export const COMMIT_HOLD_LABEL = "Needs your OK";
/** The one button that gives it, wherever it is named. */
export const ALLOW_COMMIT_LABEL = "Allow and commit";
/** The heading and the words of the question itself. */
export const COMMIT_HOLD_HEADING = "OK to commit?";

/** What a plan step that is finished but for the person's OK says of itself. Kept as the step's `error`, and the
 *  only trace of such a step in a plan saved before `commitWaiting` was recorded. */
export const PLAN_STEP_COMMIT_WAITING = "Its changes wait for your OK to commit (see Pull Request).";

/** The index of the plan step whose finished work waits only for the person's OK to commit, or -1. */
export function waitingPlanStepIndex(plan) {
  return plan ? plan.steps.findIndex((step) => step.status === "failed" && step.commitWaiting === true) : -1;
}

/** What a plan step that is finished but for its refused commit says of itself. */
export const PLAN_STEP_COMMIT_REFUSED = "Its work is finished, but its commit was refused (see Pull Request).";

/** The index of the plan step whose finished work only lacks its commit, which was refused, or -1. */
export function refusedPlanStepIndex(plan) {
  return plan ? plan.steps.findIndex((step) => step.status === "failed" && step.commitRefused === true) : -1;
}

/** What a plan stands at while one of its steps waits for the person's OK, or null when none does: which step it
 *  is, how many steps are left after it, and what the OK does to the plan. */
export function planCommitWait(plan) {
  return planStandsAt(plan, waitingPlanStepIndex(plan));
}

/** The same for a step whose commit was refused: what the commit that goes through does to the plan. */
export function planCommitRefused(plan) {
  return planStandsAt(plan, refusedPlanStepIndex(plan));
}

function planStandsAt(plan, index) {
  if (!plan || index === -1) return null;
  const others = plan.steps.filter((_, at) => at !== index);
  return {
    index, number: index + 1, total: plan.steps.length, title: plan.steps[index].title,
    left: others.filter((step) => step.status !== "done" && step.status !== "skipped").length,
    paused: plan.state === "paused",
    stopped: others.some((step) => step.status === "failed"),
  };
}

/** How much of the plan is left after the waiting step, and what that means for merging. */
export function planStepsLeft(wait) {
  if (wait.left === 0) return "It is the plan's last step.";
  return wait.left === 1
    ? "1 step is left after it, and nothing merges until that step is finished."
    : `${wait.left} steps are left after it, and nothing merges until they are finished.`;
}

/** The waiting step in two sentences, the same in the Pull Request and Review sections and the row's tooltip. */
export function planCommitWaitSentence(wait) {
  return `Step ${wait.number}/${wait.total} (“${wait.title}”) is finished and waits for your OK to commit. ${planStepsLeft(wait)}`;
}

/** The step whose commit was refused, in the same two sentences. */
export function planCommitRefusedSentence(wait) {
  return `Step ${wait.number}/${wait.total} (“${wait.title}”) is finished, but its commit was refused. ${planStepsLeft(wait)}`;
}

/** What is said where a commit was not made and there is nothing else to show: refused, or waiting. */
export function nothingCommitted(failure) {
  return isCommitHold(failure) ? COMMIT_WAITING_SHORT : NOTHING_COMMITTED;
}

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

/** What a commit was refused by, to begin a sentence with. */
export function commitRefuser(failure) {
  return failure.step === "pre-commit" || failure.step === "commit-msg" ? `The project's ${failure.step} check` : "Git";
}

/** What went wrong with a commit that no change to the task's files can settle, or "" when that is not known. */
export function commitFaultSentence(failure) {
  const what = failure.step === "pre-commit" || failure.step === "commit-msg" ? commitRefuser(failure) : "The commit";
  switch (failure.fault?.kind) {
    case "timeout": return `${what} did not finish in time and was stopped.`;
    case "missing-program": return failure.fault.program
      ? `${what} needs “${failure.fault.program}”, which was not found on this computer.` : `${what} could not be started on this computer.`;
    case "crashed": return `${what} crashed before it gave an answer.`;
    case "identity": return "Git has no name and email to put on commits on this computer.";
    default: return "";
  }
}

/** One plain sentence: what refused the commit and how much is waiting behind it. */
export function commitFailureSentence(failure) {
  const left = waiting(failure.files);
  const fault = commitFaultSentence(failure);
  if (fault) return `${fault} Because of that, ${left}.`;
  if (failure.step === "pre-commit" || failure.step === "commit-msg") {
    return `The project's ${failure.step} check refused the last commit, so ${left}.`;
  }
  if (failure.step === "left-changed") {
    return `The last commit went through, but files were still changed after it (a commit hook may have rewritten them), so ${left}.`;
  }
  if (failure.step === "checks-changed") {
    const many = (failure.checks?.files.length ?? 1) > 1;
    return `This task changed ${many ? "scripts that run" : "a script that runs"} on your computer when you commit. Check ${many ? "them" : "it"}, then allow ${many ? "them" : "it"}.`;
  }
  return `The last commit was refused, so ${left}.`;
}

/** What the commit wrote, or the short reason when it wrote nothing more. */
export function commitFailureOutput(failure) {
  return (failure.output ?? "").trim() || failure.reason;
}

function instruction({ step, fault }) {
  if (fault) {
    return "This is not about your changes, so do not change them for it, and do not edit or bypass the check (no --no-verify). Say in one line whether it looks settled, and end your reply.";
  }
  if (step === "pre-commit" || step === "commit-msg") {
    return "Fix the cause in the changed files; do not edit or bypass the check (no --no-verify).";
  }
  if (step === "left-changed") {
    return "Find what changes the files after a commit and fix the cause; do not edit or bypass the project's checks (no --no-verify).";
  }
  if (step === "checks-changed") {
    return "This waits for the person's OK in the task's Pull Request card. There is nothing for you to do about it.";
  }
  return "Fix the cause; do not bypass the project's checks (no --no-verify).";
}

const COMMIT_SAID = "What the commit said:";
const COMMITS_AGAIN = "Meridian commits again when your reply ends.";

/** Whether a message is one `commitFailureMessage` wrote. */
export function isCommitFailureMessage(text) {
  return text.includes(`\n\n${COMMIT_SAID}\n`) && text.trimEnd().endsWith(COMMITS_AGAIN);
}

/** The message for the task's own session: the refusal, its output, and what to do about it. */
export function commitFailureMessage(failure) {
  const output = clipCommitOutput(commitFailureOutput(failure), COMMIT_OUTPUT_MESSAGE_MAX);
  return [
    commitFailureSentence(failure),
    "",
    COMMIT_SAID,
    ...output.split("\n").map((line) => `    ${line}`),
    "",
    `${instruction(failure)} ${COMMITS_AGAIN}`,
  ].join("\n");
}

/** The message that asks the task to undo its changes to the project's commit checks: for when the person
 *  did not want them. Allowing them is the person's own button and needs no message. */
export function commitChecksUndoMessage(failure) {
  const output = clipCommitOutput(commitFailureOutput(failure), COMMIT_OUTPUT_MESSAGE_MAX);
  return [
    "Undo your changes to the scripts that run when this project commits. I did not ask for them.",
    "",
    "Each line ends with a file you changed, after the check that runs it:",
    ...output.split("\n").map((line) => `    ${line}`),
    "",
    "Put each of those files back exactly as it was at the commit this task started from (a file you added is removed, one you removed comes back), and leave the rest of your work as it is. Meridian commits again when your reply ends.",
  ].join("\n");
}
