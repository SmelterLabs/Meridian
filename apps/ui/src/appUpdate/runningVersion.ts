import { formatRunningVersion } from "../../../../shared/app-version.js";
import { readBuildInfo } from "../buildTag";
import type { AppUpdateStatus } from "../transport/appUpdate";

/**
 * Meridian's own running version, the same string wherever it is shown: `Meridian v0.2.0` on a
 * release, `Meridian v0.2.0+9 · 53ad2b14` ahead of one. Before the Bridge has answered it falls
 * back to what this bundle was built with.
 */
export function runningVersionLabel(status: AppUpdateStatus | null): string {
  const build = readBuildInfo();
  if (!status) return formatRunningVersion({ fallbackVersion: build.version, sha: build.sha });
  return formatRunningVersion({
    lastStableTag: status.lastStableTag,
    commitsAheadOfStable: status.commitsAheadOfStable,
    sha: status.currentSha,
    fallbackVersion: status.currentVersion,
  });
}

/** The browser tab names the same running version, once a check has placed the build. */
export function syncTabTitle(status: AppUpdateStatus): void {
  if (typeof document === "undefined" || import.meta.env.DEV || !status.checkedAt) return;
  document.title = runningVersionLabel(status);
}
