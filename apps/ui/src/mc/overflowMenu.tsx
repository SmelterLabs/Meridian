import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
// Side-effect import ON PURPOSE, and deliberately NOT missionControl.css: the
// menu renders in the rail, in the projects list and in the worker roster
// dialog, and its styles must travel with it wherever it is imported.
import "./overflowMenu.css";

/** The visible name of every overflow trigger. Destructive actions are allowed
 *  to be one click away, but never behind an unlabeled glyph. */
export const OVERFLOW_MENU_LABEL = "More actions";

export type OverflowAction = {
  /** Stable within one menu; also forms the item's data-testid. */
  key: string;
  /**
   * Self-describing label. It carries the contrast clause ("— keeps the work
   * running") because the label is the only thing a screen reader announces
   * for a menu item; the hint below it is supporting detail, not the meaning.
   */
  label: string;
  /** Full sentence shown under the label and as the title attribute. */
  hint?: string;
  onSelect: () => void;
  /**
   * Rendered aria-disabled rather than disabled: a refused action must stay
   * reachable by keyboard so the reason is announced, instead of the item
   * silently vanishing from the menu.
   */
  disabled?: boolean;
  /** Why the action is refused. Replaces the hint while disabled. */
  disabledReason?: string;
  /** Irreversible — removes a seat, a project, or files on disk. */
  danger?: boolean;
};

export type OverflowMenuOptions = {
  /** Unique per rendered menu; the trigger and menu ids derive from it. */
  id: string;
  /** Accessible name, e.g. "More actions for Worker 5". */
  ariaLabel: string;
  open: boolean;
  /** Item index that should hold focus, or -1 for "opened by pointer". */
  activeIndex: number;
  actions: OverflowAction[];
  /** Open the menu, focusing `index` (-1 = focus nothing). */
  onOpen: (index: number) => void;
  onClose: () => void;
  onActiveIndex: (index: number) => void;
  /** Extra class on the wrapper, for per-surface placement only. */
  className?: string;
  /**
   * A custom trigger in place of the "More actions ▾" button: its label, the
   * class that styles it, and an optional title. The trigger keeps every
   * menu-button behaviour (aria, keyboard, click) whatever it looks like.
   */
  trigger?: { label: ReactNode; className: string; title?: string };
  /** Extra class on the menu element itself (it portals away from the wrapper). */
  menuClassName?: string;
};

/**
 * The DOM surface the menu actually uses. Everything is optional so the rail's
 * element-walking test harness can hand in a stand-in, and so a missing
 * `getBoundingClientRect` degrades to "leave it where CSS put it" instead of
 * throwing during a commit.
 */
