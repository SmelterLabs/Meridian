import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { dropIndexAt, dropIndicatorFor, moveKeyToIndex, type DropPlacement } from "./reorder";

/**
 * Reorder a vertical list from a drag handle, by pointer (mouse, touch, pen) or keyboard.
 *
 * - Pointer: press the handle and drag. The handle captures the pointer, so the drag keeps going
 *   outside the row, and the scrolling parent follows a drag held near its top or bottom edge.
 *   Pointer events are used, not HTML drag and drop, because a touch screen sends no drag events
 *   without a long press; the handle needs `touch-action: none` in CSS so a finger drags, not scrolls.
 * - Keyboard: activate the handle (Space or Enter) to pick the row up, Arrow Up/Down (Home/End) to
 *   choose its place, activate again to drop, Escape to cancel. Leaving the handle cancels.
 * - Every step is written to `announcement`, which the caller renders in a live region.
 *
 * Nothing is reordered until the drop: `onReorder` is called once, with the new order, and only
 * when the order changed. While a row is held it is moved with a transform and the rows it has
 * passed step aside by one row (rows are taken to be of one height), so the list reads in the
 * order a drop would give. Rows also carry `data-dragging` (`"pointer"` or `"keyboard"`) and
 * `data-drop-position`, the same attributes as the sidebar's pinned projects, for the caller's styles.
 */
export interface ReorderListOptions {
  readonly keys: readonly string[];
  readonly labelOf: (key: string) => string;
  readonly onReorder: (nextKeys: string[], movedKey: string) => void;
}

interface HeldRow {
  readonly key: string;
  readonly mode: "pointer" | "keyboard";
  /** Where the row would land if dropped now. */
  readonly index: number;
  /** How far the row has been dragged, for the pointer's lift. */
  readonly offsetY: number;
  /** The distance from one row's top to the next, measured at pick-up: how far a row steps aside. */
  readonly step: number;
}

interface PointerDrag {
  readonly pointerId: number;
  readonly startY: number;
  readonly scroller: ScrollParent | null;
  readonly startScrollTop: number;
  /** Where the other rows sat at pick-up, before any of them stepped aside. */
  readonly rects: readonly ({ top: number; height: number } | null)[];
  lastY: number;
  frame: number | null;
}

interface RowElement {
  getBoundingClientRect?: () => { top: number; height: number };
  scrollIntoView?: (options?: { block?: "nearest" }) => void;
  parentElement?: unknown;
}

interface ScrollParent {
  scrollTop: number;
  getBoundingClientRect: () => { top: number; bottom: number };
}

const EDGE_PX = 36;
const MAX_SCROLL_STEP = 14;

function findScrollParent(start: RowElement | null | undefined): ScrollParent | null {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return null;
  let node = (start?.parentElement ?? null) as (Element & ScrollParent) | null;
  while (node && typeof node.getBoundingClientRect === "function") {
    const overflowY = window.getComputedStyle(node).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement as (Element & ScrollParent) | null;
  }
  return null;
}

