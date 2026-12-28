// @ts-check
/**
 * A refused merge, in Meridian's words. GitHub and its command line answer a merge they will not make with
 * text written for someone at a terminal ("GraphQL: Base branch was modified. Review and try the merge
 * again. (mergePullRequest)"). That text is kept as it was said, and this reads it into what happened and
 * what to do next, once, for the Bridge's own messages, the Pull Request section and the task's row.
 *
 * Pure, and it only reads: nothing here decides whether a merge is tried.
 */

import { checksRunningReason, MAX_CHECK_NAMES } from "./review-recommendation.js";

/** Every kind of refusal that has words of its own. `other` is anything not recognised. */
export const MERGE_REFUSAL_KINDS = Object.freeze([
  "base_modified", "head_moved", "behind", "checks_failed", "checks_running", "conflict", "not_mergeable",
  "protected", "push", "other",
]);

/** The choice that remembers a merge and makes it once the pull request's checks have passed. */
export const MERGE_WHEN_CHECKS_PASS_LABEL = "Merge when checks pass";
/** What the task's row and its Pull Request section say while such a merge waits. */
export const WAITING_FOR_CHECKS_LABEL = "Waiting for checks";

/** How often a merge is asked for, at most, when GitHub answers with a refusal that passes by itself. */
export const MERGE_ATTEMPTS = 3;

const SHORT = 7;

/** A commit id cut for showing. @param {unknown} sha */
export function shortSha(sha) {
  return typeof sha === "string" ? sha.trim().slice(0, SHORT) : "";
}

/**
 * GitHub's own sentence without what its command line wrapped round it.
 * @param {unknown} raw
 */
export function githubWords(raw) {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .replace(/^(?:[X✗×!]\s+)?(?:GraphQL(?: error)?:\s*)?/i, "")
    .replace(/\s*\((?:mergePullRequest|enablePullRequestAutoMerge)\)\s*$/i, "")
    .trim()
    .slice(0, 300);
}

/**
 * The one line of a refused `gh pr merge` that says why. `gh` follows the reason with advice of its own
 * (flags that would merge at once with administrator rights, or later by itself); that advice is never
 * the reason and is never shown.
 * @param {unknown} stderr
 */
