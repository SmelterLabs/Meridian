import { generatedToolFile } from "./generated-files.js";
import { hookFault, lacksIdentity } from "./commit-fault.js";
import { runGh, runGit, type GitRunner } from "./git-runner.js";
import { mergeCommit, nestedLooseWork, stageAll } from "./nested-repos.js";
import type { ChangedChecks } from "./changed-checks.js";
import { notIgnored } from "./prepare-task.js";
import { neutralizeGitHubText } from "./github-text.js";
import { putLinksBack, standsInside, takeOutLinks } from "./links.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { lstat, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { clipCommitOutput } from "../../../../shared/commit-failure.js";
import type { TaskCommitFailureStep, TaskCommitFault } from "../../../../shared/contracts/project-chat.js";
import { mergeRefusalLine, mergeRefusalMayBeConflict } from "../../../../shared/merge-refusal.js";

export { commandRunner, runGh, runGit, TRUE_HISTORY_ENV, type GitRunner } from "./git-runner.js";

/** Every task works in its own git worktree, and every one of them is under one folder, the task home:
 *  `<task home>\<project key>\<slug>-<id8>`, on branch `task/<slug>-<id8>` of the project's repository,
 *  started from the commit the project's own folder is on. Nothing is made anywhere else, and a closed
 *  task leaves neither its folder nor its branch. */
export interface TaskPlace {
  /** The project's own checkout: the repository the worktree and the branch belong to. */
  root: string;
  folder: string;
  branch: string;
}

/** The last line a command wrote to its error stream: the part worth showing a person. */
const lastLine = (stderr: string) => stderr.trim().split(/\r?\n/).pop()?.slice(0, 300) || "no reason was given.";

/** Why a push was refused. Git's last line is only "failed to push some refs"; the reason is above it, in
 *  what the remote or a hook wrote and in the line that names the rejected branch. */
function pushReason(stderr: string): string {
  const said = stderr.split(/\r?\n/)
    .map((line) => line.replace(/^remote:\s*/, "").replace(/^[\s!]+/, "").trim())
    .filter((line) => line && !/^(hint:|To |error: failed to push some refs)/.test(line));
  return said.slice(-3).join(" / ").slice(0, 400) || lastLine(stderr);
}

/** The GitHub repository a remote's address names, as `gh --repo` takes it (`owner/name`, with the host in
 *  front when it is not github.com); null for an address that is not a web or ssh one. */
export function originRepo(url: string): string | null {
  const parts = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/:]+@)([^/:]+)(?::\d+)?[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!parts) return null;
  return parts[1]!.toLowerCase() === "github.com" ? `${parts[2]}/${parts[3]}` : `${parts[1]}/${parts[2]}/${parts[3]}`;
}

/** The commit a task's own branch is on, whatever its copy has checked out; "" when that cannot be read. */
export async function taskBranchTip({ folder, branch }: TaskPlace, git: GitRunner = runGit): Promise<string> {
  const tip = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], folder);
  return tip.code === 0 ? tip.stdout.trim() : "";
}

export function slugify(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/g, "");
  return slug || "task";
}

/** As many subjects as a confirmation can show; the count and the stamp always cover every commit. */
const MAX_LISTED_COMMITS = 20;

/** Only a folder two levels inside the task home (`<project>\<task>`) is ever deleted by its path, which
 *  comes from the saved task list. */
export function isTaskFolder(home: string, folder: string): boolean {
  const inside = relative(home, folder);
  const parts = inside.split(sep);
  return !isAbsolute(inside) && parts.length === 2 && !parts.includes("..");
}

/** Whether a branch name belongs to a Meridian-managed task or revert worktree. */
export function isManagedTaskBranch(branch: string): boolean {
  return branch.startsWith("task/") || branch.startsWith("revert/");
}

/** Picks a new task's id, folder and branch: a name nothing has, on disk or in git. Starting from a free
 *  name is what lets an unfinished create be undone by name: whatever exists under it afterwards, that
 *  create made. Free means git said so: a project that is not a repository, or a git that cannot answer,
 *  stops the create here, before any row is saved. `projectHome` is the project's folder in the task home. */
export async function reserveSessionNames(
  root: string,
  projectHome: string,
  title: string,
  git: GitRunner = runGit,
  branchPrefix: "task" | "revert" = "task",
): Promise<{ id: string; folder: string; branch: string }> {
  const top = await git(["rev-parse", "--show-toplevel"], root);
  if (top.code !== 0) throw new Error("This project is not a git repository, so a task cannot get its own copy.");
  for (;;) {
    const id = randomUUID();
    const name = `${slugify(title)}-${id.replace(/-/g, "").slice(0, 8)}`;
    const folder = join(projectHome, name);
    const branch = `${branchPrefix}/${name}`;
    if (existsSync(folder)) continue;
    const refs = await git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], root);
    if (refs.code !== 0) throw new Error("Could not read this project's branches, so a task cannot be named.");
    if (!refs.stdout.trim()) return { id, folder, branch };
  }
}

/** Pin the starting commit. A named base never silently falls back to an unrelated HEAD. `startAt` is a commit
 *  the caller has already settled on (`mergedBase`); without it the names in this repository decide. */
export async function createSessionWorktree(
  { root, folder, branch }: TaskPlace, git: GitRunner = runGit, baseBranch?: string, startAt?: string,
): Promise<string> {
  // A remote-tracking ref is a cache and can be older than unpublished local commits.
  const refs = startAt ? [startAt] : baseBranch ? [`refs/heads/${baseBranch}`, `refs/remotes/origin/${baseBranch}`] : ["HEAD"];
  let base = "";
  for (const ref of refs) {
    const head = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root);
    if (head.code === 0 && head.stdout.trim()) {
      base = head.stdout.trim();
      break;
    }
  }
  if (!base) throw new Error(baseBranch ? `Cannot find base branch ${baseBranch}.` : "This project has no commit to start a task from.");
  mkdirSync(dirname(folder), { recursive: true });
  const added = await git(["worktree", "add", "-b", branch, folder, base], root, 180_000);
  // Git can register the worktree and then fail (a post-checkout hook, for one): the caller undoes it.
  if (added.code !== 0) throw new Error(`Could not create the task's copy: ${added.stderr.trim().slice(0, 300)}`);
  return base;
}

/** Creates a temporary sub-worktree and branch off a Grouped Plan Run's shared branch so a parallel
 *  step can edit files in isolation and then merge back into the plan branch. Returns the base commit. */
export async function createPlanStepWorktree(
  root: string,
  parentBranch: string,
  folder: string,
  branch: string,
  git: GitRunner = runGit,
): Promise<string> {
  const head = await git(["rev-parse", "--verify", "--quiet", `${parentBranch}^{commit}`], root);
  const base = head.stdout.trim();
  if (head.code !== 0 || !base) throw new Error(`Could not resolve plan branch ${parentBranch} for parallel step.`);
  mkdirSync(dirname(folder), { recursive: true });
  const added = await git(["worktree", "add", "-b", branch, folder, base], root, 180_000);
  if (added.code !== 0) throw new Error(`Could not create parallel step worktree: ${added.stderr.trim().slice(0, 300)}`);
  return base;
}

/** Merges a finished parallel plan step branch back into the shared plan worktree.
 *  Aborts cleanly on conflict so the shared plan branch never remains in a half-merged state. */
export async function mergePlanStepBranch(
  parentFolder: string,
  stepBranch: string,
  message: string,
  git: GitRunner = runGit,
  noHooks = false,
): Promise<
  | { ok: true; commitSha: string; changed: boolean }
  | { ok: false; conflict: boolean; conflicts: string[]; error: string }
> {
  const before = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], parentFolder)).stdout.trim();
  const merged = await mergeCommit(parentFolder, stepBranch, { message, noFastForward: true, noHooks }, git);
  if (merged.code === 0) {
    const after = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], parentFolder)).stdout.trim();
    return { ok: true, commitSha: after || before, changed: Boolean(after && after !== before) };
  }
  const status = await git(["status", "--porcelain"], parentFolder);
  const conflicts = merged.conflicts.length ? merged.conflicts : status.code === 0 ? parseUnmergedPaths(status.stdout) : [];
  const combined = `${merged.stderr}\n${merged.stdout}`.trim();
  const conflict = conflicts.length > 0 || isMergeConflict(combined);
  await git(["merge", "--abort"], parentFolder).catch(() => {});
  const detail = conflicts.length > 0
    ? `Merge conflict with sibling parallel step in: ${conflicts.slice(0, 6).join(", ")}${conflicts.length > 6 ? ` (+${conflicts.length - 6} more)` : ""}`
    : (combined.slice(0, 300) || "Could not merge parallel step branch.");
  return { ok: false, conflict, conflicts, error: detail };
}

/** Best-effort cleanup of a temporary parallel plan step sub-worktree and branch. */
export async function removePlanStepWorktree(
  root: string,
  folder: string,
  branch: string,
  git: GitRunner = runGit,
): Promise<void> {
  // A folder with a link that cannot be taken out is left where it is.
  if (existsSync(folder) && !(await takeOutLinks(folder)).stuck.length) {
    await git(["worktree", "remove", "--force", folder], root).catch(() => {});
    if (existsSync(folder)) await safeRemovePath(folder);
  }
  await git(["worktree", "prune"], root).catch(() => {});
  await git(["branch", "-D", branch], root).catch(() => {});
}

/** A task's folder that is missing while the task home it was made under is missing too: the home's drive
 *  is away, which says nothing about the task. (`<task home>\<project>\<task>`: the home is two levels up,
 *  and it is the row's own home that counts, whatever the home is set to now.) */
export function taskFolderUnreachable(folder: string): boolean {
  return !existsSync(folder) && !existsSync(dirname(dirname(folder)));
}

/** Whether the project's repository has `folder` on its list of worktrees; undefined when git cannot say. */
export async function isRegisteredWorktree(root: string, folder: string, git: GitRunner = runGit): Promise<boolean | undefined> {
  return registered(root, folder, git);
}

async function registered(root: string, folder: string, git: GitRunner): Promise<boolean | undefined> {
  const list = await git(["worktree", "list", "--porcelain"], root);
  if (list.code !== 0) return undefined;
  return list.stdout.split(/\r?\n/).some((line) => line.startsWith("worktree ") && relative(resolve(line.slice(9)), resolve(folder)) === "");
}

/** Has git let go of a task whose folder it no longer holds: its stale worktree record, then its branch.
 *  True only when git was then seen to hold neither; a git that cannot answer (the project's drive is
 *  away) proves nothing. Git is asked to prune only when this task's record is still listed, because a
 *  prune is repository-wide and would also drop any other worktree whose folder is missing just now.
 *  Empty folders in the project's part of the task home go too, unless `held` says a folder is some task's
 *  (one being made has an empty folder for a moment): the rest are nobody's (a closed task's folder that
 *  something still held open when it was emptied), and with the last of them goes the project's folder. */
export async function forgetTask(
  { root, folder, branch }: TaskPlace, git: GitRunner = runGit, held: (folder: string) => boolean = () => false,
): Promise<boolean> {
  if (await registered(root, folder, git)) await git(["worktree", "prune"], root);
  await git(["branch", "-D", branch], root);
  const refs = await git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], root);
  if (refs.code !== 0 || refs.stdout.trim() || await registered(root, folder, git) !== false) return false;
  const projectHome = dirname(folder);
  const removeIfEmpty = (dir: string) => { try { rmdirSync(dir); } catch { /* not empty, held open, or not there */ } };
  let names: string[] = [];
  try { names = readdirSync(projectHome); } catch { /* gone already */ }
  for (const name of names) {
    const sibling = join(projectHome, name);
    if (resolve(sibling) === resolve(folder) || !held(sibling)) removeIfEmpty(sibling);
  }
  removeIfEmpty(projectHome);
  return true;
}

/** Where a task's copy stands, and when that was read: the commit it is on, the branch it has checked out
 *  ("" when it is on none, or when either cannot be read), and the time in whole seconds, which is how git
 *  dates a commit. */
export interface TaskStand { head: string; ref: string; at: number }

export async function taskStand(folder: string, git: GitRunner = runGit): Promise<TaskStand> {
  // One call: the commit, then the full name of what is checked out ("HEAD" when that is no branch).
  const read = await git(["rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD"], folder);
  const [head = "", ref = ""] = read.code === 0 ? read.stdout.split(/\r?\n/).map((line) => line.trim()) : [];
  return { head, ref: ref.startsWith("refs/heads/") ? ref : "", at: Math.floor(Date.now() / 1000) };
}

/** Whether `folder` is the top of a worktree of its own. Git run in a folder that has lost its link to its
 *  repository looks upward and takes whatever repository encloses the folder, and that one is not the task's
 *  to stage or commit. */
async function ownWorktree(folder: string, git: GitRunner): Promise<boolean> {
  const top = await git(["rev-parse", "--show-toplevel"], folder);
  if (top.code !== 0 || !top.stdout.trim()) return false;
  try {
    return relative(realpathSync.native(top.stdout.trim()), realpathSync.native(folder)) === "";
  } catch {
    return false;
  }
}

/** Everything about a copy in one call, whatever the repository's own settings hide: where it stands, and one
 *  entry for each path that is changed, new or in conflict. A nested repository counts when it is on another
 *  commit; what is loose inside one is `nestedLooseWork`'s to say, because git is never let into it. */
const STATUS = ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"];

export function readStatus(stdout: string): { head: string; ref: string; entries: string[] } {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const header = (name: string) => lines.find((line) => line.startsWith(`# ${name} `))?.slice(name.length + 3) ?? "";
  const head = header("branch.oid");
  const branch = header("branch.head");
  return {
    head: head === "(initial)" ? "" : head,
    ref: branch && branch !== "(detached)" ? `refs/heads/${branch}` : "",
    entries: lines.filter((line) => !line.startsWith("#")),
  };
}

/** Git options that run none of the project's hooks. */
export const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const;

