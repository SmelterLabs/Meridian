import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { runGit, runGitWith, type GitRunner } from "./git-runner.js";

/* Work with a copy that holds other repositories, without git going into them (see git-runner.ts for why).
 * `add` and `merge` have no option for that, so they are done here in steps that stay out. Where unsaved work
 * inside such a repository could be lost, it is read under settings the Bridge wrote, never under its own. */

type GitResult = Awaited<ReturnType<GitRunner>>;

/** The paths at which the index records a repository of its own; null when they cannot be listed. */
export async function nestedPaths(folder: string, git: GitRunner = runGit): Promise<string[] | null> {
  const listed = await git(["ls-files", "-s", "-z"], folder, 60_000).catch(() => null);
  if (!listed || listed.code !== 0) return null;
  const paths = listed.stdout.split("\0").flatMap((entry) => {
    const found = /^160000 [0-9a-f]+ \d\t([^]+)$/.exec(entry);
    return found ? [found[1]!] : [];
  });
  return [...new Set(paths)];
}

/** `git add -A`, which on its own runs `git status` in every nested repository. The rest of the copy is staged
 *  without them, and then the commit each one is on is recorded, as `add` would. */
export async function stageAll(folder: string, git: GitRunner = runGit): Promise<GitResult> {
  const nested = await nestedPaths(folder, git);
  if (nested === null) return { code: 1, stdout: "", stderr: "the files of the copy could not be listed." };
  if (!nested.length) return git(["add", "-A"], folder, 120_000);
  // Text that is not valid reads as this character: such a path cannot be named to git to leave it out.
  if (nested.some((path) => path.includes("\uFFFD"))) {
    return { code: 1, stdout: "", stderr: "the copy holds another repository whose folder name cannot be read." };
  }
  const rest = await git(["add", "-A", "--", ".", ...nested.map((path) => `:(top,exclude,literal)${path}`)], folder, 120_000);
  if (rest.code !== 0) return rest;
  return git(["update-index", "--add", "--remove", "--ignore-skip-worktree-entries", "--", ...nested], folder, 120_000);
}

export interface MergeOutcome extends GitResult {
  /** Conflicted paths, when the merge was worked out without touching the copy; empty otherwise. */
  conflicts: string[];
}

/** `git merge`, which first saves the copy's changes and for that can run `git status` in a nested repository
 *  when the project's `.gitmodules` asks for it. In a copy that holds any, the merge is worked out beside the
 *  copy and the finished commit is then checked out, so a conflict leaves the copy as it was. That commit gets
 *  `defaultMessage` where git would have written its own. */
export async function mergeCommit(
  folder: string, other: string, opts: { message?: string; defaultMessage?: string; noFastForward?: boolean; noHooks?: boolean } = {}, git: GitRunner = runGit,
): Promise<MergeOutcome> {
  const hooks = opts.noHooks ? ["-c", "core.hooksPath=/dev/null"] : [];
  const plain = async (args: string[]) => ({ ...await git([...hooks, "merge", ...args], folder, 120_000), conflicts: [] });
  const nested = await nestedPaths(folder, git);
  if (nested === null) return { code: 1, stdout: "", stderr: "the files of the copy could not be listed.", conflicts: [] };
  if (!nested.length) return plain([...(opts.noFastForward ? ["--no-ff"] : []), ...(opts.message ? ["-m", opts.message] : ["--no-edit"]), other]);

  const commits = await git(["rev-parse", "HEAD^{commit}", `${other}^{commit}`], folder);
  const [head, tip] = commits.stdout.trim().split(/\s+/);
  if (commits.code !== 0 || !head || !tip) return { ...commits, code: commits.code || 1, conflicts: [] };
  const holds = async (older: string, newer: string) => (await git(["merge-base", "--is-ancestor", older, newer], folder)).code === 0;
  if (await holds(tip, head)) return { code: 0, stdout: "Already up to date.", stderr: "", conflicts: [] };
  if (!opts.noFastForward && await holds(head, tip)) return plain(["--ff-only", tip]);
  const worked = await git(["merge-tree", "--write-tree", "--name-only", head, tip], folder, 120_000);
  const lines = worked.stdout.split(/\r?\n/);
  if (worked.code !== 0) {
    const end = lines.indexOf("");
    return { ...worked, conflicts: worked.code === 1 ? [...new Set(lines.slice(1, end < 0 ? undefined : end).filter(Boolean))] : [] };
  }
  const signed = (await git(["config", "--type=bool", "--get", "commit.gpgsign"], folder)).stdout.trim() === "true";
  const made = await git([
    "commit-tree", ...(signed ? ["-S"] : []), "-p", head, "-p", tip, "-m", opts.message ?? opts.defaultMessage ?? `Merge ${other}`, lines[0]!.trim(),
  ], folder, 120_000);
  return made.code === 0 ? plain(["--ff-only", made.stdout.trim()]) : { ...made, conflicts: [] };
}

