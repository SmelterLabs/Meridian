/** A phone- or tablet-sized window, or a screen whose main pointer is a finger. */
export const SMALL_OR_TOUCH_QUERY = "(max-width: 900px), (pointer: coarse)";

/**
 * True on a phone or tablet. Read once at start: it decides whether the terminal cockpit waits to be
 * opened before it mounts (`Shell`), and a cockpit that has mounted stays mounted.
 */
export function isSmallOrTouchScreen(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(SMALL_OR_TOUCH_QUERY).matches;
  } catch {
    return false;
  }
}
