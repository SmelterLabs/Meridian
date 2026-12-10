/**
 * Read-only seat Git overview and bounded single-path diff (slice F-A).
 *
 * Facts, never actions: branch, validated base, ahead/behind, worktree
 * counts, changed paths with line counts, and one bounded unified diff.
 * Only registered worker folders of registered projects validate; path
 * arguments are literal repo-relative paths. This module runs read-only
 * git commands exclusively — status, diff, rev-parse, rev-list, ls-files,
 * symbolic-ref — and never merges, resets, checks out, or writes anything.
 */
import type { WorkerSetupDeps } from "./registry-setup.js";
import {
  ProjectRegistryUnavailableError,
  readProjectRegistryRows,
  type ProjectRegistryRow,
} from "./project-registry.js";
import { normalizeFolder } from "./registry-writer.js";

export const SEAT_CHANGES_SCHEMA = "meridian-seat-changes/v1";
export const SEAT_CHANGES_FILE_CAP = 200;
export const SEAT_CHANGES_DIFF_BYTE_CAP = 64 * 1024;
export const SEAT_CHANGES_SHARED_SEAT_CAP = 10;
export const SEAT_CHANGES_MAX_PATH_CHARS = 1024;
export const SEAT_CHANGES_STDERR_EXCERPT = 500;

import type {
  SeatChangesBase,
  SeatChangesCounts,
  SeatChangesCoverage,
  SeatChangesFile,
  SeatChangesFileDiff,
  SeatChangesFileStatus,
  SeatChangesResponse,
  SeatChangesSharedPath,
  SeatChangesTruncation,
} from "../../../shared/contracts/seat-changes.js";

export type {
  SeatChangesBase,
  SeatChangesCounts,
  SeatChangesCoverage,
  SeatChangesFile,
  SeatChangesFileDiff,
  SeatChangesFileStatus,
  SeatChangesResponse,
  SeatChangesSharedPath,
  SeatChangesTruncation,
};

export type SeatChangesErrorCode =
  | "seat_changes_unknown_folder"
  | "seat_changes_bad_path"
  | "seat_changes_base_unavailable"
  | "seat_changes_no_head"
  | "seat_changes_git_failed"
  | "seat_changes_registry_unavailable";

export class SeatChangesError extends Error {
  readonly name = "SeatChangesError";

