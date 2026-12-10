import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { WorkerSetupDeps } from "./registry-setup.js";
import {
  getEntryList, inheritGlobalFleetPrefs, isValidProjectKey, normalizeFolder,
  type ProjectEntry, type RegistryWriter,
} from "./registry-writer.js";

const MERIDIAN_FOLDER = process.env.MERIDIAN_REPO_FOLDER?.trim() || "";
const HOME_BASE_FOLDER = process.env.MERIDIAN_HOME_BASE_FOLDER?.trim() || "";
export const PROJECTS_ROOT = String.raw`C:\Projects`;
const TOUCH_INTERVAL_MS = 5_000;
const DELETE_GRACE_MS = 5 * 60_000;
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;
const ROOT_SEEDS = [
  ["AGENTS.md", "AGENTS-TEMPLATE.md"],
  ["current-work.md", "CURRENT-WORK-TEMPLATE.md"],
  ["TECHNICAL-GUIDE.md", "TECHNICAL-GUIDE-TEMPLATE.md"],
  ["USER-GUIDE.md", "USER-GUIDE-TEMPLATE.md"],
  [".gitignore", "GITIGNORE-TEMPLATE.md"],
] as const;

/** Seeded into the folder and never committed: what is owed is the maintainer's working record, which stays
 *  out of the repository (the seeded `.gitignore` lists it). */
const WORK_LIST = "current-work.md";

type Git = WorkerSetupDeps["git"];

export interface ScaffoldProjectOptions {
  readonly createGithubRepo?: boolean;
  readonly githubVisibility?: "private" | "public";
  readonly gh?: Git;
}

export type ScaffoldProjectResult = ProjectEntry & {
  readonly githubWarning?: string;
};

const runGhCommand: Git = (args, cwd) => new Promise((resolveCommand) => {
  execFile("gh", args, { cwd, timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
    const exitCode = failure ? (typeof failure.code === "number" ? Number(failure.code) : 1) : 0;
    const errText = String(stderr) || (failure?.code === "ENOENT" ? "gh was not found on this computer."
      : failure?.killed ? "gh did not answer in time." : "");
    resolveCommand({ stdout: String(stdout), stderr: errText, exitCode });
  });
});

function findProject(list: ProjectEntry[], folder: string): ProjectEntry {
  const key = normalizeFolder(folder);
  const entry = list.find((row) => normalizeFolder(row.folder) === key);
  if (!entry) throw new Error("project not found: " + folder);
  return entry;
}

export function setProjectPinned(writer: RegistryWriter, folder: string, pinned: boolean) {
  return writer.rmw((list) => {
    findProject(list, folder).pinned = pinned;
    return { list, result: undefined };
  }, { operation: "pin" });
}

export function setProjectOrder(writer: RegistryWriter, folders: string[]) {
  return writer.rmw((list) => {
    const byFolder = new Map(list.map((entry) => [normalizeFolder(entry.folder), entry]));
    folders.forEach((folder, order) => {
      const entry = byFolder.get(normalizeFolder(folder));
      if (entry) entry.order = order;
    });
    return { list, result: undefined };
  }, { operation: "reorder" });
}

export function touchProject(writer: RegistryWriter, folder: string, now: () => number) {
  return writer.rmw((list) => {
    const entry = findProject(list, folder);
    const at = now();
    const elapsed = at - Date.parse(entry.last_active_at);
    if (elapsed >= 0 && elapsed < TOUCH_INTERVAL_MS) return { list, result: undefined, skipWrite: true };
    entry.last_active_at = new Date(at).toISOString();
    return { list, result: undefined };
  }, { operation: "touch" });
}

async function gitOutput(git: Git, folder: string, args: string[]): Promise<string> {
  const result = await git(args, folder);
  if (result.exitCode !== 0) throw new Error("git " + args[0] + " failed in " + folder + ": " + result.stderr.trim());
  return result.stdout;
}

async function metadata(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function pathKey(path: string): string {
  return normalizeFolder(path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, ""));
}

