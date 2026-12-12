import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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

export interface RegistryWriterIo {
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  rename: typeof rename;
}

const DEFAULT_IO: RegistryWriterIo = { readFile, writeFile, rename };

interface RegistryMutation<T> {
  list: ProjectEntry[];
  result: T;
  skipWrite?: boolean;
  afterCommit?: () => Promise<void>;
}

interface RegistryMutationOptions {
  readonly operation?: string;
  readonly initialize?: () => ProjectEntry[];
}

/** Caller holds the registry lock and supplies the original bytes for backup. */
export async function replaceRegistry(path: string, raw: string | undefined, content: string, io = DEFAULT_IO) {
  const bakPath = `${path}.bak`;
  const tmpPath = `${path}.tmp`;
  // Backup the bytes we read before any replace. A failed backup leaves
  // the live file untouched.
  if (raw !== undefined) await io.writeFile(bakPath, raw, "utf8");
  try {
    await io.writeFile(tmpPath, content, "utf8");
    await io.rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function serializeProjectList(list: ProjectEntry[]): string {
  const output = list.map((entry) => {
    const row = { ...entry };
    stripRetiredFields(row);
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
    const run = async (): Promise<T> => {
      let raw: string | undefined;
      try {
        raw = await this.io.readFile(this.registryPath, "utf8");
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
      for (const entry of list) stripRetiredFields(entry);
      if (options.operation) validateProjectEntries(list);
      const { list: updated, result, skipWrite, afterCommit } = await mutate(list);
      if (skipWrite) return result;
      validateProjectEntries(updated);
      const content = serializeProjectList(updated);
      if (content === raw) return result;
      await replaceRegistry(this.registryPath, raw, content, this.io);
      if (options.operation) console.info(`[bridge] project registry committed ${options.operation}`);
      await afterCommit?.();
      return result;
    };

    const lockedRun = async () => {
      if (options.initialize) await mkdir(dirname(this.registryPath), { recursive: true });
      return withRegistryLock(this.registryPath, run);
    };
    const next = this.writer.then(lockedRun, lockedRun);
    this.writer = next.catch(() => {});
    return next;
  }
}