  constructor(
    readonly code: SeatChangesErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** The injected git seam, exactly `WorkerSetupDeps["git"]` from registry-setup. */
export type SeatChangesDeps = Pick<WorkerSetupDeps, "git">;

export interface SeatChangesOptions {
  /** One literal repo-relative path to diff. Omit for overview only. */
  readonly path?: string;
  /** Scan sibling seats for shared changed paths. Defaults to true. */
  readonly includeShared?: boolean;
  readonly fileCap?: number;
  readonly diffByteCap?: number;
  readonly sharedSeatCap?: number;
  /** `generatedAt` override for deterministic tests. */
  readonly now?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a caller-supplied path as a literal repo-relative path. Rejects
 * parent escapes, absolute paths, option-looking input, backslashes (repo
 * paths use forward slashes), NUL/control characters, and empty segments.
 * Callers still pass the result as a `:(literal)` pathspec after `--`, so
 * glob characters in real filenames stay literal at the git layer too.
 */
export function assertLiteralRepoPath(path: unknown): string {
  const bad = (reason: string): SeatChangesError =>
    new SeatChangesError("seat_changes_bad_path", `invalid seat-changes path: ${reason}`);
  if (typeof path !== "string" || path.length === 0) {
    throw bad("path must be a non-empty string");
  }
  if (path.length > SEAT_CHANGES_MAX_PATH_CHARS) {
    throw bad(`path exceeds ${SEAT_CHANGES_MAX_PATH_CHARS} characters`);
  }
  if (path.includes("\0")) throw bad("NUL byte");
  if (path.includes("\\")) throw bad("backslash (repo paths use forward slashes)");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw bad("absolute path");
  if (path.startsWith("-")) throw bad("leading dash");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) throw bad("control character");
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw bad("empty, dot, or parent segment");
  }
  return path;
}

type RegisteredSeat = {
  projectFolder: string;
  seatId: string;
  /** The exact worker folder string from the registry row: the only seat cwd. */
  registeredFolder: string;
  siblings: Array<{ id: string; folder: string }>;
};

/**
 * Validate the requested folder against the registry read through the
 * existing fail-closed reader. Registry rows travel verbatim, so every
 * field is checked before use; anything malformed simply matches nothing.
 */
async function resolveSeat(
  folder: string,
  registryPath: string | undefined,
): Promise<RegisteredSeat> {
  const unknown = (): SeatChangesError =>
    new SeatChangesError(
      "seat_changes_unknown_folder",
      "folder is not a registered worker folder of a registered project",
    );
  if (typeof folder !== "string" || folder.length === 0) throw unknown();
  let rows: ProjectRegistryRow[];
  try {
    rows = await readProjectRegistryRows(registryPath);
  } catch (error) {
    const detail =
      error instanceof ProjectRegistryUnavailableError ? `: ${error.failure}` : "";
    throw new SeatChangesError(
      "seat_changes_registry_unavailable",
      `project registry unavailable${detail}`,
      { cause: error },
    );
  }
  const target = normalizeFolder(folder);
  for (const row of rows) {
    if (!isRecord(row) || typeof row.folder !== "string") continue;
    const workers = Array.isArray(row.workers) ? row.workers : [];
    const seats = workers.filter(
      (worker): worker is Record<string, unknown> & { id: string; folder: string } =>
        isRecord(worker) &&
        typeof worker.id === "string" &&
        typeof worker.folder === "string",
    );
    const self = seats.find((seat) => normalizeFolder(seat.folder) === target);
    if (!self) continue;
    return {
      projectFolder: row.folder,
      seatId: self.id,
      registeredFolder: self.folder,
      siblings: seats
        .filter((seat) => normalizeFolder(seat.folder) !== target)
        .map((seat) => ({ id: seat.id, folder: seat.folder })),
    };
  }
  throw unknown();
}

type GitOutcome = { stdout: string; stderr: string; exitCode: number };

async function tryGit(
  deps: SeatChangesDeps,
  args: string[],
  cwd: string,
): Promise<GitOutcome> {
  try {
    return await deps.git(args, cwd);
  } catch (error) {
    throw new SeatChangesError(
      "seat_changes_git_failed",
      `git ${args[0] ?? "?"} failed to run`,
      { cause: error },
    );
  }
}

/** Run a required read-only command; any failure is a closed gate, not a guess. */
async function runGit(deps: SeatChangesDeps, args: string[], cwd: string): Promise<string> {
  const result = await tryGit(deps, args, cwd);
  if (result.exitCode !== 0) {
    const excerpt = result.stderr.slice(0, SEAT_CHANGES_STDERR_EXCERPT);
    throw new SeatChangesError(
      "seat_changes_git_failed",
      `git ${args.join(" ")} failed${excerpt.length > 0 ? `: ${excerpt}` : ""}`,
    );
  }
  return result.stdout;
}

/**
 * Resolve the project mainline exactly the way registry-setup's
 * `resolveWorkerBase` does — origin/HEAD's local branch, else the remote
 * itself, else main, else master — then validate the SHA from inside the
 * seat so the comparison base is proven visible where it is used.
 */
async function resolveBase(
  projectFolder: string,
  seatFolder: string,
  deps: SeatChangesDeps,
  notes: string[],
): Promise<SeatChangesBase> {
  const unavailable = (message: string): SeatChangesError =>
    new SeatChangesError("seat_changes_base_unavailable", message);
  const refExistsInProject = async (ref: string): Promise<boolean> => {
    const outcome = await tryGit(
      deps,
      ["rev-parse", "--verify", "--quiet", ref],
      projectFolder,
    ).catch(
      (): GitOutcome => ({ stdout: "", stderr: "", exitCode: 1 }),
    );
    return outcome.exitCode === 0 && outcome.stdout.trim().length > 0;
  };
  const remoteHeadOutcome = await tryGit(
    deps,
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    projectFolder,
  ).catch((): GitOutcome => ({ stdout: "", stderr: "", exitCode: 1 }));
  const remoteHead =
    remoteHeadOutcome.exitCode === 0 && remoteHeadOutcome.stdout.trim().length > 0
      ? remoteHeadOutcome.stdout.trim()
      : null;
  let ref: string | null = null;
  let method = "";
  if (remoteHead) {
    const local = remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead;
    if (await refExistsInProject(local)) {
      ref = local;
      method = "from origin/HEAD";
    } else if (await refExistsInProject(remoteHead)) {
      ref = remoteHead;
      method = "as remote branch";
    } else {
      throw unavailable("origin/HEAD does not resolve to an available commit");
    }
  } else {
    for (const branch of ["main", "master"]) {
      if (await refExistsInProject(branch)) {
        ref = branch;
        method = "via main/master fallback";
        break;
      }
    }
    if (!ref) {
      throw unavailable("project has no unambiguous origin/HEAD, main, or master base");
    }
  }
  const shaOutcome = await tryGit(deps, ["rev-parse", "--verify", ref], seatFolder).catch(
    (): GitOutcome => ({ stdout: "", stderr: "", exitCode: 1 }),
  );
  const sha = shaOutcome.exitCode === 0 ? shaOutcome.stdout.trim() : "";
  if (!sha) throw unavailable(`base "${ref}" does not resolve in the seat`);
  notes.push(`base "${ref}" resolved ${method}`);
  return { ref, sha };
}

type StatusEntry = { x: string; y: string; path: string; orig: string | null };

/**
 * Parse `status --porcelain=v1 -z`. Entries are `XY path\\0`; renames carry
 * the NEW path first and the original as a bare following field. Verified
 * byte layout: `R␣new\\0old\\0`.
 */
function parseStatusZ(stdout: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const fields = stdout.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i] ?? "";
    if (field.length < 4) continue;
    const x = field[0] ?? " ";
    const y = field[1] ?? " ";
    const path = field.slice(3);
    if (x === "!" || y === "!") continue;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origField = fields[i + 1];
      entries.push({
        x,
        y,
        path,
        orig: origField === undefined || origField === "" ? null : origField,
      });
      i += 1;
    } else {
      entries.push({ x, y, path, orig: null });
    }
  }
  return entries;
}