export type OverflowElement = {
  focus?: () => void;
  contains?: (node: any) => boolean;
  getBoundingClientRect?: () => {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  setAttribute?: (name: string, value: string) => void;
  style?: { left: string; top: string };
  /** Never the global `document`: the rail also runs inside pop-out windows. */
  ownerDocument?: any;
};

/**
 * Trigger elements by menu id, so Escape can hand focus back without asking
 * every call site to thread a ref through. McRail's fake-React test harness
 * has no working `useRef`, which is why this is not caller state.
 */
const triggerElements = new Map<string, HTMLButtonElement>();

/**
 * Marks an element as the layer that owns any overflow menu opened inside it.
 * Spread `overflowMenuLayer(name)` onto a modal overlay; see
 * `overflowLayerFor` for why that is the whole fix for menus inside modals.
 */
export const OVERFLOW_MENU_LAYER_ATTR = "data-overflow-menu-layer";

/** Spread onto an overlay/modal element to make it own the menus opened in it. */
export function overflowMenuLayer(name: string): Record<string, string> {
  return { [OVERFLOW_MENU_LAYER_ATTR]: name };
}

/**
 * The nearest ancestor of the trigger that has declared itself an overflow
 * layer, or null when the trigger is not inside one.
 *
 * `<body>` is the right home for a menu opened from the rail, and the wrong
 * one for a menu opened from inside a modal. Both `.mc-overflow-menu`
 * (`position: fixed; z-index: 70`) and `.mc-kill-modal-overlay`
 * (`position: fixed; inset: 0; z-index: 10000`) are body-level fixed boxes, so
 * they share the root stacking context and 70 < 10000 decides it: the menu
 * paints behind the overlay, and because the overlay is `inset: 0` it also
 * takes the pointer everywhere the menu appears to be visible.
 *
 * Rendering into the overlay instead makes the menu a descendant of the layer
 * it belongs to, which settles both halves at once and adds no number to
 * compare: the menu's own 70 is now resolved INSIDE the overlay's stacking
 * context, so it paints above the modal's content, and hit testing descends
 * into the overlay and finds the menu rather than stopping at it. Nothing
 * about placement changes — a `position: fixed` ancestor is not a containing
 * block for a fixed descendant, so the measured viewport coordinates the
 * placement pass writes still mean exactly what they meant at `<body>`.
 *
 * Leaving `<body>` does mean the menu inherits the layer's ancestors, and a
 * `transform`/`filter`/`will-change` on any of them WOULD become its containing
 * block. That risk is already carried by the layer itself and cannot diverge:
 * an overlay is only usable as a layer because it is a viewport-covering
 * `position: fixed` box, which is the same guarantee the menu needs. If an
 * ancestor ever breaks it, the overlay stops covering the viewport first.
 *
 * With two stacked overlays each is its own layer and the menu goes to the one
 * that actually contains its trigger; a later overlay painting over it is the
 * correct outcome, because that is what being the topmost modal means.
 */
function overflowLayerFor(trigger: unknown): any | null {
  let node: any = trigger;
  // Bounded walk: a stand-in DOM in a test harness may not terminate cleanly.
  for (let depth = 0; node && depth < 64; depth += 1) {
    if (node.nodeType === 1 && node.getAttribute?.(OVERFLOW_MENU_LAYER_ATTR) != null) {
      return node;
    }
    node = node.parentNode ?? null;
  }
  return null;
}

/**
 * Where an open menu renders: the overflow layer that owns its trigger if
 * there is one, otherwise its owning document's `<body>`, resolved from the
 * trigger element — never the global `document`, because the rail also renders
 * inside pop-out windows, where the global document is a different document
 * entirely.
 *
 * Portaling out of the row is the other half. A `position: fixed` menu that
 * stays inside `.mc-fleet-prefs-row` is captured two ways at once: the row's
 * `position: relative` + `z-index: 1` makes every row its own stacking context
 * (a fixed child of row N can never paint above row N+1, so later rows cover
 * the menu), and the row's `:hover { transform }` makes the hovered row the
 * containing block for the fixed menu (so it jumps as the pointer crosses the
 * row edge). Neither `<body>` nor a modal overlay is such an ancestor, so a
 * single placement pass is exact and no delta correction is needed.
 *
 * Returns null when no document is reachable (element-walking test harnesses
 * with no DOM): the caller then renders the menu inline so the tree stays
 * inspectable.
 */
function overflowPortalTarget(id: string): any | null {
  const trigger = triggerElements.get(id) as
    | { ownerDocument?: any; parentNode?: any }
    | undefined;
  const candidates = [
    overflowLayerFor(trigger),
    trigger?.ownerDocument?.body,
    (globalThis as { document?: any } | undefined)?.document?.body,
  ];
  // createPortal throws on anything that is not an element, document or
  // fragment — only hand it a real container, never a stand-in.
  for (const candidate of candidates) {
    if (
      candidate &&
      (candidate.nodeType === 1 ||
        candidate.nodeType === 9 ||
        candidate.nodeType === 11)
    ) {
      return candidate;
    }
  }
  return null;
}

/** Distance between the trigger and the menu. */
export const OVERFLOW_MENU_GAP = 4;
/** Minimum distance the menu keeps from every viewport edge. */
export const OVERFLOW_MENU_EDGE = 8;

export type OverflowTriggerRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};
export type OverflowMenuSize = { width: number; height: number };
export type OverflowViewport = { width: number; height: number };
export type OverflowPlacement = {
  left: number;
  top: number;
  side: "below" | "above";
};