export function useReorderList({ keys, labelOf, onReorder }: ReorderListOptions) {
  const [heldState, setHeldState] = useState<HeldRow | null>(null);
  // A held row can leave the list under the pointer (a refused save takes back a row just added).
  // From that render on nothing is held; the effect below then clears what the drag left running.
  const held = heldState && keys.includes(heldState.key) ? heldState : null;
  const [announcement, setAnnouncement] = useState("");
  const heldRef = useRef<HeldRow | null>(null);
  const pointerRef = useRef<PointerDrag | null>(null);
  const rows = useRef(new Map<string, RowElement>());
  const handles = useRef(new Map<string, { focus?: () => void }>());
  const refocusKey = useRef<string | null>(null);
  const latest = useRef({ keys, labelOf, onReorder });
  latest.current = { keys, labelOf, onReorder };

  const setHeld = useCallback((next: HeldRow | null) => {
    heldRef.current = next;
    setHeldState(next);
  }, []);

  /** Every row's box, and the distance between neighbouring tops. Taken while no row is shifted. */
  const measure = (key: string) => {
    const list = latest.current.keys;
    const rects = list.map((entry) => rows.current.get(entry)?.getBoundingClientRect?.() ?? null);
    const at = list.indexOf(key);
    const own = rects[at];
    const neighbour = rects[at + 1] ?? rects[at - 1];
    const step = own && neighbour ? Math.abs(neighbour.top - own.top) : own?.height ?? 0;
    return { others: rects.filter((_, index) => index !== at), step };
  };

  const place = (index: number) => `position ${index + 1} of ${latest.current.keys.length}`;

  const stopPointer = useCallback(() => {
    const drag = pointerRef.current;
    pointerRef.current = null;
    if (drag?.frame != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(drag.frame);
  }, []);

  const cancel = useCallback(() => {
    const current = heldRef.current;
    if (!current) return false;
    stopPointer();
    setHeld(null);
    const { keys: list, labelOf: label } = latest.current;
    setAnnouncement(`Move cancelled. ${label(current.key)} stays at ${place(list.indexOf(current.key))}.`);
    return true;
  }, [setHeld, stopPointer]);

  const drop = useCallback(() => {
    const current = heldRef.current;
    if (!current) return;
    stopPointer();
    setHeld(null);
    const { keys: list, labelOf: label, onReorder: reorder } = latest.current;
    const from = list.indexOf(current.key);
    if (from < 0) return;
    if (current.mode === "keyboard") refocusKey.current = current.key;
    if (current.index === from) {
      if (current.mode === "keyboard") setAnnouncement(`${label(current.key)} dropped. It stays at ${place(from)}.`);
      return;
    }
    setAnnouncement(`${label(current.key)} moved to ${place(current.index)}.`);
    reorder(moveKeyToIndex(list, current.key, current.index), current.key);
  }, [setHeld, stopPointer]);

  // The held row is gone: no pointer-up, cancel or blur will come from it, so end the drag here.
  const heldRowGone = heldState !== null && held === null;
  useEffect(() => {
    if (!heldRowGone) return;
    stopPointer();
    setHeld(null);
    setAnnouncement("Move cancelled. That item is no longer in the list.");
  }, [heldRowGone, setHeld, stopPointer]);

  // The row's handle can lose focus when a drop moves its row in the page; give it back.
  useEffect(() => {
    const key = refocusKey.current;
    if (!key || heldRef.current) return;
    refocusKey.current = null;
    handles.current.get(key)?.focus?.();
  });

  // Escape cancels the move before anything around the list (a dialog, say) sees the key.
  const holding = held !== null;
  useEffect(() => {
    if (!holding || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !cancel()) return;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancel, holding]);

  useEffect(() => stopPointer, [stopPointer]);

  const updatePointer = useCallback(() => {
    const drag = pointerRef.current;
    const current = heldRef.current;
    if (!drag || !current) return;
    const scrolled = drag.scroller ? drag.scroller.scrollTop - drag.startScrollTop : 0;
    const rects = drag.rects.map((rect) => rect && { top: rect.top - scrolled, height: rect.height });
    setHeld({
      ...current,
      index: dropIndexAt(rects, drag.lastY),
      offsetY: drag.lastY - drag.startY + scrolled,
    });
  }, [setHeld]);

  const autoScroll = useCallback(() => {
    const drag = pointerRef.current;
    if (!drag) return;
    drag.frame = null;
    const scroller = drag.scroller;
    if (!scroller || typeof requestAnimationFrame !== "function") return;
    const box = scroller.getBoundingClientRect();
    const above = box.top + EDGE_PX - drag.lastY;
    const below = drag.lastY - (box.bottom - EDGE_PX);
    const step = above > 0 ? -Math.min(MAX_SCROLL_STEP, above / 2) : below > 0 ? Math.min(MAX_SCROLL_STEP, below / 2) : 0;
    if (step !== 0) {
      const before = scroller.scrollTop;
      scroller.scrollTop = before + step;
      if (scroller.scrollTop !== before) updatePointer();
    }
    drag.frame = requestAnimationFrame(autoScroll);
  }, [updatePointer]);

  const itemProps = (key: string) => {
    const indicator = held ? dropIndicatorFor(keys, held.key, held.index) : null;
    const placement: DropPlacement | undefined = indicator?.key === key ? indicator.placement : undefined;
    const lifted = held?.key === key;
    // The held row follows the pointer (or sits at its new place, by keyboard); the rows it has
    // passed step aside, so the list already reads in the order a drop would give.
    let shift = 0;
    if (held) {
      const from = keys.indexOf(held.key);
      const at = keys.indexOf(key);
      if (lifted) shift = held.mode === "pointer" ? held.offsetY : (held.index - from) * held.step;
      else if (from < at && at <= held.index) shift = -held.step;
      else if (held.index <= at && at < from) shift = held.step;
    }
    const style: CSSProperties | undefined = shift !== 0 ? { transform: `translateY(${shift}px)` } : undefined;
    return {
      ref: (element: unknown) => {
        if (element) rows.current.set(key, element as RowElement);
        else rows.current.delete(key);
      },
      "data-dragging": lifted ? held.mode : undefined,
      "data-drop-position": placement,
      style,
    };
  };

  const handleProps = (key: string) => ({
    ref: (element: unknown) => {
      if (element) handles.current.set(key, element as { focus?: () => void });
      else handles.current.delete(key);
    },
    "aria-pressed": held?.key === key && held.mode === "keyboard",
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (heldRef.current || (event.pointerType === "mouse" && event.button !== 0)) return;
      const index = latest.current.keys.indexOf(key);
      if (index < 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const scroller = findScrollParent(rows.current.get(key));
      const { others, step } = measure(key);
      pointerRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        scroller,
        startScrollTop: scroller?.scrollTop ?? 0,
        rects: others,
        lastY: event.clientY,
        frame: null,
      };
      setHeld({ key, mode: "pointer", index, offsetY: 0, step });
      if (scroller && typeof requestAnimationFrame === "function") {
        pointerRef.current.frame = requestAnimationFrame(autoScroll);
      }
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      const drag = pointerRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.lastY = event.clientY;
      updatePointer();
    },
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
      const drag = pointerRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.lastY = event.clientY;
      updatePointer();
      drop();
    },
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => {
      if (pointerRef.current?.pointerId === event.pointerId) cancel();
    },
    // The browser can take the pointer away with no pointer-up or cancel (the window loses focus with
    // the button held). After a normal drop this finds no drag left, because the drop cleared it first.
    onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => {
      if (pointerRef.current?.pointerId === event.pointerId) cancel();
    },
    // Space, Enter and a screen reader's own "activate" all arrive as a click with no pointer behind it.
    onClick: (event: ReactMouseEvent<HTMLElement>) => {
      if (event.detail !== 0) return;
      const current = heldRef.current;
      if (current?.mode === "pointer") return;
      if (current) {
        drop();
        return;
      }
      const { keys: list, labelOf: label } = latest.current;
      const index = list.indexOf(key);
      if (index < 0) return;
      setHeld({ key, mode: "keyboard", index, offsetY: 0, step: measure(key).step });
      setAnnouncement(
        `Picked up ${label(key)}, ${place(index)}. Use the arrow keys to move, Space to drop, Escape to cancel.`,
      );
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      const current = heldRef.current;
      if (!current || current.key !== key) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (current.mode !== "keyboard") return;
      const last = latest.current.keys.length - 1;
      const next = event.key === "ArrowUp" ? current.index - 1
        : event.key === "ArrowDown" ? current.index + 1
        : event.key === "Home" ? 0
        : event.key === "End" ? last
        : null;
      if (next === null) return;
      event.preventDefault();
      const index = Math.max(0, Math.min(last, next));
      if (index === current.index) return;
      setHeld({ ...current, index });
      setAnnouncement(`${latest.current.labelOf(key)}, ${place(index)}.`);
      const indicator = dropIndicatorFor(latest.current.keys, key, index);
      rows.current.get(indicator?.key ?? key)?.scrollIntoView?.({ block: "nearest" });
    },
    onBlur: () => {
      if (heldRef.current?.key === key && heldRef.current.mode === "keyboard") cancel();
    },
  });

  return {
    /** The key of the row being moved, if any. */
    heldKey: held?.key ?? null,
    /** The order a drop would give right now; `keys` itself while nothing is held. */
    previewKeys: held ? moveKeyToIndex(keys, held.key, held.index) : keys,
    /** Text for a live region: what was picked up, where it is, where it landed. */
    announcement,
    itemProps,
    handleProps,
  };
}
