/**
 * The left rail's width (the maintainer, 2026-09-23): dragged on its right edge,
 * remembered in localStorage, clamped between the stock width and 40% of the
 * window. The stage takes the rest; tiles re-tidy when the drag ends.
 */
export const RAIL_WIDTH_KEY = "meridian.rail.width";
export const RAIL_MIN_WIDTH = 228;
export const RAIL_MAX_FRACTION = 0.4;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function railMaxWidth(windowWidth: number): number {
  return Math.max(RAIL_MIN_WIDTH, Math.floor(windowWidth * RAIL_MAX_FRACTION));
}

export function clampRailWidth(width: number, windowWidth: number): number {
  if (!Number.isFinite(width)) return RAIL_MIN_WIDTH;
  return Math.min(railMaxWidth(windowWidth), Math.max(RAIL_MIN_WIDTH, Math.round(width)));
}

function storageOrNull(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readRailWidth(windowWidth: number, storage?: StorageLike): number {
  try {
    const raw = storageOrNull(storage)?.getItem(RAIL_WIDTH_KEY);
    const parsed = raw ? Number(raw) : Number.NaN;
    return clampRailWidth(parsed, windowWidth);
  } catch {
    return RAIL_MIN_WIDTH;
  }
}

export function writeRailWidth(width: number, storage?: StorageLike): void {
  try {
    storageOrNull(storage)?.setItem(RAIL_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // storage blocked: the width simply does not persist
  }
}
