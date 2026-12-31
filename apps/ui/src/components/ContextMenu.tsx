import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { OVERFLOW_MENU_LAYER_ATTR } from "../mc/overflowMenu";
import "./contextMenu.css";

/**
 * Meridian's themed right-click menu.
 *
 * A caller passes a list of items and never writes menu markup:
 *
 * ```tsx
 * const menu = useContextMenu();
 * <li onContextMenu={(event) => menu.open(event, [
 *   { label: "Rename", shortcut: "F2", onSelect: rename },
 *   { divider: true },
 *   { label: "Delete…", danger: true, disabled: !canDelete, onSelect: remove },
 * ])}>…</li>
 * {menu.element}
 * ```
 *
 * `open` decides, through `shouldOpenThemedContextMenu`, whether the themed menu or the browser's own menu
 * answers the right-click. No caller repeats that check. A menu button can use the same component through
 * `openAt(button, items)`, which places the menu under the button and closes it again on a second click.
 */

/** One actionable row of the menu. */
export type ContextMenuAction = {
  /** Stable within one menu. Defaults to the item's position. */
  key?: string;
  label: string;
  /** Decorative; shown before the label. */
  icon?: ReactNode;
  /** Right-aligned hint such as "Ctrl+Q". Display only: the menu does not bind the key. */
  shortcut?: string;
  /** Shown greyed and announced as unavailable; arrow keys skip it and a click does nothing. */
  disabled?: boolean;
  /** A destructive action. */
  danger?: boolean;
  /** One of a two-way or longer choice: `true` is what it is now. Drawn as a check mark and read out as chosen. */
  checked?: boolean;
  onSelect: () => void;
};

function CheckMark() {
  return (
    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 6.5l2.4 2.4 4.6-5.3" />
    </svg>
  );
}

/** A line between sections. */
export type ContextMenuDivider = { divider: true; key?: string };

export type ContextMenuItem = ContextMenuAction | ContextMenuDivider;

export function isContextMenuDivider(item: ContextMenuItem): item is ContextMenuDivider {
  return (item as ContextMenuDivider).divider === true;
}

/** A list built from sections, joined by dividers. A missing item is skipped and an empty section leaves no
 *  divider behind, so a caller can write `condition && item` for an action that is not always there. */
export function menuSections(...groups: Array<Array<ContextMenuAction | false | null | undefined>>): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  groups.forEach((group, index) => {
    const actions = group.filter((item): item is ContextMenuAction => Boolean(item));
    if (actions.length === 0) return;
    if (items.length > 0) items.push({ divider: true, key: `divider-${index}` });
    items.push(...actions);
  });
  return items;
}

/* ---------- Pass-through: themed menu or the browser's own ---------- */

type PassThroughEvent = {
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
};

/**
 * Whether a `contextmenu` event should open the themed menu. False means: do nothing and let the event through.
 *
 * - Shift held: the browser's own menu, so Inspect stays reachable everywhere.
 * - Target inside a terminal (`.xterm`): terminals answer a right-click themselves (copy or paste).
 * - Already handled: a menu nested inside another menu's region opens once, for the innermost handler.
 */
export function shouldOpenThemedContextMenu(event: PassThroughEvent): boolean {
  if (event.shiftKey) return false;
  if (event.defaultPrevented) return false;
  const target = event.target as { closest?: (selector: string) => unknown } | null | undefined;
  if (target && typeof target.closest === "function" && target.closest(".xterm")) return false;
  return true;
}

/* ---------- Placement ---------- */

/** Minimum distance the menu keeps from every viewport edge. */
export const CONTEXT_MENU_EDGE = 8;

export type ContextMenuAnchor = { left: number; top: number; right: number; bottom: number };
export type ContextMenuPlacement = { left: number; top: number; maxHeight: number };

/**
 * Where the menu goes, in viewport coordinates. The anchor is the pointer position (a rectangle of no size) or
 * the rectangle of the button that opened the menu.
 *
 * The menu opens to the right of and below the anchor. If it would cross the right edge it opens to the left of
 * the anchor instead, and if it would cross the bottom edge it opens above. Whatever still does not fit is
 * clamped onto the screen, and a menu taller than the viewport is capped at `maxHeight` and scrolls.
 */