/** Why a commit or a push waits for the person. It is a question, not a refusal: nothing failed. */
export function heldChecksReason({ files }: ChangedChecks): string {
  const names = files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  return `Waiting for your OK: this task changed a script that runs on your computer when you commit (${names}). Allow it in the task's Pull Request card.`;
}

/** What refused a task's commit, for the record kept on the task: which part, everything the commit wrote,
 *  how many changed files are left loose in the copy, and the fault when it was not about the changes at all. */
export interface CommitBlock { step: TaskCommitFailureStep; output: string; files: number; fault?: TaskCommitFault; checks?: Pick<ChangedChecks, "files" | "lines" | "stamp"> }

/** Where a worktree's commit hooks and its commit message file are, as git names them (`core.hooksPath`
 *  included). Null when git cannot say. */
async function commitPaths(folder: string, git: GitRunner): Promise<{ hooks: string; message: string } | null> {
  const read = await git(["rev-parse", "--git-path", "hooks", "--git-path", "COMMIT_EDITMSG"], folder);
  const [hooks, message] = read.code === 0 ? read.stdout.split(/\r?\n/).map((line) => line.trim()) : [];
  return hooks && message ? { hooks: resolve(folder, hooks), message: resolve(folder, message) } : null;
}

const writtenAt = (path: string): number => {
  try { return statSync(path).mtimeMs; } catch { return 0; }
};

/** Commits everything a turn left in a task's copy (edits and new files; never what git ignores), so a copy
 *  never holds loose work. The project's own commit hooks run. Returns how many files the turn's commits
 *  changed, or the reason it could not be done, which includes changes that are still there afterwards (a hook
 *  that rewrites files once they are staged; a submodule's own changes). When changes were left loose because
 *  the commit was refused or did not take them all, `blocked` says what refused and everything it wrote.
 *
 *  The count is of commits made during the turn, not of where the copy ended up. When the copy is where it
 *  began the turn (on the same branch, or still on none), and has only moved forward, and by commits no older
 *  than the turn, it is every file that differs from `before`, which takes in commits the CLI made itself.
 *  When the copy was moved (another branch checked out, the branch reset, back or forward onto commits that
 *  already existed), it is only the commit made here, if one was: a checkout changes many files and commits
 *  none.
 *
 *  A copy with unresolved conflicts (a cherry-pick or merge the CLI left half done) is not staged at all:
 *  `git add` would record the conflict-marked files as the resolution and throw the conflict's stages away.
 *
 *  `local` names what Meridian brought in from the project's own folder (the person's untracked files and
 *  shared folders). Git ignored it all when the task was made; when it no longer does, nothing is staged,
 *  because the commit would carry it to the pull request.
 *
 *  `held` is what the task changed in the project's checks and nobody has allowed: the hooks would run it, so
 *  nothing is staged. `noHooks` commits without them, for a branch that stays on this computer.
 *
 *  A turn that changed nothing costs three git calls, and one more when there is anything local. */
export async function commitTaskWork(
  folder: string, before: TaskStand, message: string, git: GitRunner = runGit, local: readonly string[] = [],
  opts: { held?: ChangedChecks | null; noHooks?: boolean } = {},
): Promise<{ files: number } | { failed: string; blocked?: CommitBlock }> {
  const failed = (step: { stderr: string }) => ({ failed: lastLine(step.stderr) });
  if (!await ownWorktree(folder, git)) return { failed: "its folder is no longer the task's own copy of the project, so nothing was staged." };
  const first = await git(STATUS, folder, 120_000);
  if (first.code !== 0) return failed(first);
  let now = readStatus(first.stdout);
  // An unmerged path's entry begins "u ".
  if (now.entries.some((entry) => entry.startsWith("u "))) {
    return { failed: "its copy has unresolved merge conflicts, so nothing was staged. They are there for the next message." };
  }
  let own = false;
  let inside = await nestedLooseWork(folder, git);
  if (inside === null) return { failed: "the files of its copy could not be listed, so nothing was staged." };
  const open = now.entries.length ? await notIgnored(folder, local, git) : [];
  if (open.length) {
    const names = open.slice(0, 5).join(", ") + (open.length > 5 ? ` and ${open.length - 5} more` : "");
    const one = open.length === 1;
    const reason = `${names} came from the project's own folder and Git no longer ignores ${one ? "it" : "them"} here, so nothing was committed. ` +
      `Add ${one ? "it" : "them"} to .gitignore, or delete ${one ? "it" : "them"} from the task's copy.`;
    return { failed: reason, blocked: { step: "other", output: reason, files: now.entries.length + inside.length } };
  }
  if (opts.held && (now.entries.length || inside.length)) {
    return { failed: heldChecksReason(opts.held), blocked: { step: "checks-changed", output: opts.held.lines.join("\n"), files: now.entries.length + inside.length, checks: { files: opts.held.files, lines: opts.held.lines, stamp: opts.held.stamp } } };
  }
  if (now.entries.length || inside.length) {
    const staged = await stageAll(folder, git);
    if (staged.code !== 0) return failed(staged);
    // Asked again: a repository the turn made is recorded only now, and from here git calls it clean.
    inside = await nestedLooseWork(folder, git);
    if (inside === null) return { failed: "the files of its copy could not be listed, so nothing was committed." };
    // Exit 1 is "there is something staged"; 0 is nothing; anything else is git failing. A submodule's new
    // commit counts, whatever the repository's own diff settings say.
    const pending = await git(["diff", "--cached", "--quiet", "--ignore-submodules=dirty"], folder);
    if (pending.code !== 0 && pending.code !== 1) return failed(pending);
    own = pending.code === 1;
    let said = "";
    if (own) {
      const paths = await commitPaths(folder, git);
      const messageBefore = paths ? writtenAt(paths.message) : 0;
      const done = await git([...(opts.noHooks ? NO_HOOKS : []), "commit", "-q", "-m", message], folder, 300_000);
      // A hook's verdict can be on either stream, so both are kept.
      said = [done.stdout, done.stderr].map((text) => text.trim()).filter(Boolean).join("\n");
      if (done.code !== 0) {
        // Git runs pre-commit before it writes the message file, and commit-msg after: whether that file
        // was written during this commit says which of the two refused.
        const passedPreCommit = paths !== null && writtenAt(paths.message) !== messageBefore;
        const has = (hook: string) => paths !== null && existsSync(join(paths.hooks, hook));
        const fault: TaskCommitFault | undefined = done.timedOut ? { kind: "timeout" }
          : await lacksIdentity(folder, git) ? { kind: "identity" } : hookFault(done.stderr);
        // Without a name Git stops before it asks any check, so no check refused.
        const step: TaskCommitFailureStep = fault?.kind === "identity" ? "other" : !passedPreCommit && has("pre-commit") ? "pre-commit"
          : passedPreCommit && has("commit-msg") ? "commit-msg" : "other";
        const left = await git(STATUS, folder, 120_000);
        return {
          failed: lastLine(done.stderr || done.stdout),
          blocked: { step, output: clipCommitOutput(said), ...(fault ? { fault } : {}), files: (left.code === 0 ? readStatus(left.stdout).entries.length : 0) + inside.length },
        };
      }
    }
    const last = await git(STATUS, folder, 120_000);
    if (last.code !== 0) return failed(last);
    now = readStatus(last.stdout);
    const loose = now.entries.length + inside.length;
    if (loose) {
      const reason = own && now.entries.length
        ? "the commit went through, but files are still changed after it (a commit hook may have rewritten them)."
        : "there are changes git did not stage (inside a submodule, for one).";
      return {
        failed: reason,
        blocked: { step: own && now.entries.length ? "left-changed" : "other", output: clipCommitOutput(said || reason), files: loose },
      };
    }
  }
  let grew = before.head !== "" && now.ref === before.ref && now.head !== before.head &&
    (await git(["merge-base", "--is-ancestor", before.head, "HEAD"], folder)).code === 0;
  if (grew) {
    // Grown by commits made during the turn, and not moved forward onto ones that were already there: none
    // of them is dated before the turn began.
    const older = await git(["rev-list", "--count", `--min-age=${before.at - 1}`, `${before.head}..HEAD`], folder);
    grew = older.code === 0 && older.stdout.trim() === "0";
  }
  if (!grew && !own) return { files: 0 };
  const changed = await git(["diff", "--name-only", "--ignore-submodules=dirty", grew ? before.head : "HEAD~1", "HEAD"], folder);
  if (changed.code !== 0) return failed(changed);
  return { files: changed.stdout.split(/\r?\n/).filter(Boolean).length };
}

/** Where `origin` pushes to, which is not where it fetches from when the remote has a push address of its
 *  own. A task's branch goes there, so that is the repository asked about it afterwards. "" when unknown. */
async function pushAddress(root: string, git: GitRunner): Promise<string> {
  const address = await git(["remote", "get-url", "--push", "origin"], root);
  return address.code === 0 ? address.stdout.split(/\r?\n/)[0]!.trim() : "";
}

/** Pushes a task's branch to the project's `origin`, where the project's own push hooks run (unless
 *  `opts.noVerify` is set, used only when pushing a clean merge of already-landed `origin/<base>` commits
 *  so `pre-push` does not re-run the full gate under the merge lock). Null when the remote has the branch
 *  as it is here; git's reason otherwise. */
export async function pushTaskBranch(
  { root, folder, branch }: TaskPlace,
  git: GitRunner = runGit,
  opts?: { noVerify?: boolean },
): Promise<string | null> {
  const args = ["push", ...(opts?.noVerify ? ["--no-verify"] : []), "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`];
  const pushed = await git(args, folder, 900_000);
  if (pushed.code === 0) return null;
  return await originHasBranchTip({ root, folder, branch }, git) ? null : pushReason(pushed.stderr);
}

/** Whether `origin` already has the task's branch at the very commit the copy has: then there is nothing to
 *  push. Asked of origin itself, never of the copy's own note of where origin is, which a tool can write. */
export async function originHasBranchTip({ root, folder, branch }: TaskPlace, git: GitRunner = runGit): Promise<boolean> {
  const here = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], folder);
  const there = await git(["ls-remote", await pushAddress(root, git) || "origin", `refs/heads/${branch}`], folder);
  return here.code === 0 && there.code === 0 && here.stdout.trim() !== "" && there.stdout.split(/\s/)[0] === here.stdout.trim();
}

/** A task's pull request, as its row keeps it. */
export interface TaskPullRequest {
  number: number; url: string; state: "open" | "merged" | "closed";
  base?: string;
  /** Head commit SHA of the PR as reported by GitHub (used to verify an externally squash-merged branch has no post-merge local commits). */
  headSha?: string;
  /** The head commit GitHub called mergeable at the last status read of the open pull request. It is saved
   *  with the row and means something only for that commit: a reader compares it with the reviewed one. */
  mergeableHead?: string;
  /** GitHub reported the open pull request cannot merge cleanly into its base. */
  conflicted?: boolean;
  /** Why the last merge attempt was refused, as `gh` said it. */
  mergeError?: string;
  /** What GitHub's checks said of the open pull request's head at the last status read that could read
   *  them. Cleared by a push, which makes a new head. Absent is unknown, never "passed". */
  checks?: {
    state: "none" | "passed" | "pending" | "failed"; headSha: string; failed: string[]; succeeded?: string[];
    /** Those of `failed` that ran to their end and failed the commit: what a task can be asked to fix. */
    fixable?: string[];
    /** Still `pending` after `PENDING_CHECKS_OVERDUE_MS` on this commit: a person is asked to look. */
    overdue?: true;
  };
  /** The failed checks of this pull request that were sent to the task, oldest first: one entry per commit
   *  they failed on. It is what keeps a failure from being sent twice and bounds how many commits in a row
   *  are sent back unasked. Checks that pass on the pull request's head clear it. */
  checksSent?: TaskChecksSent[];
  /** The failed checks of `headSha` that were found failing on the base branch as well: they were failing
   *  before the task's work, so they are not sent to it. It means something only for that commit, and
   *  checks that pass on the pull request's head clear it. */
  checksOnBase?: {
    headSha: string; base: string; failed: string[];
    /** Since when automation has been waiting for the base on this task's behalf (every failure of the code
     *  is the base's). Absent when it is not waiting. */
    waiting?: string;
    /** The base stayed failing past `BASE_BROKEN_LIMIT_MS`: the project says so once for its waiting tasks. */
    overdue?: true;
    /** The base was seen to pass again while the merge is a person's. */
    basePassed?: true;
    /** The base commit whose failed runs were asked to run once more. */
    rerunBase?: string;
  };
  /** When the pull request merged: GitHub's own merge time when it gave one, else when the merge was first
   *  seen. Written once, when the row first records the merge, and never changed after. */
  mergedAt?: string;
  /** Merge or squash commit SHA on the base branch, used by Undo ship to create a clean revert PR. */
  mergeCommitSha?: string;
  /** ISO timestamp when this merged PR was reverted via Undo ship. */
  revertedAt?: string;
  /** Number of the merged revert PR, once Undo ship completes. */
  revertPrNumber?: number;
  /** URL of the merged revert PR, once Undo ship completes. */
  revertPrUrl?: string;
}

/** One hand-over of a pull request's failed checks to its task. */
export interface TaskChecksSent {
  /** The commit the checks failed on: the pull request's head and the commit the task's copy was on. */
  headSha: string;
  at: string;
  /** The checks that were named in the message. */
  failed: string[];
  by: "person" | "automation";
  /** The message reached the task's conversation. Recorded before that, the entry is only a claim: one
   *  left without it by a Bridge that stopped in between is not a hand-over and is dropped. */
  delivered?: true;
}
/** Most hand-overs kept on a pull request. */
export const MAX_CHECKS_SENT_KEPT = 10;

/** What GitHub says now of a pull request (by URL or branch name); null when none exists or gh could not answer.
 *  `mergeable` is GitHub's MERGEABLE / CONFLICTING / UNKNOWN, when it said. */
