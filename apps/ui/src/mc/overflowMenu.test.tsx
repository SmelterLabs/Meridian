import { describe, it, expect, vi } from "vitest";
import type { ReactNode } from "react";
import {
  attachedOverflowMenuCount,
  OVERFLOW_MENU_EDGE,
  OVERFLOW_MENU_GAP,
  overflowMenu,
  placeOverflowMenu,
  type OverflowAction,
  type OverflowMenuOptions,
} from "./overflowMenu";

// `overflowMenu` is a plain function returning an element tree, so it is
// tested the way McRail's harness tests the rail: call it, walk the elements,
// drive its callbacks, call it again. No React renderer, no DOM — the
// measurable surfaces (trigger, menu, document, window) are stand-ins.

function walk(node: ReactNode, visit: (node: any) => void, throughPortals = true) {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit, throughPortals));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  walk((node as any).props?.children, visit, throughPortals);
  // React portals (createPortal) stash their children outside props — descend
  // into them so a portaled menu stays findable by the same helpers.
  // throughPortals=false models the real DOM instead: portaled content is NOT
  // a descendant of the tree that holds the portal object.
  if (!throughPortals) return;
  const maybePortal = node as any;
  if (maybePortal && maybePortal.containerInfo && "children" in maybePortal) {
    walk(maybePortal.children, visit, throughPortals);
  }
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(textContent).join("");
  return textContent((node as any).props?.children);
}

function findNode(tree: ReactNode, predicate: (node: any) => boolean, throughPortals = true) {
  let match: any;
  walk(
    tree,
    (node) => {
      if (!match && predicate(node)) match = node;
    },
    throughPortals,
  );
  return match;
}

function byTestId(tree: ReactNode, id: string, throughPortals = true) {
  return findNode(tree, (node: any) => node.props?.["data-testid"] === id, throughPortals);
}

const noopEvent = { stopPropagation() {}, preventDefault() {} };

const ID = "mc-seat-actions-claude";
const ACTIONS: OverflowAction[] = [
  {
    key: "close",
    label: "Close — keeps the worktree",
    hint: "Ends this terminal and removes the tile.",
    onSelect: vi.fn(),
  },
  {
    key: "retire",
    label: "Retire worker — deletes the seat",
    danger: true,
    onSelect: vi.fn(),
  },
];

type MenuState = { open: boolean; activeIndex: number };

/**
 * One render of the menu against a state box its callbacks write into — what
 * the owning component's useState does, minus React. Render again to see the
 * result of a callback, the way a re-render would.
 */
function renderMenu(state: MenuState, extra: Partial<OverflowMenuOptions> = {}): ReactNode {
  return overflowMenu({
    id: ID,
    ariaLabel: "More actions for Claude",
    open: state.open,
    activeIndex: state.activeIndex,
    actions: ACTIONS,
    onOpen: (index) => {
      state.open = true;
      state.activeIndex = index;
    },
    onClose: () => {
      state.open = false;
      state.activeIndex = -1;
    },
    onActiveIndex: (index) => {
      state.activeIndex = index;
    },
    ...extra,
  });
}

