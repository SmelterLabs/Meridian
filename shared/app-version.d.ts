export interface RunningVersionPosition {
  /** The latest release tag reachable from the running commit, e.g. `v0.2.0`. */
  readonly lastStableTag?: string | null;
  /** Commits the running build is ahead of that tag. */
  readonly commitsAheadOfStable?: number | null;
  /** Short sha of the running commit. */
  readonly sha?: string | null;
  /** The manifest version, used only when no release tag is known. */
  readonly fallbackVersion?: string | null;
}

/** `Meridian v0.2.0` on a release tag; `Meridian v0.2.0+9 · 53ad2b14` ahead of one. */
export function formatRunningVersion(position: RunningVersionPosition, product?: string): string;
