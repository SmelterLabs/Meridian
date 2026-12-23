import { runGit, type GitRunner } from "../sessions/worktree.js";

/**
 * What happened on a task's branch between the commit a review covered and the commit under review now,
 * read so that a re-review can be given exactly the part nobody has looked at.
 *
 * A branch moves in three ways after a review: the task commits, the base is merged in cleanly (a
 * sync), or the base is merged in and somebody decides how the two sides fit together (a resolution).
 * A clean sync holds nothing a person wrote. A resolution does, and `git show --remerge-diff` shows
 * exactly that: the difference between what Git produces by itself and what was committed.
 *
 * Everything here answers `null` when the history is not that simple shape or Git cannot say, and the
 * caller then reviews the whole task as it always did. `--remerge-diff` needs Git 2.36 and
 * `merge-tree --write-tree` Git 2.38; an older Git fails the call and takes the same way out.
 */

/** Commits walked back from HEAD before giving up on reading the history. */
const MAX_CHAIN_COMMITS = 300;
/** Resolutions one prompt describes. More than this is reviewed as a whole task. */
export const MAX_PROMPT_RESOLUTIONS = 6;
const MAX_CONFLICTED_PATHS = 100;
const MAX_REMERGE_CHARS = 60_000;
const MAX_SIDE_CHARS = 20_000;

export interface MergeResolution {
  /** The merge commit. */
  readonly merge: string;
  /** Its first parent: the task's branch before the merge. */
  readonly ours: string;
  /** Its second parent: the base that was merged in. */
  readonly theirs: string;
  /** Paths Git could not merge by itself. Empty when the merge applied cleanly and was edited anyway. */
  readonly conflicted: readonly string[];
  /** `git show --remerge-diff`. Absent when it is too large for a prompt. */
  readonly remerge?: string | undefined;
}

export interface CommitRange {
  /** The commit before the first of the run (not part of it). */
  readonly from: string;
  /** The last commit of the run. */
  readonly to: string;
}

export interface ChangesSinceReview {
  /** The commit the earlier review covered. */
  readonly reviewed: string;
  readonly head: string;
  /** Runs of the task's own commits with no merge between them, oldest first. */
  readonly commitRanges: readonly CommitRange[];
  /** Merges of the base whose result is not what Git produces by itself, oldest first. */
  readonly resolutions: readonly MergeResolution[];
  /** Merges of the base that are exactly what Git produces by itself. */
  readonly cleanSyncs: number;
}

/** A resolution with the two sides' own changes to the conflicted paths, for the prompt. */
export interface PromptResolution extends MergeResolution {
  /** What the task had changed in the conflicted paths. Absent when unreadable or too large. */
  readonly oursDiff?: string | undefined;
  /** What the base had changed in the conflicted paths. Absent when unreadable or too large. */
  readonly theirsDiff?: string | undefined;
  readonly mergeBase?: string | undefined;
}

/**
 * Reads the first-parent history from `reviewed` to `head`. Null unless every commit on it is either one
 * of the task's own or a two-parent merge whose second parent is in the base's history.
 */