export function placeContextMenu(
  anchor: ContextMenuAnchor,
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): ContextMenuPlacement {
  const edge = CONTEXT_MENU_EDGE;
  const maxHeight = Math.max(0, viewport.height - edge * 2);
  const height = Math.min(menu.height, maxHeight);

  const maxLeft = viewport.width - edge - menu.width;
  let left = anchor.left;
  if (left > maxLeft) left = anchor.right - menu.width;
  left = maxLeft < edge ? edge : Math.min(Math.max(left, edge), maxLeft);

  const maxTop = viewport.height - edge - height;
  let top = anchor.bottom;
  if (top > maxTop) top = anchor.top - height;
  top = maxTop < edge ? edge : Math.min(Math.max(top, edge), maxTop);

  return { left, top, maxHeight };
}

/* ---------- Keyboard ---------- */

/**
 * The item a navigation key lands on, or -1 when no item can take focus. Dividers and disabled items are
 * skipped and the ends wrap. `from` is the focused item's index, or -1 when focus is on the menu itself.
 */
export function nextContextMenuIndex(
  items: readonly ContextMenuItem[],
  from: number,
  move: "next" | "previous" | "first" | "last",
): number {
  const enabled: number[] = [];
  items.forEach((item, index) => {
    if (!isContextMenuDivider(item) && !item.disabled) enabled.push(index);
  });
  if (enabled.length === 0) return -1;
  if (move === "first") return enabled[0];
  if (move === "last") return enabled[enabled.length - 1];
  if (move === "next") return enabled.find((index) => index > from) ?? enabled[0];
  const before = enabled.filter((index) => index < from);
  return from < 0 || before.length === 0 ? enabled[enabled.length - 1] : before[before.length - 1];
}

/* ---------- One menu at a time ---------- */

/** Closes the menu that `useContextMenu` has open now, whichever component owns it. */
let closeOpenMenu: (() => void) | null = null;

/** The menu that is on screen now, with the dismissal that also gives focus back. */
let mountedMenu: { element: { contains?: (node: any) => boolean }; dismiss: () => void } | null = null;

/** Closes any open themed context menu and returns focus to where it was. True when one was open. */
export function closeContextMenu(): boolean {
  if (mountedMenu) {
    mountedMenu.dismiss();
    return true;
  }
  if (closeOpenMenu) {
    closeOpenMenu();
    return true;
  }
  return false;
}

/**
 * Whether `node` is inside the open menu. A modal's focus trap asks this before it pulls focus back into its
 * dialog: the menu is rendered outside the dialog's element, and focus inside it has not escaped.
 */
export function isInsideContextMenu(node: unknown): boolean {
  return Boolean(node && mountedMenu?.element.contains?.(node));
}

/* ---------- The component ---------- */

type FocusTarget = { focus?: (options?: { preventScroll?: boolean }) => void; isConnected?: boolean };

export type ContextMenuProps = {
  items: readonly ContextMenuItem[];
  /** Pointer position, or the rectangle of the button the menu hangs from, in viewport coordinates. */
  anchor: ContextMenuAnchor;
  /** Called for every dismissal, including after an item is chosen. */
  onClose: () => void;
  /** Accessible name of the menu. */
  ariaLabel?: string;
  /** Put focus on the first enabled item instead of on the menu. For a menu opened from the keyboard. */
  focusFirst?: boolean;
  /** Where the menu is rendered. Defaults to the document body. */
  container?: Element | null;
  /** Takes focus back when the menu closes. Defaults to whatever had focus when the menu mounted. */
  restoreFocusTo?: FocusTarget | null;
  /** The button the menu hangs from. A press on it is left to the button, whose click closes the menu. */
  anchorElement?: { contains?: (node: any) => boolean } | null;
};

/**
 * The open menu. Mounted means open: the owner unmounts it in `onClose`. Most callers use `useContextMenu`
 * and never render this directly.
 */
