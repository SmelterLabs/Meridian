/** Comparison base: the project mainline ref and its validated SHA. */
export interface SeatChangesBase {
  readonly ref: string;
  readonly sha: string;
}

/** Worktree entry counts. Dirty counts tracked entries with staged or unstaged changes. */
export interface SeatChangesCounts {
  readonly dirty: number;
  readonly untracked: number;
  /** Ignored entries; wholly-ignored directories collapse to one entry. */
  readonly ignored: number;
}

export type SeatChangesFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "copied"
  | "unmerged";

/**
 * One changed path. Line counts are null when not measurable (untracked,
 * binary, or a side git did not report); they are never zero-filled.
 */
export interface SeatChangesFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: SeatChangesFileStatus;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
}

/**
 * A changed path that also changed in sibling seats. Informational only —
 * never an automated merge or acceptance gate.
 */
export interface SeatChangesSharedPath {
  readonly path: string;
  readonly seats: readonly string[];
}

/** What the numbers actually cover. Partial whenever anything was capped or skipped. */
export interface SeatChangesCoverage {
  readonly scope: "worktree-vs-head";
  readonly partial: boolean;
  readonly notes: readonly string[];
}

export interface SeatChangesTruncation {
  readonly filesCapped: boolean;
  readonly totalFiles: number;
  readonly fileCap: number;
}

/**
 * Bounded unified worktree-vs-HEAD diff for one selected path. `available`
 * is false only when no diff can exist (untracked path); a clean path is
 * available with an empty diff. Binary paths carry git's own differ line.
 */
export interface SeatChangesFileDiff {
  readonly path: string;
  readonly available: boolean;
  readonly binary: boolean;
  readonly untracked: boolean;
  readonly diff: string;
  readonly truncated: boolean;
  readonly byteCap: number;
}

/**
 * GET /seat-changes response: read-only seat Git overview, facts never
 * actions. `file` is present only when the request selected a path.
 */
export interface SeatChangesResponse {
  readonly schema: "meridian-seat-changes/v1";
  readonly folder: string;
  readonly projectFolder: string;
  readonly seatId: string;
  readonly branch: string;
  readonly detachedHead: boolean;
  readonly headSha: string;
  readonly base: SeatChangesBase;
  readonly ahead: number;
  readonly behind: number;
  readonly counts: SeatChangesCounts;
  readonly files: readonly SeatChangesFile[];
  readonly sharedPaths: readonly SeatChangesSharedPath[];
  readonly file: SeatChangesFileDiff | null;
  readonly generatedAt: string;
  readonly coverage: SeatChangesCoverage;
  readonly truncation: SeatChangesTruncation;
}