/** How many repositories inside one another are looked at. */
const MAX_DEPTH = 8;

/** The nested repositories of a copy that hold work no commit has: changed, staged or new files. One that cannot
 *  be judged counts as holding some. Null when the copy's own files cannot be listed. */
export async function nestedLooseWork(folder: string, git: GitRunner = runGit): Promise<string[] | null> {
  const nested = await nestedPaths(folder, git);
  if (!nested) return null;
  const loose: string[] = [];
  for (const path of nested) if (await holdsLooseWork(join(folder, path), MAX_DEPTH)) loose.push(path);
  return loose;
}

/** Reads a small file of a repository; null when there is none. */
function text(path: string, limit = 256 * 1024): string | null {
  try {
    const info = statSync(path);
    return info.isFile() && info.size <= limit ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/** A folder a repository's own files name, when it is on a drive: opening a network path signs in to its host. */
function namedFolder(from: string, name: string): string | null {
  const path = isAbsolute(name) ? resolve(name) : resolve(from, name);
  return process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path) ? path : null;
}

/** The commit a repository is on, read from its files. */
function headOf(gitDir: string, common: string): string | null {
  const head = text(join(gitDir, "HEAD"))?.trim() ?? "";
  const ref = /^ref: (refs\/[^\s\\]+)$/.exec(head)?.[1];
  if (!ref) return /^[0-9a-f]{40}$/.test(head) ? head : null;
  if (ref.split("/").includes("..")) return null;
  const loose = text(join(common, ref))?.trim() ?? "";
  if (/^[0-9a-f]{40}$/.test(loose)) return loose;
  const packed = text(join(common, "packed-refs"), 16 * 1024 * 1024) ?? "";
  return packed.split(/\r?\n/).find((line) => line.slice(41) === ref && /^[0-9a-f]{40} /.test(line))?.slice(0, 40) ?? null;
}

/** What `git init` writes for this system. */
const PLAIN_CONFIG = `[core]
	repositoryformatversion = 0
	bare = false
	filemode = ${process.platform !== "win32"}
	symlinks = ${process.platform !== "win32"}
	ignorecase = ${process.platform === "win32" || process.platform === "darwin"}
`;

/** Whether a folder has anything in it. One that cannot be read counts as having something; one that is not
 *  there, or is a file now, is a change git reports itself. */
function holdsAnything(folder: string): boolean {
  try {
    return readdirSync(folder).length > 0;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

async function holdsLooseWork(folder: string, depth: number): Promise<boolean> {
  const dotGit = join(folder, ".git");
  let gitDir: string | null = dotGit;
  try {
    if (!lstatSync(dotGit).isDirectory()) {
      const pointer = /^gitdir: (.+)$/.exec(text(dotGit, 8 * 1024)?.trim() ?? "")?.[1];
      gitDir = pointer ? namedFolder(folder, pointer) : null;
    }
  } catch {
    // An empty folder is a submodule that was never checked out. Files without a repository are in no commit.
    return holdsAnything(folder);
  }
  if (!gitDir || depth <= 0) return true;
  const shared = text(join(gitDir, "commondir"))?.trim();
  const common = shared ? namedFolder(gitDir, shared) : gitDir;
  const head = common && headOf(gitDir, common);
  // Objects kept elsewhere are named by a path of the repository's own choosing.
  if (!common || !head || existsSync(join(common, "objects", "info", "alternates"))) return true;

  let own: string | null = null;
  try {
    own = mkdtempSync(join(tmpdir(), "meridian-nested-"));
    writeFileSync(join(own, "config"), PLAIN_CONFIG);
    writeFileSync(join(own, "HEAD"), `${head}\n`);
    for (const name of ["objects", "refs", "info"]) mkdirSync(join(own, name));
    const ignored = text(join(common, "info", "exclude"));
    if (ignored) writeFileSync(join(own, "info", "exclude"), ignored);
    copyFileSync(join(gitDir, "index"), join(own, "index"));
    const git = runGitWith({
      GIT_DIR: own, GIT_WORK_TREE: folder, GIT_INDEX_FILE: join(own, "index"), GIT_OBJECT_DIRECTORY: join(common, "objects"),
      GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0",
    });
    const status = await git(["status", "--porcelain", "-z", "--untracked-files=normal"], folder, 60_000);
    if (status.code !== 0 || status.stdout) return true;
    const deeper = await nestedPaths(folder, git);
    if (!deeper) return true;
    for (const path of deeper) if (await holdsLooseWork(join(folder, path), depth - 1)) return true;
    return false;
  } catch {
    return true;
  } finally {
    if (own) rmSync(own, { recursive: true, force: true });
  }
}