function statusOf(x: string, y: string): SeatChangesFileStatus {
  if (x === "?" && y === "?") return "untracked";
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
    return "unmerged";
  }
  if (x === "R" || y === "R") return "renamed";
  if (x === "C" || y === "C") return "copied";
  if (x === "A") return "added";
  if (x === "D" || y === "D") return "deleted";
  return "modified";
}

type Numstat = { additions: number; deletions: number; binary: boolean };

/**
 * Parse `diff --numstat -z`: `add\\tdel\\tpath\\0` per file, except renames
 * which emit an empty path slot followed by old and new (`add\\tdel\\t\\0`
 * `old\\0new\\0`). Verified byte layout; records key by the NEW path.
 */
function parseNumstatZ(stdout: string): Map<string, Numstat> {
  const map = new Map<string, Numstat>();
  const segments = stdout.split("\0");
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(segment);
    if (!match) continue;
    const addRaw = match[1] ?? "";
    const delRaw = match[2] ?? "";
    const rest = match[3] ?? "";
    const binary = addRaw === "-" || delRaw === "-";
    const additions = binary ? 0 : Number.parseInt(addRaw, 10);
    const deletions = binary ? 0 : Number.parseInt(delRaw, 10);
    if (Number.isNaN(additions) || Number.isNaN(deletions)) continue;
    if (rest !== "") {
      map.set(rest, { additions, deletions, binary });
      continue;
    }
    const oldPath = segments[i + 1];
    const newPath = segments[i + 2];
    if (oldPath === undefined || newPath === undefined || oldPath === "" || newPath === "") {
      continue;
    }
    i += 2;
    map.set(newPath, { additions, deletions, binary });
  }
  return map;
}

/**
 * Cut text to a byte cap at the last newline inside it, else at a valid
 * UTF-8 boundary. A raw byte cut can split a multibyte char, and the split
 * half decodes to U+FFFD — whose 3-byte re-encoding exceeds the cap — so
 * the cut backs off until the decoded result re-encodes within it.
 */
