import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, readFile, realpath, rm, symlink, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runGit, type GitRunner } from "./git-runner.js";

const exists = (path: string) => access(path).then(() => true, () => false);
/** Whether anything has this name, a link that leads nowhere included. */
const taken = (path: string) => lstat(path).then(() => true, () => false);

export const INCLUDE_FILE = ".seatinclude";
export const MERIDIAN_FILE = "meridian.yaml";
export const OPENCODE_SEED_PATH = "shared/opencode.seed.json";
export const OPENCODE_CONFIG_FILE = "opencode.json";

/**
 * Resolve shared/ from apps/bridge/{src,dist}/sessions, independent of cwd.
 */
export function meridianOpencodeSeedPath(
  moduleDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
  return pathResolve(moduleDir, "..", "..", "..", "..", OPENCODE_SEED_PATH);
}

export interface TaskConfig {
  sharedDirectories: string[];
  setup: string[];
  hasTaskBlock: boolean;
}

export interface TaskSeedReport {
  copied: string[];
  skippedExisting: string[];
  linked: string[];
  errors: string[];
  /** Listed files and folders the task did not get, each with the reason. */
  withheld: WithheldPath[];
}

export interface WithheldPath {
  path: string;
  /** `outside`: a link carries it out of the project or out of the task's copy. `not-ignored`: Git does not
   *  ignore it in the task's copy, so the task's first commit would publish it. */
  reason: "outside" | "not-ignored";
}

/** The sentence a task's transcript gets about them, or "" when it got everything. */
export function withheldNotice(withheld: readonly WithheldPath[]): string {
  const names = (reason: WithheldPath["reason"]) => {
    const paths = withheld.filter((entry) => entry.reason === reason).map((entry) => entry.path);
    return paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  };
  const open = names("not-ignored");
  const outside = names("outside");
  return [
    open && `Not brought into this task, because Git does not ignore it here and it would be committed: ${open}. Add it to .gitignore on the base branch to have it in new tasks.`,
    outside && `Not brought into this task, because a link leads out of the project or the task's copy: ${outside}.`,
  ].filter(Boolean).join(" ");
}

export interface PrepareTaskOptions {
  projectFolder: string;
  taskFolder: string;
  git?: GitRunner;
}

/* ------------------------------------------------------------------ */
/*  .seatinclude parser                                                */
/* ------------------------------------------------------------------ */

/**
 * One path per line, gitignore-style relative paths. Blank lines and
 * `#`-prefixed lines are ignored; CRLF is tolerated. No globs in v1.
 */
export function parseTaskIncludes(content: string): string[] {
  const paths: string[] = [];
  for (const raw of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const normalized = line.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized.length === 0) continue;
    paths.push(normalized);
  }
  return paths;
}

/* ------------------------------------------------------------------ */
/*  meridian.yaml parser (hand parser for exactly the two task keys)      */
/* ------------------------------------------------------------------ */

