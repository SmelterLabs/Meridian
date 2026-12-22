/** The words for a task whose copy or pull request is not where Meridian left it. The Bridge's refusals and
 *  the cockpit's cards say the same thing, so they are written once. */

/** What the task's row says while its copy is on another branch or on no branch. */
export const OFF_BRANCH_LABEL = "Copy off its branch";

/** The button that puts the copy back on the task's branch. */
export const RETURN_TO_BRANCH_LABEL = "Return to task branch";

/** Where the copy is, as a person would say it: a branch by name, or a detached HEAD. */
export function copyPlace(on) {
  return on ? on : "a detached HEAD (no branch)";
}

/** One plain sentence: where the task's copy is and where it should be. */
export function offBranchSentence(branch, on) {
  return `This task's copy is on ${copyPlace(on)}, not on its branch ${branch}.`;
}

/** What to do about it, after the sentence above. */
export const OFF_BRANCH_FIX = "Return it to the task branch before reviewing or opening a pull request.";

function commitCount(n) {
  return n === 1 ? "1 commit" : `${n} commits`;
}

/** A pull request that merged outside Meridian without everything on the task's branch. */
export function outsideMergeSentence(gap) {
  const n = gap.missingCount;
  return `Pull request #${gap.number} was merged outside Meridian, but ${commitCount(n)} on this task's branch ` +
    `${n === 1 ? "is" : "are"} not in it, so the task was left open and nothing was cleaned up.`;
}

/** What a plan step's blocked reason reads as in a row. */
export function blockedStepLabel(reason, max = 90) {
  const said = String(reason ?? "").replace(/\s+/g, " ").trim();
  if (!said) return "Plan step blocked";
  return `Plan step blocked · ${said.length > max ? `${said.slice(0, max - 1).trimEnd()}…` : said}`;
}