/**
 * Where the menu box goes, in viewport coordinates, given real measured
 * geometry. Pure and numeric on purpose — the previous `right: 0` rule put the
 * menu at x = -44.5 beside the 228px rail at both 1440 and 1280 widths, and no
 * hard-coded offset survives every width, so the answer has to be computed from
 * the trigger, the menu and the viewport that are actually on screen.
 *
 * Horizontally: right edges aligned (the shape the rail was designed around),
 * flipping to left-aligned when that would run off the left edge, then clamped.
 * Vertically: below the trigger, flipping above when the bottom would fall out
 * of the viewport, then clamped. Clamping is last so a menu taller or wider
 * than the viewport still lands on screen rather than half outside it.
 */
export function placeOverflowMenu(
  trigger: OverflowTriggerRect,
  menu: OverflowMenuSize,
  viewport: OverflowViewport,
): OverflowPlacement {
  const minLeft = OVERFLOW_MENU_EDGE;
  const maxLeft = viewport.width - OVERFLOW_MENU_EDGE - menu.width;
  let left = trigger.right - menu.width;
  if (left < minLeft) left = trigger.left;
  left = maxLeft < minLeft ? minLeft : Math.min(Math.max(left, minLeft), maxLeft);

  const minTop = OVERFLOW_MENU_EDGE;
  const maxTop = viewport.height - OVERFLOW_MENU_EDGE - menu.height;
  let top = trigger.bottom + OVERFLOW_MENU_GAP;
  let side: "below" | "above" = "below";
  if (top > maxTop) {
    const above = trigger.top - OVERFLOW_MENU_GAP - menu.height;
    if (above >= minTop) {
      top = above;
      side = "above";
    }
  }
  top = maxTop < minTop ? minTop : Math.min(Math.max(top, minTop), maxTop);

  return { left, top, side };
}

/**
 * Live menus by id, each holding the listeners it installed. One entry per open
 * menu, torn down by the same ref callback that created it, so nothing outlives
 * the menu and repeated opens cannot stack listeners up.
 */
const attachedMenus = new Map<string, { detach: () => void; dismiss: () => void }>();

/** The trigger determines ownership even when the menu is portaled outside its dialog. */
export function dismissOverflowMenuWithin(dialog: HTMLElement): boolean {
  for (const [id, menu] of [...attachedMenus].reverse()) {
    const trigger = triggerElements.get(id);
    if (trigger && dialog.contains(trigger)) {
      menu.dismiss();
      return true;
    }
  }
  return false;
}

/** Test seam: how many open menus currently hold listeners. */
export function attachedOverflowMenuCount(): number {
  return attachedMenus.size;
}

function positionOverflowMenu(id: string, element: OverflowElement): void {
  const triggerRect = triggerElements.get(id)?.getBoundingClientRect?.();
  const menuRect = element.getBoundingClientRect?.();
  const view = element.ownerDocument?.defaultView;
  const width = view?.innerWidth;
  const height = view?.innerHeight;
  if (
    !triggerRect ||
    !menuRect ||
    !element.style ||
    typeof width !== "number" ||
    typeof height !== "number"
  ) {
    return;
  }
  if (menuRect.width <= 0 || menuRect.height <= 0) return;
  // The trigger is measured separately from the menu and was never guarded:
  // a zero-size trigger rect means layout is not ready yet, and placing from
  // it would flash the menu at a box computed from nothing. Skip this frame;
  // the ref callback re-runs (and repositions) on every render, so the menu
  // lands as soon as both rects are real.
  if (triggerRect.width <= 0 || triggerRect.height <= 0) return;

  const placement = placeOverflowMenu(triggerRect, menuRect, { width, height });
  element.style.left = `${placement.left}px`;
  element.style.top = `${placement.top}px`;
  element.setAttribute?.("data-placement", placement.side);

  // Single pass, deliberately: the menu portals to its owning document's body
  // (see overflowPortalTarget), so no row's hover transform can become its
  // containing block and no row's stacking context can trap its paint order.
  // There is nothing to correct for, and re-measuring here is what used to
  // throw the menu: the old delta pass was only valid while the containing
  // block that produced the re-measure was still in effect, and the hover
  // transform appearing/disappearing — or a scroll/resize reposition firing in
  // between — applied the same delta against different geometry and kicked the
  // menu to the top of the rail.
}