export function ContextMenu({
  items,
  anchor,
  onClose,
  ariaLabel = "Context menu",
  focusFirst = false,
  container,
  restoreFocusTo,
  anchorElement,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef(new Map<number, HTMLElement>());
  const [activeIndex, setActiveIndex] = useState(-1);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // The element to hand focus back to is read once, before focus moves into the menu.
  const restoreRef = useRef<FocusTarget | null | undefined>(undefined);
  if (restoreRef.current === undefined) {
    restoreRef.current =
      restoreFocusTo ?? (typeof document === "undefined" ? null : (document.activeElement as FocusTarget | null));
  }

  const dismiss = useCallback(() => {
    const target = restoreRef.current;
    // Focus goes back before the owner hears of the close, so an action that moves focus itself (a rename box)
    // has the last word. preventScroll: a dismissal caused by scrolling must not scroll the page back.
    if (target && target.isConnected !== false) {
      try {
        target.focus?.({ preventScroll: true });
      } catch {
        /* An element that can no longer take focus is not an error. */
      }
    }
    onCloseRef.current();
  }, []);

  // Place the menu from its measured size, before paint. It is rendered hidden at the origin first.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const view = menu.ownerDocument?.defaultView;
    const rect = menu.getBoundingClientRect?.();
    if (!view || !rect) return;
    const placement = placeContextMenu(anchor, rect, { width: view.innerWidth, height: view.innerHeight });
    menu.style.left = `${placement.left}px`;
    menu.style.top = `${placement.top}px`;
    menu.style.maxHeight = `${placement.maxHeight}px`;
    menu.style.visibility = "visible";
  }, [anchor.left, anchor.top, anchor.right, anchor.bottom, items]);

  // A new position is a new menu: focus starts again at the top.
  useLayoutEffect(() => {
    const first = focusFirst ? nextContextMenuIndex(items, -1, "first") : -1;
    setActiveIndex(first);
    const target = first >= 0 ? itemRefs.current.get(first) : menuRef.current;
    target?.focus?.({ preventScroll: true });
    // Only the anchor restarts focus; a re-render with fresh item closures must not move it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor.left, anchor.top, anchor.right, anchor.bottom, focusFirst]);

  // Every way out that is not a key or an item: a press outside, a scroll, the window losing focus, a resize.
  useEffect(() => {
    const menu = menuRef.current;
    const doc = menu?.ownerDocument;
    const view = doc?.defaultView;
    if (!menu || !doc) return;
    const inside = (event: Event) => {
      const target = event.target as Node | null;
      return Boolean(target && typeof menu.contains === "function" && menu.contains(target));
    };
    const onPointerDown = (event: Event) => {
      if (inside(event)) return;
      // A press on the button the menu hangs from is the button's to answer: dismissing here would let the
      // click that follows open the menu again.
      if (anchorElement?.contains?.(event.target)) return;
      dismiss();
    };
    // A menu taller than the viewport scrolls; only scrolling something else closes it.
    const onScroll = (event: Event) => {
      if (!inside(event)) dismiss();
    };
    const onAway = () => dismiss();
    const mounted = { element: menu, dismiss };
    mountedMenu = mounted;
    // Capture, so a handler that stops the event underneath cannot keep the menu open. The options are an
    // object in both calls: the add and the remove must name the same listener.
    const capture = { capture: true };
    doc.addEventListener("pointerdown", onPointerDown, capture);
    doc.addEventListener("scroll", onScroll, capture);
    view?.addEventListener("blur", onAway);
    view?.addEventListener("resize", onAway);
    return () => {
      if (mountedMenu === mounted) mountedMenu = null;
      doc.removeEventListener("pointerdown", onPointerDown, capture);
      doc.removeEventListener("scroll", onScroll, capture);
      view?.removeEventListener("blur", onAway);
      view?.removeEventListener("resize", onAway);
    };
    // The container too: a menu moved into another layer is a new element.
  }, [dismiss, container, anchorElement]);

  const focusItem = (index: number) => {
    setActiveIndex(index);
    const target = index >= 0 ? itemRefs.current.get(index) : menuRef.current;
    target?.focus?.({ preventScroll: false });
  };

  const activate = (item: ContextMenuAction) => {
    if (item.disabled) return;
    dismiss();
    item.onSelect();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    switch (event.key) {
      case "Escape":
        handled();
        dismiss();
        return;
      case "Tab":
        // Tab is not a menu key: it closes the menu and focus returns to where it was.
        handled();
        dismiss();
        return;
      case "ArrowDown":
        handled();
        focusItem(nextContextMenuIndex(items, activeIndex, "next"));
        return;
      case "ArrowUp":
        handled();
        focusItem(nextContextMenuIndex(items, activeIndex, "previous"));
        return;
      case "Home":
        handled();
        focusItem(nextContextMenuIndex(items, activeIndex, "first"));
        return;
      case "End":
        handled();
        focusItem(nextContextMenuIndex(items, activeIndex, "last"));
        return;
      case "Enter":
      case " ": {
        handled();
        const item = activeIndex >= 0 ? items[activeIndex] : undefined;
        if (item && !isContextMenuDivider(item)) activate(item);
        return;
      }
      default:
        return;
    }
  };

  // React events bubble through a portal to the component that rendered it. A click or right-click on the menu
  // must not reach the row underneath, which would select it or open the menu again.
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  const hasIcons = items.some((item) => !isContextMenuDivider(item) && (item.icon != null || item.checked !== undefined));

  const menu = (
    <div
      ref={menuRef}
      className="ctx-menu"
      role="menu"
      aria-label={ariaLabel}
      aria-orientation="vertical"
      tabIndex={-1}
      data-icons={hasIcons ? "true" : undefined}
      style={{ left: 0, top: 0, visibility: "hidden" }}
      onKeyDown={onKeyDown}
      onClick={stop}
      onMouseDown={stop}
      onPointerDown={stop}
      onDoubleClick={stop}
      onDragStart={stop}
      onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
        event.stopPropagation();
        // The themed menu has no menu of its own; Shift still reaches the browser's.
        if (!event.shiftKey) event.preventDefault();
      }}
    >
      {items.map((item, index) => {
        if (isContextMenuDivider(item)) {
          return <div key={item.key ?? `divider-${index}`} className="ctx-menu-divider" role="separator" />;
        }
        const disabled = Boolean(item.disabled);
        return (
          <div
            key={item.key ?? `item-${index}`}
            ref={(element) => {
              if (element) itemRefs.current.set(index, element);
              else itemRefs.current.delete(index);
            }}
            className="ctx-menu-item"
            role={item.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={item.checked}
            tabIndex={-1}
            aria-disabled={disabled ? true : undefined}
            data-danger={item.danger ? "true" : undefined}
            data-active={index === activeIndex ? "true" : undefined}
            onClick={(event) => {
              event.stopPropagation();
              activate(item);
            }}
            onPointerMove={() => {
              // The pointer and the arrow keys share one highlight.
              if (!disabled && index !== activeIndex) focusItem(index);
            }}
          >
            {hasIcons ? (
              <span className="ctx-menu-icon" aria-hidden="true">
                {item.checked ? <CheckMark /> : item.icon}
              </span>
            ) : null}
            <span className="ctx-menu-label">{item.label}</span>
            {item.shortcut ? <span className="ctx-menu-shortcut">{item.shortcut}</span> : null}
          </div>
        );
      })}
    </div>
  );

  const target = container ?? (typeof document === "undefined" ? null : document.body);
  return target ? createPortal(menu, target) : menu;
}

