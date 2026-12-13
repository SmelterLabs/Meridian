import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TestNode, findAll, findOptional, installTestDom, type TestDocument } from "../chat/testDom";
import { useModalFocus } from "./useModalFocus";
import {
  CONTEXT_MENU_EDGE,
  closeContextMenu,
  isInsideContextMenu,
  nextContextMenuIndex,
  placeContextMenu,
  shouldOpenThemedContextMenu,
  useContextMenu,
  type ContextMenuItem,
} from "./ContextMenu";

/* The themed right-click menu: the pure rules first (pass-through, placement, key navigation), then the
   mounted menu on the repository's test DOM. */

describe("pass-through helper", () => {
  const inTerminal = { closest: (selector: string) => (selector === ".xterm" ? {} : null) };
  const elsewhere = { closest: () => null };

  it("opens the themed menu for an ordinary right-click", () => {
    expect(shouldOpenThemedContextMenu({ target: elsewhere })).toBe(true);
    expect(shouldOpenThemedContextMenu({ shiftKey: false, target: elsewhere })).toBe(true);
  });

  it("leaves Shift+Right-click to the browser", () => {
    expect(shouldOpenThemedContextMenu({ shiftKey: true, target: elsewhere })).toBe(false);
  });

  it("leaves a right-click inside a terminal to the terminal", () => {
    expect(shouldOpenThemedContextMenu({ target: inTerminal })).toBe(false);
    expect(shouldOpenThemedContextMenu({ shiftKey: true, target: inTerminal })).toBe(false);
  });

  it("leaves an event another handler already answered", () => {
    expect(shouldOpenThemedContextMenu({ defaultPrevented: true, target: elsewhere })).toBe(false);
  });

  it("does not need an element target", () => {
    expect(shouldOpenThemedContextMenu({})).toBe(true);
    expect(shouldOpenThemedContextMenu({ target: null })).toBe(true);
  });
});

describe("placement", () => {
  const viewport = { width: 1000, height: 800 };
  const menu = { width: 200, height: 300 };
  const at = (x: number, y: number) => ({ left: x, top: y, right: x, bottom: y });

  it("opens right of and below the pointer when there is room", () => {
    expect(placeContextMenu(at(100, 120), menu, viewport)).toEqual({ left: 100, top: 120, maxHeight: 784 });
  });

  it("opens to the left of the pointer near the right edge", () => {
    const placed = placeContextMenu(at(950, 120), menu, viewport);
    expect(placed.left).toBe(750);
    expect(placed.left + menu.width).toBeLessThanOrEqual(viewport.width - CONTEXT_MENU_EDGE);
  });

  it("opens above the pointer near the bottom edge", () => {
    const placed = placeContextMenu(at(100, 780), menu, viewport);
    expect(placed.top).toBe(480);
    expect(placed.top + menu.height).toBeLessThanOrEqual(viewport.height - CONTEXT_MENU_EDGE);
  });

  it("stays on screen in the bottom-right corner", () => {
    const placed = placeContextMenu(at(999, 799), menu, viewport);
    expect(placed).toEqual({ left: 792, top: 492, maxHeight: 784 });
  });

  it("clamps when neither side of the pointer has room", () => {
    // 300 tall, pointer at 250 in a 500-tall viewport: not below (550 > 492) and not above (-50 < 8).
    const placed = placeContextMenu(at(100, 250), menu, { width: 1000, height: 500 });
    expect(placed.top).toBe(CONTEXT_MENU_EDGE);
    // 200 wide, pointer at 150 in a 300-wide viewport.
    expect(placeContextMenu(at(150, 20), menu, { width: 300, height: 800 }).left).toBe(CONTEXT_MENU_EDGE);
  });

  it("caps a menu taller than the viewport and pins it to the top margin", () => {
    const placed = placeContextMenu(at(100, 300), { width: 200, height: 2000 }, viewport);
    expect(placed.maxHeight).toBe(viewport.height - CONTEXT_MENU_EDGE * 2);
    expect(placed.top).toBe(CONTEXT_MENU_EDGE);
  });

  it("pins a menu wider than the viewport to the left margin", () => {
    expect(placeContextMenu(at(100, 100), { width: 400, height: 100 }, { width: 300, height: 800 }).left).toBe(
      CONTEXT_MENU_EDGE,
    );
  });

  it("hangs under a button, and aligns to its right edge when it must flip", () => {
    const button = { left: 900, top: 40, right: 930, bottom: 64 };
    expect(placeContextMenu(button, menu, viewport)).toEqual({ left: 730, top: 64, maxHeight: 784 });
    const low = { left: 40, top: 760, right: 70, bottom: 784 };
    expect(placeContextMenu(low, menu, viewport)).toEqual({ left: 40, top: 460, maxHeight: 784 });
  });
});