function detachOverflowMenu(id: string): void {
  const attached = attachedMenus.get(id);
  if (!attached) return;
  attachedMenus.delete(id);
  attached.detach();
}

/**
 * Installs the open menu's outside-press dismissal and keeps it pinned to its
 * trigger. The menu is position: fixed — it has to escape the rail's
 * overflow: hidden — so a rail scroll or a window resize would otherwise leave
 * it floating where it was opened.
 *
 * The listeners hang off the menu's OWN document and window, not the globals:
 * the rail also renders inside pop-out windows, where the global `document` is
 * a different document entirely.
 */
function attachOverflowMenu(
  id: string,
  element: OverflowElement,
  onClose: () => void,
  dismiss: () => void,
): void {
  // React re-runs an inline ref on every render (null, then the element). Tear
  // the previous registration down first so re-renders replace listeners rather
  // than pile them up.
  detachOverflowMenu(id);
  const doc = element.ownerDocument;
  const view = doc?.defaultView;

  const reposition = () => positionOverflowMenu(id, element);
  const onPointerDown = (event: { target?: Node | null }) => {
    const target = event?.target;
    // A press inside the menu is a selection, and a press on the trigger is the
    // trigger's own toggle — closing here would make it reopen on the click
    // that follows.
    if (target && element.contains?.(target)) return;
    if (target && triggerElements.get(id)?.contains?.(target)) return;
    onClose();
  };

  doc?.addEventListener?.("pointerdown", onPointerDown, true);
  view?.addEventListener?.("resize", reposition);
  view?.addEventListener?.("scroll", reposition, true);
  attachedMenus.set(id, {
    dismiss,
    detach: () => {
      doc?.removeEventListener?.("pointerdown", onPointerDown, true);
      view?.removeEventListener?.("resize", reposition);
      view?.removeEventListener?.("scroll", reposition, true);
    },
  });

  reposition();
}

function activeAction(
  actions: OverflowAction[],
  index: number,
): OverflowAction | undefined {
  return index >= 0 && index < actions.length ? actions[index] : undefined;
}

/**
 * Renders an explicitly labeled overflow menu.
 *
 * A plain function, not a component: McRail's test harness invokes the rail as
 * a function and walks the returned element tree, so a child component would be
 * an opaque node there. Returning nodes inline keeps one implementation
 * testable from both the element-walking harness and the real-rendering one.
 */