function truncateBytes(text: string, cap: number): { text: string; truncated: boolean } {
  if (cap <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (Buffer.byteLength(text, "utf8") <= cap) return { text, truncated: false };
  const bytes = Buffer.from(text, "utf8");
  const newline = bytes.lastIndexOf(0x0a, cap - 1);
  let end = newline > 0 ? newline + 1 : cap;
  while (
    end > 0 &&
    Buffer.byteLength(bytes.subarray(0, end).toString("utf8"), "utf8") > cap
  ) {
    end -= 1;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function sanitizeCap(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * Read-only seat Git overview for one registered worker folder.
 * Throws `SeatChangesError` — unknown folder, bad path, unavailable base,
 * unborn HEAD, git failure, or unreadable registry — and never guesses.
 */
export async function getSeatChanges(
  folder: string,
  registryPath: string | undefined,
  deps: SeatChangesDeps,
  opts: SeatChangesOptions = {},
): Promise<SeatChangesResponse> {
  const fileCap = sanitizeCap(opts.fileCap, SEAT_CHANGES_FILE_CAP);
  const diffByteCap = sanitizeCap(opts.diffByteCap, SEAT_CHANGES_DIFF_BYTE_CAP);
  const sharedSeatCap = sanitizeCap(opts.sharedSeatCap, SEAT_CHANGES_SHARED_SEAT_CAP);
  const includeShared = opts.includeShared ?? true;
  const selectedPath = opts.path === undefined ? null : assertLiteralRepoPath(opts.path);
  const seat = await resolveSeat(folder, registryPath);
  const notes: string[] = [];
  let partial = false;

  // Matching is platform-aware, but every git call below runs against the
  // canonical registered string — never the caller's spelling of it.
  const seatCwd = seat.registeredFolder;
  const base = await resolveBase(seat.projectFolder, seatCwd, deps, notes);
  const branch = (await runGit(deps, ["rev-parse", "--abbrev-ref", "HEAD"], seatCwd)).trim();
  const headShaOutcome = await tryGit(deps, ["rev-parse", "--verify", "HEAD"], seatCwd).catch(
    (): GitOutcome => ({ stdout: "", stderr: "", exitCode: 1 }),
  );
  const headSha = headShaOutcome.exitCode === 0 ? headShaOutcome.stdout.trim() : "";
  if (!headSha) {
    throw new SeatChangesError("seat_changes_no_head", "seat has no commits yet");
  }
  const aheadBehind = (
    await runGit(deps, ["rev-list", "--left-right", "--count", `${base.sha}...HEAD`], seatCwd)
  ).trim();
  const aheadBehindMatch = /^(\d+)\t(\d+)$/.exec(aheadBehind);
  if (!aheadBehindMatch) {
    throw new SeatChangesError(
      "seat_changes_git_failed",
      "git rev-list --left-right --count returned an unparseable count",
    );
  }
  const behind = Number.parseInt(aheadBehindMatch[1] ?? "0", 10);
  const ahead = Number.parseInt(aheadBehindMatch[2] ?? "0", 10);

  const statusEntries = parseStatusZ(
    await runGit(deps, ["status", "--porcelain=v1", "--untracked-files=all", "-z"], seatCwd),
  );
  const unstaged = parseNumstatZ(await runGit(deps, ["diff", "--numstat", "-z"], seatCwd));
  const staged = parseNumstatZ(await runGit(deps, ["diff", "--cached", "--numstat", "-z"], seatCwd));
  const ignoredStdout = await runGit(
    deps,
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
    seatCwd,
  );
  const ignored = ignoredStdout.split("\n").filter((line) => line.length > 0).length;

  const files: SeatChangesFile[] = [];
  let numstatMisses = 0;
  for (const entry of statusEntries) {
    const status = statusOf(entry.x, entry.y);
    const isStaged = entry.x !== " " && entry.x !== "?";
    const isUnstaged = status === "untracked" ? true : entry.y !== " " && entry.y !== "?";
    const unstagedCounts = unstaged.get(entry.path);
    const stagedCounts = staged.get(entry.path);
    const binary = (unstagedCounts?.binary ?? false) || (stagedCounts?.binary ?? false);
    let additions: number | null;
    let deletions: number | null;
    if (status === "untracked" || binary) {
      additions = null;
      deletions = null;
    } else if ((!isUnstaged || unstagedCounts !== undefined) && (!isStaged || stagedCounts !== undefined)) {
      additions = (unstagedCounts?.additions ?? 0) + (stagedCounts?.additions ?? 0);
      deletions = (unstagedCounts?.deletions ?? 0) + (stagedCounts?.deletions ?? 0);
    } else {
      additions = null;
      deletions = null;
      numstatMisses += 1;
    }
    files.push({
      path: entry.path,
      oldPath: entry.orig,
      status,
      staged: isStaged,
      unstaged: isUnstaged,
      additions,
      deletions,
      binary,
    });
  }
  if (numstatMisses > 0) {
    notes.push(
      `line counts unavailable for ${numstatMisses} changed path${numstatMisses === 1 ? "" : "s"}`,
    );
    partial = true;
  }
  const untracked = files.filter((file) => file.status === "untracked").length;
  const filesCapped = files.length > fileCap;
  if (filesCapped) partial = true;

  const sharedPaths: SeatChangesSharedPath[] = [];
  if (includeShared && seat.siblings.length > 0) {
    const mine = new Set(files.map((file) => file.path));
    const scanned = seat.siblings.slice(0, sharedSeatCap);
    if (seat.siblings.length > scanned.length) {
      notes.push(
        `shared-path scan capped at ${sharedSeatCap} of ${seat.siblings.length} seats`,
      );
      partial = true;
    }
    const hits = new Map<string, string[]>();
    for (const sibling of scanned) {
      let siblingStatus: string;
      try {
        const outcome = await deps.git(
          ["status", "--porcelain=v1", "--untracked-files=all", "-z"],
          sibling.folder,
        );
        if (outcome.exitCode !== 0) throw new Error(`exit ${outcome.exitCode}`);
        siblingStatus = outcome.stdout;
      } catch {
        notes.push(`shared-path scan skipped for seat "${sibling.id}": git failed`);
        partial = true;
        continue;
      }
      for (const siblingEntry of parseStatusZ(siblingStatus)) {
        if (!mine.has(siblingEntry.path)) continue;
        const seats = hits.get(siblingEntry.path) ?? [];
        if (!seats.includes(sibling.id)) seats.push(sibling.id);
        hits.set(siblingEntry.path, seats);
      }
    }
    for (const file of files) {
      const seats = hits.get(file.path);
      if (seats !== undefined && seats.length > 0) sharedPaths.push({ path: file.path, seats });
    }
  }

  let file: SeatChangesFileDiff | null = null;
  if (selectedPath !== null) {
    const entry = files.find((candidate) => candidate.path === selectedPath);
    let isUntracked = entry?.status === "untracked";
    if (!entry) {
      const probe = await runGit(
        deps,
        ["status", "--porcelain=v1", "--", `:(literal)${selectedPath}`],
        seatCwd,
      );
      isUntracked = probe.startsWith("??");
    }
    if (isUntracked) {
      file = {
        path: selectedPath,
        available: false,
        binary: false,
        untracked: true,
        diff: "",
        truncated: false,
        byteCap: diffByteCap,
      };
    } else {
      const text = await runGit(
        deps,
        ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", `:(literal)${selectedPath}`],
        seatCwd,
      );
      const textBinary = text.split("\n").some((line) => line.startsWith("Binary files "));
      const bounded = truncateBytes(text, diffByteCap);
      if (bounded.truncated) partial = true;
      file = {
        path: selectedPath,
        available: true,
        binary: (entry?.binary ?? false) || textBinary,
        untracked: false,
        diff: bounded.text,
        truncated: bounded.truncated,
        byteCap: diffByteCap,
      };
    }
  }

  return {
    schema: SEAT_CHANGES_SCHEMA,
    folder: seat.registeredFolder,
    projectFolder: seat.projectFolder,
    seatId: seat.seatId,
    branch,
    detachedHead: branch === "HEAD",
    headSha,
    base,
    ahead,
    behind,
    counts: {
      dirty: files.length - untracked,
      untracked,
      ignored,
    },
    files: files.slice(0, fileCap),
    sharedPaths,
    file,
    generatedAt: opts.now ?? new Date().toISOString(),
    coverage: { scope: "worktree-vs-head", partial, notes },
    truncation: { filesCapped, totalFiles: files.length, fileCap },
  };
}
