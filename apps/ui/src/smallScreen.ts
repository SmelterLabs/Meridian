import { useSyncExternalStore } from "react";

function matches(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** A phone- or tablet-sized window, or a screen whose main pointer is a finger. */
export const SMALL_OR_TOUCH_QUERY = "(max-width: 900px), (pointer: coarse)";

/**
 * True on a phone or tablet. Read once at start: it decides whether the terminal cockpit waits to be
 * opened before it mounts (`Shell`), and a cockpit that has mounted stays mounted.
 */
export function isSmallOrTouchScreen(): boolean {
  return matches(SMALL_OR_TOUCH_QUERY);
}

/** A screen whose main pointer is a finger, at any width. */
export const TOUCH_QUERY = "(pointer: coarse)";

/**
 * A phone: too narrow for two panes side by side, or a touch screen too short for them (a phone on its
 * side, where three panes share a strip 360px tall). The stylesheets' phone rules use the same words.
 * No tablet is that short, and a desktop window that is has a mouse.
 */
export const PHONE_QUERY = "(max-width: 600px), (max-height: 480px) and (pointer: coarse)";

/** True while the window is phone-width. Read when asked: a window can be resized across the line. */
export function isPhoneScreen(): boolean {
  return matches(PHONE_QUERY);
}

/**
 * True where choosing a file goes through the device's own chooser: a phone-width window, or a finger for a
 * pointer (a tablet). Read when asked, like `isPhoneScreen`.
 */
export function isPhoneOrTouchScreen(): boolean {
  return matches(PHONE_QUERY) || matches(TOUCH_QUERY);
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
