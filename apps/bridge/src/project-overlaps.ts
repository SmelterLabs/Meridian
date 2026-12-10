/**
 * Read-only project-wide shared changed paths (slice I-OVERLAP).
 *
 * One explicit, bounded scan of the registered worker seats of one project:
 * which uncommitted changed paths (worktree vs each seat's own HEAD, staged,
 * unstaged and untracked) appear in two or more seats. A shared path is
 * potential overlap, never a proved merge conflict, and nothing here acts on
 * it. Changes already committed on seat branches are outside the scope.
 *
 * Seats come only from the registry row of the requested project key, never
 * from caller folders. The registry file is size-capped before it is parsed,
 * and only a bounded number of that row's workers is inspected and returned;
 * the rest are counted, not materialized. Each listed seat is read once, at
 * most two at a time. One deadline covers the whole scan: every command gets
 * only the time that remains, nothing starts after it, and commands still
 * running are cancelled. Commands are read-only (`rev-parse`, `symbolic-ref`,
 * `config --get`, `status`) and run with `--no-optional-locks` and fsmonitor
 * off, so the scan writes nothing — not even the index refresh `status` would
 * otherwise persist. Anything not fully known marks the result partial.
 */
import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { isValidProjectKey, normalizeFolder } from "./registry-writer.js";

export const PROJECT_OVERLAPS_SCHEMA = "meridian-project-overlaps/v1";
/** Seats listed and scanned per request; further registry entries are only counted. */
export const PROJECT_OVERLAPS_SEAT_CAP = 32;
/** Registry worker entries inspected, at most this many times the seat cap. */
export const PROJECT_OVERLAPS_INSPECT_FACTOR = 4;
/** Registry file bytes read; a larger registry is refused before parsing. */
export const PROJECT_OVERLAPS_REGISTRY_MAX_BYTES = 4 * 1024 * 1024;
/** Seats scanned at the same time. */
export const PROJECT_OVERLAPS_CONCURRENCY = 2;
/** Distinct changed paths read from one seat; more marks the seat capped. */
export const PROJECT_OVERLAPS_SEAT_PATH_CAP = 5_000;
/** Shared paths returned; more are counted in a note and the result is partial. */
export const PROJECT_OVERLAPS_OVERLAP_CAP = 300;
/** Longest path kept; longer ones are dropped with a note. */
export const PROJECT_OVERLAPS_MAX_PATH_CHARS = 1_024;
export const PROJECT_OVERLAPS_COMMAND_TIMEOUT_MS = 15_000;
export const PROJECT_OVERLAPS_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Whole-scan budget for every git command, project facts included. */
export const PROJECT_OVERLAPS_DEADLINE_MS = 60_000;

const MAX_SEAT_ID_CHARS = 128;
const MAX_LABEL_CHARS = 128;
const MAX_FOLDER_CHARS = 4_096;
const MAX_BRANCH_CHARS = 256;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Global options on every command: no index lock or refresh write, no fsmonitor hook. */
const READ_ONLY = ["--no-optional-locks", "-c", "core.fsmonitor=false"];

import type {
  ProjectOverlapsBase,
  ProjectOverlapsCoverage,
  ProjectOverlapsPath,
  ProjectOverlapsResponse,
  ProjectOverlapsSeat,
  ProjectOverlapsSeatState,
} from "../../../shared/contracts/project-overlaps.js";

export type {
  ProjectOverlapsBase,
  ProjectOverlapsCoverage,
  ProjectOverlapsPath,
  ProjectOverlapsResponse,
  ProjectOverlapsSeat,
  ProjectOverlapsSeatState,
};

export type ProjectOverlapsErrorCode =
  | "project_overlaps_invalid_request"
  | "project_overlaps_unknown_project"
  | "project_overlaps_registry_unavailable"
  | "project_overlaps_output_limit"
  | "project_overlaps_aborted";

const ERROR_STATUS: Record<ProjectOverlapsErrorCode, number> = {
  project_overlaps_invalid_request: 400,
  project_overlaps_unknown_project: 404,
  project_overlaps_registry_unavailable: 503,
  project_overlaps_output_limit: 503,
  project_overlaps_aborted: 499,
};

