/**
 * Remembers that the low-free-space banner was dismissed, across page reloads.
 *
 * The dismissal is keyed to the free-space reading at the moment it was
 * dismissed: the banner stays hidden while free space hovers around that
 * reading, and comes back once it has dropped a further step below it, because
 * that is new information. The record is dropped when the warning clears, so a
 * warning that comes back later is shown again.
 */
export const DISK_WARNING_DISMISSED_KEY = "meridian.diskWarning.dismissedFreeBytes";

const GIB = 1024 ** 3;
/** Free space must fall this far below the dismissed reading before the banner returns. */
export const DISK_WARNING_RESHOW_DROP_BYTES = 10 * GIB;

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storageOrNull(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Free-space reading (bytes) at the last dismissal, or null when not dismissed. */
export function readDismissedFreeBytes(storage?: StorageLike): number | null {
  try {
    const raw = storageOrNull(storage)?.getItem(DISK_WARNING_DISMISSED_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function writeDismissedFreeBytes(freeBytes: number, storage?: StorageLike): void {
  try {
    storageOrNull(storage)?.setItem(DISK_WARNING_DISMISSED_KEY, String(Math.max(0, Math.floor(freeBytes))));
  } catch {
    // Storage unavailable or full: the dismissal still holds for this page.
  }
}

export function clearDismissedFreeBytes(storage?: StorageLike): void {
  try {
    storageOrNull(storage)?.removeItem(DISK_WARNING_DISMISSED_KEY);
  } catch {
    // Nothing to clear.
  }
}

/**
 * How far free space must fall below a dismissed reading before the banner
 * returns: 10 GiB, or half the reading when that is smaller, so a small drive
 * dismissed at a few GB free can still warn again.
 */
export function reshowDropBytes(dismissedFreeBytes: number): number {
  return Math.min(DISK_WARNING_RESHOW_DROP_BYTES, dismissedFreeBytes / 2);
}

/** True while a dismissal at `dismissedFreeBytes` still hides a warning at `freeBytes`. */
export function isDismissalActive(dismissedFreeBytes: number | null, freeBytes: number): boolean {
  if (dismissedFreeBytes === null) return false;
  if (dismissedFreeBytes <= 0) return true;
  return freeBytes > dismissedFreeBytes - reshowDropBytes(dismissedFreeBytes);
}
