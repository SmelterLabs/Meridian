import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { appendFile, cp, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
/** Runs git in a folder; null when git fails. */
export type LineGit = (folder: string, args: string[]) => Promise<string | null>;

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));

export function git(cwd: string, ...args: string[]): string {
  const gitEnv = args[0] === "status" ? { ...env, GIT_OPTIONAL_LOCKS: "0" } : env;
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}

function gitDirectory(folder: string): string {
  const dotGit = join(folder, ".git");
  try {
    const pointer = readFileSync(dotGit, "utf8").trim();
    if (pointer.startsWith("gitdir: ")) return resolve(folder, pointer.slice("gitdir: ".length));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EISDIR") throw error;
  }
  return dotGit;
}

export function fixtureHead(folder: string): { ref: string | null; sha: string } {
  const gitDir = gitDirectory(folder);
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref: ")) return { ref: null, sha: head };
  const ref = head.slice("ref: ".length);
  let commonDir = gitDir;
  try {
    commonDir = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { ref, sha: readFileSync(join(commonDir, ref), "utf8").trim() };
}

function worktreeFiles(folder: string): readonly unknown[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git") return [];
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return [[entry.name, worktreeFiles(path)]];
    if (!entry.isFile()) throw new Error("Unexpected entry in the Git fixture.");
    return [[entry.name, readFileSync(path, "base64")]];
  });
}

/** These fixtures only edit one tracked task and never stage tasks separately. */
export function createFixtureGit(taskFixture?: { folder: string; taskFile: string; cacheWorktreeStatus?: boolean }): LineGit {
  const cachedReads = new Map<string, string>();
  const snapshotTask = () => {
    if (!taskFixture) return null;
    const { folder, taskFile } = taskFixture;
    const index = statSync(join(folder, ".git", "index"), { bigint: true });
    return {
      head: fixtureHead(folder).sha,
      indexChangedAt: index.mtimeNs,
      text: readFileSync(join(folder, "tasks", taskFile), "utf8"),
    };
  };
  let committedTask = snapshotTask();
  return async (cwd, args) => {
    const command = args.join(" ");
    try {
      if (command === "rev-parse HEAD" || command === "rev-parse --verify HEAD") {
        return fixtureHead(cwd).sha + "\n";
      }
      if (command === "branch --show-current" || command === "symbolic-ref --quiet HEAD") {
        const { ref } = fixtureHead(cwd);
        if (command === "symbolic-ref --quiet HEAD") return ref && ref + "\n";
        return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) + "\n" : "";
      }
      if (taskFixture?.folder === cwd && committedTask &&
          command === "status --porcelain=v1 -z --untracked-files=all -- tasks/") {
        const current = snapshotTask()!;
        if (current.head === committedTask.head && current.indexChangedAt === committedTask.indexChangedAt) {
          const entries = readdirSync(join(cwd, "tasks"), { withFileTypes: true });
          const [entry] = entries;
          // The foreign-writer test and any different tree or index go to Git.
          if (entries.length === 1 && entry?.name === taskFixture.taskFile && entry.isFile()) {
            return current.text === committedTask.text ? "" : " M tasks/" + taskFixture.taskFile + "\0";
          }
        }
      }
      if (args[0] === "ls-files") {
        const index = statSync(join(gitDirectory(cwd), "index"), { bigint: true });
        const key = JSON.stringify([cwd, String(index.mtimeNs), String(index.size), args]);
        if (!cachedReads.has(key)) cachedReads.set(key, git(cwd, ...args));
        return cachedReads.get(key)!;
      }
      if (taskFixture?.cacheWorktreeStatus && args[0] === "status" && !args.includes("--")) {
        const index = statSync(join(gitDirectory(cwd), "index"), { bigint: true });
        // The controller fixture does not alter ignore rules. Re-run Git when
        // HEAD, the index, or any worktree file changes.
        const key = JSON.stringify([cwd, fixtureHead(cwd).sha, String(index.mtimeNs), String(index.size), worktreeFiles(cwd), args]);
        if (!cachedReads.has(key)) cachedReads.set(key, git(cwd, ...args));
        return cachedReads.get(key)!;
      }
    } catch {
      // A missing loose ref (e.g. an unborn branch) uses Git's normal semantics.
    }
    try {
      if (/^merge-base --is-ancestor [a-f0-9]{40,64} [a-f0-9]{40,64}$/u.test(command)) {
        const cached = cachedReads.get(command);
        if (cached !== undefined) return cached;
        const result = git(cwd, ...args);
        cachedReads.set(command, result);
        return result;
      }
      const result = git(cwd, ...args);
      if (taskFixture?.folder === cwd && args.includes("commit") && args.at(-1) === "tasks/" + taskFixture.taskFile) {
        committedTask = snapshotTask();
      }
      return result;
    } catch {
      return null;
    }
  };
}

export const fixtureGit: LineGit = async (cwd, args) => {
  try { return git(cwd, ...args); } catch { return null; }
};

export async function initRepository(folder: string, branch: string, hooks: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  git(folder, "init", "-qb", branch, "--template=");
  await appendFile(join(folder, ".git", "config"), [
    "[user]", "\tname = Fixture", "\temail = fixture@example.invalid",
    "[core]", "\thooksPath = " + JSON.stringify(hooks.replaceAll("\\", "/")), "\tautocrlf = false",
    "[commit]", "\tgpgsign = false", "",
  ].join("\n"));
}

export async function prepareLinkedFixture(template: string, projectName: string, seats: readonly string[]) {
  const project = join(template, projectName);
  for (const seat of seats) {
    git(project, "-c", "worktree.useRelativePaths=true", "worktree", "add", "-qb", "slot/" + seat, join(template, seat));
  }
  const pointer = (await readFile(join(template, seats[0]!, ".git"), "utf8")).trim().slice("gitdir: ".length);
  const relocatable = !isAbsolute(pointer);
  // Older Git ignores worktree.useRelativePaths and needs fresh links per copy.
  if (!relocatable) {
    for (const seat of seats) git(project, "worktree", "remove", join(template, seat));
  }
  return async (destination: string): Promise<void> => {
    await cp(template, destination, { recursive: true });
    if (!relocatable) {
      for (const seat of seats) {
        git(join(destination, projectName), "worktree", "add", "-q", join(destination, seat), "slot/" + seat);
      }
    }
  };
}
