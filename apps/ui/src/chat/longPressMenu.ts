import { useEffect, type RefObject } from "react";
import { isPhoneScreen } from "../smallScreen";

/** How long a finger rests before it counts as a long press. A browser that sends its own event does so sooner. */
export const LONG_PRESS_MS = 600;
/** A finger that travels further than this is scrolling, not pressing. */
export const LONG_PRESS_SLOP_PX = 10;

/**
 * A held finger in place of a right-click, for a list whose rows answer `contextmenu`.
 *
 * A phone has no right button, and whether a long press sends `contextmenu` is the browser's choice:
 * some do, some never do. Without it, an action that exists only in a row's menu (Rename) is out of
 * reach. So a finger that rests on the list for `LONG_PRESS_MS` without moving sends the event itself,
 * at the finger, to whatever is under it: the rows' own handlers open the same themed menu a
 * right-click does, and nothing about the menus is written twice.
 *
 * - A browser that sends the event on its own does it first; this one then stands down.
 * - The press that opened the menu must not also press the row: the lift that ends it is swallowed.
 * - A text field keeps the browser's own long press (select, paste).
 * - Phone width only. A wider touch screen is left exactly as it was.
 *
 * Returns the function that takes the listeners off again.
 */
export function installLongPressMenu(root: HTMLElement): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let start: { x: number; y: number; target: EventTarget | null } | null = null;
  let opened = false;

  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    start = null;
  };
  const onStart = (event: TouchEvent) => {
    cancel();
    opened = false;
    if (event.touches.length !== 1 || !isPhoneScreen()) return;
    const target = event.target as Element | null;
    if (target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
    const touch = event.touches[0]!;
    start = { x: touch.clientX, y: touch.clientY, target };
    timer = setTimeout(() => {
      timer = null;
      const at = start;
      if (!at?.target) return;
      opened = true;
      at.target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2 }));
    }, LONG_PRESS_MS);
  };
  const onMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!start || !touch) return;
    if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_SLOP_PX) cancel();
  };
  const onEnd = (event: TouchEvent) => {
    cancel();
    // The menu is open: the lift must not become a click on the row under the finger.
    if (opened && event.cancelable) event.preventDefault();
  };
  // The browser's own long press arrived first (or ours just did): one menu is enough.
  const onContextMenu = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const onClick = (event: MouseEvent) => {
    if (!opened) return;
    opened = false;
    event.preventDefault();
    event.stopPropagation();
  };

  root.addEventListener("touchstart", onStart, { passive: true });
  root.addEventListener("touchmove", onMove, { passive: true });
  root.addEventListener("touchend", onEnd, { passive: false });
  root.addEventListener("touchcancel", cancel);
  root.addEventListener("contextmenu", onContextMenu, true);
  root.addEventListener("click", onClick, true);
  return () => {
    cancel();
    root.removeEventListener("touchstart", onStart);
    root.removeEventListener("touchmove", onMove);
    root.removeEventListener("touchend", onEnd);
    root.removeEventListener("touchcancel", cancel);
    root.removeEventListener("contextmenu", onContextMenu, true);
    root.removeEventListener("click", onClick, true);
  };
}

/** `installLongPressMenu` for the element a ref holds, for as long as the component is mounted. */
export function useLongPressMenu(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = ref.current;
    if (!root || typeof root.addEventListener !== "function") return;
    return installLongPressMenu(root);
  }, [ref]);
}