describe("overflowMenu trigger", () => {
  it("is a labeled menu button by default: More actions ▾, with the menu's aria wiring", () => {
    const state: MenuState = { open: false, activeIndex: -1 };
    const tree = renderMenu(state);
    const trigger = byTestId(tree, `${ID}-trigger`);
    expect(trigger.type).toBe("button");
    expect(trigger.props.className).toBe("mc-overflow-trigger");
    expect(textContent(trigger)).toBe("More actions ▾");
    expect(trigger.props["aria-haspopup"]).toBe("menu");
    expect(trigger.props["aria-expanded"]).toBe(false);
    expect(trigger.props["aria-controls"]).toBeUndefined();
    expect(trigger.props["aria-label"]).toBe("More actions for Claude");
    expect(trigger.props.title).toBe("More actions for Claude");
    // Closed: no item is rendered anywhere.
    expect(byTestId(tree, `${ID}-menu`)).toBeFalsy();
    expect(byTestId(tree, `${ID}-retire`)).toBeFalsy();

    trigger.props.onClick(noopEvent);
    const opened = renderMenu(state);
    const openTrigger = byTestId(opened, `${ID}-trigger`);
    expect(openTrigger.props["aria-expanded"]).toBe(true);
    expect(openTrigger.props["aria-controls"]).toBe(`${ID}-menu`);
    const menu = byTestId(opened, `${ID}-menu`);
    expect(menu.props.role).toBe("menu");
    expect(menu.props["aria-label"]).toBe("More actions for Claude");
    const labels = ["close", "retire"].map((key) =>
      textContent(findNode(byTestId(opened, `${ID}-${key}`), (n) => n.props?.className === "mc-overflow-item-label")),
    );
    expect(labels).toEqual(["Close — keeps the worktree", "Retire worker — deletes the seat"]);
    expect(byTestId(opened, `${ID}-retire`).props.className).toContain("danger");

    // The trigger toggles: a second click closes.
    openTrigger.props.onClick(noopEvent);
    expect(byTestId(renderMenu(state), `${ID}-menu`)).toBeFalsy();
  });

  it("takes a custom trigger (label, class, title) and keeps every menu-button behaviour", () => {
    const state: MenuState = { open: false, activeIndex: -1 };
    const custom = { trigger: { label: "✕", className: "mc-tab-close", title: "Close or retire this worker" } };
    const tree = renderMenu(state, custom);
    const trigger = byTestId(tree, `${ID}-trigger`);
    expect(trigger.props.className).toBe("mc-tab-close");
    expect(textContent(trigger)).toBe("✕");
    expect(trigger.props.title).toBe("Close or retire this worker");
    expect(trigger.props["aria-haspopup"]).toBe("menu");
    expect(trigger.props["aria-label"]).toBe("More actions for Claude");

    // ArrowDown opens focused on the first item, exactly as the default trigger does.
    trigger.props.onKeyDown({ key: "ArrowDown", ...noopEvent });
    expect(state).toEqual({ open: true, activeIndex: 0 });
    expect(byTestId(renderMenu(state, custom), `${ID}-close`).props.tabIndex).toBe(0);

    // `menuClassName` lands on the menu box itself, not the wrapper: the
    // tile's ✕ list needs its own layer number above Dockview's floating tiles.
    const menu = byTestId(renderMenu(state, { ...custom, menuClassName: "mc-tab-close-list" }), `${ID}-menu`);
    expect(menu.props.className).toBe("mc-overflow-menu mc-tab-close-list");
    expect(byTestId(renderMenu(state, custom), `${ID}-menu`).props.className).toBe("mc-overflow-menu");
  });

  it("a click on an item closes the menu and runs the action; a refused item stays inert but announced", () => {
    const onSelect = vi.fn();
    const refused = vi.fn();
    const actions: OverflowAction[] = [
      { key: "go", label: "Go", onSelect },
      { key: "no", label: "No", hint: "normally", disabled: true, disabledReason: "still has a live terminal", onSelect: refused },
    ];
    const state: MenuState = { open: true, activeIndex: -1 };
    const tree = renderMenu(state, { actions });
    const no = byTestId(tree, `${ID}-no`);
    expect(no.props["aria-disabled"]).toBe(true);
    expect(no.props.className).toContain("refused");
    expect(textContent(no)).toContain("still has a live terminal");
    no.props.onClick(noopEvent);
    expect(refused).not.toHaveBeenCalled();
    expect(state.open).toBe(true);

    byTestId(tree, `${ID}-go`).props.onClick(noopEvent);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(state.open).toBe(false);
  });

  it("renders the menu inline when no document is reachable, so a DOM-less harness can still walk it", () => {
    const state: MenuState = { open: true, activeIndex: -1 };
    const tree = renderMenu(state);
    // No trigger element was ever attached, so no owning document: inline, not a portal.
    expect(byTestId(tree, `${ID}-menu`, false)).toBeTruthy();
  });
});