function stripQuotes(value: string): string {
  const v = value.trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Minimal YAML: a `task:` section with only `sharedDirectories` and
 * `setup`, each an inline `[a, b]` list, a `- item` block list, or a
 * single scalar. Anything else is a clear parse error.
 */
export function parseTaskConfig(content: string): TaskConfig {
  const result: TaskConfig = {
    sharedDirectories: [],
    setup: [],
    hasTaskBlock: false,
  };
  const seen = new Set<string>();
  const TOP_LEVEL_CLEANUP_KEYS = new Set([
    "prune_node_modules", "pruneNodeModules",
    "prune_extra_dirs", "pruneExtraDirs",
    "cleanup_extra_paths", "cleanupExtraPaths",
  ]);
  let inTask = false;
  let inIgnoredTopLevelList = false;
  let pendingListKey: "sharedDirectories" | "setup" | null = null;

  for (const raw of content.replace(/^\uFEFF/, "").split("\n")) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;

    if (indent === 0) {
      pendingListKey = null;
      inIgnoredTopLevelList = false;
      if (trimmed === "task:" || trimmed === "seat:") {
        result.hasTaskBlock = true;
        inTask = true;
        continue;
      }
      const colon = trimmed.indexOf(":");
      const topKey = colon > 0 ? trimmed.slice(0, colon).trim() : "";
      if (TOP_LEVEL_CLEANUP_KEYS.has(topKey)) {
        inTask = false;
        const rest = trimmed.slice(colon + 1).trim();
        inIgnoredTopLevelList = rest === "" || rest.startsWith("#");
        continue;
      }
      throw new Error(`unexpected top-level entry: "${trimmed}"`);
    }

    if (inIgnoredTopLevelList && (trimmed.startsWith("- ") || trimmed === "-")) {
      continue;
    }

    if (!inTask) {
      throw new Error(`entry before the task section: "${trimmed}"`);
    }

    if (trimmed.startsWith("- ") || trimmed === "-") {
      if (pendingListKey === null) {
        throw new Error(`list item without a list key: "${trimmed}"`);
      }
      const value = stripQuotes(trimmed.slice(1));
      if (value.length > 0) result[pendingListKey].push(value);
      continue;
    }

    const colon = trimmed.indexOf(":");
    if (colon < 0) {
      throw new Error(`malformed entry: "${trimmed}"`);
    }
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (key !== "sharedDirectories" && key !== "setup") {
      throw new Error(`unknown task key: "${key}"`);
    }
    if (seen.has(key)) {
      throw new Error(`duplicate key: "${key}"`);
    }
    seen.add(key);
    pendingListKey = null;

    if (value === "") {
      pendingListKey = key;
      continue;
    }
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      if (inner.length > 0) {
        for (const item of inner.split(",")) {
          const v = stripQuotes(item);
          if (v.length > 0) result[key].push(v);
        }
      }
    } else {
      const v = stripQuotes(value);
      if (v.length > 0) result[key].push(v);
    }
  }

  return result;
}

/* ------------------------------------------------------------------ */
/*  Path containment                                                   */
/* ------------------------------------------------------------------ */

/**
 * Resolve a gitignore-style relative path under a root, rejecting
 * absolute paths and `..` escapes so the path stays inside both roots.
 */
export function resolveIncludePath(root: string, rel: string): string {
  const normalized = rel.replace(/\\/g, "/");
  if (normalized.length === 0) {
    throw new Error(`empty path entry in ${INCLUDE_FILE}`);
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`absolute path escapes the root: "${rel}"`);
  }
  const parts = normalized.split("/").filter((p) => p.length > 0 && p !== ".");
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`path escapes the root: "${rel}"`);
    }
  }
  if (parts.length === 0) {
    throw new Error(`path resolves outside the root: "${rel}"`);
  }
  return pathResolve(root, ...parts);
}

/** Where `path` really is with every link on the way followed; for one that is not there yet, where it would be
 *  made. Throws on a link that leads nowhere. */
async function realPlace(path: string): Promise<string> {
  const missing: string[] = [];
  let at = path;
  while (!(await taken(at)) && dirname(at) !== at) {
    missing.unshift(basename(at));
    at = dirname(at);
  }
  return join(await realpath(at), ...missing);
}

/** Whether `path`, links followed, is inside `root` and not in the repository's own `.git` there. */
async function reallyInside(root: string, path: string): Promise<boolean> {
  try {
    const rel = relative(await realpath(root), await realPlace(path));
    return rel !== "" && !isAbsolute(rel) && !rel.split(/[\\/]/).some((part) => part === ".." || part.toLowerCase() === ".git");
  } catch {
    return false;
  }
}

