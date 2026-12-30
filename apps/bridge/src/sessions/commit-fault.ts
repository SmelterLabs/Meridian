import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { TaskCommitFault } from "../../../../shared/contracts/project-chat.js";
import type { GitRunner } from "./git-runner.js";

/**
 * Telling a commit that was stopped by the computer from one that was refused over the task's changes, and
 * telling whether a task's uncommitted work is what it was.
 *
 * A fault is only ever named on a clear sign: what Git or the shell itself writes about the hook, on the last
 * line. A check that merely mentions a missing file, a timeout or a crash could be talking about the task's own
 * code, so it is an ordinary refusal.
 */

const HOOK = String.raw`(?:\S.*[/\\])?(?:pre-commit|commit-msg)`;
/** `…/pre-commit: line 3: tool: command not found` (bash), `…/pre-commit: 3: tool: not found` (dash). */
const NOT_FOUND = new RegExp(String.raw`^${HOOK}: (?:line )?\d+: (?:exec: )?([\w.+@/\\:-]{1,80}): (?:command )?not found$`);
/** `env: ‘tool’: No such file or directory`: the program the hook's own first line names. */
const NO_INTERPRETER = /^(?:\/usr\/bin\/)?env: [‘'"]?([\w.+@/-]{1,80})[’'"]?: No such file or directory$/;
/** Git could not start the hook at all. */
const NOT_STARTED = new RegExp(String.raw`^(?:error|fatal): cannot (?:run|spawn|exec) '?${HOOK}'?(?::.*)?$`);
/** Git's own line about a hook a signal ended. */
const DIED = new RegExp(String.raw`^error: ${HOOK} died of signal \d+$`);
/** The shell's line about a program of the hook that a signal ended. */
const CRASHED = new RegExp(
  String.raw`^${HOOK}: line \d+: +\d+ (?:Segmentation fault|Killed|Aborted|Bus error|Illegal instruction|Floating point exception)\b`);

/** What a failed commit's own words show about the check itself, or undefined when that is not clear. `said` is
 *  what the commit wrote; Git puts everything a hook writes on one stream, in the order it was written. */
export function hookFault(said: string): TaskCommitFault | undefined {
  const last = said.split(/\r?\n/).map((line) => line.trim())
    // A hook manager adds its own line after the one that says what happened.
    .filter((line) => line && !line.startsWith("husky - ")).at(-1) ?? "";
  const program = (NOT_FOUND.exec(last) ?? NO_INTERPRETER.exec(last))?.[1];
  if (program) return { kind: "missing-program", program };
  if (NOT_STARTED.test(last)) return { kind: "missing-program" };
  if (DIED.test(last) || CRASHED.test(last)) return { kind: "crashed" };
  return undefined;
}

/** Whether Git has no name or email to commit with here. Git itself is asked, because its message is translated. */
export async function lacksIdentity(folder: string, git: GitRunner): Promise<boolean> {
  for (const who of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const answer = await git(["var", who], folder);
    if (answer.code === 128) return true;
  }
  return false;
}

/** Files larger than this are told apart by size and time rather than read. */
const MAX_READ = 32 * 1024 * 1024;

/** One value for everything a copy holds that is not committed, with the commit it stands on: the same value
 *  means the same work. A check that rewrites files leaves them loose after staging, so what is staged and what
 *  is loose both count. Undefined when it could not be worked out. */
export async function workFingerprint(folder: string, git: GitRunner): Promise<{ head: string; work: string } | undefined> {
  const [head, staged, loose] = [
    await git(["rev-parse", "HEAD"], folder),
    await git(["write-tree"], folder),
    await git(["ls-files", "-m", "-o", "-d", "--exclude-standard", "-z"], folder),
  ];
  if (head.code !== 0 || staged.code !== 0 || loose.code !== 0 || !staged.stdout.trim()) return undefined;
  const hash = createHash("sha256").update(`${head.stdout.trim()}\n${staged.stdout.trim()}\n`);
  for (const path of [...new Set(loose.stdout.split("\0").filter(Boolean))].sort()) {
    const full = join(folder, path);
    hash.update(`${path}\0`);
    try {
      const file = await lstat(full);
      if (file.isSymbolicLink()) hash.update(`link ${await readlink(full)}`);
      else if (!file.isFile()) hash.update("folder");
      else if (file.size > MAX_READ) hash.update(`large ${file.size} ${file.mtimeMs}`);
      else hash.update(createHash("sha256").update(await readFile(full)).digest());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      hash.update("gone");
    }
    hash.update("\0");
  }
  return { head: head.stdout.trim(), work: hash.digest("hex") };
}