describe("overflowMenu stays inside the viewport and dismisses on an outside press", () => {
  // The measured failure: beside the 228px rail the trigger's right edge sits at
  // x = 163.47, and a 208px menu right-aligned to it resolves to x = -44.53 —
  // off the left of the screen at 1440 AND at 1280. The rows near the bottom put
  // the same menu past the bottom edge.
  const RAIL_TRIGGER = { left: 77.47, top: 835.7, right: 163.47, bottom: 855.7 };
  const RAIL_MENU = { width: 208, height: 184 };

  /** Every viewport this has to hold at, including this desktop (2560x1440,
   *  1392 of usable height once the taskbar is out). */
  const VIEWPORTS = [
    { name: "1440x900", width: 1440, height: 900 },
    { name: "1280x720", width: 1280, height: 720 },
    { name: "desktop 2560x1392", width: 2560, height: 1392 },
  ];

  function fakeDom(width: number, height: number) {
    const listeners: {
      host: string;
      type: string;
      handler: (event: any) => void;
    }[] = [];
    const host = (name: string) => ({
      addEventListener(type: string, handler: (event: any) => void) {
        listeners.push({ host: name, type, handler });
      },
      removeEventListener(type: string, handler: (event: any) => void) {
        const index = listeners.findIndex(
          (entry) => entry.host === name && entry.type === type && entry.handler === handler,
        );
        if (index >= 0) listeners.splice(index, 1);
      },
    });
    const view: any = { ...host("window"), innerWidth: width, innerHeight: height };
    const doc: any = { ...host("document"), defaultView: view, body: { nodeType: 1, id: "body" } };
    return { listeners, doc, view };
  }

  function fakeTrigger(
    doc: any,
    rect: { left: number; top: number; right: number; bottom: number },
  ) {
    const element: any = {
      ownerDocument: doc,
      focus: vi.fn(),
      getBoundingClientRect: () => ({
        ...rect,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
      }),
      contains: (node: any) => node === element,
    };
    return element;
  }

  /**
   * A menu whose measured box follows the style written onto it, offset by its
   * containing block. `origin` is where a transformed ancestor puts the origin
   * of the fixed-position coordinate space — (0, 0) when there is none.
   */
  function fakeMenu(doc: any, origin = { x: 0, y: 0 }) {
    const element: any = {
      style: { left: "", top: "" },
      attrs: {} as Record<string, string>,
      ownerDocument: doc,
      focus: vi.fn(),
      setAttribute(name: string, value: string) {
        element.attrs[name] = value;
      },
      getBoundingClientRect: () => {
        const left = origin.x + (Number.parseFloat(element.style.left) || 0);
        const top = origin.y + (Number.parseFloat(element.style.top) || 0);
        return {
          left,
          top,
          right: left + RAIL_MENU.width,
          bottom: top + RAIL_MENU.height,
          width: RAIL_MENU.width,
          height: RAIL_MENU.height,
        };
      },
      contains: (node: any) => node === element,
    };
    return element;
  }

  /** Open the menu by pointer and wire both refs to measurable stand-ins. */
  function mountMenu(
    viewport: { width: number; height: number },
    origin = { x: 0, y: 0 },
    triggerRect = RAIL_TRIGGER,
  ) {
    const state: MenuState = { open: false, activeIndex: -1 };
    let tree = renderMenu(state);
    const triggerNode = byTestId(tree, `${ID}-trigger`);
    const dom = fakeDom(viewport.width, viewport.height);
    const trigger = fakeTrigger(dom.doc, triggerRect);
    triggerNode.props.ref(trigger);
    triggerNode.props.onClick(noopEvent);

    tree = renderMenu(state);
    const menuNode = byTestId(tree, `${ID}-menu`);
    const menu = fakeMenu(dom.doc, origin);
    menuNode.props.ref(menu);
    const rerender = () => renderMenu(state);
    return { state, dom, trigger, triggerNode, menu, menuNode, tree, rerender };
  }

  /** The createPortal node carrying the open menu, if the menu is portaled. */
  function findMenuPortal(tree: ReactNode, menuTestId: string) {
    let match: any;
    walk(tree, (node) => {
      if (match || !node?.containerInfo) return;
      if (findNode(node.children, (child: any) => child.props?.["data-testid"] === menuTestId)) {
        match = node;
      }
    });
    return match;
  }

  it("computes a menu box inside the viewport at every width, from real geometry", () => {
    // Numbers, not a class name. Right-aligning would go off the left edge, so
    // the menu flips to left-aligned; the bottom does not fit, so it flips above.
    expect(placeOverflowMenu(RAIL_TRIGGER, RAIL_MENU, { width: 1440, height: 900 })).toEqual({
      left: 77.47,
      top: 647.7,
      side: "above",
    });
    expect(
      placeOverflowMenu(
        { left: 77.47, top: 660, right: 163.47, bottom: 680 },
        RAIL_MENU,
        { width: 1280, height: 720 },
      ),
    ).toEqual({ left: 77.47, top: 472, side: "above" });

    // Room below: it stays below, one gap under the trigger.
    expect(
      placeOverflowMenu(
        { left: 77.47, top: 120, right: 163.47, bottom: 140 },
        RAIL_MENU,
        { width: 1280, height: 720 },
      ),
    ).toEqual({ left: 77.47, top: 140 + OVERFLOW_MENU_GAP, side: "below" });

    // The roster dialog's wider menu against the right edge clamps inward
    // instead of hanging off it.
    expect(
      placeOverflowMenu(
        { left: 1352, top: 120, right: 1438, bottom: 140 },
        { width: 320, height: 184 },
        { width: 1440, height: 900 },
      ),
    ).toEqual({ left: 1440 - OVERFLOW_MENU_EDGE - 320, top: 144, side: "below" });

    for (const viewport of VIEWPORTS) {
      for (const bottom of [40, viewport.height / 2, viewport.height - 8, viewport.height + 60]) {
        const placement = placeOverflowMenu(
          { left: 77.47, top: bottom - 20, right: 163.47, bottom },
          RAIL_MENU,
          viewport,
        );
        expect(placement.left).toBeGreaterThanOrEqual(OVERFLOW_MENU_EDGE);
        expect(placement.left + RAIL_MENU.width).toBeLessThanOrEqual(
          viewport.width - OVERFLOW_MENU_EDGE,
        );
        expect(placement.top).toBeGreaterThanOrEqual(OVERFLOW_MENU_EDGE);
        expect(placement.top + RAIL_MENU.height).toBeLessThanOrEqual(
          viewport.height - OVERFLOW_MENU_EDGE,
        );
      }
    }
  });

  it("writes the measured position onto the open menu at each viewport", () => {
    for (const viewport of VIEWPORTS) {
      const mounted = mountMenu(viewport);
      const expected = placeOverflowMenu(RAIL_TRIGGER, RAIL_MENU, viewport);
      expect(mounted.menu.style.left).toBe(`${expected.left}px`);
      expect(mounted.menu.style.top).toBe(`${expected.top}px`);
      expect(mounted.menu.attrs["data-placement"]).toBe(expected.side);

      const left = Number.parseFloat(mounted.menu.style.left);
      const top = Number.parseFloat(mounted.menu.style.top);
      expect(left).toBeGreaterThanOrEqual(OVERFLOW_MENU_EDGE);
      expect(left + RAIL_MENU.width).toBeLessThanOrEqual(viewport.width - OVERFLOW_MENU_EDGE);
      expect(top).toBeGreaterThanOrEqual(OVERFLOW_MENU_EDGE);
      expect(top + RAIL_MENU.height).toBeLessThanOrEqual(viewport.height - OVERFLOW_MENU_EDGE);

      // A scroll or a window resize re-measures rather than stranding it.
      expect(mounted.dom.listeners.map((entry) => `${entry.host}:${entry.type}`).sort()).toEqual([
        "document:pointerdown",
        "window:resize",
        "window:scroll",
      ]);
      mounted.menuNode.props.ref(null);
      mounted.triggerNode.props.ref(null);
    }
  });

  it("portals the open menu to the owning document's body, outside the trigger's tree", () => {
    // The menu painting BEHIND later rows was the symptom: `position: relative`
    // + `z-index: 1` makes every row its own stacking context, so a fixed menu
    // inside row N can never paint above row N+1. Portaled to the owning body
    // it is no row's descendant, so no row can cover it — and resolving the
    // body from the trigger keeps pop-out windows on their own document.
    const mounted = mountMenu(VIEWPORTS[0]);
    const menuTestId = `${ID}-menu`;

    const portal = findMenuPortal(mounted.tree, menuTestId);
    expect(portal).toBeTruthy();
    expect(portal.containerInfo).toBe(mounted.dom.doc.body);
    expect(portal.containerInfo).toBe(mounted.trigger.ownerDocument.body);

    // DOM-model check (no portal descent): the menu is not a descendant of the
    // wrapper that holds the trigger — the portal object lives in that tree,
    // but its rendered DOM lands in the body.
    expect(byTestId(mounted.tree, menuTestId, false)).toBeFalsy();
    expect(byTestId(mounted.tree, `${ID}-trigger`, false)).toBeTruthy();

    mounted.menuNode.props.ref(null);
    mounted.triggerNode.props.ref(null);
  });

  it("writes the computed box once — no correction pass moves it afterwards", () => {
    // The jump to the top of the rail came from a two-pass placement that
    // re-measured after writing style and applied a delta that was only valid
    // while the then-current containing block held. Here the measured box
    // disagrees with the written style by a 41px containing-block offset —
    // exactly what a transformed row used to produce — and the single-pass
    // placement must still write the computed numbers exactly.
    const viewport = { width: 1440, height: 900 };
    const expected = placeOverflowMenu(RAIL_TRIGGER, RAIL_MENU, viewport);
    const shifted = mountMenu(viewport, { x: 41, y: 612.5 });

    expect(shifted.menu.style.left).toBe(`${expected.left}px`);
    expect(shifted.menu.style.top).toBe(`${expected.top}px`);
    expect(shifted.menu.attrs["data-placement"]).toBe(expected.side);

    shifted.menuNode.props.ref(null);
    shifted.triggerNode.props.ref(null);
  });

  it("leaves the menu where CSS put it until the trigger rect is real", () => {
    // Placing from a zero-size trigger flashes the menu at a box computed from
    // nothing. Both rects must be real before the first write.
    const viewport = { width: 1440, height: 900 };
    const zeroTrigger = { left: 0, top: 0, right: 0, bottom: 0 };
    const mounted = mountMenu(viewport, { x: 0, y: 0 }, zeroTrigger);

    expect(mounted.menu.style.left).toBe("");
    expect(mounted.menu.style.top).toBe("");
    expect(mounted.menu.attrs["data-placement"]).toBeUndefined();

    mounted.menuNode.props.ref(null);
    mounted.triggerNode.props.ref(null);
  });

  it("tracks its trigger across a scroll while open", () => {
    const viewport = { width: 1440, height: 900 };
    const mounted = mountMenu(viewport);
    const expected = placeOverflowMenu(RAIL_TRIGGER, RAIL_MENU, viewport);
    expect(mounted.menu.style.left).toBe(`${expected.left}px`);

    // The surface scrolled: the trigger moved up 200px.
    const scrolled = {
      left: RAIL_TRIGGER.left,
      top: RAIL_TRIGGER.top - 200,
      right: RAIL_TRIGGER.right,
      bottom: RAIL_TRIGGER.bottom - 200,
    };
    mounted.trigger.getBoundingClientRect = () => ({
      ...scrolled,
      width: scrolled.right - scrolled.left,
      height: scrolled.bottom - scrolled.top,
    });
    const scroll = mounted.dom.listeners.find((entry) => entry.type === "scroll")!;
    expect(scroll).toBeTruthy();
    scroll.handler({});

    const moved = placeOverflowMenu(scrolled, RAIL_MENU, viewport);
    expect(mounted.menu.style.left).toBe(`${moved.left}px`);
    expect(mounted.menu.style.top).toBe(`${moved.top}px`);
    expect(mounted.menu.attrs["data-placement"]).toBe(moved.side);

    mounted.menuNode.props.ref(null);
    mounted.triggerNode.props.ref(null);
  });

  it("recomputes its box on a window resize while open", () => {
    const mounted = mountMenu(VIEWPORTS[0]);
    const before = placeOverflowMenu(RAIL_TRIGGER, RAIL_MENU, VIEWPORTS[0]);
    expect(mounted.menu.style.left).toBe(`${before.left}px`);

    mounted.dom.view.innerWidth = 1280;
    mounted.dom.view.innerHeight = 720;
    const resize = mounted.dom.listeners.find((entry) => entry.type === "resize")!;
    expect(resize).toBeTruthy();
    resize.handler({});

    const after = placeOverflowMenu(RAIL_TRIGGER, RAIL_MENU, { width: 1280, height: 720 });
    expect(mounted.menu.style.left).toBe(`${after.left}px`);
    expect(mounted.menu.style.top).toBe(`${after.top}px`);

    mounted.menuNode.props.ref(null);
    mounted.triggerNode.props.ref(null);
  });


  it("dismisses on an outside pointer press, ignores presses on itself and the trigger", () => {
    const mounted = mountMenu(VIEWPORTS[0]);
    const pointerDown = mounted.dom.listeners.find((entry) => entry.type === "pointerdown")!;
    expect(pointerDown).toBeTruthy();

    // Inside the menu is a selection, not a dismissal.
    pointerDown.handler({ target: mounted.menu });
    expect(byTestId(mounted.rerender(), `${ID}-menu`)).toBeTruthy();

    // The trigger runs its own toggle; dismissing here would reopen on click.
    pointerDown.handler({ target: mounted.trigger });
    expect(byTestId(mounted.rerender(), `${ID}-menu`)).toBeTruthy();

    // Anywhere else closes it.
    pointerDown.handler({ target: { id: "somewhere-else" } });
    const closed = mounted.rerender();
    expect(byTestId(closed, `${ID}-menu`)).toBeFalsy();
    expect(byTestId(closed, `${ID}-trigger`).props["aria-expanded"]).toBe(false);

    mounted.menuNode.props.ref(null);
    mounted.triggerNode.props.ref(null);
  });

  it("keeps Escape, Tab order and focus exactly as they were", () => {
    const mounted = mountMenu(VIEWPORTS[0]);
    const items = ["close", "retire"].map((key) => byTestId(mounted.tree, `${ID}-${key}`)!);
    // Opened by pointer: one tab stop, the first item, the rest roving.
    expect(items.map((item) => item.props.tabIndex)).toEqual([0, -1]);

    // Each press goes to the CURRENTLY rendered menu, the way a real keystroke
    // would, so the roving index advances instead of replaying the first render.
    const press = (name: string) => {
      const node = byTestId(mounted.rerender(), `${ID}-menu`);
      const event = {
        key: name,
        prevented: false,
        preventDefault() {
          event.prevented = true;
        },
        stopPropagation() {},
      };
      node.props.onKeyDown(event);
      return event;
    };

    // Roving tab stop, unchanged: the first ArrowDown lands on item 0 and each
    // one after it moves down by one.
    press("ArrowDown");
    let moved = mounted.rerender();
    expect(byTestId(moved, `${ID}-close`).props.tabIndex).toBe(0);
    expect(byTestId(moved, `${ID}-retire`).props.tabIndex).toBe(-1);
    press("ArrowDown");
    moved = mounted.rerender();
    expect(byTestId(moved, `${ID}-retire`).props.tabIndex).toBe(0);
    expect(byTestId(moved, `${ID}-close`).props.tabIndex).toBe(-1);

    // Tab is still not swallowed, and it still closes the menu behind it.
    const tab = press("Tab");
    expect(tab.prevented).toBe(false);
    expect(byTestId(mounted.rerender(), `${ID}-menu`)).toBeFalsy();
    mounted.menuNode.props.ref(null);
    mounted.triggerNode.props.ref(null);

    // Escape still closes and still hands focus back to the trigger.
    const reopened = mountMenu(VIEWPORTS[0]);
    const escape = {
      key: "Escape",
      prevented: false,
      preventDefault() {
        escape.prevented = true;
      },
      stopPropagation() {},
    };
    reopened.menuNode.props.onKeyDown(escape);
    expect(escape.prevented).toBe(true);
    expect(reopened.trigger.focus).toHaveBeenCalled();
    expect(byTestId(reopened.rerender(), `${ID}-menu`)).toBeFalsy();
    reopened.menuNode.props.ref(null);
    reopened.triggerNode.props.ref(null);
  });

  it("removes every listener on close and never accumulates across opens", () => {
    const before = attachedOverflowMenuCount();
    let dom: ReturnType<typeof fakeDom> | null = null;

    for (let round = 0; round < 3; round += 1) {
      const mounted = mountMenu(VIEWPORTS[0]);
      dom = mounted.dom;
      expect(mounted.dom.listeners).toHaveLength(3);
      expect(attachedOverflowMenuCount()).toBe(before + 1);

      // React re-runs an inline ref on every render; re-attaching must replace,
      // not stack.
      mounted.menuNode.props.ref(mounted.menu);
      mounted.menuNode.props.ref(mounted.menu);
      expect(mounted.dom.listeners).toHaveLength(3);
      expect(attachedOverflowMenuCount()).toBe(before + 1);

      // Close (React detaches the ref): nothing outlives the menu.
      mounted.menuNode.props.ref(null);
      expect(mounted.dom.listeners).toHaveLength(0);
      expect(attachedOverflowMenuCount()).toBe(before);
      mounted.triggerNode.props.ref(null);
    }

    expect(dom!.listeners).toHaveLength(0);
    expect(attachedOverflowMenuCount()).toBe(before);
  });
});
