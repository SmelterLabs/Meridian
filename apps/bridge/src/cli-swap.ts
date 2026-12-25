/**
 * Replacing an installed npm tool with a staged copy of its next version, file by file, while it may be
 * running.
 *
 * Windows refuses to write to or delete a running program file, but lets it be renamed and given a
 * second name (a hard link). So a file is replaced by giving the old one a second name
 * (`<file>.old.<time>`) and renaming the new file over the first: the name always points at a whole
 * file, a process that is running keeps the old one, and the next start gets the new one. Where a
 * hard link cannot be made, the old file is renamed aside and the new one renamed in, which leaves the
 * name missing for the instant between the two renames.
 *
 * Every step is written to a journal before anything is touched, so a failure, or a Bridge that dies
 * in the middle, is undone from the journal: each file that was set aside is put back.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as nodeFs from "node:fs";
import { dirname, join } from "node:path";

/** A file an update set aside: `<name>.old.<digits>`. Claude's own updater leaves the same names. */
export const LEFTOVER_RE = /\.old\.\d+$/;
/** Program files: a running process may hold them, so they are replaced first. */
const PROGRAM_RE = /\.(?:exe|dll|node)$/i;

export const isProgramFile = (path: string): boolean => PROGRAM_RE.test(path);

/** The file operations a swap makes. Tests pass their own to fail at a chosen step. */
export interface SwapFs {
  linkSync(existing: string, link: string): void;
  renameSync(from: string, to: string): void;
  unlinkSync(path: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
  existsSync(path: string): boolean;
  statSync(path: string, options: { bigint: true }): { ino: bigint; dev: bigint; nlink: bigint };
  writeFileSync(path: string, data: string): void;
  readFileSync(path: string, encoding: "utf8"): string;
  readdirSync(path: string, options: { withFileTypes: true }): nodeFs.Dirent[];
  rmSync(path: string, options: { recursive?: boolean; force?: boolean }): void;
}

export const realSwapFs: SwapFs = nodeFs as unknown as SwapFs;

export interface SwapEntry {
  /** The live file. */
  readonly target: string;
  /** Where the live file is kept while the swap can still be undone; null when there was none. */
  readonly aside: string | null;
  /** The staged file that takes its place; null when the new version no longer has the file. */
  readonly staged: string | null;
}

export interface SwapJournal {
  readonly schema: "meridian-cli-swap/v1";
  readonly cli: string;
  readonly fromVersion: string | null;
  readonly toVersion: string;
  readonly time: number;
  /** `swapping`: undo on repair. `committed`: only leftovers remain to be removed. */
  readonly state: "swapping" | "committed";
  readonly entries: readonly SwapEntry[];
}

/** Every plain file under `root`, as paths relative to it with forward slashes. Leftovers are not listed.
 *  A link is refused: what it points at is not the tool's own file. */
export function listTree(root: string, fs: SwapFs = realSwapFs): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const itemRel = rel ? `${rel}/${item.name}` : item.name;
      if (item.isSymbolicLink()) throw new Error(`The installation holds a link (${itemRel}), which cannot be swapped.`);
      if (item.isDirectory()) walk(join(dir, item.name), itemRel);
      else if (item.isFile() && !LEFTOVER_RE.test(item.name)) out.push(itemRel);
    }
  };
  if (fs.existsSync(root)) walk(root, "");
  return out.sort();
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Whether two files hold the same bytes. */
export async function sameContent(a: string, b: string): Promise<boolean> {
  const [sa, sb] = [nodeFs.statSync(a), nodeFs.statSync(b)];
  if (sa.size !== sb.size) return false;
  const [ha, hb] = await Promise.all([hashFile(a), hashFile(b)]);
  return ha === hb;
}

export interface SwapRoots {
  /** The installed package folder and the staged one that replaces it. */
  readonly liveDir: string;
  readonly stagedDir: string;
  /** Single files outside the package that are added or replaced but never removed (command shims). */
  readonly extraFiles?: readonly { readonly target: string; readonly staged: string }[];
  /** The file written last, relative to the package folder: where npm and Meridian read the version. */
  readonly lastFile: string;
  readonly time: number;
}

