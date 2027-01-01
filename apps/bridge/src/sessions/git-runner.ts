import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { taskTimeout } from "../task-timeout.js";
import { programPath } from "../program-path.js";

/**
 * How the Bridge runs git, for every call it makes.
 *
 * Most of those calls run in a folder a coding tool writes to, with the person's own rights. A repository's
 * settings can name programs for git to run, and git starts itself again inside a repository that sits in
 * another one (a submodule, or any folder with a `.git` that was committed). So a task could leave a repository
 * in its copy whose settings name a program, and the Bridge's next `git status` would run it. Looking at such a
 * repository first does not help, because its settings can change before git reads them. The rule is that git
 * never goes in: `nested-repos.ts` has the calls that need more than an option for that.
 */
export type GitRunner = (args: string[], cwd: string, timeoutMs?: number) => Promise<{
  code: number; stdout: string; stderr: string;
  /** The command was stopped because it had not finished in the time it was given. */
  timedOut?: true;
  /** The command is not on this computer. */
  notFound?: true;
}>;

/** Makes git show the history as it was committed. A repository can hold stand-ins for its commits
 *  (`git replace`, and the older grafts file), which every git command then shows in place of the real ones;
 *  GitHub ignores them, and a task could hide its own changes behind one. The grafts file named here does not
 *  exist: git prints a warning for any that does, an empty one too. */
export const TRUE_HISTORY_ENV = {
  GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: join(dirname(process.execPath), "no-such-folder", "grafts"),
} as const;

/** Settings that keep git out of nested repositories, over whatever a repository or the person has set. */
const STAY_OUT = {
  "diff.ignoreSubmodules": "dirty",
  "diff.submodule": "short",
  "status.submoduleSummary": "false",
};
/** And out of them while it fetches, pushes and checks out. */
const NO_RECURSION = {
  "submodule.recurse": "false",
  "fetch.recurseSubmodules": "false",
  "push.recurseSubmodules": "no",
};

/** Settings for one git run as environment variables, after any the Bridge itself was started with. */
export function gitSettingsEnv(settings: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(first + Object.keys(settings).length) };
  Object.entries(settings).forEach(([key, value], index) => {
    out[`GIT_CONFIG_KEY_${first + index}`] = key;
    out[`GIT_CONFIG_VALUE_${first + index}`] = value;
  });
  return out;
}

/** Where the subcommand stands in a git command line, after git's own options. */
function subcommandAt(args: readonly string[]): number {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) at += args[at] === "-c" || args[at] === "-C" ? 2 : 1;
  return at;
}

/** `status` and `diff` compare a nested repository's recorded commit and nothing inside it. Said on the command
 *  line, because a project's `.gitmodules`, which a task can write, is stronger than any setting. */
export function stayOutArgs(args: readonly string[]): string[] {
  const at = subcommandAt(args);
  if (args[at] !== "status" && args[at] !== "diff") return [...args];
  const end = args.indexOf("--", at);
  const options = args.slice(at + 1, end < 0 ? undefined : end);
  const asked = options.some((option) => /^--ignore-submodules(=all|=dirty)?$/.test(option));
  return [
    ...args.slice(0, at + 1),
    ...(asked ? [] : ["--ignore-submodules=dirty"]),
    ...options.filter((option) => !/^--ignore-submodules=(none|untracked)$/.test(option)),
    ...(end < 0 ? [] : args.slice(end)),
  ];
}

type Exec = (args: string[], cwd: string, timeoutMs: number | undefined, env: Record<string, string>) => ReturnType<GitRunner>;

/** Runs a command and answers with its exit code and what it wrote. A command that could not be started, or
 *  was stopped for taking too long, wrote nothing: the reason is put where its own would have been. */
