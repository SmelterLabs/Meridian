import { useEffect, useState } from "react";
import { prefersReducedMotion } from "../reducedMotion";
import type { AppUpdateStatus } from "../transport/appUpdate";
import { isDocumentVisible, onVisibilityChange } from "../visibility";

/** One record per channel, so switching channels and back does not make a known update news again. */
export const UPDATE_GLOW_KEY = "meridian.appUpdate.announced";

/** For a browser that refuses storage: the effect still runs once per update for as long as the page is open. */
const announcedHere = new Map<string, string>();

/** What makes one update different from the next: the release on Stable, the commit on Main. */
export function updateIdentity(status: AppUpdateStatus): string {
  const target = status.channel === "stable"
    ? status.latestStableTag ?? status.targetVersion
    : status.targetSha ?? status.mainSha;
  return target ?? "unknown";
}

/** True the first time this browser is told of this update, and never again for the same one. */
export function announceUpdate(channel: string, identity: string): boolean {
  const key = `${UPDATE_GLOW_KEY}.${channel}`;
  let known = announcedHere.get(key) ?? null;
  try {
    known = localStorage.getItem(key) ?? known;
  } catch {
    // What this page remembers has to do.
  }
  if (known === identity) return false;
  announcedHere.set(key, identity);
  try {
    localStorage.setItem(key, identity);
  } catch {
    // As above.
  }
  return true;
}

/** Test seam: forget what this page remembers, as a reload does. */
export function resetUpdateGlowForTests(): void {
  announcedHere.clear();
}

/**
 * Whether the update button is to glow now, and what to call when the glow has ended.
 *
 * An update found behind a hidden page waits: it glows when the page is looked at. With reduced motion
 * it counts as announced without a glow, so turning motion back on does not replay old news.
 */
export function useUpdateGlow(status: AppUpdateStatus): { glowing: boolean; onGlowEnd: () => void } {
  const { channel } = status;
  const identity = updateIdentity(status);
  const [glowing, setGlowing] = useState(false);
  useEffect(() => {
    const announce = () => {
      if (isDocumentVisible() && announceUpdate(channel, identity) && !prefersReducedMotion()) setGlowing(true);
    };
    announce();
    return onVisibilityChange(announce);
  }, [channel, identity]);
  return { glowing, onGlowEnd: () => setGlowing(false) };
}