/**
 * What a swap does, in order: program files that changed, the other changed and new files, files the new
 * version no longer has, the extra files, and `lastFile` last. A file whose bytes are the same in both
 * versions is left alone.
 */
export async function planSwap(roots: SwapRoots, fs: SwapFs = realSwapFs): Promise<SwapEntry[]> {
  const live = new Set(listTree(roots.liveDir, fs));
  const staged = listTree(roots.stagedDir, fs);
  const aside = (target: string) => `${target}.old.${roots.time}`;
  const programs: SwapEntry[] = [];
  const others: SwapEntry[] = [];
  let last: SwapEntry | null = null;
  for (const rel of staged) {
    const target = join(roots.liveDir, rel);
    const from = join(roots.stagedDir, rel);
    const existed = live.has(rel);
    if (existed && rel !== roots.lastFile && await sameContent(target, from)) continue;
    const entry: SwapEntry = { target, aside: existed ? aside(target) : null, staged: from };
    if (rel === roots.lastFile) last = entry;
    else (isProgramFile(rel) ? programs : others).push(entry);
  }
  const stagedSet = new Set(staged);
  const removed: SwapEntry[] = [...live].filter((rel) => !stagedSet.has(rel)).map((rel) => {
    const target = join(roots.liveDir, rel);
    return { target, aside: aside(target), staged: null };
  });
  const extras: SwapEntry[] = [];
  for (const extra of roots.extraFiles ?? []) {
    const existed = fs.existsSync(extra.target);
    if (existed && await sameContent(extra.target, extra.staged)) continue;
    extras.push({ target: extra.target, aside: existed ? aside(extra.target) : null, staged: extra.staged });
  }
  if (!last) throw new Error(`The staged copy has no ${roots.lastFile}.`);
  return [...programs, ...others, ...removed, ...extras, last];
}

function writeJournal(path: string, journal: SwapJournal, fs: SwapFs): void {
  fs.mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(journal));
  fs.renameSync(temp, path);
}

/** Whether `path` is inside the folder `root`. */
function inside(path: string, root: string): boolean {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(path).startsWith(`${norm(root)}/`) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path);
}