const execute = (command: string): Exec => (args, cwd, timeoutMs = 60_000, env) => new Promise((resolve) => {
  // A list of every file of a large project is longer than anything else that is read whole.
  const listing = /^ls-(files|tree)$/.test(args[0] ?? "");
  // Only pushes running pre-push hooks can be queued behind another suite.
  const push = command === "git" && args[subcommandAt(args)] === "push" && !args.includes("--no-verify") && timeoutMs > 0;
  const controller = push ? new AbortController() : undefined;
  const stop = controller && taskTimeout(cwd, timeoutMs, () => controller.abort());
  execFile(programPath(command), args, {
    cwd, ...(controller ? { signal: controller.signal } : { timeout: timeoutMs }),
    windowsHide: true, maxBuffer: (listing ? 64 : 4) * 1024 * 1024,
    env: { ...process.env, ...TRUE_HISTORY_ENV, ...env },
  }, (error, stdout, stderr) => {
    stop?.();
    const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
    const code = failure ? (typeof failure.code === "number" ? Number(failure.code) : 1) : 0;
    const said = String(stderr) || (failure?.code === "ENOENT" ? `${command} was not found on this computer.`
      : failure?.killed || controller?.signal.aborted ? `${command} did not answer in time.` : "");
    // Only a command stopped for its time has no code of its own; one that wrote too much has one.
    const timedOut = Boolean(controller?.signal.aborted || (failure?.killed && !failure.code));
    resolve({
      code, stdout: String(stdout), stderr: said,
      ...(timedOut ? { timedOut: true as const } : {}), ...(failure?.code === "ENOENT" ? { notFound: true as const } : {}),
    });
  });
});

/** Any command with nothing added, for one that is not git. */
export const commandRunner = (command: string): GitRunner => (args, cwd, timeoutMs) => execute(command)(args, cwd, timeoutMs, {});

const execGit = execute("git");
const execGh = execute("gh");
const guarded = gitSettingsEnv({ ...STAY_OUT, ...NO_RECURSION });

/** Folders whose repository holds all of its own objects. One that does stays so. */
const complete = new Set<string>();

/** The commit a command merges into, when it is one that works out a merge; "" for any other. */
function mergesInto(args: readonly string[]): string {
  const at = subcommandAt(args);
  const named = args.slice(at + 1).filter((arg) => !arg.startsWith("-"));
  switch (args[at]) {
    case "merge-tree": return named.at(-2) ?? "HEAD";
    // It does the merge again, to compare the result with what was committed.
    case "show": return args.includes("--remerge-diff") ? `${named.at(-1) ?? "HEAD"}^1` : "";
    case "merge": case "revert": case "cherry-pick": case "rebase": return "HEAD";
    default: return "";
  }
}

/**
 * Whether a command may fetch objects that are missing. Git merges two versions of a nested repository by opening
 * it, and a commit missing there is fetched the way that repository's settings say, which can be a program. Only
 * a project cloned without all of its objects needs such a fetch for itself. It gets one, but for a merge only
 * while the commit it merges into has no nested repository.
 */
async function mayFetchMissing(args: readonly string[], cwd: string): Promise<boolean> {
  if (complete.has(cwd)) return false;
  const partial = await execGit(["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], cwd, 15_000, guarded);
  // Exit 1 with nothing said is "not set"; a git that could not run says why.
  if (partial.code === 1 && !partial.stderr) complete.add(cwd);
  if (partial.code !== 0) return false;
  const into = mergesInto(args);
  if (!into) return true;
  const tree = await execGit(["ls-tree", "-r", "-z", into], cwd, 60_000, guarded);
  return tree.code === 0 && !/(^|\0)160000 /.test(tree.stdout);
}

/** Runs git for the Bridge: see the top of this file. A `pull` keeps the person's submodule settings, because
 *  it is only ever run in the person's own project folder, to bring it up to date the way they do. */
export const runGit: GitRunner = async (args, cwd, timeoutMs) => {
  const env = args[subcommandAt(args)] === "pull" ? gitSettingsEnv(STAY_OUT) : guarded;
  return execGit(stayOutArgs(args), cwd, timeoutMs, await mayFetchMissing(args, cwd) ? env : { ...env, GIT_NO_LAZY_FETCH: "1" });
};

/** GitHub's own command line, which holds the person's sign-in. It runs git itself, under the same settings. */
export const runGh: GitRunner = (args, cwd, timeoutMs) => execGh(args, cwd, timeoutMs, guarded);

/** Git with settings of the caller's own added, for a repository whose own are not to be read. */
export const runGitWith = (env: Record<string, string>): GitRunner => (args, cwd, timeoutMs) =>
  execGit(stayOutArgs(args), cwd, timeoutMs, { ...guarded, ...env });