export function mergeRefusalLine(stderr) {
  const lines = String(stderr ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const said = lines.filter((line) => !/--admin|--auto|^Run the following|^\s*gh pr checkout/i.test(line));
  const reason = said.find((line) => /is not mergeable|GraphQL|HTTP \d{3}|was modified|required/i.test(line)) ?? said.pop() ?? "";
  return reason.slice(0, 300) || "no reason was given.";
}

/**
 * @param {string} text
 * @returns {import("./merge-refusal.js").MergeRefusalKind}
 */
function kindOf(text) {
  if (/^The synced branch could not be pushed/i.test(text)) return "push";
  if (/base branch was modified/i.test(text)) return "base_modified";
  if (/head branch was modified|head (?:sha|commit|ref)[^.]*(?:does not match|didn.t match|mismatch)|head branch is out of date/i.test(text)) return "head_moved";
  if (/not up to date with the base branch/i.test(text)) return "behind";
  if (/status checks?/i.test(text)) {
    if (/fail|did not succeed|unsuccessful|error/i.test(text)) return "checks_failed";
    if (/expected|in progress|pending|waiting|queued|running|not (?:yet )?(?:finished|completed)/i.test(text)) return "checks_running";
    return "protected";
  }
  if (/base branch policy|protected branch|review is required|approving review|review(?:s)? (?:is|are) required|rule violations?|repository rule|merging is blocked|not authorized|not allowed|permission|merge queue|changes (?:were )?requested|code owner/i.test(text)) return "protected";
  if (/merge conflict|conflicting|cannot be cleanly created/i.test(text)) return "conflict";
  if (/not mergeable/i.test(text)) return "not_mergeable";
  return "other";
}

/** Whether a refusal is worded as a conflict might be: a plain "not mergeable" is one until GitHub says
 *  otherwise, which the caller asks. @param {unknown} raw */
export function mergeRefusalMayBeConflict(raw) {
  const kind = kindOf(String(raw ?? ""));
  return kind === "conflict" || kind === "not_mergeable";
}

/**
 * Whether asking again, a moment later and unchanged, can succeed. Only a refusal that is about GitHub not
 * having caught up: with a push it was just sent (`pushed`), or with a change to the base.
 * @param {unknown} raw @param {{ pushed?: boolean }} [about]
 */
export function mergeRefusalPasses(raw, about = {}) {
  const kind = kindOf(String(raw ?? ""));
  if (kind === "base_modified") return true;
  return Boolean(about.pushed) && kind === "head_moved";
}

/**
 * What a refused merge means and what to do next.
 * @param {unknown} raw What was said when the merge was refused.
 * @param {{ pr?: number | undefined, base?: string | undefined, conflicted?: boolean | undefined }} [about]
 * @returns {import("./merge-refusal.js").MergeRefusal}
 */
export function explainMergeRefusal(raw, about = {}) {
  const text = String(raw ?? "").replace(/\s+/g, " ").trim();
  const pr = typeof about.pr === "number" && about.pr > 0 ? `Pull request #${about.pr}` : "The pull request";
  const base = (about.base && about.base.trim()) || "its base";
  const found = kindOf(text);
  // GitHub's own answer about the pull request outranks how a refusal happened to be worded.
  const kind = about.conflicted ? "conflict" : found;
  const words = githubWords(text);
  /** @param {string} said @param {string} next @param {string} row */
  const out = (said, next, row) => ({ kind, said, next, row, text: `${said} ${next}`, github: kind === "push" ? "" : words });
  switch (kind) {
    case "base_modified":
      return out(
        `${pr} was not merged: GitHub was still taking in a change to the branch or to ${base} when the merge was asked for.`,
        "Nothing is wrong with the pull request. Press Merge PR again.",
        "not merged · try again",
      );
    case "head_moved":
      return out(
        `${pr} was not merged: its branch on GitHub was not at the commit Meridian was merging.`,
        "Something pushed to it, or GitHub had not caught up. Look at the pull request's commits, then press Merge PR again.",
        "branch changed · try again",
      );
    case "behind":
      return out(
        `${pr} was not merged: GitHub requires the branch to be up to date with ${base}, and ${base} moved while the merge was on its way.`,
        `Press Merge PR again: Meridian brings ${base} into the branch first.`,
        "base moved · try again",
      );
    case "checks_failed":
      return out(
        `${pr} was not merged: a check that ${base} requires failed.`,
        "Send the failed checks to the task, or open the pull request to see why. It merges once they pass.",
        "required check failed",
      );
    case "checks_running":
      return out(
        `${pr} was not merged: a check that ${base} requires has not finished.`,
        "Press Merge PR again when the checks have passed.",
        "required check running",
      );
    case "conflict":
      return out(`${pr} has merge conflicts with ${base}.`, "Use Resolve conflicts to fix them.", "conflict");
    case "not_mergeable":
      return out(
        `${pr} was not merged: GitHub says it cannot be merged right now and did not say why.`,
        "Open the pull request to see what it is waiting for, then press Merge PR again.",
        "not mergeable · check PR",
      );
    case "protected":
      return out(
        `${pr} was not merged: a rule on ${base} does not allow it yet${/review|code owner|changes (?:were )?requested/i.test(text) ? " (an approving review is required)" : " (a required check or approval is missing)"}.`,
        "Open the pull request to see which rule, and merge once it is met. Meridian does not go round a branch rule.",
        "blocked by a branch rule",
      );
    case "push":
      return out(
        `${pr} was not merged: Meridian brought ${base} into the branch and the push of that was refused.`,
        `${text.replace(/[.\s]+$/, "")}. Fix what the push names, or ask the task to, then press Merge PR again.`,
        "push refused · see Details",
      );
    default:
      return out(
        `${pr} was not merged: GitHub refused.`,
        "Open the pull request to see why, then press Merge PR again.",
        "merge refused · see Details",
      );
  }
}

/** The first few names, and how many more. @param {readonly string[]} names */
function namesShown(names) {
  return names.slice(0, MAX_CHECK_NAMES).join(", ") + (names.length > MAX_CHECK_NAMES ? ` and ${names.length - MAX_CHECK_NAMES} more` : "");
}

/**
 * What is known of the checks of an open pull request's head, as one sentence, or `null` when nothing is
 * known. Checks of another commit than the one the task is on (`headSha`, when the caller knows it) say
 * nothing about this work, and a pull request with no check reported has nothing to say.
 * @param {{ state?: string, number?: number, checks?: { state?: unknown, headSha?: unknown, failed?: unknown } | null } | null | undefined} pr
 * @param {string | null | undefined} [headSha]
 * @returns {import("./merge-refusal.js").ChecksSaid | null}
 */
export function pullRequestChecksSaid(pr, headSha) {
  const checks = pr?.state === "open" ? pr.checks : null;
  if (!checks || typeof checks.headSha !== "string" || !checks.headSha) return null;
  if (headSha && checks.headSha !== headSha) return null;
  const commit = shortSha(checks.headSha);
  const names = Array.isArray(checks.failed)
    ? checks.failed.filter((name) => typeof name === "string").map((name) => name.replace(/\s+/g, " ").trim()).filter(Boolean) : [];
  if (checks.state === "failed") {
    const shown = namesShown(names);
    return {
      state: "failed", commit, names, pill: names.length > 1 ? `${names.length} checks failed` : "Check failed",
      text: shown ? `Checks failed on commit ${commit}: ${shown}.` : `Checks failed on commit ${commit}.`,
    };
  }
  if (checks.state === "pending") {
    return { state: "pending", commit, names: [], pill: "Checks running", text: checksRunningReason(checks.headSha) };
  }
  if (checks.state === "passed") {
    return { state: "passed", commit, names: [], pill: "Checks passed", text: `Checks passed on commit ${commit}.` };
  }
  return null;
}

/**
 * The question asked before a merge that would go over checks that failed or have not finished, or `null`
 * when there is nothing to ask. Merging stays the person's choice; it is never made by one unasked press.
 * @param {import("./merge-refusal.js").ChecksSaid | null | undefined} said
 * Checks that are still running have a better answer than either: `waitLabel` names it. Meridian merges
 * when they pass, and that is the choice offered first.
 * @returns {{ title: string, detail: string, confirmLabel: string, cancelLabel: string, waitLabel?: string } | null}
 */
export function mergeOverChecksQuestion(said) {
  if (!said || said.state === "passed") return null;
  if (said.state === "failed") {
    return {
      title: said.names.length > 1 ? `${said.names.length} checks failed` : "A check failed",
      detail: `${said.text} Merging now ships the work with ${said.names.length > 1 ? "those checks" : "that check"} failing. The safer step is to send the failed checks to the task and merge once they pass.`,
      confirmLabel: "Merge anyway",
      cancelLabel: "Go back",
    };
  }
  return {
    title: "Checks are still running",
    detail: `${said.text} Meridian can merge this by itself when they pass. Merging now does not wait for them, so a failure would be found after the work is in.`,
    confirmLabel: "Merge anyway",
    cancelLabel: "Go back",
    waitLabel: MERGE_WHEN_CHECKS_PASS_LABEL,
  };
}

/**
 * Why Meridian itself held a merge back for the pull request's checks, as the sentence the person reads.
 * @param {"failed" | "pending" | "restarted" | "unseen"} why
 * @param {{ pr: number, head?: string | undefined, base?: string | undefined, failed?: readonly string[] | undefined, synced?: boolean | undefined }} about
 */
export function mergeHeldForChecks(why, about) {
  const commit = shortSha(about.head);
  const on = commit ? ` on commit ${commit}` : "";
  const base = (about.base && about.base.trim()) || "its base";
  if (why === "failed") {
    const names = (about.failed ?? []).map((name) => String(name).replace(/\s+/g, " ").trim()).filter(Boolean);
    const shown = namesShown(names);
    return `Pull request #${about.pr} was not merged: its checks failed${on}${shown ? ` (${shown})` : ""}. Send the failed checks to the task, or press Merge PR again and choose to merge anyway.`;
  }
  if (why === "pending") {
    return `Pull request #${about.pr} was not merged: its checks are still running${on}. Press Merge PR again when they finish, or press it now and choose to merge anyway.`;
  }
  const pushed = about.synced
    ? `Meridian brought ${base} into the task's branch and pushed it${commit ? ` as commit ${commit}` : ""}`
    : `Meridian pushed the task's latest commit${commit ? ` (${commit})` : ""}`;
  if (why === "unseen") {
    return `Pull request #${about.pr} was not merged: ${pushed}, and GitHub has not taken that push in yet. Press Merge PR again in a moment.`;
  }
  return `Pull request #${about.pr} was not merged: ${pushed}, so GitHub's checks start again on that commit. Press Merge PR again when they finish.`;
}

/**
 * What is said when a merge a person asked for was not made yet and is remembered instead: Meridian makes
 * it when the pull request's checks have passed. `opening`: there is no pull request yet and one is being
 * opened.
 * @param {"pending" | "restarted" | "unseen" | "opening"} why
 * @param {{ pr?: number | undefined, head?: string | undefined, base?: string | undefined, synced?: boolean | undefined }} about
 */
export function mergeWaitsForChecks(why, about) {
  const then = "Meridian merges it when they pass; nothing is needed from you.";
  if (why === "opening") return `Waiting for checks: a pull request is being opened, and its checks start when it is. ${then}`;
  const commit = shortSha(about.head);
  const base = (about.base && about.base.trim()) || "its base";
  const pr = `pull request #${about.pr}`;
  if (why === "pending") return `Waiting for checks: the checks of ${pr} are still running${commit ? ` on commit ${commit}` : ""}. ${then}`;
  const pushed = about.synced
    ? `Meridian brought ${base} into the task's branch and pushed it${commit ? ` as commit ${commit}` : ""}`
    : `Meridian pushed the task's latest commit${commit ? ` (${commit})` : ""}`;
  return `Waiting for checks: ${pushed}, so the checks of ${pr} start again on that commit. ${then}`;
}