export async function readChangesSinceReview(
  folder: string,
  baseRef: string,
  reviewed: string,
  head: string,
  git: GitRunner = runGit,
): Promise<ChangesSinceReview | null> {
  const run = async (args: string[], timeout = 30_000) => git(args, folder, timeout).catch(() => null);
  const start = await run(["rev-parse", "--verify", "--quiet", `${reviewed}^{commit}`]);
  const from = start?.code === 0 ? start.stdout.trim() : "";
  if (!from) return null;
  const listed = await run(["rev-list", "--first-parent", "--parents", `--max-count=${MAX_CHAIN_COMMITS + 1}`, `${from}..${head}`]);
  if (!listed || listed.code !== 0) return null;
  const chain = listed.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((parts) => parts[0]);
  if (chain.length === 0 || chain.length > MAX_CHAIN_COMMITS) return null;
  chain.reverse();
  // The reviewed commit must be on the first-parent line itself, not only reachable through a merge.
  if (chain[0]![1] !== from) return null;

  const commitRanges: CommitRange[] = [];
  const resolutions: MergeResolution[] = [];
  let cleanSyncs = 0;
  let open: { from: string; to: string } | null = null;
  for (const [sha, first, second, extra] of chain) {
    if (!sha || !first || extra) return null;
    if (!second) {
      if (open) open.to = sha;
      else open = { from: first, to: sha };
      continue;
    }
    if (open) { commitRanges.push(open); open = null; }
    // A merge of anything but the base brings in work no review of this task has seen.
    const inBase = await run(["merge-base", "--is-ancestor", second, baseRef]);
    if (inBase?.code !== 0) return null;
    const merged = await run(["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", first, second], 60_000);
    if (!merged || (merged.code !== 0 && merged.code !== 1)) return null;
    const [mechanical, ...names] = merged.stdout.split("\0");
    const tree = await run(["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
    if (!mechanical?.trim() || tree?.code !== 0) return null;
    if (merged.code === 0 && mechanical.trim() === tree.stdout.trim()) {
      cleanSyncs += 1;
      continue;
    }
    if (resolutions.length >= MAX_PROMPT_RESOLUTIONS) return null;
    const conflicted = [...new Set(names.filter(Boolean))];
    if (conflicted.length > MAX_CONFLICTED_PATHS) return null;
    // The one call an older Git does not have. A failure, or nothing to show for a merge that is known
    // to differ from the mechanical one, means the resolution cannot be put in front of a reviewer.
    const remerge = await run(["show", "--remerge-diff", "--no-color", "--no-ext-diff", "--format=", sha], 60_000);
    if (!remerge || remerge.code !== 0 || !remerge.stdout.trim()) return null;
    resolutions.push({
      merge: sha, ours: first, theirs: second, conflicted,
      ...(remerge.stdout.length <= MAX_REMERGE_CHARS ? { remerge: remerge.stdout } : {}),
    });
  }
  if (open) commitRanges.push(open);
  return { reviewed: from, head, commitRanges, resolutions, cleanSyncs };
}

/** Adds each side's own changes to the conflicted paths. A side that cannot be read is left out. */
export async function readResolutionSides(
  folder: string,
  resolution: MergeResolution,
  git: GitRunner = runGit,
): Promise<PromptResolution> {
  if (resolution.conflicted.length === 0) return resolution;
  const run = async (args: string[]) => git(args, folder, 60_000).catch(() => null);
  const base = await run(["merge-base", resolution.ours, resolution.theirs]);
  const mergeBase = base?.code === 0 ? base.stdout.split(/\r?\n/)[0]?.trim() : "";
  if (!mergeBase) return resolution;
  const paths = resolution.conflicted.map((path) => `:(literal)${path}`);
  const side = async (tip: string) => {
    const res = await run(["diff", "--no-ext-diff", "--no-color", mergeBase, tip, "--", ...paths]);
    return res?.code === 0 && res.stdout.trim() && res.stdout.length <= MAX_SIDE_CHARS ? res.stdout : undefined;
  };
  const [oursDiff, theirsDiff] = await Promise.all([side(resolution.ours), side(resolution.theirs)]);
  return { ...resolution, mergeBase, ...(oursDiff ? { oursDiff } : {}), ...(theirsDiff ? { theirsDiff } : {}) };
}

function fenced(text: string, lang: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text.trimEnd()}\n${fence}`;
}

const short = (sha: string) => sha.slice(0, 7);

/** What a reviewer is asked about a resolution, whether it is the whole review or part of one. */
export const RESOLUTION_QUESTIONS: readonly string[] = [
  "- For every conflicted file: was either side's change lost, duplicated or combined wrongly? Does the result still do what the task intended and what the base's change intended?",
  "- The resolution diff is `git show --remerge-diff`: it compares what Git produced by itself, conflict markers included, with what was committed. Every line in it is a decision somebody made. Lines removed with `<<<<<<<`, `=======` and `>>>>>>>` around them are the two sides; what replaced them is the resolution.",
  "- A change in that diff to a file that is not listed as conflicted is an edit made inside the merge commit. Nothing forced it, so check it as carefully as a resolved conflict.",
  "- Changes that came from the base and merged without a conflict are not part of this task and are out of scope.",
];

/** The prompt sections that put each resolution in front of the reviewer. */
export function resolutionPromptSections(resolutions: readonly PromptResolution[], baseRef: string): string[] {
  const sections: string[] = [];
  resolutions.forEach((item, index) => {
    const count = resolutions.length > 1 ? ` ${index + 1} of ${resolutions.length}` : "";
    sections.push(
      "",
      `#### Resolution${count}: merge \`${short(item.merge)}\` of \`${baseRef}\` (\`${short(item.theirs)}\`) into the task (\`${short(item.ours)}\`)`,
      item.conflicted.length > 0
        ? `Conflicted paths: ${item.conflicted.map((path) => `\`${path}\``).join(", ")}`
        : "Git merged these two commits without a conflict, and the merge commit still differs from that result: it carries edits of its own.",
      "",
      "What was decided in the merge commit:",
      item.remerge
        ? fenced(item.remerge, "diff")
        : `Too large to include. Read it with \`git show --remerge-diff ${item.merge}\`.`,
    );
    if (item.conflicted.length === 0) return;
    const range = (tip: string) => `git diff ${item.mergeBase ? short(item.mergeBase) : `$(git merge-base ${short(item.ours)} ${short(item.theirs)})`} ${short(tip)} -- <path>`;
    sections.push(
      "",
      "What the task had changed in the conflicted paths before the merge:",
      item.oursDiff ? fenced(item.oursDiff, "diff") : `Not included. Read it with \`${range(item.ours)}\`.`,
      "",
      `What \`${baseRef}\` had changed in the same paths:`,
      item.theirsDiff ? fenced(item.theirsDiff, "diff") : `Not included. Read it with \`${range(item.theirs)}\`.`,
    );
  });
  return sections;
}