export async function pullRequestState(
  root: string, ref: string, gh: GitRunner = runGh,
  /** `checks`: also read the head commit's checks, in the same question. */
  opts: { checks?: boolean } = {},
): Promise<{ number: number; url: string; state: "open" | "merged" | "closed"; base: string; headSha?: string; mergeable?: string; mergedAt?: string; mergeCommitSha?: string; checks?: PullRequestChecks } | null> {
  const seen = await gh(
    ["pr", "view", ref, "--json", `number,url,state,baseRefName,mergeable,headRefOid,mergedAt,mergeCommit${opts.checks ? ",statusCheckRollup" : ""}`],
    root, 60_000,
  );
  if (seen.code !== 0) return null;
  try {
    const data = JSON.parse(seen.stdout) as {
      number?: unknown; url?: unknown; state?: unknown; baseRefName?: unknown; mergeable?: unknown; headRefOid?: unknown;
      mergedAt?: unknown; mergeCommit?: unknown; statusCheckRollup?: unknown;
    };
    const state = typeof data.state === "string" ? data.state.toLowerCase() : "";
    if (typeof data.number !== "number" || typeof data.url !== "string" || typeof data.baseRefName !== "string") return null;
    if (state !== "open" && state !== "merged" && state !== "closed") return null;
    const mergeCommitObj = data.mergeCommit && typeof data.mergeCommit === "object" && !Array.isArray(data.mergeCommit)
      ? (data.mergeCommit as { oid?: unknown })
      : null;
    const mergeCommitSha = typeof mergeCommitObj?.oid === "string" && mergeCommitObj.oid.trim()
      ? mergeCommitObj.oid.trim()
      : undefined;
    return {
      number: data.number, url: data.url, state, base: data.baseRefName,
      ...(typeof data.headRefOid === "string" && data.headRefOid.trim() ? { headSha: data.headRefOid.trim() } : {}),
      ...(typeof data.mergeable === "string" ? { mergeable: data.mergeable.toUpperCase() } : {}),
      ...(state === "merged" && typeof data.mergedAt === "string" && Number.isFinite(Date.parse(data.mergedAt))
        ? { mergedAt: new Date(data.mergedAt).toISOString() } : {}),
      ...(state === "merged" && mergeCommitSha ? { mergeCommitSha } : {}),
      ...(opts.checks && state === "open" ? { checks: readChecks(data.headRefOid, data.statusCheckRollup) } : {}),
    };
  } catch {
    return null;
  }
}

/** What GitHub's checks say of a pull request's head commit. `unreadable` when gh could not answer or
 *  answered something this does not know how to read: unknown is never "passed". */
export type PullRequestChecks =
  | { state: "unreadable" }
  | {
    /** `none`: no check has reported for this commit, or every check was skipped or neutral with none
     *  succeeding. `pending`: at least one has not finished. `failed`: every check finished and at least one
     *  did not succeed (failed, cancelled, timed out). */
    state: "none" | "passed" | "pending" | "failed";
    /** The commit the checks are of: the pull request's head as GitHub has it. */
    headSha: string;
    total: number;
    /** Names of the checks that did not succeed. */
    failed: string[];
    /** Names of the checks that ran and succeeded. A skipped or neutral check is in neither list: it does
     *  not fail the whole, and it is not evidence that anything passed. */
    succeeded?: string[];
    /** The checks of `failed`, one for one, with what GitHub concluded of each and where it ran. */
    details?: FailedCheck[];
  };

/** GitHub's answer about one pull request, as `pullRequestState` reads it. */
export type PullRequestSeen = NonNullable<Awaited<ReturnType<typeof pullRequestState>>>;

/** One check that finished and did not succeed, as GitHub reported it. Every text here is GitHub's and is
 *  data: a name and a link are shown and passed on, never acted on. */
export interface FailedCheck {
  name: string;
  /** GitHub's conclusion, lower case: `failure`, `cancelled`, `timed_out`, `stale`, ... */
  conclusion: string;
  /** The check ran to its end and said the commit fails it. A check that was cancelled, timed out, went
   *  stale, could not start, errored or waits for someone says nothing about the code, so it is not one. */
  codeFailure: boolean;
  /** The workflow a check run belongs to, when GitHub named it. */
  workflow?: string;
  /** Where GitHub says the check ran, exactly as it said it. Untrusted until `trustedRunLink` accepts it. */
  link?: string;
}

const CHECK_PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const CHECK_FAILED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "STARTUP_FAILURE", "ERROR"]);

/** Reads the checks of a pull request's head commit (`gh pr view --json statusCheckRollup`): check runs
 *  and commit statuses alike. A check that is not finished makes the whole `pending`, whatever else failed,
 *  because a check still running can be re-run and the answer is not final. */
export async function pullRequestChecks(root: string, url: string, gh: GitRunner = runGh): Promise<PullRequestChecks> {
  const seen = await gh(["pr", "view", url, "--json", "headRefOid,statusCheckRollup"], root, 60_000).catch(() => null);
  if (!seen || seen.code !== 0) return { state: "unreadable" };
  try {
    const data = JSON.parse(seen.stdout) as { headRefOid?: unknown; statusCheckRollup?: unknown };
    return readChecks(data.headRefOid, data.statusCheckRollup);
  } catch {
    return { state: "unreadable" };
  }
}

/** One reading of `headRefOid` and `statusCheckRollup`, for every question that asks GitHub for them. */
function readChecks(head: unknown, rollup: unknown): PullRequestChecks {
  const headSha = typeof head === "string" ? head.trim() : "";
  if (!headSha || !Array.isArray(rollup)) return { state: "unreadable" };
  let pending = 0;
  const failed: string[] = [];
  const succeeded: string[] = [];
  const details: FailedCheck[] = [];
  for (const raw of rollup) {
    if (!raw || typeof raw !== "object") return { state: "unreadable" };
    const item = raw as {
      __typename?: unknown; name?: unknown; context?: unknown; status?: unknown; conclusion?: unknown; state?: unknown;
      detailsUrl?: unknown; targetUrl?: unknown; workflowName?: unknown;
    };
    const name = String(item.name ?? item.context ?? "a check").slice(0, 120);
    if (item.__typename === "CheckRun") {
      if (item.status !== "COMPLETED") { pending += 1; continue; }
      const conclusion = typeof item.conclusion === "string" ? item.conclusion.toUpperCase() : "";
      if (CHECK_PASSED.has(conclusion)) { if (conclusion === "SUCCESS") succeeded.push(name); continue; }
      if (!CHECK_FAILED.has(conclusion)) return { state: "unreadable" };
      failed.push(name);
      details.push(failedCheck(name, conclusion, item.detailsUrl, item.workflowName));
    } else if (item.__typename === "StatusContext") {
      const state = typeof item.state === "string" ? item.state.toUpperCase() : "";
      if (state === "SUCCESS") { succeeded.push(name); continue; }
      if (state === "PENDING" || state === "EXPECTED") { pending += 1; continue; }
      if (!CHECK_FAILED.has(state)) return { state: "unreadable" };
      failed.push(name);
      details.push(failedCheck(name, state, item.targetUrl, undefined));
    } else {
      return { state: "unreadable" };
    }
  }
  const total = rollup.length;
  // Skipped and neutral checks do not fail a commit, but when nothing succeeded no check ran on it.
  const state = pending > 0 ? "pending" : failed.length > 0 ? "failed" : succeeded.length > 0 ? "passed" : "none";
  return { state, headSha, total, failed, succeeded, ...(details.length ? { details } : {}) };
}

