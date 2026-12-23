/**
 * The text of the file a tool call says it edits, read before and after the call for the row's diff.
 *
 * The model picks the path, and the row is shown before anybody has approved the call. On Windows, opening
 * `\\host\share\file` signs in to that host as the user. So the path is judged as text before any file call,
 * and then followed one folder at a time: a link on the way is read, not opened, and where it leads is judged
 * the same way. Network and device paths are refused. A file on a drive keeps its diff wherever it is, in the
 * session's folder, outside it or behind a shared-directory link.
 */
import { lstatSync, readFileSync, readlinkSync, statSync, type Stats } from "node:fs";
import { lstat, readFile, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, win32 } from "node:path";

const MAX_DIFF_FILE = 512 * 1024;
/** As many links as Windows follows in one path. */
const MAX_LINKS = 63;
/** How long a diff waits for a drive that can be a mapped one whose server does not answer. */
const DRIVE_WAIT_MS = 2_000;
/** Reads in the background at one time, each on its own drive. One that hangs holds a thread of the small
 *  pool (four by default) that all of the Bridge's file calls share, until the system gives up on it. */
const MAX_BACKGROUND_READS = 2;

const diffable = (info: Stats) => info.isFile() && info.size <= MAX_DIFF_FILE;

/** `link` is where the link at a path leads, or null when what is there is not a link. */
const realDisk = {
  link: (path: string): string | null => (lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null),
  text: (path: string): string | undefined => (diffable(statSync(path)) ? readFileSync(path, "utf8") : undefined),
  linkLater: async (path: string): Promise<string | null> => ((await lstat(path)).isSymbolicLink() ? readlink(path) : null),
  textLater: async (path: string): Promise<string | undefined> => (diffable(await stat(path)) ? readFile(path, "utf8") : undefined),
};
export type EditDisk = typeof realDisk;

/** `C:\` for a path on that drive, `\\host\share\` for one on a share. */
const rootOf = (path: string) => win32.parse(path).root.toLowerCase();

/** Yields each path on the way to the file a name stands for, and is given that path's `link`. Returns the
 *  file's real path, or undefined when the way leads to a place that must not be opened. */
function* follow(named: string, folder: string, own: ReadonlySet<string>): Generator<string, string | undefined, string | null> {
  let from = folder;
  let path = named;
  for (let links = 0; links <= MAX_LINKS; links++) {
    const full = win32.resolve(from, path);
    // `\??\` is the system's own spelling of a device path; `resolve` takes it for a folder.
    if (/^[\\/]\?\?[\\/]/.test(path) || !(own.has(rootOf(full)) || /^[a-z]:\\$/.test(rootOf(full)))) return undefined;
    const { root } = win32.parse(full);
    const names = full.slice(root.length).split("\\");
    let at = root;
    let target: string | null = null;
    for (let depth = 1; depth <= names.length && target === null; depth++) {
      from = at;
      at = root + names.slice(0, depth).join("\\");
      target = yield at;
      if (target !== null) path = [target, ...names.slice(depth)].join("\\");
    }
    if (target === null) return at;
  }
  return undefined;
}

/** Background reads the system has not finished, by drive. */
const reading = new Map<string, Promise<void>>();

/** Goes on in the background from `step`. Reads of one drive take turns, so a drive that does not answer
 *  holds one thread however many edits name it. */
function readLater(steps: ReturnType<typeof follow>, step: IteratorResult<string, string | undefined>, drive: string, disk: EditDisk) {
  const ahead = reading.get(drive);
  if (!ahead && reading.size >= MAX_BACKGROUND_READS) return undefined;
  let waiting = true;
  const read = async (): Promise<string | undefined> => {
    await ahead;
    while (waiting && !step.done) step = steps.next(await disk.linkLater(step.value));
    return waiting && step.value !== undefined ? disk.textLater(step.value) : undefined;
  };
  const text = read().catch(() => "");
  const done: Promise<void> = text.then(() => {
    if (reading.get(drive) === done) reading.delete(drive);
  });
  reading.set(drive, done);
  return new Promise<string | undefined>((answer) => {
    const timer = setTimeout(() => {
      waiting = false;
      answer(undefined);
    }, DRIVE_WAIT_MS);
    void text.then((found) => {
      clearTimeout(timer);
      answer(found);
    });
  });
}

/**
 * The file's text: empty when it does not exist, undefined when it gets no diff.
 *
 * A file on the drive the session works in, or on the one that holds the user's profile, is read at once, so
 * the text from before an edit is in hand before the CLI goes on. The CLI and the Bridge could not be running
 * if those did not answer. Any other drive letter can be a mapped one: it is read in the background, with a
 * time limit, and the answer is a promise.
 */
export function editedFileText(
  named: string,
  folder: string,
  disk: EditDisk = realDisk,
  platform: NodeJS.Platform = process.platform,
): string | undefined | Promise<string | undefined> {
  try {
    if (platform !== "win32") return disk.text(resolve(folder, named));
    const own = new Set([folder, homedir()].map((path) => rootOf(win32.resolve(path))));
    const steps = follow(named, folder, own);
    let step = steps.next();
    while (!step.done && own.has(rootOf(step.value))) step = steps.next(disk.link(step.value));
    if (!step.done) return readLater(steps, step, rootOf(step.value), disk);
    return step.value === undefined ? undefined : disk.text(step.value);
  } catch {
    return "";
  }
}
