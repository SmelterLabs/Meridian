import { execFile, spawn, type ChildProcess } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { defaultServedRepo } from "./post-merge-deploy.js";
import { programPath } from "./program-path.js";
import { PREVIEW_COMMAND_FIELD } from "./project-registry.js";
import type { StarterDocument } from "./starter-docs.js";

import {
  isValidProjectKey, normalizeFolder,
  type ProjectEntry, type RegistryWriter,
} from "./registry-writer.js";

const TOUCH_INTERVAL_MS = 5_000;
const DELETE_GRACE_MS = 5 * 60_000;
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;
export type ProjectCommand = (args: string[], cwd: string) =>
  Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface ScaffoldProjectOptions {
  /** The starter documents to write where they are missing. Absent or empty: the folder's files are left alone. */
  readonly starterDocuments?: readonly StarterDocument[];
  readonly createGithubRepo?: boolean;
  readonly githubVisibility?: "private" | "public";
  readonly gh?: ProjectCommand;
}

export type ScaffoldProjectResult = ProjectEntry & {
  readonly githubWarning?: string;
};

const runGhCommand: ProjectCommand = (args, cwd) => new Promise((resolveCommand) => {
  execFile(programPath("gh"), args, { cwd, timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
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

/** Saves the project's preview command; an empty command removes the setting. */
export function setProjectPreviewCommand(writer: RegistryWriter, folder: string, command: string) {
  return writer.rmw((list) => {
    const entry = findProject(list, folder);
    if (command) entry[PREVIEW_COMMAND_FIELD] = command;
    else delete entry[PREVIEW_COMMAND_FIELD];
    return { list, result: undefined };
  }, { operation: "preview command" });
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

async function gitOutput(git: ProjectCommand, folder: string, args: string[]): Promise<string> {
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

/**
 * The folders "Delete repo from disk" is deleting now. The files go after the registry lock is
 * released, so the lock no longer keeps a folder inside one of them from being registered while
 * they do; this does. An entry is added under the lock, after the overlap check.
 */
const foldersBeingDeleted = new Set<VerifiedDirectory>();

const REMOVER_SCRIPT = [
  "const { rm } = require('node:fs').promises;",
  "require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {",
  "  const { id, path } = JSON.parse(line); let failure;",
  "  try { await rm(path, { recursive: true }); } catch (e) { failure = { code: e.code, message: e.message }; }",
  "  process.stdout.write(JSON.stringify({ id, failure }) + '\\n');",
  "});",
].join("\n");

type RemovalFailure = { code?: unknown; message?: unknown };
interface Remover {
  readonly child: ChildProcess;
  readonly pending: Map<number, (failure: RemovalFailure | undefined) => void>;
}

let remover: Remover | undefined;
let removerUsers = 0;
let removals = 0;

/** Starts the child process that deletes the folders it is sent and answers for each. It ends when its input does. */
function startRemover(): Remover {
  const child = spawn(process.execPath, ["-e", REMOVER_SCRIPT], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const started: Remover = { child, pending: new Map() };
  const stopped = (message: string) => {
    if (remover === started) remover = undefined;
    for (const settle of started.pending.values()) settle({ message });
    started.pending.clear();
  };
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let answer: { id?: unknown; failure?: RemovalFailure };
    try { answer = JSON.parse(line) as typeof answer; } catch { return; }
    const settle = started.pending.get(answer.id as number);
    started.pending.delete(answer.id as number);
    settle?.(answer.failure);
  });
  child.stdin!.on("error", () => { /* Reported by the exit that follows. */ });
  child.once("error", (error) => stopped("the process that deletes files could not be started: " + error.message));
  child.once("exit", () => stopped("the process that deletes files stopped before it had finished"));
  return started;
}

/** One child process serves every folder deleted inside `run`, and is ended when the last such run is over. */
async function withRemover<T>(run: () => Promise<T>): Promise<T> {
  removerUsers += 1;
  try {
    return await run();
  } finally {
    removerUsers -= 1;
    if (removerUsers === 0) {
      remover?.child.stdin!.end();
      remover = undefined;
    }
  }
}

/**
 * Deletes a folder and everything in it, in a child process. Node's recursive delete queues every
 * file of the tree at once on the few threads that all of a process's file work shares, so deleting
 * a large repository inside the Bridge made every other file operation (a pin, a chat save) wait
 * until the deletion had finished. The child runs the same delete at the same speed; a failure
 * comes back with its code and message, so the retry and the wording are as before.
 */
function removeTree(path: string): Promise<void> {
  return withRemover(() => new Promise<void>((resolveRemoval, rejectRemoval) => {
    const current = remover ??= startRemover();
    const id = removals++;
    current.pending.set(id, (failure) => {
      if (!failure) return resolveRemoval();
      rejectRemoval(Object.assign(
        new Error(typeof failure.message === "string" ? failure.message : "could not delete " + path),
        typeof failure.code === "string" ? { code: failure.code } : {},
      ));
    });
    current.child.stdin!.write(JSON.stringify({ id, path }) + "\n");
  }));
}

/** The file work a deletion hands off; tests replace it. */
export const projectFiles = { removeTree };

async function removeVerifiedDirectory(target: VerifiedDirectory): Promise<void> {
  const retryDelays = [50, 100, 150] as const;
  for (let attempt = 0; ; attempt++) {
    try {
      // Reconfirm ownership after a wait because the path can have been replaced.
      if (!sameDirectory(target, await verifiedDirectory(target.path))) {
        throw new Error("directory identity changed: " + target.path);
      }
      await projectFiles.removeTree(target.canonical);
      return;
    } catch (error) {
      const retryDelay = retryDelays[attempt];
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || retryDelay === undefined) throw error;
      await delay(retryDelay);
    }
  }
}

async function planDelete(entry: ProjectEntry, others: ProjectEntry[], git: ProjectCommand) {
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
  const protectedFolders = await Promise.all(others.map((row) => comparisonPath(row.folder)));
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
  return { root, worktrees: [...worktrees.values()].sort((a, b) => b.canonical.length - a.canonical.length) };
}

/**
 * `servedRepo` is the checkout the running Bridge was started from. It can be unregistered like any
 * project, but its files are never deleted: that would delete the running app.
 */
export async function deleteProject(
  writer: RegistryWriter, folder: string, deleteFiles: boolean, git: ProjectCommand, now: () => number,
  servedRepo: string | null = defaultServedRepo(),
): Promise<void> {
  const targets: VerifiedDirectory[] = [];
  try {
    await removeProject(writer, folder, deleteFiles, git, now, servedRepo, targets);
  } finally {
    for (const target of targets) foldersBeingDeleted.delete(target);
  }
}

function removeProject(
  writer: RegistryWriter, folder: string, deleteFiles: boolean, git: ProjectCommand, now: () => number,
  servedRepo: string | null, targets: VerifiedDirectory[],
) {
  return writer.rmw(async (list) => {
    const entry = findProject(list, folder);
    if (entry.permanent) throw new Error("cannot delete a permanent project");
    if (deleteFiles && servedRepo) {
      const servedPaths = [servedRepo, await realpath(servedRepo).catch(() => servedRepo)].map(pathKey);
      if (servedPaths.includes(pathKey(entry.folder)) ||
          servedPaths.includes(pathKey(await realpath(entry.folder).catch(() => entry.folder)))) {
        throw new Error("cannot delete the folder Meridian is running from");
      }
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
    targets.push(...plan.worktrees, plan.root);
    for (const target of targets) foldersBeingDeleted.add(target);
    return {
      list: remaining,
      result: undefined,
      // One child process for the whole deletion: starting one per task copy doubled the time for sixty.
      afterCommit: () => withRemover(async () => {
        const failures: string[] = [];
        for (const worktree of plan.worktrees) {
          try {
            // The clean-up of finished task copies can remove one between the checks and here.
            if (await metadata(worktree.path)) await removeVerifiedDirectory(worktree);
          } catch (error) { failures.push(worktree.path + ": " + errorMessage(error)); }
        }
        if (failures.length) {
          throw new Error("registry entry removed; retained primary folder " + plan.root.path + ": " + failures.join("; "));
        }
        try { await removeVerifiedDirectory(plan.root); }
        catch (error) { throw new Error("registry entry removed; primary folder could not be deleted: " + errorMessage(error)); }
      }),
    };
  }, { operation: "delete" });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Make a folder a project Meridian can work in: a Git repository with at least one commit, and the
 * starter documents the person asked for.
 *
 * `documents` is what to write; an empty list writes nothing. A document is only ever written where
 * the folder has no file of that name: nothing the folder already holds is opened, changed or
 * replaced. In a folder that is already a repository with nothing to write, nothing at all is done.
 * A folder that is not a repository yet is made one, because tasks are Git branches and working
 * copies; its own files are left untracked for the person to commit.
 */
export async function seedCheckout(
  name: string, folder: string, git: ProjectCommand, documents: readonly StarterDocument[] = [],
): Promise<void> {
  await verifiedDirectory(folder);
  const fresh = !await metadata(join(folder, ".git"));
  const missing: StarterDocument[] = [];
  for (const document of documents) {
    if (!await metadata(join(folder, document.file))) missing.push(document);
  }
  const files = missing.map((document) => document.file);
  if (fresh) {
    await gitOutput(git, folder, ["init", "-b", "main"]);
  } else {
    if (!files.length) return;
    if ((await gitOutput(git, folder, ["status", "--porcelain", "--", ...files])).trim()) {
      throw new Error("refusing to add starter documents: a path they would be written to already has staged or uncommitted git state");
    }
  }
  for (const { file, text } of missing) {
    await writeFile(join(folder, file), text.replaceAll("{{PROJECT_NAME}}", () => name)
      .replaceAll("{{PROJECT_FOLDER}}", () => folder), { encoding: "utf8", flag: "wx" });
  }
  if (fresh) {
    // A repository needs a first commit before a task can branch from it. It holds the starter
    // documents when there are any and is empty otherwise; the folder's own files are not added.
    if (files.length) await gitOutput(git, folder, ["add", "--", ...files]);
    await gitOutput(git, folder, ["commit", "--allow-empty", "-m", "chore: project created by Meridian", ...(files.length ? ["--", ...files] : [])]);
    return;
  }
  await gitOutput(git, folder, ["add", "--", ...files]);
  try {
    await gitOutput(git, folder, ["commit", "-m", "docs: add starter documents", "--", ...files]);
  } catch (error) {
    console.warn("[bridge] starter documents were written but the commit was refused; they are left uncommitted: " + errorMessage(error));
    await gitOutput(git, folder, ["reset", "-q", "--", ...files]);
  }
}

/** A project list that does not exist yet starts empty: Meridian adds no projects of its own. */
export const emptyProjectList = (): ProjectEntry[] => [];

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
  const entry: ProjectEntry = {
    created_at: timestamp, permanent: false, pinned: false,
    ...(!existing ? { order: list.reduce((maximum, row) => Math.max(maximum, row.order ?? 0), 0) + 1 } : {}),
    ...existing,
    name, folder, key, last_active_at: timestamp, layout: "nested", dev_queue_tag: existing?.dev_queue_tag ?? key,
  };
  return { entry, existing };
}

function scaffoldIdentity(list: ProjectEntry[], name: string, folder: string) {
  const folderKey = normalizeFolder(folder);
  const existing = list.find((row) => normalizeFolder(row.folder) === folderKey);
  const slug = name.match(/[a-zA-Z0-9]+/g)?.join("-").toLowerCase() ?? "";
  for (const target of foldersBeingDeleted) {
    if (containsFolder(target.canonical, folder) || containsFolder(target.path, folder)) {
      throw new Error("cannot add " + folder + " while " + target.path + " is being deleted from disk");
    }
  }
  const key = existing?.key ?? (/^\d/.test(slug) ? "project-" + slug : slug);
  if (!isValidProjectKey(key)) throw new Error("project name must derive to a valid project key: " + name);
  const conflict = list.find((row) => row !== existing && row.key === key);
  if (conflict) throw new Error("project key '" + key + "' already belongs to '" + conflict.name + "' (" + conflict.folder + ")");
  return { key, existing };
}

export async function scaffoldProject(
  writer: RegistryWriter, name: string, folder: string, createFolder: boolean, git: ProjectCommand,
  now: () => number, devRoot: string | undefined, options: ScaffoldProjectOptions = {},
): Promise<ScaffoldProjectResult> {
  if (!isAbsolute(folder)) throw new Error("project folder must be absolute: " + folder);
  const initialize = emptyProjectList;
  let created: VerifiedDirectory | undefined;
  let entry: ProjectEntry;
  try {
    // Check identity before touching Git, then recheck under the final writer lock.
    await writer.rmw((list) => {
      scaffoldIdentity(list, name, folder);
      return { list, result: undefined, skipWrite: true };
    }, { operation: "scaffold", initialize });
    if (createFolder) {
      if (!devRoot) throw new Error("no projects folder is set; choose one in Settings → Projects");
      if (pathKey(dirname(folder)) !== pathKey(devRoot) || basename(folder) !== name) {
        throw new Error("new project destination must be a direct child of " + devRoot + " with a folder name matching the project name");
      }
      // The projects folder is a setting, so it may not exist yet: the first project creates it.
      await mkdir(devRoot, { recursive: true });
      if (pathKey(dirname(folder)) !== pathKey(devRoot) || basename(folder) !== name ||
          pathKey(await realpath(devRoot)) !== pathKey(devRoot)) {
        throw new Error("new project destination must be a direct child of " + devRoot + " with a folder name matching the project name");
      }
      if (await metadata(folder)) throw new Error("new project destination already exists; use Open Existing instead: " + folder);
      await mkdir(folder);
      created = await verifiedDirectory(folder);
    }
    await seedCheckout(name, folder, git, options.starterDocuments ?? []);
    entry = await writer.rmw((list) => {
      const { entry: result, existing } = buildRegisteredProjectEntry(list, name, folder, new Date(now()).toISOString());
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