/** Typed failure. `message` is fixed public text: never stderr, paths or registry detail. */
export class ProjectOverlapsError extends Error {
  readonly name = "ProjectOverlapsError";

  constructor(
    readonly code: ProjectOverlapsErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export type ProjectOverlapsGitOutcome = { stdout: string; stderr: string; exitCode: number };

/**
 * Bounds passed to every git call: the time left for this command (never more
 * than the scan has left), the output cap, and a signal that fires on that
 * time, on the scan deadline, or when the caller aborts. The scan enforces
 * all three again around the call.
 */
export interface ProjectOverlapsGitLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal: AbortSignal;
}

/**
 * The injected git seam. A plain `(args, cwd)` runner such as
 * `WorkerSetupDeps["git"]` also fits; the scan still bounds it.
 */
export type ProjectOverlapsGit = (
  args: string[],
  cwd: string,
  limits: ProjectOverlapsGitLimits,
) => Promise<ProjectOverlapsGitOutcome>;

export interface ProjectOverlapsOptions {
  readonly seatCap?: number;
  readonly concurrency?: number;
  readonly seatPathCap?: number;
  readonly overlapCap?: number;
  readonly commandTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly deadlineMs?: number;
  readonly registryMaxBytes?: number;
  /** Override the repository's own `core.ignorecase` (tests). */
  readonly ignoreCase?: boolean;
  /** Aborts the scan: no new commands start and the call rejects as aborted. */
  readonly signal?: AbortSignal;
  /** Clock for `generatedAt` and `observedAt` (tests). */
  readonly now?: () => Date;
}

/**
 * Production runner: async `execFile` with an argument array (no shell, so
 * unusual path bytes stay literal), kill on timeout or abort, an output cap,
 * and no credential prompt. Never blocks the Bridge event loop.
 */
export function createBoundedGitRunner(): ProjectOverlapsGit {
  return (args, cwd, limits) =>
    new Promise((resolve) => {
      if (limits.signal.aborted) {
        resolve({ stdout: "", stderr: "", exitCode: -1 });
        return;
      }
      execFile(
        "git",
        args,
        {
          cwd,
          encoding: "utf8",
          timeout: limits.timeoutMs,
          maxBuffer: limits.maxOutputBytes,
          signal: limits.signal,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
        },
        (error, stdout, stderr) => {
          const code = (error as { code?: unknown } | null)?.code;
          resolve({
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            exitCode: error ? (typeof code === "number" ? code : -1) : 0,
          });
        },
      );
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function sanitizeCap(value: number | undefined, fallback: number, min = 0): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function registryUnavailable(failure: string, cause?: unknown): ProjectOverlapsError {
  return new ProjectOverlapsError(
    "project_overlaps_registry_unavailable",
    `Project registry unavailable (${failure}).`,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Read the registry with a byte cap checked before anything is loaded or
 * parsed. A file that grows past what was measured is refused, not truncated.
 */
async function readRegistryBounded(registryPath: string | undefined, maxBytes: number): Promise<unknown> {
  if (!registryPath) throw registryUnavailable("no-registry-path");
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(registryPath, "r");
  } catch (error) {
    throw registryUnavailable((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", error);
  }
  let text: string;
  try {
    const { size } = await handle.stat();
    if (size > maxBytes) throw registryUnavailable("too-large");
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > size) throw registryUnavailable("changed-while-reading");
    text = buffer.subarray(0, bytesRead).toString("utf8");
  } catch (error) {
    throw error instanceof ProjectOverlapsError ? error : registryUnavailable("unreadable", error);
  } finally {
    await handle.close().catch(() => {});
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw registryUnavailable("unparseable", error);
  }
}

type Seat = { id: string; label: string; folder: string };

type Registered = {
  projectFolder: string;
  seats: Seat[];
  /** Worker entries in the project's registry row. */
  total: number;
  invalid: number;
  duplicates: number;
  /** Entries never looked at because the inspection cap was reached. */
  uninspected: number;
};

/**
 * Resolve the project row by its registered key. Other rows are only checked
 * for the key, never validated or kept. Of the row's workers, at most
 * `seatCap` are listed and at most `inspectCap` are inspected; the rest are
 * counted from the array length alone.
 */
async function resolveProject(
  projectKey: string,
  registryPath: string | undefined,
  maxBytes: number,
  seatCap: number,
  inspectCap: number,
): Promise<Registered> {
  const parsed = await readRegistryBounded(registryPath, maxBytes);
  if (!Array.isArray(parsed)) throw registryUnavailable("not-an-array");
  let row: Record<string, unknown> | null = null;
  let matches = 0;
  for (const candidate of parsed) {
    if (isRecord(candidate) && candidate.key === projectKey) {
      matches += 1;
      row = candidate;
    }
  }
  const projectFolder = row ? boundedString(row.folder, MAX_FOLDER_CHARS) : null;
  if (matches !== 1 || !row || !projectFolder) {
    throw new ProjectOverlapsError("project_overlaps_unknown_project", "Unknown project.");
  }
  if (row.workers !== undefined && !Array.isArray(row.workers)) throw registryUnavailable("corrupt-schema");
  const workers: readonly unknown[] = Array.isArray(row.workers) ? row.workers : [];
  const seats: Seat[] = [];
  const seenIds = new Set<string>();
  const seenFolders = new Set<string>([normalizeFolder(projectFolder)]);
  let invalid = 0;
  let duplicates = 0;
  let inspected = 0;
  while (inspected < workers.length && inspected < inspectCap && seats.length < seatCap) {
    const worker = workers[inspected];
    inspected += 1;
    const id = isRecord(worker) ? boundedString(worker.id, MAX_SEAT_ID_CHARS) : null;
    const folder = isRecord(worker) ? boundedString(worker.folder, MAX_FOLDER_CHARS) : null;
    // Registry folders are Windows paths in practice; either absolute form is accepted, never a relative one.
    if (!isRecord(worker) || !id || !folder || !(win32.isAbsolute(folder) || posix.isAbsolute(folder))) {
      invalid += 1;
      continue;
    }
    const normalized = normalizeFolder(folder);
    if (seenIds.has(id) || seenFolders.has(normalized)) {
      duplicates += 1;
      continue;
    }
    seenIds.add(id);
    seenFolders.add(normalized);
    const label = boundedString(typeof worker.label === "string" ? worker.label.trim() : null, MAX_LABEL_CHARS) ?? id;
    seats.push({ id, label, folder });
  }
  return { projectFolder, seats, total: workers.length, invalid, duplicates, uninspected: workers.length - inspected };
}

type StatusPath = { path: string; renamed: boolean };

/**
 * Paths named by `status --porcelain=v1 -z`. Entries are `XY path\0`; a rename
 * or copy carries its source as the next field. A rename changes both names,
 * so both are returned; a copy leaves its source untouched, so only the new
 * path is. Deletions and untracked files are ordinary entries.
 */
function statusPaths(stdout: string): StatusPath[] {
  const paths: StatusPath[] = [];
  const fields = stdout.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i] ?? "";
    if (field.length < 4) continue;
    const x = field[0] ?? " ";
    const y = field[1] ?? " ";
    if (x === "!" || y === "!") continue;
    const path = field.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const source = fields[i + 1];
      i += 1;
      const renamed = x === "R" || y === "R";
      paths.push({ path, renamed });
      if (renamed && source) paths.push({ path: source, renamed: true });
    } else {
      paths.push({ path, renamed: false });
    }
  }
  return paths;
}

class Deadline extends Error {}

type Runner = (args: string[], cwd: string) => Promise<ProjectOverlapsGitOutcome | null>;

/**
 * Wrap the seam so every call is bounded here regardless of the seam. A call
 * gets min(per-command timeout, time left before the scan deadline); none
 * starts once the deadline has passed or the caller aborted. The call's
 * signal fires on its own time bound, the scan deadline, or the caller's
 * abort, and the wait ends at that moment even if the seam ignores the
 * signal. Output over the cap is refused. Any of these resolves to null.
 */
function boundedRunner(
  git: ProjectOverlapsGit,
  timeoutMs: number,
  maxOutputBytes: number,
  outer: AbortSignal,
  deadline: AbortController,
  endsAt: number,
): Runner {
  return async (args, cwd) => {
    if (outer.aborted || deadline.signal.aborted) return null;
    const remaining = endsAt - Date.now();
    if (remaining <= 0) {
      deadline.abort();
      return null;
    }
    const budget = Math.max(1, Math.min(timeoutMs, remaining));
    // When the scan remainder binds the command, its timeout marks the scan deadline,
    // so the seat is skipped however the two timers fire. An ordinary shorter
    // per-command timeout stays a seat failure.
    const boundByScan = remaining <= timeoutMs;
    const controller = new AbortController();
    const abort = () => controller.abort();
    outer.addEventListener("abort", abort, { once: true });
    deadline.signal.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        if (boundByScan) deadline.abort();
        controller.abort();
        resolve(null);
      }, budget);
      controller.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve()
          .then(() => git([...READ_ONLY, ...args], cwd, { timeoutMs: budget, maxOutputBytes, signal: controller.signal }))
          .catch(() => null),
        ended,
      ]);
      if (!outcome || controller.signal.aborted) return null;
      if (Buffer.byteLength(outcome.stdout, "utf8") > maxOutputBytes) return null;
      return outcome;
    } finally {
      clearTimeout(timer);
      // Whatever ended the wait, the seam's command is cancelled now, never left running.
      controller.abort();
      outer.removeEventListener("abort", abort);
      deadline.signal.removeEventListener("abort", abort);
    }
  };
}