/** The repository a pull request belongs to, read from its own address; null for anything else. */
export function pullRequestRepo(prUrl: string): { host: string; owner: string; name: string } | null {
  let url: URL;
  try { url = new URL(prUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const found = /^\/([\w.-]+)\/([\w.-]+)\/pull\/\d+\/?$/.exec(url.pathname);
  return found ? { host: url.host, owner: found[1]!, name: found[2]! } : null;
}

/** How many of a base branch's latest commits are looked at for one whose checks have finished. */
export const BASE_CHECKS_COMMITS = 10;

const BASE_CHECKS_QUERY = `query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{... on Commit{history(first:${BASE_CHECKS_COMMITS}){nodes{oid statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{name status conclusion detailsUrl} ... on StatusContext{context state}}}}}}}}}}}`;

/** What the checks say of a base branch (`baseBranchChecks`). */
export interface BaseBranchChecks {
  /** The latest commit of the branch whose checks have all finished. */
  headSha: string;
  /** The checks that ran to their end and failed that commit. */
  failed: string[];
  succeeded: string[];
  /** Those of `failed`, with where each ran: what could be run again on the base. */
  details: FailedCheck[];
  /** Every check that ran to its end and failed any of the commits looked at, `headSha` included: a check
   *  that has been failing on the base lately, even if it passes on the latest one. */
  recent: string[];
  /** A commit newer than `headSha` has checks that are still running: what the branch's tip will say is
   *  not known yet. */
  newerRunning: boolean;
}

/**
 * What the checks say of a base branch: those of its latest commit whose checks have all finished, read
 * the way a pull request's are (`readChecks`). `failed` names the checks that ran to their end and failed
 * that commit; a check that was cancelled or timed out there is not one. Null when GitHub did not answer,
 * the answer cannot be read, or none of the branch's latest commits has finished checks: unknown is never
 * "fails on the base". The older commits are read too, for `recent` only: which checks have been failing on
 * the branch lately.
 */
export async function baseBranchChecks(
  root: string, prUrl: string, base: string, gh: GitRunner = runGh,
): Promise<BaseBranchChecks | null> {
  const repo = pullRequestRepo(prUrl);
  // The branch name is GitHub's and goes in as a value (`-f`, never `-F`, which would read a file or a type from it).
  if (!repo || !base || base.length > 250 || /[\s\\^~:?*[\x00-\x1f]/.test(base)) return null;
  const seen = await gh([
    "api", "graphql", "--hostname", repo.host,
    "-f", `query=${BASE_CHECKS_QUERY}`, "-f", `owner=${repo.owner}`, "-f", `name=${repo.name}`, "-f", `ref=refs/heads/${base}`,
  ], root, 60_000).catch(() => null);
  if (!seen || seen.code !== 0) return null;
  try {
    const data = JSON.parse(seen.stdout) as { data?: { repository?: { ref?: { target?: { history?: { nodes?: unknown } } } } } };
    const commits = data.data?.repository?.ref?.target?.history?.nodes;
    if (!Array.isArray(commits)) return null;
    let found: BaseBranchChecks | null = null;
    let running = false;
    const recent = new Set<string>();
    for (const raw of commits) {
      const commit = raw as { oid?: unknown; statusCheckRollup?: { contexts?: { nodes?: unknown } } | null } | null;
      const checks = readChecks(commit?.oid, commit?.statusCheckRollup?.contexts?.nodes ?? []);
      // Still running, or none reported: an older commit may have the finished answer.
      if (checks.state !== "passed" && checks.state !== "failed") {
        if (!found && checks.state === "pending") running = true;
        continue;
      }
      const details = (checks.details ?? []).filter((check) => check.codeFailure);
      for (const check of details) recent.add(check.name);
      found ??= { headSha: checks.headSha, failed: details.map((check) => check.name), succeeded: checks.succeeded ?? [], details, recent: [], newerRunning: running };
    }
    return found ? { ...found, recent: [...recent].slice(0, 100) } : null;
  } catch {
    return null;
  }
}

/** Asks GitHub to run the failed jobs of one Actions run once more (`gh run rerun <id> --failed`). False
 *  when GitHub refused, for any reason: the caller goes on as if no rerun were possible. */
export async function rerunFailedJobs(root: string, prUrl: string, runId: string, gh: GitRunner = runGh): Promise<boolean> {
  const repo = pullRequestRepo(prUrl);
  if (!repo || !/^\d{1,20}$/.test(runId)) return false;
  const done = await gh(["run", "rerun", runId, "--failed", "--repo", `${repo.host}/${repo.owner}/${repo.name}`], root, 60_000).catch(() => null);
  return Boolean(done && done.code === 0);
}

/** Only `FAILURE` is the check's own verdict on the commit. Everything else in `CHECK_FAILED` stops a merge
 *  and is somebody's to look at, but it is not a failure of the code. */
function failedCheck(name: string, conclusion: string, link: unknown, workflow: unknown): FailedCheck {
  return {
    name, conclusion: conclusion.toLowerCase(), codeFailure: conclusion === "FAILURE",
    ...(typeof workflow === "string" && workflow.trim() ? { workflow: workflow.trim().slice(0, 120) } : {}),
    ...(typeof link === "string" && link.trim() && link.length <= 2048 ? { link: link.trim() } : {}),
  };
}

/** One pull request GitHub lists for a head branch name. */
export interface BranchPullRequest {
  number: number; url: string; state: "open" | "merged" | "closed"; base: string;
  /** The pull request's head commit as GitHub has it. */
  headSha: string;
  mergedAt?: string; mergeCommitSha?: string;
}

/** Every pull request of the project's own repository whose head is `branch`, in any state: how a pull
 *  request opened or merged outside the cockpit is found for a task that has none on its row. A pull request
 *  from a fork is left out (a fork can use any branch name), and so is one GitHub lists under another head.
 *  Null when `gh` could not answer (not installed, signed out, offline): unknown is not "none". GitHub is
 *  asked about the repository `origin` pushes to, as `openPullRequest` does. */
export async function findBranchPullRequests(
  root: string, branch: string, git: GitRunner = runGit, gh: GitRunner = runGh, timeoutMs = 30_000,
): Promise<BranchPullRequest[] | null> {
  const named = originRepo(await pushAddress(root, git));
  const seen = await gh(
    ["pr", "list", ...(named ? ["--repo", named] : []), "--head", branch, "--state", "all", "--limit", "20",
      "--json", "number,url,state,baseRefName,headRefName,headRefOid,isCrossRepository,mergedAt,mergeCommit"],
    root, timeoutMs,
  );
  if (seen.code !== 0) return null;
  let rows: unknown;
  try { rows = JSON.parse(seen.stdout); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const found: BranchPullRequest[] = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const data = item as Record<string, unknown>;
    const state = typeof data.state === "string" ? data.state.toLowerCase() : "";
    if (state !== "open" && state !== "merged" && state !== "closed") continue;
    // Only `false` says the head is in this repository; a missing answer is not taken as one.
    if (data.isCrossRepository !== false || data.headRefName !== branch) continue;
    if (typeof data.number !== "number" || typeof data.url !== "string" || typeof data.baseRefName !== "string") continue;
    if (typeof data.headRefOid !== "string" || !/^[0-9a-f]{40,64}$/i.test(data.headRefOid.trim())) continue;
    const mergeCommit = data.mergeCommit && typeof data.mergeCommit === "object" ? (data.mergeCommit as { oid?: unknown }).oid : undefined;
    found.push({
      number: data.number, url: data.url, state, base: data.baseRefName, headSha: data.headRefOid.trim().toLowerCase(),
      ...(state === "merged" && typeof data.mergedAt === "string" && Number.isFinite(Date.parse(data.mergedAt))
        ? { mergedAt: new Date(data.mergedAt).toISOString() } : {}),
      ...(state === "merged" && typeof mergeCommit === "string" && mergeCommit.trim() ? { mergeCommitSha: mergeCommit.trim() } : {}),
    });
  }
  return found;
}

/** The branch a copy has checked out, by short name; null on a detached HEAD, undefined when git cannot say. */
export async function copyBranch(folder: string, git: GitRunner = runGit): Promise<string | null | undefined> {
  const read = await git(["rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD"], folder);
  if (read.code !== 0) return undefined;
  const ref = read.stdout.split(/\r?\n/).map((line) => line.trim())[1] ?? "";
  // Git names a detached HEAD "HEAD". Anything else it did not say is unknown, never "detached".
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref === "HEAD" ? null : undefined;
}

/** Whether `gh pr merge`'s refusal may mean the branch conflicts with its base. A refusal that names a
 *  branch rule or a required check is not one, although `gh` words it "not mergeable" too. */
export function isMergeConflict(reason: string): boolean {
  return mergeRefusalMayBeConflict(reason);
}

/** Parses unmerged conflict paths (`UU`, `AA`, `DD`, `AU`, `UA`, `DU`, `UD`) from `git status --porcelain` (v1) output. */
export function parseUnmergedPaths(porcelain: string): string[] {
  const out: string[] = [];
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const x = line[0]!;
    const y = line[1]!;
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
      let path = line.slice(3);
      if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
        path = path.slice(1, -1).replace(/\\(["\\])/g, "$1");
      }
      if (path && !out.includes(path)) out.push(path);
    }
  }
  return out;
}

/** Count a range as given, so callers keeping a result can supply the exact commit ids they read. */
export async function countCommitsInRange(folder: string, range: string, git: GitRunner, timeoutMs?: number): Promise<number | undefined> {
  const res = await git(["rev-list", "--count", range], folder, timeoutMs);
  const value = res.code === 0 ? res.stdout.trim() : "";
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
}

/** Commits `origin/<base>` is ahead of `HEAD` (`git rev-list --count HEAD..refs/remotes/origin/<base>`), named in
 *  full because git gives a tag called `origin/<base>` precedence over the branch. Undefined when unknown. */
export async function branchBehindCount(folder: string, base: string, git: GitRunner = runGit): Promise<number | undefined> {
  return countCommitsInRange(folder, `HEAD..refs/remotes/origin/${base}`, git, 30_000);
}

/** Read-only list of exact conflicting file paths against `origin/<base>`. Uses live unmerged paths from
 *  `git status --porcelain` when a merge is already in progress in the worktree, and otherwise runs
 *  `git merge-tree --write-tree --name-only refs/remotes/origin/<base> HEAD` without mutating the worktree. */
export async function detectConflictingFiles(
  folder: string,
  base: string,
  git: GitRunner = runGit,
  porcelainStatus?: string,
): Promise<string[]> {
  if (porcelainStatus) {
    const active = parseUnmergedPaths(porcelainStatus);
    if (active.length > 0) return active;
  }
  const tree = await git(["merge-tree", "--write-tree", "--name-only", `refs/remotes/origin/${base}`, "HEAD"], folder, 30_000);
  if (tree.code !== 1) return [];
  const lines = tree.stdout.split(/\r?\n/);
  if (!lines.length || !/^[0-9a-f]{40,}$/i.test(lines[0]!.trim())) return [];
  const out: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) break;
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

export interface SyncBranchWithBaseResult {
  synced: boolean;
  upToDate?: boolean;
  conflicted?: boolean;
  dirty?: boolean;
  wrongBranch?: boolean;
  headSha?: string;
  error?: string;
}

/** Attempts a clean fast-sync of a task worktree with `origin/<baseBranch>` via
 *  `git fetch origin refs/heads/<baseBranch>` and `git -c core.hooksPath=/dev/null merge --no-edit FETCH_HEAD`.
 *  The branch is named in full because git gives a tag of the same name precedence over it.
 *  Disables hooks on the sync merge so `post-merge` hooks (such as background auto-push / gate) cannot
 *  race against worktree removal, and merges `FETCH_HEAD` directly so single-branch or custom-refspec
 *  clones work reliably. Refuses when the worktree is not on `expectedBranch` (when provided) or has
 *  uncommitted changes; returns `{ synced: false, upToDate: true }` when `FETCH_HEAD` is already an
 *  ancestor of `HEAD`; and aborts cleanly via `git merge --abort` on merge failure, reporting
 *  `conflicted: true` only when actual unmerged paths or conflict output are present. */
export async function syncBranchWithBase(
  folder: string,
  baseBranch: string,
  git: GitRunner = runGit,
  expectedBranch?: string,
): Promise<SyncBranchWithBaseResult> {
  const base = baseBranch.trim().replace(/^origin\//, "");
  if (!base) return { synced: false, error: "No base branch specified." };

  if (expectedBranch) {
    const sym = await git(["symbolic-ref", "-q", "HEAD"], folder, 15_000);
    if (sym.code !== 0 || sym.stdout.trim() !== `refs/heads/${expectedBranch}`) {
      return { synced: false, wrongBranch: true };
    }
  }

  const status = await git(["status", "--porcelain"], folder, 30_000);
  if (status.code !== 0) return { synced: false, error: lastLine(status.stderr) };
  if (status.stdout.trim().length > 0) return { synced: false, dirty: true };

  const fetched = await git(["fetch", "origin", `refs/heads/${base}`], folder, 120_000);
  if (fetched.code !== 0) return { synced: false, error: lastLine(fetched.stderr) };

  const ancestor = await git(["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"], folder, 30_000);
  if (ancestor.code === 0) return { synced: false, upToDate: true };

  // Disable hooks on the automated sync merge so repo post-merge hooks (e.g. background auto-push
  // + quick gate) never spawn inside a worktree that is about to be removed after PR merge.
  const merged = await mergeCommit(folder, "FETCH_HEAD", {
    noHooks: true, ...(expectedBranch ? { defaultMessage: `Merge branch '${base}' into ${expectedBranch}` } : {}),
  }, git);
  if (merged.code === 0) {
    const head = await git(["rev-parse", "HEAD"], folder, 30_000);
    const headSha = head.code === 0 ? head.stdout.trim() : "";
    return { synced: true, conflicted: false, ...(headSha ? { headSha } : {}) };
  }

  // Inspect unmerged paths BEFORE aborting so non-conflict failures (e.g. missing committer
  // identity) are not misclassified as conflicts.
  const unmerged = await git(["diff", "--name-only", "--diff-filter=U"], folder, 15_000);
  const hasUnmerged = merged.conflicts.length > 0 || (unmerged.code === 0 && unmerged.stdout.trim().length > 0);
  const combined = `${merged.stdout}\n${merged.stderr}`;
  const isConflict = hasUnmerged || /^CONFLICT \(|Automatic merge failed/m.test(combined);

  await git(["merge", "--abort"], folder, 60_000);
  if (isConflict) {
    return { synced: false, conflicted: true };
  }
  return { synced: false, conflicted: false, error: lastLine(merged.stderr || merged.stdout) };
}

/** Squash-merges a pull request without `--delete-branch`, because `gh` tries to delete the local branch
 *  while the task's worktree still has it checked out (Meridian deletes both the worktree and remote branch
 *  right after). Always pins `--match-head-commit` to `head`, so GitHub merges only while that is the pull
 *  request's commit. Null on success; otherwise the line that says why (`mergeRefusalLine`), never the flags
 *  `gh` suggests after it. */
export async function mergePullRequest(root: string, url: string, gh: GitRunner = runGh, head?: string): Promise<string | null> {
  const commit = head?.trim() ?? "";
  if (!commit) return "Meridian could not read which commit would be merged.";
  const merged = await gh(["pr", "merge", url, "--squash", "--match-head-commit", commit], root, 180_000);
  return merged.code === 0 ? null : mergeRefusalLine(merged.stderr);
}

/** Best-effort deletion of a task's branch on `origin` and its local remote-tracking ref. Used when closing
 *  an unmerged task or as a fallback after a merge. Null when `origin` no longer has the branch (or there is
 *  no `origin`); git's reason otherwise. */
export async function deleteRemoteBranch(
  { root, branch }: Pick<TaskPlace, "root" | "branch">, git: GitRunner = runGit,
): Promise<string | null> {
  if ((await git(["remote", "get-url", "origin"], root)).code !== 0) return null;
  const pushed = await git(["push", "--no-verify", "origin", "--delete", branch], root, 120_000);
  if (pushed.code !== 0 && !/remote ref does not exist/i.test(pushed.stderr)) {
    return pushReason(pushed.stderr || pushed.stdout);
  }
  await git(["update-ref", "-d", `refs/remotes/origin/${branch}`], root);
  return null;
}

/** Brings the project's own folder up to the merged branch with `git pull --ff-only`, only when the folder
 *  is on that branch and completely clean. Otherwise leaves it alone and says why. */
export async function fastForwardFolder(root: string, base: string, git: GitRunner = runGit): Promise<{ updated: boolean; said: string }> {
  const on = await git(["symbolic-ref", "--short", "-q", "HEAD"], root);
  const branch = on.code === 0 ? on.stdout.trim() : "";
  if (branch !== base) return { updated: false, said: `The project folder is on ${branch || "no branch"}, not ${base}, so it was not updated.` };
  const status = await git(["status", "--porcelain", "--untracked-files=all"], root, 120_000);
  if (status.code !== 0) return { updated: false, said: "The project folder could not be read, so it was not updated." };
  if (status.stdout.trim()) return { updated: false, said: "The project folder has uncommitted changes, so it was not updated." };
  const pulled = await git(["pull", "--ff-only", "--no-tags", "origin", `refs/heads/${base}`], root, 300_000);
  if (pulled.code !== 0) return { updated: false, said: `The project folder could not be updated: ${lastLine(pulled.stderr)}` };
  return { updated: true, said: "The project folder was updated." };
}

/** Pushes a task's branch and opens its pull request with GitHub's command line, against the repository's
 *  default branch. `text` is the pull request as the task's own model wrote it: the title on the first line,
 *  the description after it. If opening is refused and the branch turns out to have an open pull request
 *  already (made outside the cockpit, or by an earlier press whose answer was lost), that one is the task's.
 *  GitHub is asked about the repository `origin` pushes to, the one the branch went to, and not whichever
 *  repository its command line would pick for the folder. */
export async function openPullRequest(
  place: TaskPlace, text: string, fallbackTitle: string, git: GitRunner = runGit, gh: GitRunner = runGh,
  opts?: { base?: string; noVerify?: boolean },
): Promise<TaskPullRequest | { failed: string }> {
  const refused = await pushTaskBranch(place, git, opts?.noVerify ? { noVerify: true } : undefined);
  if (refused) return { failed: `its branch could not be pushed: ${refused}` };
  const lines = text.trim().split("\n").map((line) => line.trimEnd());
  const title = (lines[0] ?? "").replace(/^#+\s*/, "").trim().slice(0, 200) || fallbackTitle;
  // The model's words go out under the person's name.
  const body = neutralizeGitHubText(lines.slice(1).join("\n").trim().slice(0, 20_000));
  const named = originRepo(await pushAddress(place.root, git));
  const repo = named ? ["--repo", named] : [];
  const baseArgs = opts?.base ? ["--base", opts.base] : [];
  // From the project's folder: gh looks for uncommitted changes where it is run, with a git status of its own.
  const made = await gh(["pr", "create", ...repo, ...baseArgs, "--head", place.branch, "--title", title, "--body", body], place.root, 120_000);
  const link = /https:\/\/\S+\/pull\/(\d+)/.exec(made.stdout);
  if (made.code === 0 && link) return { number: Number(link[1]), url: link[0], state: "open", ...(opts?.base ? { base: opts.base } : {}) };
  const seen = await gh(["pr", "view", place.branch, ...repo, "--json", "number,url,state", "--jq", '"\\(.state) \\(.number) \\(.url)"'], place.root);
  const open = /^OPEN (\d+) (https:\/\/\S+)/.exec(seen.stdout.trim());
  if (seen.code === 0 && open) return { number: Number(open[1]), url: open[2]!, state: "open" };
  return { failed: lastLine(made.stderr) };
}

export type RevertWorktreeResult =
  | { ok: true; baseSha: string }
  | { ok: false; baseSha: string; conflicted: true; conflictingFiles: string[]; error: string }
  | { ok: false; conflicted: false; error: string };

/** Creates a fresh `revert/...` worktree from `origin/<baseBranch>` and runs `git revert --no-edit` on
 *  `mergeCommitSha`. On a clean revert the worktree holds the revert commit ready to push and PR. On merge
 *  conflicts the worktree and active revert conflict state are left intact so a live conflict-resolution task
 *  can finish it. On non-conflict failures the temporary worktree and branch are removed cleanly. */
export async function prepareRevertWorktree(
  place: TaskPlace,
  baseBranch: string,
  mergeCommitSha: string,
  git: GitRunner = runGit,
): Promise<RevertWorktreeResult> {
  const fetched = await git(["fetch", "--no-tags", "origin", `refs/heads/${baseBranch}`], place.root, 120_000);
  if (fetched.code !== 0) {
    return { ok: false, conflicted: false, error: `Could not fetch origin/${baseBranch}: ${lastLine(fetched.stderr)}` };
  }
  const baseRef = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`], place.root);
  const baseSha = baseRef.code === 0 ? baseRef.stdout.trim() : "";
  if (!baseSha) {
    return { ok: false, conflicted: false, error: `Could not resolve origin/${baseBranch}.` };
  }
  const targetCheck = await git(["rev-parse", "--verify", "--quiet", `${mergeCommitSha}^{commit}`], place.root);
  if (targetCheck.code !== 0 || !targetCheck.stdout.trim()) {
    return { ok: false, conflicted: false, error: `Merge commit ${mergeCommitSha.slice(0, 7)} was not found in the local repository after fetching origin/${baseBranch}.` };
  }
  const parentsRes = await git(["rev-list", "--parents", "-n", "1", mergeCommitSha], place.root);
  const parents = parentsRes.code === 0 ? parentsRes.stdout.trim().split(/\s+/).slice(1) : [];
  mkdirSync(dirname(place.folder), { recursive: true });
  const added = await git(["worktree", "add", "-b", place.branch, place.folder, `refs/remotes/origin/${baseBranch}`], place.root, 180_000);
  if (added.code !== 0) {
    return { ok: false, conflicted: false, error: `Could not create revert worktree: ${lastLine(added.stderr)}` };
  }
  const revertArgs = ["-c", "core.hooksPath=/dev/null", "revert", "--no-edit", ...(parents.length > 1 ? ["-m", "1"] : []), mergeCommitSha];
  const reverted = await git(revertArgs, place.folder, 120_000);
  if (reverted.code === 0) {
    return { ok: true, baseSha };
  }
  const unmerged = await git(["diff", "--name-only", "--diff-filter=U"], place.folder, 15_000);
  const conflictingFiles = unmerged.code === 0 ? unmerged.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
  const combined = `${reverted.stdout}\n${reverted.stderr}`;
  const isConflict = conflictingFiles.length > 0 || /^CONFLICT \(|could not revert/im.test(combined);
  if (isConflict && !/nothing to commit|empty/i.test(combined)) {
    return {
      ok: false,
      baseSha,
      conflicted: true,
      conflictingFiles,
      error: lastLine(reverted.stderr || reverted.stdout),
    };
  }
  await git(["revert", "--abort"], place.folder, 30_000).catch(() => {});
  await safeRemovePath(place.folder);
  await forgetTask(place, git);
  return { ok: false, conflicted: false, error: lastLine(reverted.stderr || reverted.stdout) };
}

/** Posts a Markdown comment on a GitHub pull request using `gh pr comment --body-file` with the same
 *  safe `execFile` + `--repo` pattern as `openPullRequest`. Uses a temp file outside the repository
 *  so long comments never hit the Windows 32,767-character command-line limit. */
export async function commentPullRequest(
  root: string,
  prNumber: number,
  body: string,
  git: GitRunner = runGit,
  gh: GitRunner = runGh,
): Promise<{ url: string | null } | { failed: string }> {
  const MAX_COMMENT_CHARS = 60_000;
  const truncationNote = "\n\n_(Review comment truncated to fit GitHub's comment size limit.)_";
  const safeBody = body.length > MAX_COMMENT_CHARS
    ? body.slice(0, MAX_COMMENT_CHARS - truncationNote.length) + truncationNote
    : body;
  const named = originRepo(await pushAddress(root, git));
  const repo = named ? ["--repo", named] : [];
  const tempDir = join(tmpdir(), `meridian-pr-comment-${randomUUID()}`);
  const bodyFile = join(tempDir, "comment.md");
  mkdirSync(tempDir, { recursive: true });
  try {
    writeFileSync(bodyFile, safeBody, { encoding: "utf8", mode: 0o600 });
    const commented = await gh(
      ["pr", "comment", String(prNumber), ...repo, "--body-file", bodyFile],
      root,
      60_000,
    );
    if (commented.code !== 0) {
      return { failed: lastLine(commented.stderr) };
    }
    const link = /https:\/\/\S+/.exec(commented.stdout);
    return { url: link ? link[0] : null };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** The commits closing this task would lose: those held only by what the close takes away, which is the
 *  task's branch (if it still exists: a branch renamed inside the copy is no longer Meridian's to delete, and
 *  it keeps its commits) and the copy's own `HEAD` (which holds commits of its own when it is detached), and
 *  by no other branch here and no remote. `stamp` fingerprints every one of them, so an agreement to lose
 *  them covers exactly that set: a commit made since, or one that another branch stopped holding, changes it.
 *  `subjects` are the newest, for showing. */
export async function taskOnlyCommits({ root, folder, branch }: TaskPlace, git: GitRunner = runGit): Promise<{ stamp: string; count: number; subjects: string[] }> {
  const failed = new Error("Could not read the task's commits.");
  const ref = await git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], root);
  if (ref.code !== 0) throw failed;
  const tips = ref.stdout.split(/\r?\n/).filter(Boolean);
  if (existsSync(folder)) {
    const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], folder);
    if (head.code !== 0) throw failed;
    tips.push(head.stdout.trim());
  }
  if (!tips.length) return { stamp: "", count: 0, subjects: [] };
  const log = await git(["log", "--format=%H %s", ...tips, "--not", `--exclude=${branch}`, "--branches", "--remotes"], root);
  if (log.code !== 0) throw failed;
  const lines = log.stdout.split(/\r?\n/).filter(Boolean);
  return {
    stamp: createHash("sha256").update(lines.map((line) => line.slice(0, line.indexOf(" "))).join("\n")).digest("hex"),
    count: lines.length,
    subjects: lines.slice(0, MAX_LISTED_COMMITS).map((line) => line.slice(line.indexOf(" ") + 1)),
  };
}

/** Verifies a merged task's branch has no local-only commits beyond what GitHub merged. When `mergedHeadSha`
 *  matches both the branch tip and `HEAD`, the copy holds the exact commit GitHub merged even if its
 *  remote-tracking ref was pruned after squash-merge. */
export async function cleanupCommitBlocker(place: TaskPlace, mergedHeadSha?: string, git: GitRunner = runGit): Promise<string | null> {
  if (mergedHeadSha) {
    const tip = await taskBranchTip({ ...place, folder: place.root }, git);
    const head = existsSync(place.folder)
      ? await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], place.folder)
      : { code: 0, stdout: tip, stderr: "" };
    const headSha = head.code === 0 ? head.stdout.trim() : "";
    if (tip && tip === mergedHeadSha && headSha === mergedHeadSha) {
      return null;
    }
  }
  try {
    const only = await taskOnlyCommits(place, git);
    if (only.count > 0) {
      return `its branch has ${only.count} unpushed commit${only.count === 1 ? "" : "s"}`;
    }
    return null;
  } catch {
    return "Could not read the task's commits.";
  }
}

/** Takes back whatever an unfinished create made: the folder, forced, and the branch. This is the one
 *  forced removal of a folder here, and it rests on what the caller guarantees: the task's row was hidden
 *  from the moment it was saved, so no CLI ever ran in the folder and nothing in it is anyone's work (git, a
 *  hook and task preparation wrote all of it), and the name was free when the create took it
 *  (`reserveSessionNames`), so the folder and branch by that name are this create's and nobody else's.
 *  The folder is deleted with `safeRemovePath`, which removes a link (a shared folder, the links pnpm's node_modules
 *  is made of) without following it; the tests hold it to that with a link that leaves the task.
 *  True only when the folder is gone and git was seen to hold nothing of it; false leaves the rest for the
 *  next try. */
export async function undoSessionWorktree(home: string, place: TaskPlace, git: GitRunner = runGit): Promise<boolean> {
  if (!isTaskFolder(home, place.folder) || !isManagedTaskBranch(place.branch)) return false;
  if (existsSync(place.folder)) {
    if (!await safeRemovePath(place.folder, { maxAttempts: 1 })) return false; // held open by something: tried again later
  }
  return !existsSync(place.folder) && forgetTask(place, git);
}

/** Standard dependency, build, and test cache directories safe to discard automatically after a task's PR merges. */
export const DISPOSABLE_CACHE_DIRS = new Set([
  "node_modules",
  "dist",
  ".vite",
  ".turbo",
  ".next",
  ".cache",
  "__pycache__",
  "target",
  "coverage",
  "playwright-report",
  "test-results",
  ".review-ui",
]);

/** Specific nested generated directories (matched by trailing path segments) safe to discard on landing. */
const DISPOSABLE_NESTED_DIRS = ["src-tauri/gen"] as const;

/** Regenerable cache/build artifact file patterns safe to discard automatically after a task's PR merges. */
const DISPOSABLE_CACHE_FILE_PATTERNS = [
  /\.tsbuildinfo$/i,
  /\.pyc$/i,
  /\.pyo$/i,
  /^\.eslintcache$/i,
  /^\.stylelintcache$/i,
];

function isDisposableCacheFileName(name: string): boolean {
  return DISPOSABLE_CACHE_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

function isInsideDisposableNestedDir(normRel: string, isDirectory: boolean): boolean {
  for (const nested of DISPOSABLE_NESTED_DIRS) {
    if (normRel === nested || normRel.endsWith(`/${nested}`)) {
      if (isDirectory) return true;
    }
    if (normRel.startsWith(`${nested}/`) || normRel.includes(`/${nested}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Unambiguous, always-regenerable build output directories pruned automatically
 * when a task transitions to idle / waiting for review. Generic names (`build`,
 * `out`, `.cache`, `coverage`) are excluded by default so non-regenerable
 * ignored folders are never deleted unasked; projects can opt into extra names
 * or `node_modules` via `meridian.yaml`.
 */
export const PRUNABLE_BUILD_CACHE_DIRS: ReadonlySet<string> = new Set([
  "target",
  "target-staging",
  "dist",
  ".vite",
  ".turbo",
  "__pycache__",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".parcel-cache",
]);

/** Whether a gitignored path is (or sits inside) a disposable dependency/build/test cache directory or file,
 *  or matches an optional per-project post-merge cleanup entry from `meridian.yaml`. */
export function isDisposableCachePath(rel: string, isDirectory: boolean, extraPaths?: readonly string[]): boolean {
  const norm = normal(rel);
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length) return false;
  if (isInsideDisposableNestedDir(norm, isDirectory)) return true;
  const last = parts[parts.length - 1]!;
  if (isDirectory && DISPOSABLE_CACHE_DIRS.has(last)) return true;
  if (!isDirectory && isDisposableCacheFileName(last)) return true;
  if (parts.slice(0, -1).some((part) => DISPOSABLE_CACHE_DIRS.has(part))) return true;
  if (extraPaths?.length) {
    for (const raw of extraPaths) {
      const entry = normal(raw);
      if (!entry) continue;
      if (entry.includes("/")) {
        if (norm === entry || norm.startsWith(`${entry}/`)) return true;
      } else if (parts.includes(entry)) {
        return true;
      }
    }
  }
  return false;
}

export type FolderInUseChecker = (folder: string) => Promise<boolean>;

/** True when a process executable path or command line references `folder` (at a path boundary). */
export function matchesProcessInFolder(folder: string, processText: string): boolean {
  const norm = (value: string) => {
    const slashed = value.replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
  };
  const target = norm(resolve(folder));
  if (!target) return false;
  const hay = norm(processText);
  let from = 0;
  while (from <= hay.length - target.length) {
    const idx = hay.indexOf(target, from);
    if (idx === -1) return false;
    const before = idx > 0 ? hay[idx - 1]! : "";
    const after = idx + target.length < hay.length ? hay[idx + target.length]! : "";
    const leftOk = !before || /[\s"'=:(;,@`]/.test(before);
    const rightOk = !after || /[/\s"'):;,`]/.test(after);
    if (leftOk && rightOk) return true;
    from = idx + 1;
  }
  return false;
}

/** Default recent-write grace window (2 minutes): skip auto-pruning a build directory modified recently (e.g. by a relative-cwd pre-push gate or cargo build). */
export const DEFAULT_PRUNE_RECENT_WRITE_MS = 2 * 60_000;
/** Short recent-write grace window (30 seconds) for manual sweeps to protect active relative-cwd builds on Windows. */
export const DEFAULT_MANUAL_SWEEP_RECENT_WRITE_MS = 30_000;

/**
 * Captures a single process listing snapshot and returns a reusable
 * `FolderInUseChecker` so a multi-task sweep takes only one process listing
 * instead of one per task. Fails safe (returns `true` for every folder) if
 * the listing fails or times out.
 */
export async function createFolderInUseChecker(
  snapshot: ProcessSnapshot = snapshotRunningProcesses,
): Promise<FolderInUseChecker> {
  const snap = await snapshot(5_000);
  if (snap.status !== "ok") return async () => true;
  return async (folder: string) => matchProcessesInFolder(folder, snap.processes).length > 0;
}

/**
 * Best-effort process-in-use check: inspects host process executable paths and
 * command lines for references to `folder`. Fails safe (returns true) if the
 * process listing fails or times out. Note: on Windows, a process that only
 * holds `folder` as its working directory without referencing the path in its
 * executable or command line is not exposed by process command-line queries;
 * auto-pruning pairs this with a recent-write check and OS file locks protect open files.
 */
export async function isFolderInUse(
  folder: string,
  snapshot: ProcessSnapshot = snapshotRunningProcesses,
): Promise<boolean> {
  const checker = await createFolderInUseChecker(snapshot);
  return checker(folder);
}

/**
 * Bounded recent-write check inside a candidate build directory: returns true
 * if the directory itself or any sampled entry (up to depth 3 / 256 entries)
 * was modified at or after `cutoffMs`. Protects active relative-cwd builds
 * (such as background pre-push gates or `cargo build`) that `Win32_Process`
 * command-line matching cannot see.
 */
function hasRecentWrite(dir: string, cutoffMs: number): boolean {
  let visited = 0;
  const MAX_ENTRIES = 256;
  const MAX_DEPTH = 3;
  const stack: Array<{ path: string; depth: number }> = [{ path: dir, depth: 0 }];
  while (stack.length > 0 && visited < MAX_ENTRIES) {
    const current = stack.pop()!;
    let stat;
    try { stat = lstatSync(current.path); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    if (stat.mtimeMs >= cutoffMs) return true;
    visited++;
    if (!stat.isDirectory() || current.depth >= MAX_DEPTH) continue;
    let entries;
    try { entries = readdirSync(current.path, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (visited >= MAX_ENTRIES) break;
      if (entry.isSymbolicLink()) continue;
      stack.push({ path: join(current.path, entry.name), depth: current.depth + 1 });
    }
  }
  return false;
}

export interface ProjectPruneConfig {
  includeNodeModules: boolean;
  extraDirs: string[];
}

function sanitizeYamlPathItem(raw: string, allowSlash: boolean): string | null {
  const trimmed = raw.trim();
  const unquoted = trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1).trim()
    : trimmed.replace(/\s+#.*$/, "").trim();
  const cleaned = unquoted.replace(/\/+$/, "");
  if (!cleaned || cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) return null;
  if (cleaned.includes("\\") || /[*?\[]/.test(cleaned)) return null;
  if (!allowSlash && cleaned.includes("/")) return null;
  const parts = cleaned.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return cleaned;
}

function readYamlPathList(text: string, keys: readonly string[], allowSlash: boolean): string[] {
  const keySet = new Set(keys);
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string) => {
    const item = sanitizeYamlPathItem(raw, allowSlash);
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  };
  const lines = text.replace(/^\uFEFF/, "").split("\n").map((line) => line.trimEnd());
  let inBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (inBlock) {
      if (indent > 0 && trimmed.startsWith("- ")) {
        add(trimmed.slice(2));
        continue;
      }
      inBlock = false;
    }
    if (indent !== 0) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    if (!keySet.has(key)) continue;
    const rest = trimmed.slice(colon + 1).trim();
    if (!rest || rest.startsWith("#")) {
      inBlock = true;
      continue;
    }
    if (rest.startsWith("[") && rest.includes("]")) {
      const inner = rest.slice(1, rest.indexOf("]"));
      for (const raw of inner.split(",")) add(raw);
      return out;
    }
    add(rest);
    return out;
  }
  return out;
}

/**
 * Reads optional per-project idle-prune settings from `<projectRoot>/meridian.yaml`:
 * - `prune_node_modules: true` (or `pruneNodeModules: true`)
 * - `prune_extra_dirs: [build, out, coverage]` (inline YAML array or indented `- item` list)
 */
export function readProjectPruneConfig(projectRoot: string): ProjectPruneConfig {
  try {
    const text = readFileSync(join(projectRoot, "meridian.yaml"), "utf8");
    const includeNodeModules = /^\s*(?:prune_node_modules|pruneNodeModules)\s*:\s*true\b/m.test(text);
    const extraDirs = readYamlPathList(text, ["prune_extra_dirs", "pruneExtraDirs"], false);
    return { includeNodeModules, extraDirs };
  } catch {
    return { includeNodeModules: false, extraDirs: [] };
  }
}

/**
 * Reads optional per-project post-merge cleanup entries from `<projectRoot>/meridian.yaml`:
 * - `cleanup_extra_paths: [out, .venv, debug.log]` (inline array, indented `- item` list, or scalar)
 * Kept separate from `prune_extra_dirs` so environments like `.venv` are never pruned mid-task.
 */
export function readProjectCleanupPaths(projectRoot: string): string[] {
  try {
    const text = readFileSync(join(projectRoot, "meridian.yaml"), "utf8");
    return readYamlPathList(text, ["cleanup_extra_paths", "cleanupExtraPaths"], true);
  } catch {
    return [];
  }
}

export interface PruneBuildCachesResult {
  pruned: string[];
  failed: string[];
  skipped?: "missing" | "not_worktree" | "in_use" | "git_failed" | "aborted";
}

/**
 * Asynchronously deletes heavy regenerable, gitignored build output directories
 * (`target`, `src-tauri/target`, `dist`, `.vite`, `.turbo`, `__pycache__`, etc.)
 * from an idle task worktree without blocking the event loop. Never deletes
 * tracked or uncommitted files, never follows symlinks/junctions, keeps
 * `node_modules` unless `includeNodeModules` is enabled, re-checks `shouldAbort`
 * before each delete so newly started turns/reviews are never disrupted, and
 * reports any locked/partial deletion in `failed`.
 */
export async function pruneIdleBuildCaches(
  folder: string,
  opts: {
    /** When provided, enforces that `folder` is exactly two levels inside `taskHome` (`<taskHome>/<project>/<task>`). */
    taskHome?: string | undefined;
    /** When provided, enforces that the task is on a `task/` branch before deleting anything. */
    branch?: string | undefined;
    linked?: readonly string[] | undefined;
    includeNodeModules?: boolean | undefined;
    extraDirs?: readonly string[] | undefined;
    git?: GitRunner | undefined;
    isInUse?: FolderInUseChecker | undefined;
    shouldAbort?: (() => boolean) | undefined;
    /** Skip pruning (as `in_use`) if any candidate directory was modified within this many ms. */
    recentWriteGraceMs?: number | undefined;
  } = {},
): Promise<PruneBuildCachesResult> {
  if (!existsSync(folder)) return { pruned: [], failed: [], skipped: "missing" };
  if (opts.taskHome !== undefined && !isTaskFolder(opts.taskHome, folder)) {
    return { pruned: [], failed: [], skipped: "not_worktree" };
  }
  if (opts.branch !== undefined && !isManagedTaskBranch(opts.branch)) {
    return { pruned: [], failed: [], skipped: "not_worktree" };
  }
  if (opts.shouldAbort?.()) return { pruned: [], failed: [], skipped: "aborted" };
  const git = opts.git ?? runGit;
  // A copy whose own folder has become a link is some other folder, however much it looks like a worktree.
  if (!realTaskDirectory(folder) || !await ownWorktree(folder, git)) return { pruned: [], failed: [], skipped: "not_worktree" };
  if (opts.shouldAbort?.()) return { pruned: [], failed: [], skipped: "aborted" };

  const status = await git(["-c", "core.longpaths=true", "status", "--porcelain", "-z", "--ignored", "--untracked-files=normal"], folder, 60_000);
  if (status.code !== 0) return { pruned: [], failed: [], skipped: "git_failed" };
  if (opts.shouldAbort?.()) return { pruned: [], failed: [], skipped: "aborted" };

  const links = (opts.linked ?? []).map(normal).filter((rel) => isLink(join(folder, rel)));
  const behindLink = (rel: string) => links.some((link) => rel === link || rel.startsWith(`${link}/`));
  const extraSet = opts.extraDirs?.length ? new Set(opts.extraDirs) : null;

  const candidates: string[] = [];
  const entries = status.stdout.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const line = entries[index]!;
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    if (code[0] === "R" || code[0] === "C") index++;
    if (code !== "!!") continue;
    const raw = line.slice(3);
    const rel = normal(raw);
    if (!rel || behindLink(rel)) continue;
    const fullPath = join(folder, rel);
    let stat;
    try { stat = lstatSync(fullPath); } catch { continue; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const parts = rel.split("/").filter(Boolean);
    if (!parts.length) continue;
    const last = parts[parts.length - 1]!;
    // Never descend into node_modules to delete a dependency's own dist/build folder.
    if (parts.slice(0, -1).includes("node_modules")) continue;
    const allowed = last === "node_modules"
      ? opts.includeNodeModules === true
      : PRUNABLE_BUILD_CACHE_DIRS.has(last) || Boolean(extraSet?.has(last));
    if (!allowed || !await standsInside(folder, rel)) continue;
    candidates.push(rel);
  }

  if (candidates.length === 0) return { pruned: [], failed: [] };

  const recentGraceMs = opts.recentWriteGraceMs ?? 0;
  if (recentGraceMs > 0) {
    const cutoff = Date.now() - recentGraceMs;
    if (candidates.some((rel) => hasRecentWrite(join(folder, rel), cutoff))) {
      return { pruned: [], failed: [], skipped: "in_use" };
    }
  }

  const checkInUse = opts.isInUse ?? isFolderInUse;
  if (await checkInUse(folder)) return { pruned: [], failed: [], skipped: "in_use" };
  if (opts.shouldAbort?.()) return { pruned: [], failed: [], skipped: "aborted" };

  const pruned: string[] = [];
  const failed: string[] = [];
  for (const rel of candidates) {
    if (opts.shouldAbort?.()) return { pruned, failed, skipped: "aborted" };
    // Double-check git holds zero tracked files under this directory before deleting.
    const tracked = await git(["ls-files", "--", rel], folder, 30_000);
    if (tracked.code !== 0 || tracked.stdout.trim() !== "") continue;
    if (opts.shouldAbort?.()) return { pruned, failed, skipped: "aborted" };
    if (!realTaskDirectory(folder) || !await standsInside(folder, rel)) continue;
    // A locked file on Windows can fail it halfway; that is reported, not passed over.
    if (await safeRemovePath(join(folder, rel), { maxAttempts: 1 })) pruned.push(rel);
    else failed.push(rel);
  }
  return { pruned, failed };
}

/** Removes a file, symlink/junction (unfollowed), or directory tree asynchronously with backoff retries
 *  for transient Windows locks so multi-GB caches never block the Bridge event loop. */
export async function safeRemovePath(
  targetPath: string,
  opts?: { maxAttempts?: number; retryDelayMs?: number },
): Promise<boolean> {
  const maxAttempts = opts?.maxAttempts ?? 4;
  const retryDelayMs = opts?.retryDelayMs ?? 250;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let stat;
    try {
      stat = await lstat(targetPath);
    } catch {
      return true;
    }
    try {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        await unlink(targetPath);
        return true;
      }
      if (!(await takeOutLinks(targetPath)).stuck.length) {
        await rm(targetPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
        if (!existsSync(targetPath)) return true;
      }
    } catch {
      // Transient lock or permission error; retry with backoff.
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
    }
  }
  try {
    await lstat(targetPath);
    return false;
  } catch {
    return true;
  }
}

/* ------------------------------------------------------------------ */
/*  Process-in-use guard (Rule 3: never delete from a copy in use)     */
/* ------------------------------------------------------------------ */

export interface ProcessInFolder {
  pid: number;
  name: string;
  commandLine?: string | undefined;
  executablePath?: string | undefined;
}

export type ProcessCheckResult =
  | { status: "ok"; processes: ProcessInFolder[] }
  | { status: "unknown"; reason: string };

export type ProcessFinder = (folder: string) => Promise<ProcessCheckResult>;

function normalizeForMatch(value: string, caseInsensitive: boolean): string {
  // Collapse Windows `\\?\` verbatim prefixes and repeated backslashes (e.g. JSON-escaped `C:\\path\\to\\copy`) to `/`.
  const stripped = value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  const normalized = stripped.replace(/\\+/g, "/").replace(/\/+$/, "");
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function isBoundaryBefore(haystack: string, idx: number, normFolder: string): boolean {
  if (idx <= 0) return true;
  const ch = haystack[idx - 1]!;
  if (/[\s"'=(,;:/@`]/.test(ch)) return true;
  // Attached single-letter CLI flags before a Windows drive path (e.g. `-CC:\path`, `-IC:\path`).
  if (/^[a-z]:\//i.test(normFolder) && idx >= 2 && haystack[idx - 2] === "-") return true;
  return false;
}

function isBoundaryAfter(ch: string | undefined): boolean {
  return ch === undefined || /[/\s"'),;:&|>?`]/.test(ch);
}

function referencesFolder(text: string | undefined, normFolder: string, caseInsensitive: boolean): boolean {
  if (!text || !normFolder) return false;
  const haystack = normalizeForMatch(text, caseInsensitive);
  let from = 0;
  while (from <= haystack.length - normFolder.length) {
    const idx = haystack.indexOf(normFolder, from);
    if (idx === -1) return false;
    const after = idx + normFolder.length < haystack.length ? haystack[idx + normFolder.length] : undefined;
    if (isBoundaryBefore(haystack, idx, normFolder) && isBoundaryAfter(after)) return true;
    from = idx + 1;
  }
  return false;
}

/** Filters a list of running processes to those whose executable path or command line targets `folder`,
 *  respecting path boundaries (so `fix-1` never false-matches `fix-10`) and excluding Meridian's own PID. */
export function matchProcessesInFolder(
  folder: string,
  processes: readonly ProcessInFolder[],
  opts?: { excludePids?: ReadonlySet<number>; caseInsensitive?: boolean },
): ProcessInFolder[] {
  const caseInsensitive = opts?.caseInsensitive ?? (process.platform === "win32");
  const resolvedFolder = /^(?:[a-z]:[\\/]|\\\\)/i.test(folder) ? win32.resolve(folder) : resolve(folder);
  const normFolder = normalizeForMatch(resolvedFolder, caseInsensitive);
  if (!normFolder) return [];
  const excluded = opts?.excludePids ?? new Set([process.pid]);
  return processes.filter((proc) => {
    if (excluded.has(proc.pid)) return false;
    if (proc.commandLine && proc.commandLine.includes("Win32_Process") && proc.commandLine.includes("ConvertTo-Json")) {
      return false;
    }
    return referencesFolder(proc.executablePath, normFolder, caseInsensitive) ||
      referencesFolder(proc.commandLine, normFolder, caseInsensitive);
  });
}

/** Formats running processes blocking a folder cleanup into a concise human-readable list. */
export function formatProcessesInFolder(procs: readonly ProcessInFolder[]): string {
  const shown = procs.slice(0, 3).map((p) => `${p.name || "process"} (PID ${p.pid})`);
  const extra = procs.length > 3 ? ` and ${procs.length - 3} more` : "";
  return `running process${procs.length === 1 ? "" : "es"} in copy: ${shown.join(", ")}${extra}`;
}

/** Takes a single OS snapshot of running processes (executable path and command line). Bounded by
 *  `timeoutMs` and returns `{ status: "unknown", reason }` on error, timeout, or unparseable output so
 *  callers fail closed instead of mistaking a failed probe for "no processes running". */
export async function snapshotRunningProcesses(timeoutMs = 10_000): Promise<ProcessCheckResult> {
  if (process.platform === "win32") {
    const psScript =
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
      "$p = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -or $_.CommandLine } | " +
      "Select-Object ProcessId,Name,ExecutablePath,CommandLine); ConvertTo-Json -InputObject $p -Compress";
    return new Promise((resolveDone) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            const failure = error as NodeJS.ErrnoException & { killed?: boolean };
            resolveDone({
              status: "unknown",
              reason: failure.killed ? "process query timed out" : "process query failed",
            });
            return;
          }
          if (!stdout || !stdout.trim()) {
            resolveDone({ status: "unknown", reason: "process query returned empty output" });
            return;
          }
          try {
            const parsed = JSON.parse(stdout) as unknown;
            const list = Array.isArray(parsed) ? parsed : [parsed];
            const procs: ProcessInFolder[] = [];
            for (const item of list) {
              if (!item || typeof item !== "object") continue;
              const obj = item as Record<string, unknown>;
              const pid = typeof obj.ProcessId === "number" ? obj.ProcessId : Number(obj.ProcessId);
              if (!Number.isInteger(pid) || pid <= 0) continue;
              procs.push({
                pid,
                name: typeof obj.Name === "string" ? obj.Name : "process",
                executablePath: typeof obj.ExecutablePath === "string" ? obj.ExecutablePath : undefined,
                commandLine: typeof obj.CommandLine === "string" ? obj.CommandLine : undefined,
              });
            }
            resolveDone({ status: "ok", processes: procs });
          } catch {
            resolveDone({ status: "unknown", reason: "process query returned invalid JSON" });
          }
        },
      );
    });
  }
  return new Promise((resolveDone) => {
    execFile(
      "ps",
      ["-eo", "pid=,comm=,args="],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          const failure = error as NodeJS.ErrnoException & { killed?: boolean };
          resolveDone({
            status: "unknown",
            reason: failure.killed ? "process query timed out" : "process query failed",
          });
          return;
        }
        if (!stdout || !stdout.trim()) {
          resolveDone({ status: "unknown", reason: "process query returned empty output" });
          return;
        }
        const procs: ProcessInFolder[] = [];
        for (const line of stdout.split(/\r?\n/)) {
          const m = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
          if (!m) continue;
          const pid = Number(m[1]);
          if (!Number.isInteger(pid) || pid <= 0) continue;
          procs.push({ pid, name: m[2]!, commandLine: m[3] || undefined });
        }
        resolveDone({ status: "ok", processes: procs });
      },
    );
  });
}

/** Takes the list of running processes a cleanup is checked against. */
export type ProcessSnapshot = (timeoutMs?: number) => Promise<ProcessCheckResult>;

/** How long the Runtime may take to list processes before the OS query is used instead. */
export const RUNTIME_PROCESS_LIST_TIMEOUT_MS = 2_000;

function samePath(a: string | undefined, b: string): boolean {
  return Boolean(a) && normalizeForMatch(a!, true) === normalizeForMatch(b, true);
}

/** What the Runtime's `GET /host/processes` answered, or why it cannot be used. Every row must be well formed:
 *  a list that is partly unreadable is not a list of what is running. */
function readRuntimeProcessList(body: unknown): ProcessInFolder[] | string {
  const list = (body as { processes?: unknown } | null)?.processes;
  if (!Array.isArray(list)) return "no process list in the answer";
  const procs: ProcessInFolder[] = [];
  for (const item of list) {
    const row = item as { pid?: unknown; name?: unknown; executablePath?: unknown; commandLine?: unknown } | null;
    const text = (value: unknown) => value === undefined || typeof value === "string";
    if (!row || !Number.isInteger(row.pid) || (row.pid as number) <= 0 || typeof row.name !== "string" ||
        !text(row.executablePath) || !text(row.commandLine)) {
      return "a malformed row in the process list";
    }
    procs.push({
      pid: row.pid as number, name: row.name,
      executablePath: row.executablePath as string | undefined, commandLine: row.commandLine as string | undefined,
    });
  }
  return procs;
}

/** A process snapshot that asks the Runtime first and the OS second. The Runtime reads the list with native
 *  calls in a fraction of a second; the OS query on Windows starts PowerShell and asks WMI, which takes
 *  seconds and, on a loaded computer, can run out its time and refuse a close. The Runtime's answer is used
 *  only when it can be trusted to be this computer's list as this Bridge would see it: it came in time, it is
 *  a well-formed list, and it holds this very process under its own executable path (as launched or resolved
 *  through links). Anything else (no Runtime, an older one without the route, an error, a late or empty
 *  answer, another computer's list) falls back to the OS query, whose own failure is still "unknown", so the
 *  check stays fail-closed. */
export function runtimeFirstProcessSnapshot(
  runtime: { readonly origin: string; readonly token: string },
  deps: {
    readonly fetch?: typeof fetch | undefined;
    readonly fallback?: ProcessSnapshot | undefined;
    readonly self?: { readonly pid: number; readonly execPath: string } | undefined;
    readonly timeoutMs?: number | undefined;
    readonly log?: ((message: string) => void) | undefined;
  } = {},
): ProcessSnapshot {
  const ask = deps.fetch ?? fetch;
  const fallback = deps.fallback ?? snapshotRunningProcesses;
  const self = deps.self ?? { pid: process.pid, execPath: process.execPath };
  // `process.execPath` keeps the link Node was started through (such as an nvm-windows junction), while
  // Windows' `QueryFullProcessImageNameW` reports the target binary. Either names this Bridge.
  const selfPaths = [self.execPath];
  try {
    const resolved = realpathSync.native(self.execPath);
    if (resolved && !samePath(resolved, self.execPath)) selfPaths.push(resolved);
  } catch {
    // A synthetic path in a test, or an unreadable link, keeps `self.execPath` alone.
  }
  // The reason is logged when it changes, not at every close: an older Runtime gives the same one each time.
  let said = "";
  return async (timeoutMs = 10_000) => {
    let reason: string;
    try {
      const response = await ask(`${runtime.origin}/host/processes`, {
        headers: { Authorization: `Bearer ${runtime.token}`, Origin: runtime.origin, Accept: "application/json" },
        signal: AbortSignal.timeout(Math.min(deps.timeoutMs ?? RUNTIME_PROCESS_LIST_TIMEOUT_MS, timeoutMs)),
      });
      if (!response.ok) {
        reason = `status ${response.status}`;
      } else {
        const procs = readRuntimeProcessList(await response.json());
        if (typeof procs === "string") reason = procs;
        else if (!procs.some((proc) => proc.pid === self.pid && selfPaths.some((path) => samePath(proc.executablePath, path)))) {
          reason = "the list does not hold this Bridge";
        } else {
          said = "";
          return { status: "ok", processes: procs };
        }
      }
    } catch (error) {
      reason = error instanceof Error && error.name === "TimeoutError" ? "no answer in time" : "no answer";
    }
    if (reason !== said) {
      said = reason;
      deps.log?.(`[bridge] the Runtime's process list was not used (${reason}); asking the system instead`);
    }
    return fallback(timeoutMs);
  };
}

/** Looks in a snapshot of running processes for those executing from or referencing `folder` (e.g. a dev
 *  server, Tauri app, or cargo build). Bounded by a timeout and returns `{ status: "unknown", reason }` on
 *  failure so callers fail closed instead of deleting a copy that may be in use. */
export async function findProcessesInFolder(
  folder: string, timeoutMs = 10_000, snapshot: ProcessSnapshot = snapshotRunningProcesses,
): Promise<ProcessCheckResult> {
  if (!folder) return { status: "ok", processes: [] };
  const snap = await snapshot(timeoutMs);
  if (snap.status !== "ok") return snap;
  return { status: "ok", processes: matchProcessesInFolder(folder, snap.processes) };
}

/** Clears what git leaves of a worktree it has removed: links, unfollowed, and the folders that held them
 *  (plus disposable cache directories/files when `removeCacheDirs` is set during post-merge landing or sweep).
 *  Uses async fs operations so multi-GB cache trees never block the Bridge event loop.
 *  A non-disposable file is not a leftover (git deleted the ones it checked; this one came after), so it
 *  stays, and so do the folders above it. True when `dir` itself went. */
export async function clearRemnants(
  folder: string,
  removeCacheDirs = false,
  retained: string[] = [],
  extraCleanupPaths?: readonly string[],
): Promise<boolean> {
  if (!realTaskDirectory(folder)) throw new Error("Cannot verify the task folder or its parent.");
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    if (!(await lstat(dir)).isDirectory()) throw new Error("Refusing to clean through a linked folder.");
    let empty = true;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = prefix + entry.name;
      if (entry.isSymbolicLink()) {
        await unlink(path);
      } else if (entry.isDirectory()) {
        if (removeCacheDirs && isDisposableCachePath(rel, true, extraCleanupPaths)) {
          if (!await safeRemovePath(path)) throw new Error("Could not remove cache " + rel);
        } else if (!await walk(path, rel + "/")) {
          empty = false;
        }
      } else if (removeCacheDirs && entry.isFile() &&
          (isDisposableCachePath(rel, false, extraCleanupPaths) || await generatedToolFile(folder, rel))) {
        await unlink(path);
      } else {
        if (retained.length < 6) retained.push(rel);
        empty = false;
      }
    }
    if (empty) await rmdir(dir);
    return empty;
  };
  return walk(folder, "");
}

/** What a close, finished or not, left at a task's folder. `worktree`: the project's repository still has it
 *  registered and its `.git` entry is there, so the task goes on. `gone`: the folder is missing, or git has
 *  let it go (or begun to: the `.git` entry goes first) and only leftovers were there, now cleared.
 *  `unknown`: it cannot be told (the repository does not answer, or the task home is out of reach), so
 *  nothing was touched and the question is asked again. A folder that merely exists is not enough to go on:
 *  leftovers are not a checkout. */
export async function settleClosedFolder(
  { root, folder }: TaskPlace,
  git: GitRunner = runGit,
  opts?: { removeCacheDirs?: boolean; extraCleanupPaths?: readonly string[] },
): Promise<"worktree" | "gone" | "unknown"> {
  if (taskFolderUnreachable(folder)) return "unknown";
  if (!existsSync(folder)) return "gone";
  const held = await registered(root, folder, git);
  if (held === undefined) return "unknown";
  if (existsSync(join(folder, ".git"))) return held ? "worktree" : "unknown";
  try {
    await clearRemnants(folder, opts?.removeCacheDirs, [], opts?.extraCleanupPaths);
  } catch { /* a leftover that will not go stays; it is no longer a task */ }
  return "gone";
}

/* ------------------------------------------------------------------ */
/*  What task preparation put in the worktree                          */
/* ------------------------------------------------------------------ */

/** A file task preparation copied in, with the hash it had then. Only a file that still has that hash
 *  is Meridian's to delete; an edited one is the task's work. */
export interface SeededFile { path: string; sha256: string }

const MAX_HASH_BYTES = 32 * 1024 * 1024;
const MAX_WALK_ENTRIES = 4000;
/** A real node_modules is tens of thousands of files; past this an entry cannot be confirmed from the UI. */
const MAX_STAMP_ENTRIES = 300_000;

function normal(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/\/+$/, "");
}

function hashFile(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_HASH_BYTES) return null;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** Records the copied files as they are right after preparation. A path that is a directory is recorded
 *  file by file; anything that cannot be hashed is left out, so a close will ask about it. */
export function recordSeeded(folder: string, copied: readonly string[]): SeededFile[] {
  const out: SeededFile[] = [];
  const add = (rel: string, depth: number) => {
    if (out.length >= MAX_WALK_ENTRIES || depth > 16) return;
    const path = join(folder, rel);
    let stat;
    try { stat = lstatSync(path); } catch { return; }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      let names: string[];
      try { names = readdirSync(path); } catch { return; }
      for (const name of names) add(`${rel}/${name}`, depth + 1);
      return;
    }
    const sha256 = hashFile(path);
    if (sha256) out.push({ path: normal(rel), sha256 });
  };
  for (const rel of copied) add(normal(rel), 0);
  return out;
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** An ignored file or folder a close would delete. `stamp` fingerprints what is in it right now (every
 *  file's path, size and modified time), so a confirmation covers exactly what was shown: a file added,
 *  changed or replaced afterwards changes the stamp. Empty when the entry is too large to fingerprint. */
export interface IgnoredEntry { path: string; stamp: string }

export interface CloseCheck {
  /** Tracked edits and untracked files: never deleted. */
  dirty: string[];
  /** Ignored entries that are not exactly what Meridian put there (build output, scratch, an edited .env). */
  extraIgnored: IgnoredEntry[];
}

function stampEntry(folder: string, rel: string): string {
  const hash = createHash("sha256");
  let seen = 0;
  const visit = (path: string): boolean => {
    if (++seen > MAX_STAMP_ENTRIES) return false;
    let stat;
    try { stat = lstatSync(join(folder, path)); } catch { return false; }
    if (stat.isSymbolicLink()) {
      // Where it points is part of what was shown: a link retargeted afterwards moves the stamp.
      let target: string;
      try { target = readlinkSync(join(folder, path)); } catch { return false; }
      hash.update(`${path}\tlink\t${target}\n`);
      return true;
    }
    if (!stat.isDirectory()) {
      // Change time too: a same-size rewrite with its modified time put back still moves it.
      hash.update(`${path}\t${stat.size}\t${stat.mtimeMs}\t${stat.ctimeMs}\n`);
      return true;
    }
    let names: string[];
    try { names = readdirSync(join(folder, path)).sort(); } catch { return false; }
    hash.update(`${path}\tdir\n`);
    return names.every((name) => visit(`${path}/${name}`));
  };
  return visit(rel) ? hash.digest("hex") : "";
}

/** What closing would lose. A status entry is exempt only when it is a seeded file with its recorded hash,
 *  sits behind a shared-folder link that is still a link (unlinking deletes nothing), or (when
 *  `allowDisposableCaches` is set during post-merge landing) is a disposable cache or verified tool file. */
function gitStatusErrorDetail(status: { code: number; stderr: string }): string {
  const lines = status.stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  const specific = lines.find((line) => /could not open directory|permission denied|unable to access|filename too long|fatal:|error:/i.test(line));
  const picked = (specific ?? lines[0] ?? "").slice(0, 260);
  if (picked) return picked;
  return status.code !== 0 ? `git status exited with code ${status.code}` : "";
}

export async function checkSessionClose(
  folder: string,
  seeded: readonly SeededFile[],
  linked: readonly string[],
  git: GitRunner = runGit,
  opts: { allowDisposableCaches?: boolean; caches?: CacheEntry[]; extraCleanupPaths?: readonly string[] } = {},
): Promise<CloseCheck> {
  if (!existsSync(folder)) return { dirty: [], extraIgnored: [] };
  if (!realTaskDirectory(folder)) throw new Error("Cannot verify the task folder or its parent.");
  // `normal`, not `all`: an ignored folder is one entry, so a real node_modules cannot flood the answer.
  // `-z`: paths arrive as they are, NUL-separated, with no quoting of non-ASCII names.
  // `core.longpaths=true`: prevents Windows MAX_PATH warnings on deep build or linked node_modules trees.
  const status = await git(["-c", "core.longpaths=true", "status", "--porcelain", "-z", "--ignored", "--untracked-files=normal"], folder);
  if (status.code !== 0 || /could not open directory|permission denied|unable to access/i.test(status.stderr)) {
    const detail = gitStatusErrorDetail(status);
    throw new Error(detail ? `Could not read the task's changes (${detail}).` : "Could not read the task's changes.");
  }
  const hashes = new Map(seeded.map(({ path, sha256 }) => [normal(path), sha256]));
  const links = new Set(linked.map(normal));
  const dirty: string[] = [];
  const extraIgnored: IgnoredEntry[] = [];
  const landing = opts.allowDisposableCaches;
  const extraCleanupPaths = landing ? opts.extraCleanupPaths : undefined;
  const protectedPaths = [...hashes.keys(), ...links];
  const blocked = (rel: string) => {
    // Automatic checks need actionable leaf paths. Only an explicit close uses confirmation stamps.
    if (landing && extraIgnored.length < 6) extraIgnored.push({ path: rel, stamp: "" });
    return false;
  };
  let seen = 0;
  const visit = async (rel: string, depth: number): Promise<boolean> => {
    if (++seen > MAX_WALK_ENTRIES || depth > 64) return blocked(rel);
    const path = join(folder, rel);
    let stat;
    try { stat = await lstat(path); } catch { return blocked(rel); }
    if (links.has(rel)) return stat.isSymbolicLink() || blocked(rel);
    if (hashes.has(rel)) return hashFile(path) === hashes.get(rel) || blocked(rel);
    if (stat.isSymbolicLink()) {
      // An orphan has no recorded links. Match the ignored entry itself without probing the target.
      if (!landing || !(isDisposableCachePath(rel, true, extraCleanupPaths) || isDisposableCachePath(rel, false, extraCleanupPaths))) return blocked(rel);
      opts.caches?.push({ rel, kind: "link" });
      return true;
    }
    const directory = stat.isDirectory();
    if (!directory && !stat.isFile()) return blocked(rel);
    // Don't skip a changed seed or a replaced shared link inside a bulk cache.
    if (landing && isDisposableCachePath(rel, directory, extraCleanupPaths) &&
        !(directory && protectedPaths.some((entry) => entry.startsWith(rel + "/")))) {
      opts.caches?.push({ rel, kind: directory ? "directory" : "file" });
      return true;
    }
    if (!directory) {
      if (landing && await generatedToolFile(folder, rel)) {
        opts.caches?.push({ rel, kind: "tool" });
        return true;
      }
      return blocked(rel);
    }
    let names;
    try { names = await readdir(path); } catch { return blocked(rel); }
    let safe = true;
    for (const name of names) {
      if (!await visit(rel + "/" + name, depth + 1)) {
        safe = false;
        if (!landing || extraIgnored.length >= 6 || seen > MAX_WALK_ENTRIES) break;
      }
    }
    return safe;
  };
  const visitUntracked = async (rel: string, depth: number): Promise<boolean> => {
    const blockUntracked = () => {
      if (dirty.length < 6) dirty.push(rel);
      return false;
    };
    if (++seen > MAX_WALK_ENTRIES || depth > 64) return blockUntracked();
    const path = join(folder, rel);
    let stat;
    try { stat = await lstat(path); } catch { return blockUntracked(); }
    if (stat.isSymbolicLink()) return blockUntracked();
    if (stat.isFile()) {
      if (await generatedToolFile(folder, rel)) {
        opts.caches?.push({ rel, kind: "tool" });
        return true;
      }
      return blockUntracked();
    }
    if (!stat.isDirectory()) return blockUntracked();
    let names;
    try { names = (await readdir(path)).sort(); } catch { return blockUntracked(); }
    let safe = true;
    for (const name of names) {
      if (!await visitUntracked(rel + "/" + name, depth + 1)) {
        safe = false;
        if (dirty.length >= 6 || seen > MAX_WALK_ENTRIES) break;
      }
    }
    return safe;
  };
  const entries = status.stdout.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const line = entries[index]!;
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    if (code[0] === "R" || code[0] === "C") index++;
    const rel = line.slice(3).replace(/\/+$/, "");
    if (!safeParents(folder, rel)) {
      dirty.push(rel);
      continue;
    }
    if (links.has(rel) && isLink(join(folder, rel)) && (code === "!!" || code === "??")) continue;
    if (code === "??" && landing) {
      seen = 0;
      await visitUntracked(rel, 0);
      continue;
    }
    if (code !== "!!") {
      dirty.push(rel);
      continue;
    }
    seen = 0;
    if (!await visit(rel, 0) && !landing) extraIgnored.push({ path: rel, stamp: stampEntry(folder, rel) });
  }
  // Closing deletes nested repositories too, and git was not let into them to see what they hold.
  const inside = await nestedLooseWork(folder, git);
  if (inside === null) throw new Error("Could not read the task's changes.");
  for (const rel of inside) if (!dirty.includes(rel)) dirty.push(rel);
  return { dirty, extraIgnored };
}

function realTaskDirectory(folder: string): boolean {
  try {
    return lstatSync(dirname(folder)).isDirectory() && lstatSync(folder).isDirectory();
  } catch {
    return false;
  }
}

interface CacheEntry { rel: string; kind: "directory" | "file" | "tool" | "link" }

/** Git uses forward slashes even on Windows. Never traverse a junction to inspect or unlink its child. */
function safeParents(folder: string, rel: string): boolean {
  const parts = rel.split("/");
  if (isAbsolute(rel) || rel.includes("\\") || parts.some((part) => !part || part === "." || part === "..")) return false;
  try {
    let path = folder;
    for (const part of parts) {
      if (!lstatSync(path).isDirectory()) return false;
      path = join(path, part);
    }
    return true;
  } catch {
    return false;
  }
}

export function retainedFiles(paths: string[]): string {
  const shown = paths.slice(0, 5).join(", ");
  const more = paths.length > 5 || shown.length > 320;
  return "Files retained for review. Move anything you need outside the task folder and remove only confirmed leftovers. " +
    "Cleanup retries automatically. Paths: " + shown.slice(0, 320) + (more ? ", …" : "");
}

export function cleanupBlocker(found: CloseCheck): string | null {
  if (found.dirty.length) {
    const shown = found.dirty.slice(0, 5).join(", ");
    return "uncommitted changes (" + shown + (found.dirty.length > 5 ? ", …" : "") + ")";
  }
  return found.extraIgnored.length ? retainedFiles(found.extraIgnored.map(({ path }) => path)) : null;
}

/** Removes the task's folder: takes out every link in it (so nothing behind a link is touched), pre-clears disposable build/cache directories when `opts.removeCacheDirs` is set (so git
 *  does not choke or time out on multi-GB `target` / `node_modules` / `dist` trees), then runs plain
 *  `git worktree remove`, never forced. If git refuses, the links are put back. One attempt only: the
 *  caller re-checks the folder before trying again. The branch and git's record of a folder that was
 *  already missing are the caller's to finish (`forgetTask`). */
export async function removeSessionWorktree(
  projectFolder: string,
  folder: string,
  linked: readonly string[],
  git: GitRunner = runGit,
  opts?: { removeCacheDirs?: boolean; seeded?: readonly SeededFile[]; extraCleanupPaths?: readonly string[] },
): Promise<{ removed: boolean; locked?: boolean; reason?: string }> {
  if (!existsSync(folder)) return { removed: true };
  const extraCleanupPaths = opts?.removeCacheDirs
    ? (opts.extraCleanupPaths ?? readProjectCleanupPaths(projectFolder))
    : [];
  if (opts?.removeCacheDirs) {
    if (!realTaskDirectory(folder) || !await registered(projectFolder, folder, git) || !await ownWorktree(folder, git)) {
      return { removed: false, reason: "Could not verify the task worktree." };
    }
    // Re-read status at the destructive boundary, including each retry. Git itself will happily
    // delete an ignored file added since the first check, even without --force.
    const caches: CacheEntry[] = [];
    const inspect = async (collect: CacheEntry[]) => cleanupBlocker(await checkSessionClose(
      folder, opts.seeded ?? [], linked, git, { allowDisposableCaches: true, caches: collect, extraCleanupPaths },
    ));
    try {
      const reason = await inspect(caches);
      if (reason) return { removed: false, reason };
      for (const { rel, kind } of caches) {
        const path = join(folder, rel);
        if (!safeParents(folder, rel) || (kind === "link" && !isLink(path)) ||
            (kind === "tool" && !await generatedToolFile(folder, rel))) {
          return { removed: false, reason: retainedFiles([rel]) };
        }
        if (kind !== "directory") {
          await unlink(path);
          if (kind === "tool") {
            // Prune now-empty ancestor tool directories inside the task copy so `git worktree remove` sees a clean tree.
            let parent = dirname(path);
            const rootResolved = resolve(folder);
            while (resolve(parent) !== rootResolved) {
              try { await rmdir(parent); } catch { break; }
              parent = dirname(parent);
            }
          }
        } else if (!await safeRemovePath(path)) {
          return { removed: false, locked: true, reason: "Could not remove cache " + rel };
        }
      }
      if (caches.length) {
        const late = await inspect([]);
        if (late) return { removed: false, reason: late };
      }
    } catch (error) {
      return { removed: false, locked: true, reason: "Could not prepare the task folder for cleanup. " + String(error) };
    }
  }
  // A link the project tracks is part of the copy: Git takes it away itself, and without it would see a change.
  const listed = await git(["ls-files", "-s", "-z"], folder, 60_000);
  const tracked = new Set((listed.code === 0 ? listed.stdout : "").split("\0")
    .filter((entry) => entry.startsWith("120000 ")).map((entry) => join(folder, entry.slice(entry.indexOf("\t") + 1))));
  const { taken, stuck } = await takeOutLinks(folder, (path) => tracked.has(path));
  if (stuck.length) {
    await putLinksBack(taken);
    return { removed: false, locked: true, reason: `Could not look into or take out ${relative(folder, stuck[0]!) || "the folder"}, so nothing was deleted.` };
  }
  const removed = await git(["worktree", "remove", folder], projectFolder, 120_000);
  if (removed.code === 0) {
    if (existsSync(folder)) {
      const retained: string[] = [];
      try {
        if (!await clearRemnants(folder, opts?.removeCacheDirs, retained, extraCleanupPaths) && opts?.removeCacheDirs) {
          return { removed: false, reason: retainedFiles(retained) };
        }
      } catch (error) {
        if (opts?.removeCacheDirs && existsSync(folder)) return { removed: false, reason: String(error) };
      }
    }
    return { removed: true };
  }
  // Not after a git that was only stopped waiting for: it may still be deleting.
  if (!/did not answer in time/.test(removed.stderr)) await putLinksBack(taken);
  return {
    removed: false,
    // A CLI or build helper that just exited can hold the folder for a moment on Windows.
    locked: /permission denied|being used|locked|busy|ebusy|eperm|eacces|directory not empty/i.test(removed.stderr),
    reason: removed.stderr.trim().slice(0, 300) || "git refused to remove the folder.",
  };
}

/** Recreates shared-folder links an interrupted close removed. Only a path that is missing is linked,
 *  and only to the project's own folder of the same name, which is where task preparation points it. */
export function relinkShared(projectFolder: string, folder: string, linked: readonly string[]): void {
  for (const rel of linked) {
    if (!safeParents(folder, normal(rel))) continue;
    const path = join(folder, rel);
    const target = join(projectFolder, rel);
    try {
      lstatSync(path);
      continue; // still there, link or not
    } catch {
      // missing
    }
    try {
      if (existsSync(target)) symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // The task works without it; preparing the task again links it.
    }
  }
}
