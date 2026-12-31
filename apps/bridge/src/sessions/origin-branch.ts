import { runGit, type GitRunner } from "./git-runner.js";

/** What `origin` says a branch is, asked now. The local names (`main`, `origin/main`) are caches: a task's
 *  copy shares one repository with its project, and nothing keeps them up to date. */
export type OriginBranch =
  /** `origin` has the branch, at this commit. */
  | { kind: "found"; branch: string; sha: string; address: string }
  /** There is no `origin`, or it has no such branch: the branch exists only on this computer. */
  | { kind: "local" }
  | { kind: "unreachable" };

export const ASK_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 120_000;
export const COMMIT_ID = /^[0-9a-f]{40,64}$/;

/** Asks `origin` for a branch, or with no name for the one it calls its default: where a pull request goes. */
export async function askOriginBranch(root: string, wanted: string, git: GitRunner = runGit): Promise<OriginBranch> {
  const remote = await git(["remote", "get-url", "origin"], root, ASK_TIMEOUT_MS).catch(() => null);
  if (!remote) return { kind: "unreachable" };
  const address = remote.stdout.split(/\r?\n/)[0]!.trim();
  if (remote.code !== 0 || !address) return { kind: "local" };
  const listed = await git(["ls-remote", "--symref", "origin", wanted ? `refs/heads/${wanted}` : "HEAD"], root, ASK_TIMEOUT_MS).catch(() => null);
  if (!listed || listed.code !== 0) return { kind: "unreachable" };
  const lines = listed.stdout.split(/\r?\n/);
  const branch = wanted || lines.map((line) => /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line)?.[1]).find(Boolean) || "";
  const name = wanted ? `refs/heads/${wanted}` : "HEAD";
  const sha = lines.map((line) => line.split("\t")).find(([id, ref]) => ref === name && COMMIT_ID.test(id ?? ""))?.[0];
  if (!sha || !branch) return { kind: "local" };
  return { kind: "found", branch, sha, address };
}

/** Whether a commit `origin` answered with is in this repository; fetched when it is not. No local name moves.
 *  `seenFrom`: the copy that has to see it, when that is not `root`. */
export async function haveOriginCommit(
  root: string, { branch, sha }: { branch: string; sha: string }, git: GitRunner = runGit, seenFrom = root,
): Promise<boolean> {
  const here = async () => (await git(["cat-file", "-e", `${sha}^{commit}`], seenFrom, ASK_TIMEOUT_MS).catch(() => null))?.code === 0;
  if (await here()) return true;
  await git(["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", `refs/heads/${branch}`], root, FETCH_TIMEOUT_MS).catch(() => null);
  return here();
}