function okText(outcome: ProjectOverlapsGitOutcome | null): string | null {
  if (!outcome || outcome.exitCode !== 0) return null;
  const text = outcome.stdout.trim();
  return text.length > 0 ? text : null;
}

/** Mainline as registry-setup resolves it: origin/HEAD's local branch, the remote itself, else main, else master. */
async function resolveBase(run: Runner, projectFolder: string): Promise<ProjectOverlapsBase | null> {
  const commit = async (ref: string): Promise<string | null> => {
    const sha = okText(await run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], projectFolder));
    return sha && SHA.test(sha) ? sha : null;
  };
  const remoteHead = okText(await run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], projectFolder));
  // A hostile or corrupt symbolic-ref value must not fan out into every seat response.
  if (remoteHead !== null && remoteHead.length > MAX_BRANCH_CHARS) {
    throw new ProjectOverlapsError("project_overlaps_output_limit", "Project overlap output exceeded its bound.");
  }
  const candidates = remoteHead
    ? [remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead, remoteHead]
    : ["main", "master"];
  for (const ref of candidates) {
    if (ref.startsWith("-")) continue;
    const sha = await commit(ref);
    if (sha) return { ref, sha };
  }
  return null;
}

/**
 * `core.ignorecase` as git reports it. Exit 0 with true/false is known; exit 1
 * with no output is git's "not set", which means false. Anything else — a
 * failed or timed-out command, exit 128, an invalid value — is unknown.
 */