function containsFolder(parent: string, child: string): boolean {
  const root = pathKey(parent);
  const candidate = pathKey(child);
  return root === candidate || candidate.startsWith(root + "\\");
}

async function comparisonPath(folder: string): Promise<string> {
  return await metadata(folder) ? realpath(folder) : resolve(folder);
}

async function verifiedDirectory(path: string) {
  if (!isAbsolute(path) || resolve(path) === parse(resolve(path)).root) {
    throw new Error("unsafe project directory: " + path);
  }
  const stat = await metadata(path);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("directory is missing or a symbolic link: " + path);
  }
  const canonical = await realpath(path);
  if (canonical === parse(canonical).root) throw new Error("unsafe project directory: " + path);
  return { path, canonical, device: stat.dev, inode: stat.ino };
}

type VerifiedDirectory = Awaited<ReturnType<typeof verifiedDirectory>>;

function sameDirectory(first: VerifiedDirectory, second: VerifiedDirectory): boolean {
  return pathKey(first.canonical) === pathKey(second.canonical) &&
    first.device === second.device && first.inode === second.inode;
}

async function removeVerifiedDirectory(target: VerifiedDirectory): Promise<void> {
  const retryDelays = [50, 100, 150] as const;
  for (let attempt = 0; ; attempt++) {
    try {
      // Reconfirm ownership after a wait because the path can have been replaced.
      if (!sameDirectory(target, await verifiedDirectory(target.path))) {
        throw new Error("directory identity changed: " + target.path);
      }
      await rm(target.canonical, { recursive: true });
      return;
    } catch (error) {
      const retryDelay = retryDelays[attempt];
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || retryDelay === undefined) throw error;
      await delay(retryDelay);
    }
  }
}

async function planDelete(entry: ProjectEntry, others: ProjectEntry[], git: Git) {
  const root = await verifiedDirectory(entry.folder);
  const commonDir = (folder: string) => gitOutput(git, folder,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((value) => realpath(value.trim()));
  const common = pathKey(await commonDir(root.path));
  const raw = await gitOutput(git, root.path, ["worktree", "list", "--porcelain", "-z"]);
  const listed = raw.split("\0").filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9));
  const main = listed[0];
  if (!main || pathKey(await realpath(main)) !== pathKey(root.canonical)) {
    throw new Error("project folder is a linked Git worktree or its main checkout could not be verified");
  }
  const protectedFolders = await Promise.all(others.flatMap((row) =>
    [row.folder, ...getEntryList(row.workers).map((worker) => worker.folder)]).map(comparisonPath));
  const assertNoOverlap = (target: VerifiedDirectory) => {
    const conflict = protectedFolders.find((folder) => containsFolder(target.canonical, folder));
    if (conflict) throw new Error(target.path + " overlaps separately registered folder " + conflict);
  };
  assertNoOverlap(root);

  const worktrees = new Map<string, VerifiedDirectory>();
  for (const path of listed.slice(1)) {
    if (!await metadata(path)) continue; // Stale worktree entry.
    const target = await verifiedDirectory(path);
    if (pathKey(await commonDir(path)) !== common) throw new Error("cannot prove Git ownership: " + path);
    if (containsFolder(target.canonical, root.canonical)) throw new Error("worktree contains primary folder: " + path);
    assertNoOverlap(target);
    worktrees.set(pathKey(target.canonical), target);
  }
  for (const worker of getEntryList(entry.workers)) {
    if (!await metadata(join(worker.folder, ".git"))) continue;
    const target = await verifiedDirectory(worker.folder);
    if (!worktrees.has(pathKey(target.canonical)) && !sameDirectory(root, target)) {
      throw new Error("cannot prove Git ownership of registered worker folder: " + worker.folder);
    }
  }
  return { root, worktrees: [...worktrees.values()].sort((a, b) => b.canonical.length - a.canonical.length) };
}

