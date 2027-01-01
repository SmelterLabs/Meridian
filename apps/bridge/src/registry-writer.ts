import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";
import { withRegistryLock } from "./registry-lock.js";

export interface ProjectEntry {
  key?: string;
  dev_queue_tag?: string;
  name: string;
  folder: string;
  created_at: string;
  last_active_at: string;
  permanent?: boolean;
  pinned?: boolean;
  order?: number;
  layout?: string;
  [key: string]: unknown;
}

export function isValidProjectKey(key: string): boolean {
  if (key.length === 0 || key.length > 64) return false;
  if (!/^[a-z]/.test(key)) return false;
  return /^[a-z0-9-]+$/.test(key);
}

export function normalizeFolder(folder: string): string {
  return folder
    .replace(/\//g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
}

/**
 * The text two spellings of one folder share on this platform: on Windows letter case and the kind of
 * slash are ignored, elsewhere both count. It never touches the disk, so it is safe for a path a
 * request names: looking up a network path would contact that host.
 */
export function folderKey(folder: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? normalizeFolder(folder) : folder.replace(/\/+$/, "");
}

export function validateProjectEntries(list: ProjectEntry[]): void {
  const seenKeys = new Set<string>();

  for (const entry of list) {
    if (entry.key !== undefined) {
      if (!isValidProjectKey(entry.key)) {
        throw new Error(`invalid project key for ${entry.name}: ${entry.key}`);
      }
      if (seenKeys.has(entry.key)) {
        throw new Error(`duplicate project key: ${entry.key}`);
      }
      seenKeys.add(entry.key);
    }
  }
}

// Only these retired top-level properties are discarded. Preserve extension data.
const RETIRED_FIELDS = [
  "workers", "seat_eligibility", "fleet_order", "fleet_disabled", "next_worker_number",
  "conductor_harness", "profile_order", "profile_standby",
];

export function stripRetiredFields(row: Record<string, unknown>): boolean {
  let changed = false;
  for (const key of RETIRED_FIELDS) {
    if (Object.hasOwn(row, key)) {
      delete row[key];
      changed = true;
    }
  }
  return changed;
}

/**
 * Earlier versions seeded one built-in row (key `home-base`, permanent) and the terminal and
 * settings lists left it out by that key. Lists now leave a row out only when it says `hidden`,
 * so the row from such a list is given the flag once and keeps behaving as it did. A row that
 * already has a `hidden` value, or was not seeded (not permanent), is left alone: a project a
 * person registers under the same name is an ordinary project.
 */
function hideSeededDeskRow(row: Record<string, unknown>): boolean {
  if (row.key !== "home-base" || row.permanent !== true || Object.hasOwn(row, "hidden")) return false;
  row.hidden = true;
  return true;
}

/** Bring one stored row up to date in place. True when it changed and the file should be rewritten. */
export function migrateRegistryRow(row: Record<string, unknown>): boolean {
  const stripped = stripRetiredFields(row);
  const hidden = hideSeededDeskRow(row);
  return stripped || hidden;
}

export interface RegistryWriterIo {
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  rename: typeof rename;
  /** The wait between rename attempts. Tests replace it to skip the backoff. */
  sleep?: (ms: number) => Promise<unknown>;
}

const DEFAULT_IO: RegistryWriterIo = { readFile, writeFile, rename };

/** Shown when the registry stayed held by another program for the whole retry budget. */
export const REGISTRY_FILE_DESCRIPTION = "The project registry file";

// Windows refuses to rename over a file while any handle is open on it, and
// that includes this process's own reads: a project list load that overlapped
// a pin's rename made the pin fail. Every read of the registry and every
// rename over it in this process therefore takes this per-file turn.
const fileTurns = new Map<string, Promise<unknown>>();

function withRegistryFileTurn<T>(path: string, run: () => Promise<T>): Promise<T> {
  const key = resolve(path).toLowerCase();
  const next = (fileTurns.get(key) ?? Promise.resolve()).then(run, run);
  const tail = next.catch(() => {});
  fileTurns.set(key, tail);
  void tail.then(() => {
    if (fileTurns.get(key) === tail) fileTurns.delete(key);
  });
  return next;
}

/** Read the registry's text without overlapping a replace of it made by this process. */
export function readRegistryFile(path: string, read: typeof readFile = readFile): Promise<string> {
  return withRegistryFileTurn(path, () => read(path, "utf8"));
}

interface RegistryMutation<T> {
  list: ProjectEntry[];
  result: T;
  skipWrite?: boolean;
  /**
   * Work that follows the saved change, such as deleting a removed project's files. It runs with
   * the registry lock released and outside the writer queue, because it can take a minute and a
   * process stopped while it holds the lock leaves the lock behind. `rmw` still waits for it and
   * reports its failure.
   */
  afterCommit?: () => Promise<void>;
}

interface RegistryMutationOptions {
  readonly operation?: string;
  readonly initialize?: () => ProjectEntry[];
}

/** Caller holds the registry lock and supplies the original bytes for backup. */
export async function replaceRegistry(path: string, raw: string | undefined, content: string, io = DEFAULT_IO) {
  // Backup the bytes we read before any replace. A failed backup leaves
  // the live file untouched.
  if (raw !== undefined) await io.writeFile(`${path}.bak`, raw, "utf8");
  // Each rename attempt takes the file turn on its own, so a registry held by
  // another program delays this process's reads by one attempt, not the whole backoff.
  await replaceFileAtomic(path, content, {
    description: REGISTRY_FILE_DESCRIPTION,
    io: {
      writeFile: io.writeFile,
      rename: (from, to) => withRegistryFileTurn(path, () => io.rename(from, to)),
    },
    ...(io.sleep ? { sleep: io.sleep } : {}),
  });
}

function serializeProjectList(list: ProjectEntry[]): string {
  const output = list.map((entry) => {
    const row = { ...entry };
    migrateRegistryRow(row);
    if (!row.permanent) delete row.permanent;
    if (!row.pinned) delete row.pinned;
    return row;
  });
  return JSON.stringify(output, null, 2);
}

export class RegistryWriter {
  readonly registryPath: string;
  private writer: Promise<unknown> = Promise.resolve();
  private readonly io: RegistryWriterIo;

  constructor(registryPath: string, io?: Partial<RegistryWriterIo>) {
    this.registryPath = registryPath;
    this.io = { ...DEFAULT_IO, ...io };
  }

  async rmw<T>(
    mutate: (list: ProjectEntry[]) => RegistryMutation<T> | Promise<RegistryMutation<T>>,
    options: RegistryMutationOptions = {},
  ): Promise<T> {
    const run = async (): Promise<{ result: T; afterCommit?: (() => Promise<void>) | undefined }> => {
      let raw: string | undefined;
      try {
        raw = await readRegistryFile(this.registryPath, this.io.readFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !options.initialize) throw error;
      }
      let parsed: unknown = raw === undefined ? options.initialize!() : undefined;
      if (raw !== undefined) {
        try { parsed = JSON.parse(raw); }
        catch { throw new Error(`Project registry at ${this.registryPath} is not valid JSON.`); }
      }
      if (!Array.isArray(parsed)) {
        throw new Error("registry is not a project list");
      }
      const list: ProjectEntry[] = parsed as ProjectEntry[];
      for (const entry of list) migrateRegistryRow(entry);
      if (options.operation) validateProjectEntries(list);
      const { list: updated, result, skipWrite, afterCommit } = await mutate(list);
      if (skipWrite) return { result };
      validateProjectEntries(updated);
      const content = serializeProjectList(updated);
      if (content === raw) return { result };
      await replaceRegistry(this.registryPath, raw, content, this.io);
      if (options.operation) console.info(`[bridge] project registry committed ${options.operation}`);
      return { result, afterCommit };
    };

    const lockedRun = async () => {
      if (options.initialize) await mkdir(dirname(this.registryPath), { recursive: true });
      return withRegistryLock(this.registryPath, run);
    };
    const next = this.writer.then(lockedRun, lockedRun);
    this.writer = next.catch(() => {});
    const { result, afterCommit } = await next;
    await afterCommit?.();
    return result;
  }
}
