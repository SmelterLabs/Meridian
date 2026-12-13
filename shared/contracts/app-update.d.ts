/** The wire contract for Meridian's own updater (`/app-update/*`), shared by the Bridge and the cockpit. */

export type AppUpdateChannel = "stable" | "main";

/** Offered only while the running build is ahead of the latest release; never an "update". */
export interface AppUpdateSwitchBack {
  /** The latest release tag, e.g. `v0.2.0`. */
  readonly tag: string;
  /** Commits in the running build that are not in that release. */
  readonly commitsRemoved: number;
}

/**
 * Where the running build stands against both channels. Always computed, whichever channel is
 * selected, so the cockpit can show the same two rows on Stable and on Main.
 */
export interface AppUpdatePosition {
  /** The latest `v*` release tag reachable from the running commit; null when none is. */
  readonly lastStableTag: string | null;
  /** Commits the running build is ahead of `lastStableTag` (0 when exactly on it). */
  readonly commitsAheadOfStable: number;
  /** The newest published release tag; null when none could be found. */
  readonly latestStableTag: string | null;
  /** True when `latestStableTag` is newer than the running build and not part of it. */
  readonly behindLatestStable: boolean;
  /** Short sha of `origin/main`; null when it could not be read. */
  readonly mainSha: string | null;
  readonly commitsBehindMain: number;
  readonly commitsAheadOfMain: number;
  /**
   * Commits the checkout already holds that the running build was not made from (0 normally).
   * When above 0, every position here is measured from the running build, not from the checkout.
   */
  readonly commitsAwaitingRebuild: number;
}

export interface AppUpdateStatus extends AppUpdatePosition {
  readonly channel: AppUpdateChannel;
  /** The version in the root package manifest; the fallback when no release tag is reachable. */
  readonly currentVersion: string;
  readonly currentSha: string;
  /** The release tag exactly on the running commit, if any. */
  readonly currentTag: string | null;
  /** Stable: the latest release's version. Main: null. */
  readonly targetVersion: string | null;
  readonly targetRef: string | null;
  readonly targetSha: string | null;
  readonly releaseUrl: string | null;
  readonly releaseNotes: string | null;
  /** True only when the selected channel has something strictly newer than the running build. */
  readonly updateAvailable: boolean;
  /** Commits in the running build that the offered update does not contain (0 for a straight move forward). */
  readonly commitsLostByUpdate: number;
  readonly switchBack: AppUpdateSwitchBack | null;
  readonly checking: boolean;
  readonly updating: boolean;
  readonly checkedAt: string | null;
  readonly lastError: string | null;
  readonly dirtyWorkingTree: boolean;
  readonly willRestart: { readonly ui: boolean; readonly bridge: boolean; readonly runtime: boolean };
}

/** What the routes answer: the status plus the work in flight on this Bridge right now. */
export interface AppUpdateStatusResponse extends AppUpdateStatus {
  /** `activeChatTurns + activeReviews`. */
  readonly activeWork: number;
  /** Chat and task turns in flight. */
  readonly activeChatTurns: number;
  /** Reviews in flight. */
  readonly activeReviews: number;
}

export interface AppUpdateApplyResponse {
  readonly ok: true;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly layers: readonly ("ui" | "bridge" | "runtime")[];
  readonly status: AppUpdateStatusResponse;
}
