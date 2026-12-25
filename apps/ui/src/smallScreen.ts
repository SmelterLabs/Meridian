import { useSyncExternalStore } from "react";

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

/** A phone: too narrow for two panes side by side. The stylesheet's phone rules use the same width. */
export const PHONE_QUERY = "(max-width: 600px)";

/** True while the window is phone-width. Read when asked: a window can be resized across the line. */
export function isPhoneScreen(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(PHONE_QUERY).matches;
  } catch {
    return false;
  }
}

function subscribePhoneScreen(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  try {
    const query = window.matchMedia(PHONE_QUERY);
    if (typeof query.addEventListener !== "function") return () => {};
    query.addEventListener("change", listener);
    return () => query.removeEventListener("change", listener);
  } catch {
    return () => {};
  }
}

/**
 * True while the window is phone-width, and again false when it is widened past the line. For a
 * component whose phone layout is a different arrangement of elements, not only different sizes.
 */
export function usePhoneScreen(): boolean {
  return useSyncExternalStore(subscribePhoneScreen, isPhoneScreen, () => false);
}
