/**
 * The one way the Bridge replaces a state file: write a temp file beside it,
 * then rename the temp file over the live one.
 *
 * Windows refuses that rename with EPERM, EACCES or EBUSY while any other
 * handle is open on the live file or on the temp file just written: a virus
 * scanner looking at the new file, an editor, a script, or another read of the
 * same file. The holder is normally gone within milliseconds, so the rename is
 * retried on a short bounded backoff before the write is reported as failed.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Waits between rename attempts: eight attempts over just under two seconds. */
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [25, 50, 100, 200, 400, 600, 600];

/**
 * The synchronous writers block the Bridge while they wait, so they give up
 * sooner: seven attempts over about 0.6 seconds.
 */
export const RENAME_SYNC_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 150, 250];

const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** True for the errors Windows gives a rename while another handle is open. */
export function isFileBusyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && BUSY_CODES.has(code);
}

/** A replace that stayed blocked for the whole retry budget. The live file is unchanged. */
export class FileInUseError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(description: string, path: string, cause: unknown) {
    super(`${description} is in use by another program, so the change was not saved. Try again in a moment.`, { cause });
    this.name = "FileInUseError";
    this.code = (cause as NodeJS.ErrnoException).code ?? "EBUSY";
    this.path = path;
  }
}

export interface RenameRetryOptions {
  /** Names the file in the message shown when the retries run out. */
  readonly description?: string;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly delaysMs?: readonly number[];
}

function describe(target: string, description: string | undefined): string {
  return description ?? `The file ${basename(target)}`;
}

/** Rename `from` over `to`, retrying while another program briefly holds either file. */
export async function renameWithRetry(from: string, to: string, options: RenameRetryOptions = {}): Promise<void> {
  const run = options.rename ?? rename;
  const sleep = options.sleep ?? delay;
  const delays = options.delaysMs ?? RENAME_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run(from, to);
      return;
    } catch (error) {
      if (!isFileBusyError(error)) throw error;
      const wait = delays[attempt];
      if (wait === undefined) throw new FileInUseError(describe(to, options.description), to, error);
      await sleep(wait);
    }
  }
}

export interface RenameSyncRetryOptions {
  readonly description?: string;
  readonly rename?: (from: string, to: string) => void;
  readonly sleep?: (ms: number) => void;
  readonly delaysMs?: readonly number[];
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Synchronous `renameWithRetry`. It blocks the caller while it waits. */
export function renameSyncWithRetry(from: string, to: string, options: RenameSyncRetryOptions = {}): void {
  const run = options.rename ?? renameSync;
  const sleep = options.sleep ?? sleepSync;
  const delays = options.delaysMs ?? RENAME_SYNC_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      run(from, to);
      return;
    } catch (error) {
      if (!isFileBusyError(error)) throw error;
      const wait = delays[attempt];
      if (wait === undefined) throw new FileInUseError(describe(to, options.description), to, error);
      sleep(wait);
    }
  }
}

export interface AtomicFileIo {
  mkdir: typeof mkdir;
  writeFile: typeof writeFile;
  rename: typeof rename;
  unlink: typeof unlink;
}

export interface ReplaceFileOptions extends Omit<RenameRetryOptions, "rename"> {
  /** Defaults to `<target>.tmp`. Writers that can overlap pass a unique name. */
  readonly tmpPath?: string;
  readonly io?: Partial<AtomicFileIo>;
  /** Create the target's folder first. */
  readonly ensureDir?: boolean;
  /** The file's permissions, for one that holds something private: `0o600`. */
  readonly mode?: number;
}

/**
 * Replace `targetPath` with `content` through a temp file. On any failure the
 * live file is untouched and the temp file is removed.
 */
export async function replaceFileAtomic(targetPath: string, content: string, options: ReplaceFileOptions = {}): Promise<void> {
  const io: AtomicFileIo = { mkdir, writeFile, rename, unlink, ...options.io };
  const tmpPath = options.tmpPath ?? `${targetPath}.tmp`;
  if (options.ensureDir) await io.mkdir(dirname(targetPath), { recursive: true });
  try {
    await io.writeFile(tmpPath, content, options.mode === undefined ? "utf8" : { encoding: "utf8", mode: options.mode });
    await renameWithRetry(tmpPath, targetPath, { ...options, rename: (from, to) => io.rename(from, to) });
  } catch (error) {
    // The temp file may not exist if the write itself failed.
    await io.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export interface ReplaceFileSyncOptions extends RenameSyncRetryOptions {
  readonly tmpPath?: string;
  readonly ensureDir?: boolean;
  /** Passed to the temp file's write, for example `{ flag: "wx", mode: 0o600 }`. */
  readonly write?: { readonly flag?: string; readonly mode?: number };
}

/** Synchronous `replaceFileAtomic`. */
export function replaceFileAtomicSync(targetPath: string, content: string, options: ReplaceFileSyncOptions = {}): void {
  const tmpPath = options.tmpPath ?? `${targetPath}.tmp`;
  if (options.ensureDir) mkdirSync(dirname(targetPath), { recursive: true });
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", ...options.write });
    renameSyncWithRetry(tmpPath, targetPath, options);
  } catch (error) {
    // A program still holding the temp file would make this throw and hide the real failure.
    try { rmSync(tmpPath, { force: true }); } catch { /* left for the holder to release */ }
    throw error;
  }
}