export function deleteProject(writer: RegistryWriter, folder: string, deleteFiles: boolean, git: Git, now: () => number) {
  return writer.rmw(async (list) => {
    const entry = findProject(list, folder);
    if (entry.permanent) throw new Error("cannot delete a permanent project");
    const meridianPaths = [MERIDIAN_FOLDER, await realpath(MERIDIAN_FOLDER).catch(() => MERIDIAN_FOLDER)].map(pathKey);
    if (meridianPaths.includes(pathKey(entry.folder)) ||
        meridianPaths.includes(pathKey(await realpath(entry.folder).catch(() => entry.folder)))) {
      throw new Error("cannot delete the Meridian project");
    }
    const remaining = list.filter((row) => row !== entry);
    if (!deleteFiles) return { list: remaining, result: undefined };
    const createdAt = /^\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)$/.test(entry.created_at)
      ? Date.parse(entry.created_at) : Number.NaN;
    if (!(createdAt <= PROCESS_STARTED_AT || now() - createdAt >= DELETE_GRACE_MS)) {
      throw new Error("cannot delete files for a newly registered project entry (must exist prior to process start or be older than 5 minutes)");
    }
    let plan: Awaited<ReturnType<typeof planDelete>>;
    try {
      plan = await planDelete(entry, remaining, git);
    } catch (error) {
      throw new Error("cannot delete files for project folder '" + entry.folder + "': " + errorMessage(error) + "; nothing was deleted");
    }
    return {
      list: remaining,
      result: undefined,
      afterCommit: async () => {
        const failures: string[] = [];
        for (const worktree of plan.worktrees) {
          try { await removeVerifiedDirectory(worktree); }
          catch (error) { failures.push(worktree.path + ": " + errorMessage(error)); }
        }
        if (failures.length) {
          throw new Error("registry entry removed; retained primary folder " + plan.root.path + ": " + failures.join("; "));
        }
        try { await removeVerifiedDirectory(plan.root); }
        catch (error) { throw new Error("registry entry removed; primary folder could not be deleted: " + errorMessage(error)); }
      },
    };
  }, { operation: "delete" });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Remove the retired Relay inbox hook while preserving the rest of the settings. */
function stripRelayWatcher(value: unknown): boolean {
  const settings = object(value);
  const hooks = object(settings?.hooks);
  if (!settings || !hooks || !Array.isArray(hooks.SessionStart)) return false;
  let changed = false;
  const groups = hooks.SessionStart.filter((raw: unknown) => {
    const group = object(raw);
    if (!group || !Array.isArray(group.hooks)) return true;
    const remaining = group.hooks.filter((hook: unknown) => {
      const command = object(hook)?.command;
      return typeof command !== "string" || !/watch-inbox\.sh|RELAY WATCHER/.test(command);
    });
    if (remaining.length !== group.hooks.length) {
      changed = true;
      group.hooks = remaining;
    }
    if (remaining.length > 0) return true;
    changed = true;
    return false;
  });
  if (!changed) return false;
  if (groups.length) hooks.SessionStart = groups;
  else delete hooks.SessionStart;
  if (!Object.keys(hooks).length) delete settings.hooks;
  return true;
}

