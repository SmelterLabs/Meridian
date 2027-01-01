import { useEffect, useState } from "react";
import { prefersReducedMotion } from "../reducedMotion";
import type { AppUpdateStatus } from "../transport/appUpdate";
import { isDocumentVisible, onVisibilityChange } from "../visibility";

/** One record per channel, so switching channels and back does not make a known update news again. */
export const UPDATE_GLOW_KEY = "meridian.appUpdate.announced";

/** The last update announced, and when the Bridge had checked for it: an earlier check is older news. */
interface Announced { identity: string; checkedAt: string | null }

/** For a browser that refuses storage: the effect still runs once per update for as long as the page is open. */
const announcedHere = new Map<string, Announced>();

/** Reads a saved record. One from before the time was kept is the identity alone. */
function readAnnounced(saved: string): Announced {
  try {
    const record = JSON.parse(saved) as Partial<Announced> | null;
    if (typeof record === "object" && typeof record?.identity === "string") {
      return { identity: record.identity, checkedAt: typeof record.checkedAt === "string" ? record.checkedAt : null };
    }
  } catch {
    // As below.
  }
  return { identity: saved, checkedAt: null };
}

/** What makes one update different from the next: the release on Stable, the commit on Main. */
export function updateIdentity(status: AppUpdateStatus): string {
  const target = status.channel === "stable"
    ? status.latestStableTag ?? status.targetVersion
    : status.targetSha ?? status.mainSha;
  return target ?? "unknown";
}

/**
 * True the first time this browser is told of this update, and never again for the same one. A page left open
 * since an earlier check still holds the update of that time: it announces nothing once a newer one was
 * announced, and leaves that record as it is.
 */
export function announceUpdate(channel: string, identity: string, checkedAt: string | null): boolean {
  const key = `${UPDATE_GLOW_KEY}.${channel}`;
  let known = announcedHere.get(key) ?? null;
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null) known = readAnnounced(saved);
  } catch {
    // What this page remembers has to do.
  }
  if (known?.identity === identity) return false;
  if (known?.checkedAt && checkedAt && Date.parse(checkedAt) < Date.parse(known.checkedAt)) return false;
  const announced: Announced = { identity, checkedAt };
  announcedHere.set(key, announced);
  try {
    localStorage.setItem(key, JSON.stringify(announced));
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
  const { channel, checkedAt } = status;
  const identity = updateIdentity(status);
  const [glowing, setGlowing] = useState(false);
  useEffect(() => {
    const announce = () => {
      if (isDocumentVisible() && announceUpdate(channel, identity, checkedAt) && !prefersReducedMotion()) setGlowing(true);
    };
    announce();
    return onVisibilityChange(announce);
  }, [channel, identity, checkedAt]);
  return { glowing, onGlowEnd: () => setGlowing(false) };
}