/** Reads a journal. With `within`, one that names a file outside that folder is not a journal at all. */
export function readJournal(path: string, fs: SwapFs = realSwapFs, within?: string): SwapJournal | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path, "utf8")) as SwapJournal;
    if (parsed?.schema !== "meridian-cli-swap/v1" || !Array.isArray(parsed.entries)) return null;
    if (parsed.state !== "swapping" && parsed.state !== "committed") return null;
    for (const entry of parsed.entries) {
      if (typeof entry?.target !== "string" || !(entry.aside === null || typeof entry.aside === "string") ||
          !(entry.staged === null || typeof entry.staged === "string")) return null;
      // Only names this module makes are ever renamed back or removed.
      // The set-aside name is the target's own name with `.old.<digits>` and nothing else after it: no
      // further path, so it cannot name a file in another folder.
      if (entry.aside !== null && (!entry.aside.startsWith(entry.target) || !/^\.old\.\d+$/.test(entry.aside.slice(entry.target.length)))) return null;
      if (within !== undefined) {
        for (const path of [entry.target, entry.aside, entry.staged]) {
          if (path !== null && !inside(path, within)) return null;
        }
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function sameFile(a: string, b: string, fs: SwapFs): boolean {
  try {
    const [sa, sb] = [fs.statSync(a, { bigint: true }), fs.statSync(b, { bigint: true })];
    return sa.nlink > 1n && sa.ino === sb.ino && sa.dev === sb.dev && sa.ino !== 0n;
  } catch {
    return false;
  }
}

/** A name beside `target` that nothing has yet. */
function freshAside(target: string, fs: SwapFs): string {
  for (let time = Date.now(); ; time++) {
    const name = `${target}.old.${time}`;
    if (!fs.existsSync(name)) return name;
  }
}

/**
 * Puts `from` at `target`, keeping what was at `target` under `keepAs`. The old file gets its second name
 * first and the new one is renamed over the first, so `target` never goes missing; without hard links the
 * old file is renamed away instead.
 */
function replaceKeeping(from: string, target: string, keepAs: string, fs: SwapFs): void {
  let linked = false;
  try {
    fs.linkSync(target, keepAs);
    linked = true;
  } catch {
    // No hard links here (the file system, or a file that already has too many): rename it away.
  }
  if (linked) {
    try {
      fs.renameSync(from, target);
      return;
    } catch {
      // The rename over the old name was refused; fall back to the two renames.
      try { fs.unlinkSync(keepAs); } catch { /* It stays as a leftover and is removed when free. */ }
      if (fs.existsSync(keepAs)) keepAs = freshAside(target, fs);
    }
  }
  fs.renameSync(target, keepAs);
  fs.renameSync(from, target);
}

/** Takes a file out of the way: deleted, or renamed to a leftover when it is running. */
function displace(path: string, fs: SwapFs): void {
  try {
    fs.unlinkSync(path);
  } catch {
    fs.renameSync(path, freshAside(path, fs));
  }
}

function applyEntry(entry: SwapEntry, fs: SwapFs): void {
  if (entry.staged === null) {
    if (entry.aside !== null) fs.renameSync(entry.target, entry.aside);
    return;
  }
  fs.mkdirSync(dirname(entry.target), { recursive: true });
  if (entry.aside === null) fs.renameSync(entry.staged, entry.target);
  else replaceKeeping(entry.staged, entry.target, entry.aside, fs);
}

/** Puts one file back as it was before the swap. Safe on an entry that was never applied, or already undone. */
function undoEntry(entry: SwapEntry, fs: SwapFs): void {
  if (entry.aside === null) {
    // A file the old version did not have: it is the new one exactly when the staged copy has gone.
    if (entry.staged !== null && !fs.existsSync(entry.staged) && fs.existsSync(entry.target)) displace(entry.target, fs);
    return;
  }
  if (!fs.existsSync(entry.aside)) return;
  if (!fs.existsSync(entry.target)) {
    fs.renameSync(entry.aside, entry.target);
    return;
  }
  if (sameFile(entry.target, entry.aside, fs)) {
    // Stopped after the old file got its second name and before the new one was renamed in.
    try { fs.unlinkSync(entry.aside); } catch { /* A leftover; removed when free. */ }
    return;
  }
  replaceKeeping(entry.aside, entry.target, freshAside(entry.target, fs), fs);
}

/** Undoes a swap from its journal, last step first. Throws only when a file could not be put back. */
export function undoSwap(journal: SwapJournal, fs: SwapFs = realSwapFs): void {
  let failure: unknown = null;
  for (const entry of [...journal.entries].reverse()) {
    try {
      undoEntry(entry, fs);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

export class SwapFailedError extends Error {
  constructor(message: string, readonly restored: boolean) {
    super(message);
  }
}

export interface SwapRequest {
  readonly journalPath: string;
  readonly cli: string;
  readonly fromVersion: string | null;
  readonly toVersion: string;
  readonly time: number;
  readonly entries: readonly SwapEntry[];
}

/**
 * Carries a planned swap out. The journal is on disk before the first file is touched. Any failure puts
 * every file back and throws `SwapFailedError` saying whether that worked. The journal stays (state
 * `swapping`) until `commitSwap` or `revertSwap`, so the caller can start the tool from its real place first.
 */
export function applySwap(request: SwapRequest, fs: SwapFs = realSwapFs): SwapJournal {
  const journal: SwapJournal = {
    schema: "meridian-cli-swap/v1",
    cli: request.cli,
    fromVersion: request.fromVersion,
    toVersion: request.toVersion,
    time: request.time,
    state: "swapping",
    entries: request.entries,
  };
  writeJournal(request.journalPath, journal, fs);
  try {
    for (const entry of request.entries) applyEntry(entry, fs);
  } catch (error) {
    const reason = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.message) : String(error);
    throw new SwapFailedError(`A file could not be replaced (${reason}).`, revertSwap(request.journalPath, journal, fs));
  }
  return journal;
}

/** Puts the old version back and removes the journal. False: a file could not be put back, and the journal stays. */
export function revertSwap(journalPath: string, journal: SwapJournal, fs: SwapFs = realSwapFs): boolean {
  try {
    undoSwap(journal, fs);
  } catch {
    return false;
  }
  removeLeftovers(journal.entries.map((entry) => entry.target).flatMap((target) => leftoversBeside(target, fs)), fs);
  try { fs.unlinkSync(journalPath); } catch { /* Read again at the next start, where there is nothing left to undo. */ }
  return true;
}

/** The swap stands: the files set aside are removed where nothing uses them, and the journal goes. */
export function commitSwap(journalPath: string, journal: SwapJournal, fs: SwapFs = realSwapFs): void {
  writeJournal(journalPath, { ...journal, state: "committed" }, fs);
  removeLeftovers(journal.entries.flatMap((entry) => (entry.aside ? [entry.aside] : [])), fs);
  try { fs.unlinkSync(journalPath); } catch { /* Harmless: a committed journal only lists leftovers. */ }
}

/**
 * What a Bridge does at start with a journal it finds: a swap that was not committed is undone (the old
 * version works again), a committed one only has its leftovers removed. Null: there was no journal.
 * `within` is the folder every file of the swap must be in (the npm prefix): a journal that names a file
 * anywhere else is ignored and removed.
 */
export function repairInterruptedSwap(journalPath: string, fs: SwapFs = realSwapFs, within?: string):
  { readonly cli: string; readonly outcome: "restored" | "completed" | "unrepaired"; readonly journal: SwapJournal } | null {
  if (!fs.existsSync(journalPath)) return null;
  const journal = readJournal(journalPath, fs, within);
  if (!journal) {
    // Not a journal this version wrote: nothing in it is acted on.
    try { fs.unlinkSync(journalPath); } catch { /* Left; ignored again next time. */ }
    return null;
  }
  if (journal.state === "committed") {
    commitSwap(journalPath, journal, fs);
    return { cli: journal.cli, outcome: "completed", journal };
  }
  return { cli: journal.cli, outcome: revertSwap(journalPath, journal, fs) ? "restored" : "unrepaired", journal };
}

function leftoversBeside(target: string, fs: SwapFs): string[] {
  const dir = dirname(target);
  const prefix = `${target.slice(dir.length + 1)}.old.`;
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isFile() && item.name.startsWith(prefix) && LEFTOVER_RE.test(item.name))
      .map((item) => join(dir, item.name));
  } catch {
    return [];
  }
}

/** Deletes the given leftovers. One that is still in use cannot be deleted and is left for next time. */
export function removeLeftovers(paths: readonly string[], fs: SwapFs = realSwapFs): { removed: number; inUse: number } {
  let removed = 0;
  let inUse = 0;
  for (const path of paths) {
    if (!LEFTOVER_RE.test(path)) continue;
    try {
      fs.unlinkSync(path);
      removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") inUse++;
    }
  }
  return { removed, inUse };
}

/** Removes every leftover (`<name>.old.<digits>`) in a tool's own folder that nothing uses any more. */
export function cleanLeftovers(toolDir: string, fs: SwapFs = realSwapFs): { removed: number; inUse: number } {
  const found: string[] = [];
  const walk = (dir: string) => {
    let items: nodeFs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) walk(join(dir, item.name));
      else if (item.isFile() && LEFTOVER_RE.test(item.name)) found.push(join(dir, item.name));
    }
  };
  walk(toolDir);
  return removeLeftovers(found, fs);
}
