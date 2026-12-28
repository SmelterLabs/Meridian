import { closeSync, lstatSync, openSync, readSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { GitRunner } from "./git-runner.js";

const MAX_AGE = 60_000;
const MAX_COPIES = 128;
type Answer = Awaited<ReturnType<GitRunner>>;
interface Copy {
  common: string;
  since: number;
  answers: Map<string, Answer>;
  drop(): void;
}
interface Project {
  watcher: FSWatcher;
  copies: Set<Copy>;
}

// Only ordinary, short, single-line files. Bound the read itself even if the file grows after lstat.
function line(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4096) return "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(4097);
    const size = readSync(fd, buf);
    return size === stat.size ? buf.toString("utf8", 0, size).replace(/\r?\n$/, "") : "";
  } finally {
    closeSync(fd);
  }
}

// Never follow a path supplied by the copy. Check Git's ordinary worktree layout against the
// project's known location, including the reverse pointer. Other layouts just use fresh git.
function linked(folder: string, common: string): boolean {
  const dot = join(folder, ".git");
  const pointer = line(dot).replaceAll("/", "\\");
  const name = basename(pointer);
  if (!/^[\w-][\w.-]*$/.test(name) || name.endsWith(".") || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return false;
  const parent = join(common, "worktrees");
  const admin = join(parent, name);
  if (!lstatSync(parent).isDirectory() || !lstatSync(admin).isDirectory()) return false;
  // Git may have written the on-disk capitalization instead of the spelling in the project registry.
  if (pointer !== "gitdir: " + admin && pointer !== "gitdir: " + realpathSync.native(admin)) return false;
  const back = line(join(admin, "gitdir")).replaceAll("/", "\\");
  return line(join(admin, "commondir")) === "../.." && (back === dot || back === realpathSync.native(dot));
}

/** Per Bridge. Only the task list, Details and review GET reads opt in. No in-flight sharing:
 * an event during a command detaches its entire entry, including any outstanding answers. */
export class PollGit {
  private readonly copies = new Map<string, Copy>();
  private readonly projects = new Map<string, Project>();
  private disposed = false;

  constructor(private readonly observe = (path: string) => watch(path, { recursive: true, persistent: false })) {}

  runner(root: string, git: GitRunner, onHit?: () => void): GitRunner {
    if (process.platform !== "win32") return git;
    return async (args, cwd, timeout) => {
      const command = args[0] === "--no-optional-locks" ? args[1] : args[0];
      if (this.disposed || (command !== "status" && command !== "rev-parse")) return git(args, cwd, timeout);
      const folder = resolve(cwd);
      const common = resolve(root, ".git");
      let copy = this.copies.get(folder);
      if (copy && (copy.common !== common || Date.now() - copy.since >= MAX_AGE)) {
        copy.drop();
        copy = undefined;
      }
      copy ??= this.arm(folder, common);
      if (!copy) return git(args, cwd, timeout);
      const key = JSON.stringify([args, timeout]);
      const known = copy.answers.get(key);
      if (known) {
        onHit?.();
        return { ...known };
      }
      // Optional index refreshes would invalidate this read and all its neighbours.
      const answer = await git(args[0] === "status" ? ["--no-optional-locks", ...args] : args, cwd, timeout);
      if (this.copies.get(folder) === copy && answer.code === 0 && !answer.stderr &&
          copy.answers.size < 4 && answer.stdout.length <= 64 * 1024) copy.answers.set(key, { ...answer });
      return answer;
    };
  }

  private arm(folder: string, common: string): Copy | undefined {
    if (this.copies.size >= MAX_COPIES) return;
    let local: FSWatcher | undefined;
    let project = this.projects.get(common);
    let timer: NodeJS.Timeout | undefined;
    const copy: Copy = {
      common, since: Date.now(), answers: new Map(),
      drop: () => {
        clearTimeout(timer);
        local?.close();
        if (this.copies.get(folder) === copy) this.copies.delete(folder);
        if (project?.copies.delete(copy) && !project.copies.size) {
          project.watcher.close();
          this.projects.delete(common);
        }
      },
    };
    try {
      if (!lstatSync(folder).isDirectory() || !lstatSync(common).isDirectory()) return;
      local = this.observe(folder);
      local.on("change", copy.drop).on("error", copy.drop);
      if (!project) {
        const watcher = this.observe(common);
        const copies = new Set<Copy>();
        // Invalidate on every event, including overflow (no filename). Never depend on event names.
        const dropAll = () => { for (const entry of copies) entry.drop(); };
        watcher.on("change", dropAll).on("error", dropAll);
        project = { watcher, copies };
        this.projects.set(common, project);
      }
      project.copies.add(copy);
      if (linked(folder, common)) {
        this.copies.set(folder, copy);
        timer = setTimeout(copy.drop, MAX_AGE).unref();
        return copy;
      }
    } catch { /* A missing, unreadable or unwatched copy always takes the ordinary path. */ }
    copy.drop();
    return;
  }

  dispose(): void {
    this.disposed = true;
    for (const copy of this.copies.values()) copy.drop();
  }
}