/* ---------- The hook callers use ---------- */

type OpenEvent = PassThroughEvent & {
  clientX: number;
  clientY: number;
  /** 0 for a menu asked for from the keyboard, 2 for the right mouse button. */
  button?: number;
  preventDefault: () => void;
};

type AnchorElement = {
  getBoundingClientRect: () => ContextMenuAnchor;
  contains?: (node: any) => boolean;
};

type OpenState = {
  items: readonly ContextMenuItem[];
  anchor: ContextMenuAnchor;
  focusFirst: boolean;
  container: Element | null;
  restoreFocusTo: FocusTarget | null;
  /** Set for a menu opened with `openAt`. */
  anchorElement: AnchorElement | null;
  ariaLabel?: string;
};

export type ContextMenuController = {
  /**
   * Answer a `contextmenu` event. Returns true when the themed menu opened; false when the event was left to
   * the browser or a terminal (see `shouldOpenThemedContextMenu`) or there was nothing to show.
   */
  open: (event: OpenEvent, items: readonly ContextMenuItem[], ariaLabel?: string) => boolean;
  /** Open the same menu under a button, for a row's "more actions" control. Called again for the button whose
   *  menu is open, it closes the menu: the button is a toggle. */
  openAt: (element: AnchorElement, items: readonly ContextMenuItem[], ariaLabel?: string) => void;
  close: () => void;
  isOpen: boolean;
  /** Render this once, anywhere in the component. It is null while the menu is closed. */
  element: ReactNode;
};

/**
 * The layer a menu opened from `origin` is rendered into: the modal overlay that contains it, if any, else the
 * body of its own document. A modal makes everything outside itself inert, so a menu left on the body would be
 * visible and dead; the overlay is marked with the attribute the overflow menu already uses for this.
 */
function menuContainerFor(origin: unknown): Element | null {
  const node = origin as { closest?: (selector: string) => Element | null; ownerDocument?: Document } | null;
  const layer = typeof node?.closest === "function" ? node.closest(`[${OVERFLOW_MENU_LAYER_ATTR}]`) : null;
  return layer ?? node?.ownerDocument?.body ?? null;
}

