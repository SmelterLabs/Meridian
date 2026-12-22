import { access, copyFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";

const exists = (path: string) => access(path).then(() => true, () => false);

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

/**
 * The seed content an opencode task gets, or null when none exists. Fallback
 * order (2026-09-24): the project's own shared/opencode.seed.json, then
 * Meridian's own — the seed is Meridian-wide provider config, not project
 * content. A missing seed means "skip", never "fail the task".
 */
export async function readOpencodeSeed(
  projectFolder: string,
  meridianSeed: string = meridianOpencodeSeedPath(),
): Promise<string | null> {
  for (const candidate of [
    pathResolve(projectFolder, OPENCODE_SEED_PATH),
    meridianSeed,
  ]) {
    try {
      return await readFile(candidate, "utf8");
    } catch {
      // missing or unreadable — try the next candidate
    }
  }
  return null;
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
}

export interface PrepareTaskOptions {
  projectFolder: string;
  taskFolder: string;
  harness?: string;
  /** Override where Meridian's own seed is read from (tests). */
  meridianSeedPath?: string;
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
  };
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
    try {
      await mkdir(dirname(taskPath), { recursive: true });
      await copyFile(mainPath, taskPath);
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
    try {
      await mkdir(dirname(taskPath), { recursive: true });
      await symlink(mainPath, taskPath, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      return fail(`link failed for "${dir}": ${errorMessage(err)}`);
    }
    report.linked.push(dir);
  }

  /*
    opencode fallback seed: the main checkout's opencode.json is listed in
    .seatinclude and copied above; when the project has no local
    opencode.json at all, an opencode task still gets a seed — the project's
    own shared/opencode.seed.json, else Meridian's own, else none (OpenCode
    then uses its user-level config). A missing seed skips, never fails.
  */
  if (options.harness === "opencode") {
    const taskConfig = pathResolve(options.taskFolder, OPENCODE_CONFIG_FILE);
    const mainConfig = pathResolve(options.projectFolder, OPENCODE_CONFIG_FILE);
    if (!(await exists(taskConfig)) && !(await exists(mainConfig))) {
      const seedContent = await readOpencodeSeed(
        options.projectFolder,
        options.meridianSeedPath,
      );
      if (seedContent !== null) {
        try {
          await writeFile(taskConfig, seedContent, "utf8");
        } catch (err) {
          return fail(`could not write ${OPENCODE_CONFIG_FILE}: ${errorMessage(err)}`);
        }
        report.copied.push(OPENCODE_CONFIG_FILE);
      }
    }
  }

  return report;
}