export async function seedCheckout(name: string, folder: string, git: Git): Promise<void> {
  const directory = await verifiedDirectory(folder);
  const fresh = !await metadata(join(folder, ".git"));
  const missing: (typeof ROOT_SEEDS)[number][] = [];
  for (const seed of ROOT_SEEDS) {
    if (!await metadata(join(folder, seed[0]))) missing.push(seed);
  }
  const files: string[] = missing.map(([file]) => file).filter((file) => file !== WORK_LIST);
  const settingsFile = ".claude/settings.json";
  const fullSettingsPath = join(folder, settingsFile);
  let changedSettings: string | undefined;
  if (fresh) {
    await gitOutput(git, folder, ["init", "-b", "main"]);
  } else {
    if (files.length && (await gitOutput(git, folder, ["status", "--porcelain", "--", ...files])).trim()) {
      throw new Error("refusing scaffold commit: missing seed path(s) already have staged or uncommitted git state");
    }
    const settings = await metadata(fullSettingsPath);
    if (settings) {
      if (!settings.isFile() || !containsFolder(directory.canonical, await realpath(fullSettingsPath))) {
        throw new Error("project settings must be a file inside the checkout: " + fullSettingsPath);
      }
      if ((await gitOutput(git, folder, ["status", "--porcelain", "--", settingsFile])).trim()) {
        throw new Error("refusing to migrate " + fullSettingsPath + ": it has uncommitted changes");
      }
      const value: unknown = JSON.parse(await readFile(fullSettingsPath, "utf8"));
      if (stripRelayWatcher(value)) changedSettings = JSON.stringify(value, null, 2) + "\n";
    }
  }
  for (const [file, template] of missing) {
    const text = await readFile(new URL("../../../docs/templates/" + template, import.meta.url), "utf8");
    await writeFile(join(folder, file), text.replaceAll("{{PROJECT_NAME}}", () => name)
      .replaceAll("{{PROJECT_FOLDER}}", () => folder), { encoding: "utf8", flag: "wx" });
  }
  if (changedSettings !== undefined) {
    await writeFile(fullSettingsPath, changedSettings, "utf8");
    files.push(settingsFile);
  }
  if (!fresh && missing.some(([file]) => file === WORK_LIST)) {
    // An existing checkout keeps its own .gitignore, which may not list the file: ignore it locally, so it
    // is neither committed nor left showing as an uncommitted file.
    const exclude = resolve(folder, (await gitOutput(git, folder, ["rev-parse", "--git-path", "info/exclude"])).trim());
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude, "\n/" + WORK_LIST + "\n");
  }
  if (!files.length && !fresh) return;
  await gitOutput(git, folder, ["add", "--", ...files]);
  if (fresh) {
    await gitOutput(git, folder, ["commit", "-m", "chore: project created by Meridian"]);
  } else {
    try {
      await gitOutput(git, folder, ["commit", "-m", "docs(scaffold): seed missing project infrastructure", "--", ...files]);
    } catch (error) {
      console.warn("[bridge] scaffold commit refused; seed files left uncommitted: " + errorMessage(error));
      await gitOutput(git, folder, ["reset", "-q", "--", ...files]);
    }
  }
}

function builtinProjects(at: string): ProjectEntry[] {
  return [
    { key: "home-base", name: "Home Base", folder: HOME_BASE_FOLDER, permanent: true },
    { key: "meridian", name: "Meridian", folder: MERIDIAN_FOLDER, permanent: false },
  ].map((row) => ({ ...row, created_at: at, last_active_at: at, layout: "sibling", workers: [] }));
}

export function defaultBuiltinProjects(at: string): ProjectEntry[] {
  return builtinProjects(at);
}

export function checkScaffoldIdentity(list: ProjectEntry[], name: string, folder: string) {
  return scaffoldIdentity(list, name, folder);
}

export function buildRegisteredProjectEntry(
  list: ProjectEntry[],
  name: string,
  folder: string,
  timestamp: string,
): { entry: ProjectEntry; existing: ProjectEntry | undefined } {
  const { key, existing } = scaffoldIdentity(list, name, folder);
  const [fleetOrder, fleetDisabled] = inheritGlobalFleetPrefs(list);
  const entry: ProjectEntry = {
    created_at: timestamp, permanent: false, pinned: false, workers: [], conductor_harness: "claude",
    ...(!existing ? { order: list.reduce((maximum, row) => Math.max(maximum, row.order ?? 0), 0) + 1,
      fleet_order: fleetOrder, fleet_disabled: fleetDisabled } : {}),
    ...existing,
    name, folder, key, last_active_at: timestamp, layout: "nested", dev_queue_tag: existing?.dev_queue_tag ?? key,
  };
  return { entry, existing };
}