/**
 * What had focus when the right mouse button went down. A browser moves focus on the press, before it sends
 * `contextmenu`, so by the time a menu opens `activeElement` is already the row that was clicked or the page.
 * This is the element Escape has to give focus back to.
 */
let focusBeforeRightPress: FocusTarget | null = null;
const watchedDocuments = new WeakSet<object>();

/** Starts recording, once per document, what has focus at each right-button press. */
function watchFocusBeforeRightPress(doc: Document | null | undefined): void {
  if (!doc || watchedDocuments.has(doc) || typeof doc.addEventListener !== "function") return;
  watchedDocuments.add(doc);
  doc.addEventListener(
    "pointerdown",
    (event) => {
      if ((event as PointerEvent).button !== 2) return;
      // A press while a menu is open: focus is inside that menu, and the element to return to is still the
      // one recorded when it opened.
      if (closeOpenMenu) return;
      focusBeforeRightPress = doc.activeElement as FocusTarget | null;
    },
    { capture: true },
  );
}

function focusedElement(origin: unknown, rightButton: boolean): FocusTarget | null {
  const doc = (origin as { ownerDocument?: Document } | null)?.ownerDocument ?? (typeof document === "undefined" ? null : document);
  const pressed = focusBeforeRightPress as (FocusTarget & { ownerDocument?: unknown }) | null;
  if (rightButton && pressed && pressed.isConnected !== false && pressed.ownerDocument === doc) return pressed;
  return (doc?.activeElement as FocusTarget | null) ?? null;
}

export function useContextMenu(): ContextMenuController {
  const [state, setState] = useState<OpenState | null>(null);
  const stateRef = useRef<OpenState | null>(null);
  stateRef.current = state;

  const close = useCallback(() => {
    if (closeOpenMenu === close) closeOpenMenu = null;
    setState(null);
  }, []);

  useEffect(() => {
    watchFocusBeforeRightPress(typeof document === "undefined" ? null : document);
    return () => {
      if (closeOpenMenu === close) closeOpenMenu = null;
    };
  }, [close]);

  const show = useCallback(
    (origin: unknown, rightButton: boolean, next: Omit<OpenState, "container" | "restoreFocusTo">) => {
      // Another component's menu closes. This component's own menu, if open, is moved: it keeps the element it
      // will hand focus back to, because focus is inside the menu now.
      if (closeOpenMenu && closeOpenMenu !== close) closeOpenMenu();
      closeOpenMenu = close;
      const current = stateRef.current;
      const restoreFocusTo = current ? current.restoreFocusTo : focusedElement(origin, rightButton);
      // A right press while this menu is open is not recorded (focus is in the menu), so the menu that
      // press opens next reads this.
      focusBeforeRightPress = restoreFocusTo;
      setState({ ...next, container: menuContainerFor(origin), restoreFocusTo });
    },
    [close],
  );

  const open = useCallback<ContextMenuController["open"]>(
    (event, items, ariaLabel) => {
      if (!shouldOpenThemedContextMenu(event)) return false;
      if (!items.some((item) => !isContextMenuDivider(item))) return false;
      event.preventDefault();
      show(event.target, event.button === 2, {
        items,
        ariaLabel,
        anchorElement: null,
        anchor: { left: event.clientX, top: event.clientY, right: event.clientX, bottom: event.clientY },
        focusFirst: event.button !== 2,
      });
      return true;
    },
    [show],
  );

  const openAt = useCallback<ContextMenuController["openAt"]>(
    (element, items, ariaLabel) => {
      if (stateRef.current?.anchorElement === element) {
        close();
        return;
      }
      if (!items.some((item) => !isContextMenuDivider(item))) return;
      const rect = element.getBoundingClientRect();
      show(element, false, {
        items,
        ariaLabel,
        anchorElement: element,
        anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        focusFirst: true,
      });
    },
    [show, close],
  );

  const element = useMemo(
    () =>
      state ? (
        <ContextMenu
          items={state.items}
          anchor={state.anchor}
          ariaLabel={state.ariaLabel}
          focusFirst={state.focusFirst}
          container={state.container}
          restoreFocusTo={state.restoreFocusTo}
          anchorElement={state.anchorElement}
          onClose={close}
        />
      ) : null,
    [state, close],
  );

  return { open, openAt, close, isOpen: state !== null, element };
}