/** Those of `paths` that Git would add to the task's next commit. */
export async function notIgnored(taskFolder: string, paths: readonly string[], git: GitRunner): Promise<string[]> {
  if (!paths.length) return [];
  const listed = await git(
    ["ls-files", "--others", "--exclude-standard", "--directory", "-z", "--", ...paths.map((path) => `:(top,literal)${path}`)],
    taskFolder, 60_000,
  );
  if (listed.code !== 0) return [];
  const entries = listed.stdout.split("\0").filter(Boolean).map((entry) => entry.replace(/\/$/, ""));
  return paths.filter((path) => entries.some((entry) => entry === path || entry.startsWith(`${path}/`) || path.startsWith(`${entry}/`)));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Copy project-local files and link shared directories. Task creation never runs setup commands. */
export async function prepareTask(
  options: PrepareTaskOptions,
): Promise<TaskSeedReport> {
  const report: TaskSeedReport = {
    copied: [],
    skippedExisting: [],
    linked: [],
    errors: [],
    withheld: [],
  };
  const git = options.git ?? runGit;
  const fail = (message: string): never => {
    report.errors.push(message);
    const err = {
      code: "task-prepare-failed",
      message,
      task: report,
    };
    throw err;
  };

  /* .seatinclude */
  const includePaths: string[] = [];
  const taskIncludePath = pathResolve(options.projectFolder, INCLUDE_FILE);
  if (await exists(taskIncludePath)) {
    let content: string;
    try {
      content = await readFile(taskIncludePath, "utf8");
    } catch (err) {
      return fail(`could not read ${INCLUDE_FILE}: ${errorMessage(err)}`);
    }
    try {
      includePaths.push(...parseTaskIncludes(content));
    } catch (err) {
      return fail(`${INCLUDE_FILE}: ${errorMessage(err)}`);
    }
  }

  /* meridian.yaml */
  let sharedDirectories: string[] = [];
  const configPath = pathResolve(options.projectFolder, MERIDIAN_FILE);
  if (await exists(configPath)) {
    let content: string;
    try {
      content = await readFile(configPath, "utf8");
    } catch (err) {
      return fail(`could not read ${MERIDIAN_FILE}: ${errorMessage(err)}`);
    }
    try {
      sharedDirectories = parseTaskConfig(content).sharedDirectories;
    } catch (err) {
      return fail(`${MERIDIAN_FILE}: ${errorMessage(err)}`);
    }
  }

  /* copy */
  for (const rel of includePaths) {
    let mainPath: string;
    let taskPath: string;
    try {
      mainPath = resolveIncludePath(options.projectFolder, rel);
      taskPath = resolveIncludePath(options.taskFolder, rel);
    } catch (err) {
      return fail(`${errorMessage(err)} (${INCLUDE_FILE}: "${rel}")`);
    }
    if (!(await exists(mainPath))) continue; // copy only if present in the main checkout
    if (await exists(taskPath)) {
      report.skippedExisting.push(rel);
      continue; // never overwrite a file the task already has
    }
    if (await taken(taskPath) || !(await reallyInside(options.projectFolder, mainPath)) || !(await reallyInside(options.taskFolder, taskPath))) {
      report.withheld.push({ path: rel, reason: "outside" });
      continue;
    }
    try {
      await mkdir(dirname(taskPath), { recursive: true });
      await copyFile(mainPath, taskPath, constants.COPYFILE_EXCL);
    } catch (err) {
      return fail(`copy failed for "${rel}": ${errorMessage(err)}`);
    }
    report.copied.push(rel);
  }

  /* link shared directories */
  for (const dir of sharedDirectories) {
    let taskPath: string;
    let mainPath: string;
    try {
      taskPath = resolveIncludePath(options.taskFolder, dir);
      mainPath = resolveIncludePath(options.projectFolder, dir);
    } catch (err) {
      return fail(`${errorMessage(err)} (${MERIDIAN_FILE}: sharedDirectories "${dir}")`);
    }
    // Leave both real directories and existing links intact.
    if (await exists(taskPath)) continue;
    if (!(await exists(mainPath))) continue; // nothing to link yet
    if (await taken(taskPath) || !(await reallyInside(options.projectFolder, mainPath)) || !(await reallyInside(options.taskFolder, taskPath))) {
      report.withheld.push({ path: dir, reason: "outside" });
      continue;
    }
    try {
      await mkdir(dirname(taskPath), { recursive: true });
      await symlink(mainPath, taskPath, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      return fail(`link failed for "${dir}": ${errorMessage(err)}`);
    }
    report.linked.push(dir);
  }

  /*
    These are the person's local files. One that Git does not ignore in the task's copy would be committed
    with the first reply and published with the pull request. Asked again after each round, because what is
    taken out can itself be the ignore file that covered another.
  */
  for (;;) {
    const open = await notIgnored(options.taskFolder, [...report.copied, ...report.linked], git);
    if (!open.length) break;
    for (const rel of open) {
      const path = resolveIncludePath(options.taskFolder, rel);
      try {
        // A shared folder is a link: only the link goes.
        if (report.linked.includes(rel)) await unlink(path);
        else await rm(path);
      } catch (err) {
        return fail(`"${rel}" is not ignored by Git and could not be taken out of the task's copy: ${errorMessage(err)}`);
      }
      report.withheld.push({ path: rel, reason: "not-ignored" });
    }
    report.copied = report.copied.filter((rel) => !open.includes(rel));
    report.linked = report.linked.filter((rel) => !open.includes(rel));
  }

  return report;
}