function scaffoldIdentity(list: ProjectEntry[], name: string, folder: string) {
  const folderKey = normalizeFolder(folder);
  const existing = list.find((row) => normalizeFolder(row.folder) === folderKey);
  const slug = name.match(/[a-zA-Z0-9]+/g)?.join("-").toLowerCase() ?? "";
  const key = existing?.key ?? (/^\d/.test(slug) ? "project-" + slug : slug);
  if (!isValidProjectKey(key)) throw new Error("project name must derive to a valid project key: " + name);
  const conflict = list.find((row) => row !== existing && row.key === key);
  if (conflict) throw new Error("project key '" + key + "' already belongs to '" + conflict.name + "' (" + conflict.folder + ")");
  return { key, existing };
}

export async function scaffoldProject(
  writer: RegistryWriter, name: string, folder: string, createFolder: boolean, git: Git,
  now: () => number, devRoot = PROJECTS_ROOT, options: ScaffoldProjectOptions = {},
): Promise<ScaffoldProjectResult> {
  if (!isAbsolute(folder)) throw new Error("project folder must be absolute: " + folder);
  const initialize = () => builtinProjects(new Date(now()).toISOString());
  let created: VerifiedDirectory | undefined;
  let entry: ProjectEntry;
  try {
    // Check identity before touching Git, then recheck under the final writer lock.
    await writer.rmw((list) => {
      scaffoldIdentity(list, name, folder);
      return { list, result: undefined, skipWrite: true };
    }, { operation: "scaffold", initialize });
    if (createFolder) {
      if (pathKey(dirname(folder)) !== pathKey(devRoot) || basename(folder) !== name ||
          pathKey(await realpath(devRoot)) !== pathKey(devRoot)) {
        throw new Error("new project destination must be a direct child of " + devRoot + " with a folder name matching the project name");
      }
      if (await metadata(folder)) throw new Error("new project destination already exists; use Open Existing instead: " + folder);
      await mkdir(folder);
      created = await verifiedDirectory(folder);
    }
    await seedCheckout(name, folder, git);
    entry = await writer.rmw((list) => {
      const { key, existing } = scaffoldIdentity(list, name, folder);
      const timestamp = new Date(now()).toISOString();
      const [fleetOrder, fleetDisabled] = inheritGlobalFleetPrefs(list);
      const result: ProjectEntry = {
        created_at: timestamp, permanent: false, pinned: false, workers: [], conductor_harness: "claude",
        ...(!existing ? { order: list.reduce((maximum, row) => Math.max(maximum, row.order ?? 0), 0) + 1,
          fleet_order: fleetOrder, fleet_disabled: fleetDisabled } : {}),
        ...existing,
        name, folder, key, last_active_at: timestamp, layout: "nested", dev_queue_tag: existing?.dev_queue_tag ?? key,
      };
      if (existing) list[list.indexOf(existing)] = result;
      else list.push(result);
      return { list, result, afterCommit: async () => { created = undefined; } };
    }, { operation: "scaffold", initialize });
  } catch (error) {
    if (created) {
      const target = created;
      try {
        await writer.rmw(async (list) => {
          // Another request may have registered the checkout after it was created.
          if (!list.some((row) => normalizeFolder(row.folder) === normalizeFolder(folder))) {
            await removeVerifiedDirectory(target);
          }
          return { list, result: undefined, skipWrite: true };
        }, { initialize });
      }
      catch (cleanup) { throw new Error(errorMessage(error) + "; scaffold cleanup failed: " + errorMessage(cleanup)); }
    }
    throw error;
  }

  if (createFolder && options.createGithubRepo === true) {
    const gh = options.gh ?? runGhCommand;
    const visibilityFlag = options.githubVisibility === "public" ? "--public" : "--private";
    try {
      const ghResult = await gh(
        ["repo", "create", name, visibilityFlag, "--source", folder, "--remote", "origin", "--push"],
        folder,
      );
      if (ghResult.exitCode !== 0) {
        const detail = ghResult.stderr.trim() || ghResult.stdout.trim() || `exit code ${ghResult.exitCode}`;
        return { ...entry, githubWarning: `Project created locally, but GitHub repo creation failed: ${detail}` };
      }
    } catch (ghError) {
      return { ...entry, githubWarning: `Project created locally, but GitHub repo creation failed: ${errorMessage(ghError)}` };
    }
  }
  return entry;
}