describe("key navigation", () => {
  const noop = () => {};
  const items: ContextMenuItem[] = [
    { label: "Disabled first", disabled: true, onSelect: noop }, // 0
    { label: "Open", onSelect: noop }, // 1
    { divider: true }, // 2
    { label: "Unavailable", disabled: true, onSelect: noop }, // 3
    { label: "Rename", onSelect: noop }, // 4
    { divider: true }, // 5
    { label: "Delete", danger: true, onSelect: noop }, // 6
  ];

  it("moves between enabled items, skipping dividers and disabled items", () => {
    expect(nextContextMenuIndex(items, 1, "next")).toBe(4);
    expect(nextContextMenuIndex(items, 4, "next")).toBe(6);
    expect(nextContextMenuIndex(items, 6, "previous")).toBe(4);
    expect(nextContextMenuIndex(items, 4, "previous")).toBe(1);
  });

  it("wraps at both ends", () => {
    expect(nextContextMenuIndex(items, 6, "next")).toBe(1);
    expect(nextContextMenuIndex(items, 1, "previous")).toBe(6);
  });

  it("starts from the menu itself", () => {
    expect(nextContextMenuIndex(items, -1, "next")).toBe(1);
    expect(nextContextMenuIndex(items, -1, "previous")).toBe(6);
  });

  it("Home and End go to the first and last enabled item", () => {
    expect(nextContextMenuIndex(items, 4, "first")).toBe(1);
    expect(nextContextMenuIndex(items, 4, "last")).toBe(6);
  });

  it("has nowhere to go when nothing is enabled", () => {
    const dead: ContextMenuItem[] = [{ label: "A", disabled: true, onSelect: noop }, { divider: true }];
    expect(nextContextMenuIndex(dead, -1, "next")).toBe(-1);
    expect(nextContextMenuIndex(dead, -1, "last")).toBe(-1);
  });
});

/* ---------- Mounted ---------- */

let root: Root | null = null;
let doc: TestDocument;
let container: TestNode;
let win: EventTarget;

const rename = vi.fn();
const remove = vi.fn();
const refused = vi.fn();
const rowClick = vi.fn();

function rowItems(): ContextMenuItem[] {
  return [
    { key: "rename", label: "Rename", shortcut: "F2", icon: <svg />, onSelect: rename },
    { key: "archive", label: "Archive", disabled: true, onSelect: refused },
    { divider: true },
    { key: "delete", label: "Delete…", danger: true, shortcut: "Ctrl+Q", onSelect: remove },
  ];
}

/** Two rows that open the menu, standing in for what a caller wires up. */
function Demo({ items = rowItems() }: { items?: ContextMenuItem[] }) {
  const menu = useContextMenu();
  return (
    <div>
      <button type="button" data-testid="before">Before</button>
      <div data-testid="row-a" onClick={rowClick} onContextMenu={(event) => menu.open(event, items, "Row actions")}>
        Row A
        {menu.element}
      </div>
      <div data-testid="row-b" onContextMenu={(event) => menu.open(event, items)}>Row B</div>
      <button type="button" data-testid="more" onClick={(event) => menu.openAt(event.currentTarget, items)}>
        More
      </button>
    </div>
  );
}

/** A second owner, to prove that only one menu is open at a time across components. */
function Other() {
  const menu = useContextMenu();
  return (
    <div data-testid="other" onContextMenu={(event) => menu.open(event, [{ label: "Other action", onSelect: () => {} }])}>
      Other
      {menu.element}
    </div>
  );
}

function fire(node: EventTarget, type: string, props: Record<string, unknown> = {}): Event {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), props);
  act(() => {
    node.dispatchEvent(event);
  });
  return event;
}

const byTestId = (id: string) => {
  const node = findOptional(doc.documentElement, (n) => n.getAttribute("data-testid") === id);
  if (!node) throw new Error(`no ${id}`);
  return node;
};
const menus = () => findAll(doc.documentElement, (n) => n.getAttribute("role") === "menu");
const menuNode = () => menus()[0];
const menuItems = () => findAll(doc.documentElement, (n) => n.getAttribute("role") === "menuitem");
const item = (label: string) => {
  const node = menuItems().find((n) => n.textContent.startsWith(label));
  if (!node) throw new Error(`no item ${label}`);
  return node;
};
/** What a browser sends for a right-click: the press, then contextmenu. */
const rightClick = (id: string, props: Record<string, unknown> = {}) => {
  fire(byTestId(id), "pointerdown", { button: 2 });
  return fire(byTestId(id), "contextmenu", { clientX: 100, clientY: 120, button: 2, ...props });
};
/** The keyboard's menu key: contextmenu alone, with no press before it. */
const menuKey = (id: string, props: Record<string, unknown> = {}) =>
  fire(byTestId(id), "contextmenu", { clientX: 100, clientY: 120, button: 0, ...props });
