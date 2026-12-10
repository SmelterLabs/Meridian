import { type SeatSeedReport, type SeatSymlinkType } from "../seat-seed.js";
import { type WorkerSeat, type WorkerReservation } from "../registry-writer.js";
import { writeFile, unlink } from "node:fs/promises";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */
export interface WorkerServiceError {
  code: string;
  message: string;
  folder?: string;
  branch?: string;
  setup?: WorkerSetupReport;
  seat?: SeatSeedReport;
  rollbackFailed?: boolean;
  rollbackError?: string;
  cleanupFailed?: boolean;
  cleanupError?: string;
}

export interface WorkerSetupReport {
  status: string;
  completed: string[];
  current?: string;
  failed?: string;
  stdoutTail: string;
  stderrTail: string;
}

export interface WorkerAddResponse {
  worker: WorkerSeat;
  workers: WorkerSeat[];
  fleetOrder: string[];
  fleetDisabled: string[];
  adopted: boolean;
  setup: WorkerSetupReport;
}

export interface WorkerRemoveResponse {
  removed: WorkerSeat;
  folderDeleted: boolean;
  recycledNumber?: number;
}

export interface WorkerAddRequest {
  projectFolder: string;
  harness: string;
  model?: string;
  operationId: string;
  disabled?: boolean;
  provenance?: "ui" | "cli" | "automation" | "adopted";
}

export interface WorkerRemoveRequest {
  projectFolder: string;
  workerId: string;
  keepFolder?: boolean;
}

export interface WorkerCancelRequest {
  operationId: string;
}

export interface SeatCleanliness {
  dirtyEntries: number;
  unmergedCommits: number;
  /**
   * The porcelain entries this check deliberately FORGAVE. `git worktree
   * remove` forgives none of them, so removal has to deal with them by name
   * instead of assuming the seat git sees is the seat admission saw.
   */
  generated: GeneratedSeatResidue;
}

/**
 * A seat's porcelain, split by what the cleanliness check thinks of each
 * entry. `inspectSeatCleanliness` forgives generated seat output -- the
 * `.seatinclude`-seeded untracked files -- but `git worktree remove` refuses
 * over *any* untracked file, with exit 128. Naming the forgiven entries here
 * is what lets removal undo exactly them and nothing else.
 */
export interface GeneratedSeatResidue {
  /** `?? <path>` for a path `.seatinclude` seeds into every seat. */
  untrackedSeeded: string[];
  /** Porcelain lines that are real dirt, and stay a refusal. */
  dirtyLines: string[];
}

export function emptyGeneratedSeatResidue(): GeneratedSeatResidue {
  return { untrackedSeeded: [], dirtyLines: [] };
}

/* ------------------------------------------------------------------ */
/*  Injectable seams                                                   */
/* ------------------------------------------------------------------ */
export interface WorkerSetupDeps {
  git: (
    args: string[],
    cwd: string,
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  spawn: (
    command: string,
    args: string[],
    options: { cwd: string; stdio: string[] },
  ) => {
    pid: number | undefined;
    kill: () => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
    stdout: { on: (event: string, listener: (...args: unknown[]) => void) => void; pipe: (dest: unknown) => void } | null;
    stderr: { on: (event: string, listener: (...args: unknown[]) => void) => void; pipe: (dest: unknown) => void } | null;
  };
  fs: {
    exists: (path: string) => Promise<boolean>;
    readFile: (path: string, encoding: string) => Promise<string>;
    writeFile: typeof writeFile;
    unlink: typeof unlink;
    /** Recursive delete for a seat folder git has already unregistered. Falls back to node:fs/promises. */
    rm?: (path: string, options: { recursive: boolean; force: boolean }) => Promise<void>;
    /** Top-level listing for the orphan-folder safety check. Falls back to node:fs/promises. */
    readdir?: (path: string) => Promise<string[]>;
    /** Non-recursive delete for a verified-empty orphan folder. Falls back to node:fs/promises. */
    rmdir?: (path: string) => Promise<void>;
    // Optional copy/link seams — seat seeding (seat-seed.ts) falls back to
    // real node:fs/promises when the caller does not provide them.
    copyFile?: (src: string, dest: string) => Promise<void>;
    mkdir?: (dir: string, options: { recursive: boolean }) => Promise<void>;
    symlink?: (
      target: string,
      path: string,
      type: SeatSymlinkType,
    ) => Promise<void>;
  };
  now: () => number;
  activity: { ensureIdle(folder: string, harness: string): Promise<void> };
  platform?: string;
}

/* ------------------------------------------------------------------ */
/*  Error helpers                                                      */
/* ------------------------------------------------------------------ */
export function workerError(
  code: string,
  message: string,
): WorkerServiceError {
  return { code, message };
}

export function withWorkerContext(
  error: WorkerServiceError,
  reservation: WorkerReservation,
  setup?: WorkerSetupReport,
): WorkerServiceError {
  const ctx: WorkerServiceError = {
    ...error,
    folder: reservation.folder,
    branch: reservation.branch,
  };
  if (setup !== undefined) ctx.setup = setup;
  return ctx;
}

export const TAIL_BYTES = 4096;