export function overflowMenu(options: OverflowMenuOptions): ReactNode {
  const { id, ariaLabel, open, activeIndex, actions } = options;
  const menuId = `${id}-menu`;
  const triggerId = `${id}-trigger`;
  const count = actions.length;

  const closeAndRefocus = () => {
    options.onClose();
    triggerElements.get(id)?.focus?.();
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      options.onOpen(0);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      options.onOpen(count - 1);
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      options.onClose();
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        closeAndRefocus();
        return;
      case "Tab":
        // NO preventDefault: Tab must leave the menu and continue through the
        // rail. The menu closes behind it — focus is never trapped here.
        options.onClose();
        return;
      case "ArrowDown":
        event.preventDefault();
        event.stopPropagation();
        options.onActiveIndex(
          count === 0 ? -1 : (Math.max(activeIndex, -1) + 1) % count,
        );
        return;
      case "ArrowUp":
        event.preventDefault();
        event.stopPropagation();
        options.onActiveIndex(
          count === 0 ? -1 : (Math.max(activeIndex, 0) + count - 1) % count,
        );
        return;
      case "Home":
        event.preventDefault();
        event.stopPropagation();
        options.onActiveIndex(0);
        return;
      case "End":
        event.preventDefault();
        event.stopPropagation();
        options.onActiveIndex(count - 1);
        return;
      case "Enter":
      case " ": {
        const action = activeAction(actions, activeIndex);
        if (!action) return;
        event.preventDefault();
        event.stopPropagation();
        if (action.disabled) return;
        options.onClose();
        action.onSelect();
        return;
      }
      default:
        return;
    }
  };

  const focusIndex = activeIndex < 0 ? 0 : activeIndex;

  const menuNode = open ? (
    <div
      id={menuId}
      className={`mc-overflow-menu${options.menuClassName ? ` ${options.menuClassName}` : ""}`}
      data-testid={menuId}
      role="menu"
      aria-label={ariaLabel}
      ref={(element: OverflowElement | null) => {
        if (element) attachOverflowMenu(id, element, options.onClose, closeAndRefocus);
        else detachOverflowMenu(id);
      }}
      // Seat and project rows are draggable; a drag started inside the menu
      // must not reorder the row underneath it.
      onDragStart={(event: { stopPropagation: () => void }) =>
        event.stopPropagation()
      }
      onKeyDown={onMenuKeyDown}
      onClick={(event: MouseEvent<HTMLElement>) => event.stopPropagation()}
    >
      {actions.map((action, index) => {
        const detail = action.disabled
          ? (action.disabledReason ?? action.hint ?? "")
          : (action.hint ?? "");
        return (
          <button
            key={action.key}
            type="button"
            role="menuitem"
            className={`mc-overflow-item${action.danger ? " danger" : ""}${
              action.disabled ? " refused" : ""
            }`}
            data-testid={`${id}-${action.key}`}
            tabIndex={index === focusIndex ? 0 : -1}
            aria-disabled={action.disabled ? true : undefined}
            title={detail || action.label}
            ref={(element) => {
              if (element && index === activeIndex) element.focus();
            }}
            onClick={(event: MouseEvent<HTMLElement>) => {
              event.stopPropagation();
              // aria-disabled, not disabled: swallow the click here so the
              // refused action stays announced but stays inert.
              if (action.disabled) return;
              options.onClose();
              action.onSelect();
            }}
          >
            <span className="mc-overflow-item-label">{action.label}</span>
            {detail ? (
              <span className="mc-overflow-item-hint">{detail}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  ) : null;
  // The menu portals to its owning document's body so no row's transform or
  // stacking context can capture it. Inline is only the no-document fallback
  // (element-walking harnesses); in every real render this is a portal.
  const portalTarget = open ? overflowPortalTarget(id) : null;

  return (
    <span className={`mc-overflow${options.className ? ` ${options.className}` : ""}`}>
      <button
        type="button"
        id={triggerId}
        className={options.trigger?.className ?? "mc-overflow-trigger"}
        data-testid={triggerId}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        title={options.trigger?.title ?? ariaLabel}
        ref={(element) => {
          if (element) triggerElements.set(id, element);
          else triggerElements.delete(id);
        }}
        onDragStart={(event: { stopPropagation: () => void }) =>
          event.stopPropagation()
        }
        onKeyDown={onTriggerKeyDown}
        onClick={(event: MouseEvent<HTMLElement>) => {
          event.stopPropagation();
          if (open) options.onClose();
          else options.onOpen(-1);
        }}
      >
        {options.trigger ? options.trigger.label : <>{OVERFLOW_MENU_LABEL} ▾</>}
      </button>
      {menuNode && portalTarget ? createPortal(menuNode, portalTarget) : menuNode}
    </span>
  );
}