async function readIgnoreCase(run: Runner, projectFolder: string): Promise<boolean | null> {
  const outcome = await run(["config", "--type=bool", "--get", "core.ignorecase"], projectFolder);
  if (!outcome) return null;
  const value = outcome.stdout.trim();
  if (outcome.exitCode === 0 && (value === "true" || value === "false")) return value === "true";
  if (outcome.exitCode === 1 && value === "") return false;
  return null;
}

function sameDir(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b);
}

type SeatScan = {
  seat: ProjectOverlapsSeat;
  paths: StatusPath[];
  droppedLong: number;
};

function emptySeat(seat: Seat, state: ProjectOverlapsSeatState, note: string): ProjectOverlapsSeat {
  return {
    seatId: seat.id,
    label: seat.label,
    state,
    branch: null,
    detachedHead: false,
    headSha: null,
    base: null,
    changedPaths: null,
    observedAt: null,
    note,
  };
}

/**
 * Read-only project-wide shared changed paths for one registered project key.
 * Throws `ProjectOverlapsError` for an invalid key, an unknown project, an
 * unreadable or oversized registry, or an aborted scan; anything a seat cannot
 * answer marks that seat and the result partial instead.
 */
export async function getProjectOverlaps(
  projectKey: string,
  registryPath: string | undefined,
  git: ProjectOverlapsGit,
  opts: ProjectOverlapsOptions = {},
): Promise<ProjectOverlapsResponse> {
  if (typeof projectKey !== "string" || !isValidProjectKey(projectKey)) {
    throw new ProjectOverlapsError("project_overlaps_invalid_request", "A registered project key is required.");
  }
  const seatCap = sanitizeCap(opts.seatCap, PROJECT_OVERLAPS_SEAT_CAP);
  const concurrency = sanitizeCap(opts.concurrency, PROJECT_OVERLAPS_CONCURRENCY, 1);
  const seatPathCap = sanitizeCap(opts.seatPathCap, PROJECT_OVERLAPS_SEAT_PATH_CAP);
  const overlapCap = sanitizeCap(opts.overlapCap, PROJECT_OVERLAPS_OVERLAP_CAP);
  const timeoutMs = sanitizeCap(opts.commandTimeoutMs, PROJECT_OVERLAPS_COMMAND_TIMEOUT_MS, 1);
  const maxOutputBytes = sanitizeCap(opts.maxOutputBytes, PROJECT_OVERLAPS_MAX_OUTPUT_BYTES, 1);
  const deadlineMs = sanitizeCap(opts.deadlineMs, PROJECT_OVERLAPS_DEADLINE_MS, 1);
  const registryMaxBytes = sanitizeCap(opts.registryMaxBytes, PROJECT_OVERLAPS_REGISTRY_MAX_BYTES);
  const now = opts.now ?? (() => new Date());
  const outer = opts.signal ?? new AbortController().signal;
  const aborted = () => new ProjectOverlapsError("project_overlaps_aborted", "Scan aborted.");
  if (outer.aborted) throw aborted();

  const project = await resolveProject(
    projectKey,
    registryPath,
    registryMaxBytes,
    seatCap,
    Math.max(seatCap, seatCap * PROJECT_OVERLAPS_INSPECT_FACTOR),
  );
  const notes: string[] = [];
  if (project.invalid > 0) {
    notes.push(`${plural(project.invalid, "registry worker entry", "registry worker entries")} without a valid id and absolute folder ignored`);
  }
  if (project.duplicates > 0) {
    notes.push(`${plural(project.duplicates, "duplicate registry worker entry", "duplicate registry worker entries")} scanned once`);
  }
  if (project.uninspected > 0) {
    notes.push(
      `seat list capped at ${seatCap}: ${plural(project.uninspected, "further registry worker entry was", "further registry worker entries were")} not inspected or scanned`,
    );
  }

  // One deadline for every command from here on, project facts included.
  const deadline = new AbortController();
  const endsAt = Date.now() + deadlineMs;
  const deadlineTimer = setTimeout(() => deadline.abort(), deadlineMs);
  const run = boundedRunner(git, timeoutMs, maxOutputBytes, outer, deadline, endsAt);
  const results = new Map<string, SeatScan>();
  let commonDir: string | null = null;
  let ignoreCase: boolean | null = null;
  let base: ProjectOverlapsBase | null = null;
  try {
    // Project-level facts, read once: repository identity, case rules, mainline.
    commonDir = okText(await run(["rev-parse", "--path-format=absolute", "--git-common-dir"], project.projectFolder));
    ignoreCase = opts.ignoreCase ?? (await readIgnoreCase(run, project.projectFolder));
    base = commonDir ? await resolveBase(run, project.projectFolder) : null;

    const scanSeat = async (seat: Seat): Promise<SeatScan> => {
      // A command cut short by the deadline says nothing about the seat: the seat is skipped, not failed.
      const step = async (args: string[]) => {
        const outcome = await run(args, seat.folder);
        if (deadline.signal.aborted) throw new Deadline();
        return outcome;
      };
      const failed = (note: string): SeatScan => ({ seat: emptySeat(seat, "failed", note), paths: [], droppedLong: 0 });
      if (!commonDir) return failed("project repository unavailable");
      const seatCommon = okText(await step(["rev-parse", "--path-format=absolute", "--git-common-dir"]));
      if (!seatCommon) return failed("not a readable git worktree");
      if (!sameDir(seatCommon, commonDir)) return failed("not a worktree of this project's repository; excluded");
      const branchText = okText(await step(["symbolic-ref", "--quiet", "--short", "HEAD"]));
      const branch = branchText ? branchText.slice(0, MAX_BRANCH_CHARS) : null;
      const headText = okText(await step(["rev-parse", "--verify", "--quiet", "HEAD"]));
      const headSha = headText && SHA.test(headText) ? headText : null;
      const status = await step(["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
      if (!status || status.exitCode !== 0) return failed("git status failed or exceeded its time/output bound");
      const observedAt = now().toISOString();
      // Unknown case rules compare case-insensitively: more potential overlap, never less.
      const fold = ignoreCase !== false;
      const seen = new Map<string, StatusPath>();
      let droppedLong = 0;
      let capped = false;
      for (const entry of statusPaths(status.stdout)) {
        if (entry.path.length > PROJECT_OVERLAPS_MAX_PATH_CHARS) {
          droppedLong += 1;
          continue;
        }
        const key = fold ? entry.path.toLowerCase() : entry.path;
        const known = seen.get(key);
        if (known) {
          if (entry.renamed) known.renamed = true;
          continue;
        }
        if (seen.size >= seatPathCap) {
          capped = true;
          continue;
        }
        seen.set(key, { ...entry });
      }
      return {
        seat: {
          seatId: seat.id,
          label: seat.label,
          state: capped ? "capped" : "scanned",
          branch,
          detachedHead: branchText === null && headSha !== null,
          headSha,
          base,
          changedPaths: seen.size,
          observedAt,
          note: capped ? `only the first ${seatPathCap} changed paths were compared` : null,
        },
        paths: [...seen.values()],
        droppedLong,
      };
    };

    // A fixed pool: each listed seat is taken exactly once, at most `concurrency` at a time,
    // and nothing is taken after the deadline or an abort.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < project.seats.length && !outer.aborted && !deadline.signal.aborted) {
        const seat = project.seats[next];
        next += 1;
        if (!seat) break;
        try {
          results.set(seat.id, await scanSeat(seat));
        } catch (error) {
          if (!(error instanceof Deadline)) throw error;
        }
      }
    };
    if (!deadline.signal.aborted) {
      await Promise.all(Array.from({ length: Math.min(concurrency, project.seats.length) }, worker));
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
  if (outer.aborted) throw aborted();
  const deadlineHit = deadline.signal.aborted;

  const fold = ignoreCase !== false;
  const seats: ProjectOverlapsSeat[] = [];
  const shared = new Map<string, { path: string; seats: string[]; renamed: boolean; spellings: Set<string> }>();
  let droppedLong = 0;
  for (const seat of project.seats) {
    const scan = results.get(seat.id);
    if (!scan) {
      seats.push(emptySeat(seat, "skipped", "scan deadline reached before this seat was read"));
      continue;
    }
    seats.push(scan.seat);
    droppedLong += scan.droppedLong;
    if (scan.seat.state !== "scanned" && scan.seat.state !== "capped") continue;
    for (const entry of scan.paths) {
      const key = fold ? entry.path.toLowerCase() : entry.path;
      const hit = shared.get(key) ?? { path: entry.path, seats: [], renamed: false, spellings: new Set<string>() };
      hit.seats.push(seat.id);
      hit.renamed ||= entry.renamed;
      hit.spellings.add(entry.path);
      shared.set(key, hit);
    }
  }
  if (deadlineHit) notes.push(`scan deadline of ${deadlineMs} ms reached; work still running was cancelled`);
  if (!commonDir && !deadlineHit) notes.push("project repository could not be read; no seat could be verified");
  if (commonDir && !base && !deadlineHit) notes.push("project mainline (origin/HEAD, main or master) could not be resolved");
  if (ignoreCase === null) {
    notes.push("repository case rules (core.ignorecase) could not be read; paths were compared ignoring case");
  }
  const failedSeats = seats.filter((seat) => seat.state === "failed").length;
  if (failedSeats > 0) notes.push(`${plural(failedSeats, "seat", "seats")} could not be read`);
  const skippedSeats = seats.filter((seat) => seat.state === "skipped").length;
  if (skippedSeats > 0) notes.push(`${plural(skippedSeats, "listed seat was", "listed seats were")} not read`);
  const cappedSeats = seats.filter((seat) => seat.state === "capped").length;
  if (cappedSeats > 0) notes.push(`${plural(cappedSeats, "seat", "seats")} had more than ${seatPathCap} changed paths`);
  if (droppedLong > 0) {
    notes.push(`${plural(droppedLong, "path", "paths")} longer than ${PROJECT_OVERLAPS_MAX_PATH_CHARS} characters not compared`);
  }

  const all = [...shared.values()]
    .filter((hit) => hit.seats.length >= 2)
    .sort((a, b) => b.seats.length - a.seats.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const caseMerged = all.filter((hit) => hit.spellings.size > 1).length;
  if (caseMerged > 0) {
    notes.push(`${plural(caseMerged, "shared path", "shared paths")} matched across letter case`);
  }
  if (all.length > overlapCap) notes.push(`showing ${overlapCap} of ${all.length} shared paths`);

  const omittedSeats = project.total - seats.length;
  const scannedSeats = seats.filter((seat) => seat.state === "scanned" || seat.state === "capped").length;
  // Complete only when every registry entry was listed and fully read and nothing was cut, dropped or unknown.
  const partial =
    omittedSeats > 0 ||
    seats.some((seat) => seat.state !== "scanned") ||
    deadlineHit ||
    !commonDir ||
    ignoreCase === null ||
    droppedLong > 0 ||
    all.length > overlapCap;
  return {
    schema: PROJECT_OVERLAPS_SCHEMA,
    projectKey,
    generatedAt: now().toISOString(),
    scope: "worktree-vs-head",
    overlaps: all.slice(0, overlapCap).map((hit) => ({ path: hit.path, seats: hit.seats, renamed: hit.renamed })),
    seats,
    coverage: { registeredSeats: project.total, scannedSeats, omittedSeats, partial, notes },
  };
}

/** Typed failures as bounded public JSON; anything else is an opaque 500. */
export function projectOverlapsErrorResponse(error: unknown): { status: number; body: { error: string; code: string } } {
  if (error instanceof ProjectOverlapsError) {
    return { status: ERROR_STATUS[error.code] ?? 500, body: { error: error.message, code: error.code } };
  }
  return { status: 500, body: { error: "Project overlap scan failed.", code: "project_overlaps_failed" } };
}

/**
 * The whole GET /project-overlaps?project=<registered key> exchange for the
 * route wiring: strict query validation, the scan, and a status plus JSON
 * body. Bearer auth stays with the server's existing `requireAuth`.
 */
export async function handleProjectOverlapsRequest(
  url: URL,
  registryPath: string | undefined,
  git: ProjectOverlapsGit,
  opts: ProjectOverlapsOptions = {},
): Promise<{ status: number; body: ProjectOverlapsResponse | { error: string; code: string } }> {
  const names = [...url.searchParams.keys()];
  const keys = url.searchParams.getAll("project");
  if (names.some((name) => name !== "project") || keys.length !== 1 || !keys[0]) {
    return {
      status: 400,
      body: { error: "Exactly one project key is required and nothing else is accepted.", code: "project_overlaps_invalid_request" },
    };
  }
  try {
    return { status: 200, body: await getProjectOverlaps(keys[0], registryPath, git, opts) };
  } catch (error) {
    return projectOverlapsErrorResponse(error);
  }
}