const key = (name: string) => fire(doc.activeElement ?? menuNode(), "keydown", { key: name });

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
  win = doc.defaultView as EventTarget;
  root = createRoot(container as unknown as HTMLElement);
  act(() => root!.render(<><Demo /><Other /></>));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("rendering", () => {
  it("renders nothing until a right-click, then a menu on the body, outside the row", () => {
    expect(menus()).toHaveLength(0);
    const event = rightClick("row-a");
    expect(event.defaultPrevented).toBe(true);
    const menu = menuNode();
    expect(menu.parentNode).toBe(doc.body);
    expect(byTestId("row-a").contains(menu)).toBe(false);
    expect(menu.getAttribute("aria-label")).toBe("Row actions");
  });

  it("renders items, dividers, shortcut hints, icons and the disabled and danger states", () => {
    rightClick("row-a");
    expect(menuItems().map((n) => n.textContent)).toEqual(["RenameF2", "Archive", "Delete…Ctrl+Q"]);
    expect(findAll(menuNode(), (n) => n.getAttribute("role") === "separator")).toHaveLength(1);
    expect(findAll(item("Rename"), (n) => n.getAttribute("class") === "ctx-menu-shortcut")[0].textContent).toBe("F2");
    expect(findAll(item("Rename"), (n) => n.tagName === "SVG")).toHaveLength(1);
    expect(item("Archive").getAttribute("aria-disabled")).toBe("true");
    expect(item("Rename").getAttribute("aria-disabled")).toBeNull();
    expect(item("Delete").getAttribute("data-danger")).toBe("true");
    expect(item("Rename").getAttribute("data-danger")).toBeNull();
  });

  it("opens nothing, and leaves the browser menu, for a list with no actions", () => {
    act(() => root!.render(<Demo items={[{ divider: true }]} />));
    const event = rightClick("row-a");
    expect(event.defaultPrevented).toBe(false);
    expect(menus()).toHaveLength(0);
  });

  it("places the menu at the pointer and keeps it on screen near the right and bottom edges", () => {
    rightClick("row-a");
    // The test DOM measures every element as 300 by 240 in a 1400 by 900 window.
    expect(menuNode().style).toMatchObject({ left: "100px", top: "120px", maxHeight: "884px", visibility: "visible" });
    fire(doc, "pointerdown");
    rightClick("row-a", { clientX: 1390, clientY: 890 });
    expect(menuNode().style).toMatchObject({ left: "1090px", top: "650px" });
  });

  it("hangs under a button through openAt", () => {
    fire(byTestId("more"), "click");
    // The button's test rectangle is 0,0 to 300,240: under it, and held off the left edge by the margin.
    expect(menuNode().style).toMatchObject({ left: "8px", top: "240px" });
    expect(doc.activeElement).toBe(item("Rename"));
  });

  it("closes on a second click of the button it hangs from", () => {
    fire(byTestId("more"), "click");
    expect(menus()).toHaveLength(1);
    // The press that comes before the click is the button's: dismissing on it would let the click reopen the menu.
    fire(byTestId("more"), "pointerdown");
    expect(menus()).toHaveLength(1);
    fire(byTestId("more"), "click");
    expect(menus()).toHaveLength(0);
    // And the button opens it again.
    fire(byTestId("more"), "click");
    expect(menus()).toHaveLength(1);
    // A press anywhere else still dismisses it.
    fire(byTestId("before"), "pointerdown");
    expect(menus()).toHaveLength(0);
  });
});

