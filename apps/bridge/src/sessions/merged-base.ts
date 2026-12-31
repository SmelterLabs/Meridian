import { runGit, type GitRunner } from "./git-runner.js";
import { ASK_TIMEOUT_MS, askOriginBranch, haveOriginCommit } from "./origin-branch.js";

/** One piece of merged work a new copy has to contain: how a person knows it, and the commit it merged as. */
export interface MergedWork { label: string; commit?: string | undefined }

export interface MergedBase {
  /** The commit to start the copy from. */
  sha: string;
  /** The branch it is the tip of; absent for a project with no `origin` and no base branch of its own. */
  branch?: string;
}

/** How often `origin` is asked before merged work it does not show yet is called missing. */
const READS = 4;

/**
 * The commit a draft that waited for other tasks starts from: the tip of the base branch as `origin` has it
 * now, seen to contain what those tasks merged. Neither the project's folder nor its local branches are asked,
 * because nothing says they were brought up to date since the merge. Throws a sentence for the person.
 *
 * `strict: false` is a person starting the draft after that failed: they have read why, so the newest base
 * there is will do.
 */
export async function mergedBase(
  root: string,
  opts: { branch?: string | undefined; work: readonly MergedWork[]; strict?: boolean; retryDelayMs?: number | undefined; signal?: AbortSignal | undefined },
  git: GitRunner = runGit,
): Promise<MergedBase> {
  const strict = opts.strict !== false;
  for (let read = 1; ; read++) {
    if (opts.signal?.aborted) throw new Error("Meridian is stopping.");
    const base = await newestBase(root, opts.branch, git);
    if (!strict) return base;
    const missing: string[] = [];
    for (const { label, commit } of opts.work) {
      if (!commit) throw new Error(`Meridian does not know which commit ${label} merged as, so it cannot tell whether a new copy would contain it.`);
      const inside = await git(["merge-base", "--is-ancestor", commit, base.sha], root, ASK_TIMEOUT_MS).catch(() => null);
      if (inside?.code !== 0) missing.push(label);
    }
    if (!missing.length) return base;
    if (read >= READS) {
      throw new Error(`${missing.join(" and ")} merged, but ${base.branch ?? "the project's folder"} does not contain that work, so the new copy would miss it.`);
    }
    await new Promise((resolve) => setTimeout(resolve, opts.retryDelayMs ?? 1500));
  }
}

async function newestBase(root: string, wanted: string | undefined, git: GitRunner): Promise<MergedBase> {
  const asked = await askOriginBranch(root, wanted ?? "", git);
  if (asked.kind === "found" && await haveOriginCommit(root, asked, git)) return { sha: asked.sha, branch: asked.branch };
  if (asked.kind !== "local") {
    throw new Error(`${wanted ? `The base branch ${wanted}` : "The base branch"} could not be fetched from origin, so the new copy would miss the merged work.`);
  }
  // The branch exists only here: this repository is where the work was merged, if anywhere.
  const tip = await git(["rev-parse", "--verify", "--quiet", `${wanted ? `refs/heads/${wanted}` : "HEAD"}^{commit}`], root, ASK_TIMEOUT_MS).catch(() => null);
  const sha = tip?.code === 0 ? tip.stdout.trim() : "";
  if (!sha) throw new Error(wanted ? `Cannot find base branch ${wanted}.` : "This project has no commit to start a task from.");
  return { sha, ...(wanted ? { branch: wanted } : {}) };
}
