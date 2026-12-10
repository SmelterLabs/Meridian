/** The project mainline ref and the commit it names. */
export interface ProjectOverlapsBase {
  readonly ref: string;
  readonly sha: string;
}

/**
 * scanned: read in full. capped: read, but only the first paths counted.
 * failed: git could not read it (or it is not this project's repository).
 * skipped: listed but not read (the scan deadline came first).
 */
export type ProjectOverlapsSeatState = "scanned" | "capped" | "failed" | "skipped";

/** One registered worker seat and what this scan saw there. Null where not observed. */
export interface ProjectOverlapsSeat {
  readonly seatId: string;
  readonly label: string;
  readonly state: ProjectOverlapsSeatState;
  readonly branch: string | null;
  readonly detachedHead: boolean;
  readonly headSha: string | null;
  readonly base: ProjectOverlapsBase | null;
  /** Distinct uncommitted changed paths; a rename counts its old and new path. */
  readonly changedPaths: number | null;
  /** When this seat's worktree status was read. */
  readonly observedAt: string | null;
  readonly note: string | null;
}

/**
 * A path with uncommitted changes in two or more seats: potential overlap,
 * not a proved merge conflict. `renamed` is true when at least one of those
 * seats reaches the path through a rename (as its old or its new name).
 */
export interface ProjectOverlapsPath {
  readonly path: string;
  readonly seats: readonly string[];
  readonly renamed: boolean;
}

/**
 * What the result covers. `registeredSeats` counts the project's registry
 * worker entries; `seats` lists at most the seat cap of them and
 * `omittedSeats` counts the rest (beyond the cap, invalid, or duplicate), so
 * `seats.length + omittedSeats === registeredSeats`. `scannedSeats` counts
 * listed seats that were read (scanned or capped). Complete (`partial`
 * false) only when every registry entry was listed and fully scanned and
 * nothing else was capped, dropped or unknown.
 */
export interface ProjectOverlapsCoverage {
  readonly registeredSeats: number;
  readonly scannedSeats: number;
  readonly omittedSeats: number;
  readonly partial: boolean;
  readonly notes: readonly string[];
}

/**
 * GET /project-overlaps response. Scope is each seat's uncommitted worktree
 * (staged, unstaged, untracked) against its own HEAD; commits on seat
 * branches are not compared.
 */
export interface ProjectOverlapsResponse {
  readonly schema: "meridian-project-overlaps/v1";
  readonly projectKey: string;
  readonly generatedAt: string;
  readonly scope: "worktree-vs-head";
  readonly overlaps: readonly ProjectOverlapsPath[];
  readonly seats: readonly ProjectOverlapsSeat[];
  readonly coverage: ProjectOverlapsCoverage;
}