describe("pass-through on a mounted row", () => {
  it("Shift+Right-click opens no themed menu and is not prevented", () => {
    const event = rightClick("row-a", { shiftKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(menus()).toHaveLength(0);
  });

  it("a right-click on the open menu does not reopen it or reach the row", () => {
    rightClick("row-a");
    const before = menuNode();
    const event = fire(item("Rename"), "contextmenu", { clientX: 500, clientY: 500, button: 2 });
    expect(event.defaultPrevented).toBe(true);
    expect(menuNode()).toBe(before);
    expect(before.style.left).toBe("100px");
  });
});

describe("focus and keyboard", () => {
  it("moves focus into the menu on open: the menu for a pointer, the first enabled item for the keyboard", () => {
    byTestId("before").focus();
    rightClick("row-a");
    expect(doc.activeElement).toBe(menuNode());
    fire(doc, "pointerdown");
    menuKey("row-a");
    expect(doc.activeElement).toBe(item("Rename"));
  });

  it("ArrowDown and ArrowUp move between enabled items and wrap", () => {
    rightClick("row-a");
    key("ArrowDown");
    expect(doc.activeElement).toBe(item("Rename"));
    key("ArrowDown"); // skips the disabled item and the divider
    expect(doc.activeElement).toBe(item("Delete"));
    expect(item("Delete").getAttribute("data-active")).toBe("true");
    key("ArrowDown"); // wraps
    expect(doc.activeElement).toBe(item("Rename"));
    key("ArrowUp"); // wraps the other way
    expect(doc.activeElement).toBe(item("Delete"));
    key("ArrowUp");
    expect(doc.activeElement).toBe(item("Rename"));
  });

  it("Home and End jump to the ends", () => {
    rightClick("row-a");
    key("End");
    expect(doc.activeElement).toBe(item("Delete"));
    key("Home");
    expect(doc.activeElement).toBe(item("Rename"));
  });

  it("Enter activates the focused item, closes the menu and returns focus", () => {
    byTestId("before").focus();
    rightClick("row-a");
    key("ArrowDown");
    const event = key("Enter");
    expect(event.defaultPrevented).toBe(true);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(menus()).toHaveLength(0);
    expect(doc.activeElement).toBe(byTestId("before"));
  });

  it("Space activates too", () => {
    rightClick("row-a");
    key("End");
    key(" ");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(menus()).toHaveLength(0);
  });

  it("Enter with no item focused activates nothing and keeps the menu", () => {
    rightClick("row-a");
    key("Enter");
    expect(rename).not.toHaveBeenCalled();
    expect(menus()).toHaveLength(1);
  });

  it("Escape closes and returns focus to where it was", () => {
    byTestId("before").focus();
    rightClick("row-a");
    key("ArrowDown");
    key("Escape");
    expect(menus()).toHaveLength(0);
    expect(doc.activeElement).toBe(byTestId("before"));
    expect(rename).not.toHaveBeenCalled();
  });

  it("returns focus to what had it before the right button went down, although the press moved it", () => {
    byTestId("before").focus();
    // A browser sends the press first and moves focus off the button before it sends contextmenu.
    fire(byTestId("row-a"), "pointerdown", { button: 2 });
    byTestId("before").blur();
    expect(doc.activeElement).toBeNull();
    fire(byTestId("row-a"), "contextmenu", { clientX: 100, clientY: 120, button: 2 });
    key("Escape");
    expect(doc.activeElement).toBe(byTestId("before"));
  });

  it("the pointer and the keyboard share one highlight", () => {
    rightClick("row-a");
    fire(item("Delete"), "pointermove");
    expect(doc.activeElement).toBe(item("Delete"));
    fire(item("Archive"), "pointermove"); // disabled: the highlight stays
    expect(doc.activeElement).toBe(item("Delete"));
    key("ArrowUp");
    expect(doc.activeElement).toBe(item("Rename"));
  });
});

describe("activation by click", () => {
  it("runs the action, closes the menu and does not click the row underneath", () => {
    rightClick("row-a");
    fire(item("Delete"), "click");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(menus()).toHaveLength(0);
    expect(rowClick).not.toHaveBeenCalled();
  });

  it("a disabled item is not a dead click that closes the menu: it does nothing at all", () => {
    rightClick("row-a");
    fire(item("Archive"), "click");
    expect(refused).not.toHaveBeenCalled();
    expect(menus()).toHaveLength(1);
    expect(rowClick).not.toHaveBeenCalled();
  });
});

describe("dismissal", () => {
  beforeEach(() => {
    byTestId("before").focus();
    rightClick("row-a");
    expect(menus()).toHaveLength(1);
  });

  it("closes on a press outside", () => {
    fire(byTestId("row-b"), "pointerdown");
    expect(menus()).toHaveLength(0);
    expect(doc.activeElement).toBe(byTestId("before"));
  });

  it("stays open on a press inside", () => {
    fire(item("Archive"), "pointerdown");
    expect(menus()).toHaveLength(1);
  });

  it("closes when something else scrolls, not when the menu itself scrolls", () => {
    fire(menuNode(), "scroll");
    expect(menus()).toHaveLength(1);
    fire(container, "scroll");
    expect(menus()).toHaveLength(0);
  });

  it("closes when the window loses focus", () => {
    fire(win, "blur");
    expect(menus()).toHaveLength(0);
  });

  it("closes on resize", () => {
    fire(win, "resize");
    expect(menus()).toHaveLength(0);
  });

  it("closes on Tab", () => {
    key("Tab");
    expect(menus()).toHaveLength(0);
  });

  it("closes through closeContextMenu, which says whether a menu was open", () => {
    let closed = false;
    act(() => { closed = closeContextMenu(); });
    expect(closed).toBe(true);
    expect(menus()).toHaveLength(0);
    expect(doc.activeElement).toBe(byTestId("before"));
    expect(closeContextMenu()).toBe(false);
  });

  it("removes its listeners when it closes", () => {
    key("Escape");
    byTestId("row-b").focus();
    fire(doc, "pointerdown");
    fire(win, "blur");
    expect(doc.activeElement).toBe(byTestId("row-b"));
  });
});

describe("one menu at a time", () => {
  it("a second right-click from the same owner moves the menu", () => {
    byTestId("before").focus();
    rightClick("row-a");
    const first = menuNode();
    // The keyboard's menu key sends no press first, so the open menu is moved, not closed and rebuilt.
    menuKey("row-b", { clientX: 400, clientY: 300 });
    expect(menus()).toHaveLength(1);
    expect(menuNode()).toBe(first);
    expect(menuNode().style).toMatchObject({ left: "400px", top: "300px" });
    key("Escape");
    expect(doc.activeElement).toBe(byTestId("before"));
  });

  it("a second right-click with the mouse closes the menu on the press and opens it at the new place", () => {
    byTestId("before").focus();
    rightClick("row-a");
    rightClick("row-b", { clientX: 400, clientY: 300 });
    expect(menus()).toHaveLength(1);
    expect(menuNode().style).toMatchObject({ left: "400px", top: "300px" });
    key("Escape");
    expect(doc.activeElement).toBe(byTestId("before"));
  });

  it("opening another component's menu closes the first", () => {
    menuKey("row-a");
    menuKey("other", { clientX: 600, clientY: 200 });
    expect(menus()).toHaveLength(1);
    expect(menuItems().map((n) => n.textContent)).toEqual(["Other action"]);
    menuKey("row-a");
    expect(menus()).toHaveLength(1);
    expect(menuItems()).toHaveLength(3);
  });
});

describe("inside a modal dialog", () => {
  const closeDialog = vi.fn();

  function Dialog() {
    const menu = useContextMenu();
    const dialogRef = useModalFocus({ onClose: closeDialog });
    return (
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Settings">
        <button type="button" data-testid="dialog-button">In the dialog</button>
        <div data-testid="dialog-row" onContextMenu={(event) => menu.open(event, rowItems())}>Row</div>
        {menu.element}
      </div>
    );
  }

  beforeEach(() => {
    act(() => root!.render(<Dialog />));
    expect(doc.activeElement).toBe(byTestId("dialog-button"));
    rightClick("dialog-row");
  });

  it("the dialog's focus trap leaves focus in the menu, which is rendered outside the dialog", () => {
    expect(menuNode().parentNode).toBe(doc.body);
    expect(isInsideContextMenu(menuNode())).toBe(true);
    expect(isInsideContextMenu(byTestId("dialog-row"))).toBe(false);
    key("ArrowDown");
    fire(item("Rename"), "focusin");
    expect(doc.activeElement).toBe(item("Rename"));
  });

  it("Escape closes the menu first and the dialog only on the next press", () => {
    // Dispatched at the document, where the dialog's own Escape listener hears it before the menu does.
    fire(doc, "keydown", { key: "Escape" });
    expect(menus()).toHaveLength(0);
    expect(closeDialog).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(byTestId("dialog-button"));
    fire(doc, "keydown", { key: "Escape" });
    expect(closeDialog).toHaveBeenCalledTimes(1);
  });
});

describe("theming", () => {
  const css = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

  it("uses theme tokens only: no literal colour in the menu's stylesheet", () => {
    const rules = css("./contextMenu.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    for (const token of ["--panel", "--panel-border", "--text", "--text-dim", "--err", "--control-hover", "--shadow"]) {
      expect(rules).toContain(`var(${token})`);
    }
  });

  it("stacks above the modal layer", () => {
    expect(css("./contextMenu.css")).toMatch(/\.ctx-menu\s*\{[^}]*z-index:\s*calc\(var\(--layer-modal, 10000\) \+ 10\)/);
  });

  it("takes the float surface in the glass themes", () => {
    expect(css("../theme/glass.css")).toMatch(/\.ctx-menu\s*\{[^}]*background:\s*var\(--glass-float\)/);
  });
});
