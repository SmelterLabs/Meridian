import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overflowMenu, overflowMenuLayer } from "../mc/overflowMenu";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { SettingsWindow } from "../settings/SettingsWindow";
import { openSettings, settingsStoreForTests } from "../settings/settingsStore";

import {
  getFocusableElements,
  resetModalFocusState,
  useModalFocus,
} from "./useModalFocus";

// ── Minimal DOM (same approach as the adjacent panel tests) ─────────────────
// Document listeners are functional here so both trap paths (dialog-level
// bubble and document-level capture) can be exercised.

class FakeNode {
  nodeType = 0;
  parentNode: FakeNode | null = null;
  ownerDocument: any = null;
  childNodes: FakeNode[] = [];

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    return this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
  }

  appendChild(child: FakeNode) {
    child.parentNode?.removeChild(child);
    this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }

  insertBefore(child: FakeNode, reference: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const index = reference ? this.childNodes.indexOf(reference) : this.childNodes.length;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild(child: FakeNode) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  contains(candidate: FakeNode): boolean {
    return candidate === this || this.childNodes.some((child) => child.contains(candidate));
  }
}

class FakeText extends FakeNode {
  nodeType = 3;

  constructor(public nodeValue: string) {
    super();
  }

  get textContent() {
    return this.nodeValue;
  }

  set textContent(value: string) {
    this.nodeValue = String(value);
  }
}

type StoredListener = { listener: (event: any) => void; capture: boolean };

class FakeElement extends FakeNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = {};
  className = "";
  disabled = false;
  tabIndex = 0;
  private ownText = "";
  private attrs: Record<string, unknown> = {};
  private listeners = new Map<string, StoredListener[]>();

  constructor(tag: string) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get options() {
    return this.childNodes;
  }

  get textContent(): string {
    return this.ownText || this.childNodes.map((child: any) => child.textContent ?? "").join("");
  }

  set textContent(value: string) {
    this.ownText = String(value);
    this.childNodes = [];
  }

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node) {
      if (node === this.ownerDocument?.body || node === this.ownerDocument?.documentElement) return true;
      node = node.parentNode;
    }
    return false;
  }

  appendChild(child: FakeNode) {
    this.ownText = "";
    return super.appendChild(child);
  }

  insertBefore(child: FakeNode, reference: FakeNode | null) {
    this.ownText = "";
    return super.insertBefore(child, reference);
  }

  setAttribute(key: string, value: unknown) {
    this.attrs[key] = value;
    if (key === "class") this.className = String(value);
    if (key === "disabled") this.disabled = true;
    if (key === "tabindex") this.tabIndex = Number(value);
  }

  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }

  getAttributeNames() {
    return Object.keys(this.attrs);
  }

  removeAttribute(key: string) {
    delete this.attrs[key];
    if (key === "disabled") this.disabled = false;
  }

  hasAttribute(key: string) {
    return key in this.attrs;
  }

  addEventListener(type: string, listener: (event: any) => void, options?: boolean | { capture?: boolean }) {
    const capture = options === true || (typeof options === "object" && !!options.capture);
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), { listener, capture }]);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((stored) => stored.listener !== listener),
    );
  }

  dispatchEvent(event: any) {
    if (!event.target) event.target = this;
    const path: FakeElement[] = [];
    for (let node: FakeNode | null = this; node; node = node.parentNode) {
      if (node instanceof FakeElement) path.push(node);
    }
    for (const node of [...path].reverse()) {
      for (const stored of node.listeners.get(event.type) ?? []) {
        if (stored.capture) stored.listener(event);
      }
      if (event.cancelBubble) return !event.defaultPrevented;
    }
    for (const node of path) {
      for (const stored of node.listeners.get(event.type) ?? []) {
        if (!stored.capture) stored.listener(event);
      }
      if (event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }

  focus() {
    if (!this.isConnected || !this.ownerDocument) return;
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
}

class FakeHTMLIFrameElement extends FakeElement {}

function installDom() {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const docListeners = new Map<string, Set<(event: any) => void>>();
  const doc: any = {
    nodeType: 9,
    createElement: (tag: string) => {
      const element = new FakeElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createElementNS: (_namespace: string, tag: string) => {
      const element = new FakeElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createTextNode: (text: string) => {
      const node = new FakeText(text);
      node.ownerDocument = doc;
      return node;
    },
    createComment: () => ({ nodeType: 8, ownerDocument: doc }),
    createDocumentFragment: () => {
      const element = new FakeElement("fragment");
      element.ownerDocument = doc;
      return element;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type: string, listener: (event: any) => void) {
      const entries = docListeners.get(type) ?? new Set();
      entries.add(listener);
      docListeners.set(type, entries);
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      docListeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: any) {
      if (!event.target) event.target = doc;
      for (const listener of docListeners.get(event.type) ?? []) listener(event);
      return !event.defaultPrevented;
    },
    activeElement: null,
    documentElement: null,
    body: null,
    head: null,
    defaultView: null,
  };
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.head = doc.createElement("head");
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;
  const win: any = {
    document: doc,
    navigator: { userAgent: "node" },
    location: { href: "http://localhost/" },
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  (globalThis as any).HTMLElement = FakeElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;
  return { doc, docListeners };
}

function findAll(root: FakeNode, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
}

function buttonsIn(doc: any): FakeElement[] {
  return findAll(doc.body as FakeNode, (el) => el.tagName === "BUTTON");
}

function dialogIn(doc: any, label?: string): FakeElement {
  const found = findAll(
    doc.body as FakeNode,
    (el) => el.getAttribute("role") === "dialog" && (label === undefined || el.getAttribute("aria-label") === label),
  )[0];
  if (!found) throw new Error(`no dialog${label ? ` "${label}"` : ""} mounted`);
  return found;
}

function keyEvent(init: Record<string, unknown>) {
  const event: any = {
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
    ...init,
  };
  return event;
}

async function fireKey(element: FakeElement, init: Record<string, unknown>) {
  const event = keyEvent(init);
  await act(async () => {
    element.dispatchEvent(event);
  });
  return event;
}

async function fireDocKey(doc: any, init: Record<string, unknown>) {
  const event = keyEvent(init);
  await act(async () => {
    doc.dispatchEvent(event);
  });
  return event;
}

async function pressEscape(target: FakeElement) {
  const event = keyEvent({ type: "keydown", key: "Escape", target });
  await act(async () => {
    // The harness models document capture separately from element dispatch.
    target.ownerDocument.dispatchEvent(event);
    if (!event.cancelBubble) target.dispatchEvent(event);
  });
}

// ── Hosts ────────────────────────────────────────────────────────────────────

function ButtonDialog({
  onClose,
  active,
  labels = ["First", "Middle", "Last"],
}: {
  onClose: () => void;
  active?: boolean;
  labels?: readonly string[];
}) {
  const dialogRef = useModalFocus<HTMLDivElement>({ active: active ?? true, onClose });
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Buttons">
      {labels.map((label) => (
        <button key={label} type="button">
          {label}
        </button>
      ))}
    </div>
  );
}

function InitialFocusDialog({ onClose }: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLDivElement>({ onClose, initialFocus: closeRef });
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Initial">
      <button type="button">First</button>
      <button ref={closeRef} type="button">
        Close
      </button>
    </div>
  );
}

function NestedHost({ outerClose, innerClose }: { outerClose: () => void; innerClose: () => void }) {
  const [innerOpen, setInnerOpen] = useState(false);
  const outerRef = useModalFocus<HTMLDivElement>({ onClose: outerClose });
  const innerRef = useModalFocus<HTMLDivElement>({
    active: innerOpen,
    onClose: () => {
      innerClose();
      setInnerOpen(false);
    },
  });
  return (
    <div ref={outerRef} role="dialog" aria-modal="true" aria-label="Outer">
      <button type="button">Outer A</button>
      <button type="button" onClick={() => setInnerOpen(true)}>
        Open inner
      </button>
      {innerOpen ? (
        <div>
          <div ref={innerRef} role="dialog" aria-modal="true" aria-label="Inner">
            <button type="button">Inner X</button>
            <button type="button">Inner Y</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FieldsetDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useModalFocus<HTMLDivElement>({ onClose });
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Fieldset">
      <fieldset disabled>
        <legend>
          <button type="button">Legend</button>
        </legend>
        <button type="button">Inner</button>
      </fieldset>
      <button type="button">After</button>
    </div>
  );
}

function NegativeTabDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useModalFocus<HTMLDivElement>({ onClose });
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Negative">
      <button type="button" tabIndex={-2}>
        Neg
      </button>
      <button type="button">Mid</button>
      <button type="button" tabIndex={-99}>
        NegDeep
      </button>
    </div>
  );
}

function EnableDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useModalFocus<HTMLDivElement>({ onClose });
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Enable">
      <button type="button" disabled>
        One
      </button>
      <button type="button" disabled>
        Two
      </button>
    </div>
  );
}

function RerenderHost({ onClose }: { onClose: () => void }) {
  const [count, setCount] = useState(0);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLDivElement>({ onClose, initialFocus: closeRef });
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Rerender">
      <button type="button">First</button>
      <button ref={closeRef} type="button" onClick={() => setCount((value) => value + 1)}>
        Close {count}
      </button>
    </div>
  );
}

// ── Setup ────────────────────────────────────────────────────────────────────

let root: Root | null = null;

beforeEach(() => {
  resetModalFocusState();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  resetModalFocusState();
  settingsStoreForTests.reset();
  vi.restoreAllMocks();
});

async function mountOpener() {
  const { doc, docListeners } = installDom();
  const opener = doc.createElement("button") as FakeElement;
  opener.setAttribute("id", "opener");
  doc.body.appendChild(opener);
  opener.focus();
  const container = doc.createElement("div") as FakeElement;
  doc.body.appendChild(container);
  root = createRoot(container as unknown as HTMLElement);
  return { doc, docListeners, opener, container };
}

async function mountProjectSettings() {
  const { doc } = await mountOpener();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ profiles: [] }));
  const folder = "C:/dev/Atlas";
  const noop = () => {};
  await act(async () => {
    openSettings("projects");
    root?.render(<SettingsWindow projects={<ProjectsSettings
      projects={[{ name: "Atlas", folder, createdAt: "", lastActiveAt: "",
        workers: [{ id: "w1", label: "Worker 1", folder: "C:/dev/Atlas-w1", harness: "codex" }] }]}
      activeFolder={folder}
      sessionsByWorkspace={new Map()}
      onRefreshProjects={noop}
      onCloseProject={noop}
      onDeleteProject={noop}
      onSaveEligibility={async () => {}}
      onOpenWorker={noop}
      onWorkerRemoved={noop}
      onSeatAccountChange={noop}
    />} />);
  });
  return doc;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("useModalFocus", () => {
  it("focuses the explicit ref on open and restores the opener on unmount", async () => {
    const { doc, opener } = await mountOpener();
    await act(async () => {
      root?.render(<InitialFocusDialog onClose={() => {}} />);
    });
    const close = buttonsIn(doc).find((button) => button.textContent === "Close")!;
    expect(doc.activeElement).toBe(close);
    await act(async () => {
      root?.unmount();
    });
    root = null;
    expect(doc.activeElement).toBe(opener);
  });

  it("defaults initial focus to the first focusable child", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} />);
    });
    const [first] = buttonsIn(doc).filter((button) => button.textContent !== "");
    expect(first?.textContent).toBe("First");
    expect(doc.activeElement).toBe(first);
  });

  it("wraps Tab from last to first and Shift+Tab from first to last", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} />);
    });
    const dialogButtons = buttonsIn(doc).filter((button) => dialogIn(doc).contains(button));
    const [first, middle, last] = dialogButtons;
    last!.focus();
    const wrapped = await fireKey(last!, { type: "keydown", key: "Tab", shiftKey: false });
    expect(wrapped.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(first);

    const wrappedBack = await fireKey(first!, { type: "keydown", key: "Tab", shiftKey: true });
    expect(wrappedBack.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(last);

    // A Tab in the middle of the order is left to the browser.
    middle!.focus();
    const middleTab = await fireKey(middle!, { type: "keydown", key: "Tab", shiftKey: false });
    expect(middleTab.defaultPrevented).toBe(false);
    expect(doc.activeElement).toBe(middle);
  });

  it("skips controls disabled or hidden after open, live on every Tab", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} labels={["One", "Two", "Three", "Four"]} />);
    });
    const dialogButtons = buttonsIn(doc).filter((button) => dialogIn(doc).contains(button));
    const [one, two, three, four] = dialogButtons;

    // Disable and hide at runtime; the next Tab must honor both.
    two!.disabled = true;
    three!.setAttribute("hidden", "");
    four!.setAttribute("disabled", "");
    expect(getFocusableElements(dialogIn(doc) as unknown as Element).map((el: any) => el.textContent)).toEqual([
      "One",
    ]);

    one!.focus();
    const wrapped = await fireKey(one!, { type: "keydown", key: "Tab", shiftKey: false });
    expect(wrapped.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(one);

    // Re-enabling restores the control to the Tab order without a remount.
    two!.disabled = false;
    three!.removeAttribute("hidden");
    four!.removeAttribute("disabled");
    expect(getFocusableElements(dialogIn(doc) as unknown as Element)).toHaveLength(4);
    const plain = await fireKey(one!, { type: "keydown", key: "Tab", shiftKey: false });
    expect(plain.defaultPrevented).toBe(false);
  });

  it("focuses the dialog itself with zero focusables and traps nothing after close", async () => {
    const { doc, docListeners, opener } = await mountOpener();
    function EmptyDialog({ onClose }: { onClose: () => void }) {
      const dialogRef = useModalFocus<HTMLDivElement>({ onClose });
      return (
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Empty">
          <p>No controls here</p>
        </div>
      );
    }
    await act(async () => {
      root?.render(<EmptyDialog onClose={() => {}} />);
    });
    const dialog = dialogIn(doc);
    expect(doc.activeElement).toBe(dialog);
    const tab = await fireKey(dialog, { type: "keydown", key: "Tab", shiftKey: false });
    expect(tab.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(dialog);

    await act(async () => {
      root?.unmount();
    });
    root = null;
    expect(doc.activeElement).toBe(opener);
    expect(docListeners.get("keydown")?.size ?? 0).toBe(0);
    expect(docListeners.get("focusin")?.size ?? 0).toBe(0);
    const after = await fireKey(opener, { type: "keydown", key: "Tab", shiftKey: false });
    expect(after.defaultPrevented).toBe(false);
  });

  it("closes on Escape exactly once from either dispatch path", async () => {
    const first = await mountOpener();
    const onCloseElement = vi.fn();
    await act(async () => {
      root?.render(<ButtonDialog onClose={onCloseElement} />);
    });
    const inner = buttonsIn(first.doc).find((button) => button.textContent === "First")!;
    await fireKey(inner, { type: "keydown", key: "Escape" });
    expect(onCloseElement).toHaveBeenCalledTimes(1);
    await act(async () => {
      root?.unmount();
    });
    root = null;

    // Same event delivered through both listeners (real-browser capture +
    // bubble for one press) still closes once.
    const second = await mountOpener();
    const onCloseBoth = vi.fn();
    await act(async () => {
      root?.render(<ButtonDialog onClose={onCloseBoth} />);
    });
    const target = buttonsIn(second.doc).find((button) => button.textContent === "First")!;
    const shared = keyEvent({ type: "keydown", key: "Escape" });
    await act(async () => {
      target.dispatchEvent(shared);
      second.doc.dispatchEvent(shared);
    });
    expect(onCloseBoth).toHaveBeenCalledTimes(1);
    await act(async () => {
      root?.unmount();
    });
    root = null;

    // A bare document dispatch (focus never entered the subtree) also closes.
    const third = await mountOpener();
    const onCloseDoc = vi.fn();
    await act(async () => {
      root?.render(<ButtonDialog onClose={onCloseDoc} />);
    });
    await fireDocKey(third.doc, { type: "keydown", key: "Escape" });
    expect(onCloseDoc).toHaveBeenCalledTimes(1);
  });

  it.each(["trigger", "menu item"] as const)("closes only the open menu on Escape from its %s", async (focus) => {
    const { doc } = await mountOpener();
    function Host() {
      const [open, setOpen] = useState(true);
      const [activeIndex, setActiveIndex] = useState<number | null>(null);
      const ref = useModalFocus({ active: open, onClose: () => setOpen(false) });
      return open && (
        <div ref={ref} role="dialog" aria-label="Worker roles" {...overflowMenuLayer("test")}>
          {overflowMenu({
            id: "modal-role", ariaLabel: "Role",
            open: activeIndex !== null, activeIndex: activeIndex ?? -1,
            actions: [{ key: "reviewer", label: "Reviewer", onSelect: () => {} }],
            onOpen: setActiveIndex, onClose: () => setActiveIndex(null), onActiveIndex: setActiveIndex,
          })}
        </div>
      );
    }
    await act(async () => root?.render(<Host />));
    const trigger = buttonsIn(doc).find((button) => button.getAttribute("aria-label") === "Role")!;
    if (focus === "trigger") {
      await act(async () => { trigger.dispatchEvent(keyEvent({ type: "click" })); });
    } else {
      await fireKey(trigger, { type: "keydown", key: "ArrowDown" });
    }
    const item = buttonsIn(doc).find((button) => button.getAttribute("role") === "menuitem")!;
    expect(item).toBeDefined();
    const target = focus === "trigger" ? trigger : item;
    expect(doc.activeElement).toBe(target);

    await pressEscape(target);
    expect(dialogIn(doc, "Worker roles")).toBeDefined();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(doc.activeElement).toBe(trigger);
    expect(buttonsIn(doc).some((button) => button.getAttribute("role") === "menuitem")).toBe(false);

    await pressEscape(trigger);
    expect(findAll(doc.body, (element) => element.getAttribute("role") === "dialog")).toHaveLength(0);
  });

  it("keeps Settings → Projects open on the first Escape from a worker's Role menu", async () => {
    const doc = await mountProjectSettings();
    const trigger = buttonsIn(doc).find((button) => button.getAttribute("aria-label") === "Review role for Worker 1")!;
    trigger.focus();
    await act(async () => { trigger.dispatchEvent(keyEvent({ type: "click" })); });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(findAll(dialogIn(doc), (element) => element.getAttribute("role") === "menu")).toHaveLength(1);

    await pressEscape(trigger);
    expect(dialogIn(doc).className).toBe("settings-window");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(doc.activeElement).toBe(trigger);

    await pressEscape(trigger);
    expect(findAll(doc.body, (element) => element.className === "settings-window")).toHaveLength(0);
  });

  it("closes the roster's menu, roster dialog, and Settings on separate Escape presses", async () => {
    const doc = await mountProjectSettings();
    const addWorkers = buttonsIn(doc).find((button) => button.textContent === "Add or remove workers")!;
    addWorkers.focus();
    await act(async () => { addWorkers.dispatchEvent(keyEvent({ type: "click" })); });
    const roster = dialogIn(doc, "Workers");
    const trigger = findAll(roster, (element) => element.getAttribute("aria-haspopup") === "menu")[0]!;
    trigger.focus();
    await act(async () => { trigger.dispatchEvent(keyEvent({ type: "click" })); });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(findAll(roster, (element) => element.getAttribute("role") === "menu")).toHaveLength(1);

    await pressEscape(trigger);
    expect(dialogIn(doc, "Workers")).toBe(roster);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(doc.activeElement).toBe(trigger);

    await pressEscape(trigger);
    expect(findAll(doc.body, (element) => element.getAttribute("role") === "dialog")).toHaveLength(1);
    expect(dialogIn(doc).className).toBe("settings-window");
    expect(doc.activeElement).toBe(addWorkers);

    await pressEscape(addWorkers);
    expect(findAll(doc.body, (element) => element.getAttribute("role") === "dialog")).toHaveLength(0);
  });

  it("redirects a Tab from a stray outside focus back into the dialog", async () => {
    const { doc, opener } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} />);
    });
    opener.focus();
    const event = await fireDocKey(doc, { type: "keydown", key: "Tab", shiftKey: false, target: opener });
    expect(event.defaultPrevented).toBe(true);
    expect(doc.activeElement?.textContent).toBe("First");
  });

  it("inerts background siblings and restores preexisting state on close", async () => {
    const { doc, opener, container } = await mountOpener();
    const sticky = doc.createElement("button") as FakeElement;
    sticky.setAttribute("inert", "");
    sticky.setAttribute("aria-hidden", "false");
    doc.body.appendChild(sticky);

    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} />);
    });
    const dialog = dialogIn(doc);
    expect(opener.getAttribute("inert")).toBe("");
    expect(opener.getAttribute("aria-hidden")).toBe("true");
    expect(sticky.getAttribute("inert")).toBe("");
    expect(sticky.getAttribute("aria-hidden")).toBe("false");
    expect(container.hasAttribute("inert")).toBe(false);
    expect(dialog.hasAttribute("inert")).toBe(false);
    expect(doc.body.hasAttribute("inert")).toBe(false);

    await act(async () => {
      root?.unmount();
    });
    root = null;
    expect(opener.hasAttribute("inert")).toBe(false);
    expect(opener.hasAttribute("aria-hidden")).toBe(false);
    expect(sticky.getAttribute("inert")).toBe("");
    expect(sticky.getAttribute("aria-hidden")).toBe("false");
  });

  it("stacks nested dialogs: inner traps, Escape closes inner only, outer resumes", async () => {
    const { doc, opener } = await mountOpener();
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    await act(async () => {
      root?.render(<NestedHost outerClose={outerClose} innerClose={innerClose} />);
    });
    const outerA = buttonsIn(doc).find((button) => button.textContent === "Outer A")!;
    const openInner = buttonsIn(doc).find((button) => button.textContent === "Open inner")!;
    expect(doc.activeElement).toBe(outerA);

    openInner.focus();
    await act(async () => {
      openInner.dispatchEvent(keyEvent({ type: "click" }));
    });
    const innerX = buttonsIn(doc).find((button) => button.textContent === "Inner X")!;
    const innerY = buttonsIn(doc).find((button) => button.textContent === "Inner Y")!;
    expect(doc.activeElement).toBe(innerX);
    // The outer dialog's own controls are inert while the inner is on top.
    expect(outerA.getAttribute("inert")).toBe("");
    expect(opener.getAttribute("inert")).toBe("");

    // Tab wraps inside the inner dialog.
    innerY.focus();
    await fireKey(innerY, { type: "keydown", key: "Tab", shiftKey: false });
    expect(doc.activeElement).toBe(innerX);

    // A document-level Escape closes only the top dialog.
    await fireDocKey(doc, { type: "keydown", key: "Escape" });
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
    expect(findAll(doc.body as FakeNode, (el) => el.getAttribute("aria-label") === "Inner")).toHaveLength(0);
    // Focus returns into the outer dialog and the outer trap resumes.
    expect(doc.activeElement).toBe(openInner);
    expect(outerA.hasAttribute("inert")).toBe(false);
    expect(opener.getAttribute("inert")).toBe("");
    openInner.focus();
    await fireKey(openInner, { type: "keydown", key: "Tab", shiftKey: false });
    expect(doc.activeElement).toBe(outerA);

    // The outer dialog still closes on Escape afterwards.
    await fireKey(openInner, { type: "keydown", key: "Escape" });
    expect(outerClose).toHaveBeenCalledTimes(1);
  });

  it("tolerates rerenders without stealing focus or losing the trap", async () => {
    const { doc, opener } = await mountOpener();
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    await act(async () => {
      root?.render(<RerenderHost onClose={firstClose} />);
    });
    const close = buttonsIn(doc).find((button) => button.textContent.startsWith("Close"))!;
    expect(doc.activeElement).toBe(close);

    await act(async () => {
      root?.render(<RerenderHost onClose={secondClose} />);
    });
    expect(doc.activeElement).toBe(close);
    expect(opener.getAttribute("inert")).toBe("");

    const last = buttonsIn(doc).find((button) => dialogIn(doc, "Rerender").contains(button) && button.textContent.startsWith("Close"))!;
    await fireKey(last, { type: "keydown", key: "Tab", shiftKey: false });
    expect(doc.activeElement?.textContent).toBe("First");

    await fireKey(doc.activeElement as FakeElement, { type: "keydown", key: "Escape" });
    expect(secondClose).toHaveBeenCalledTimes(1);
    expect(firstClose).not.toHaveBeenCalled();
  });

  it("does nothing while inactive and activates when enabled", async () => {
    const { doc, opener, docListeners } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} active={false} />);
    });
    expect(doc.activeElement).toBe(opener);
    expect(opener.hasAttribute("inert")).toBe(false);
    expect(docListeners.get("keydown")?.size ?? 0).toBe(0);

    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} active />);
    });
    expect(doc.activeElement?.textContent).toBe("First");
    expect(opener.getAttribute("inert")).toBe("");

    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} active={false} />);
    });
    expect(doc.activeElement).toBe(opener);
    expect(opener.hasAttribute("inert")).toBe(false);
  });

  it("treats disabled-fieldset descendants as untabbable except in the first legend", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<FieldsetDialog onClose={() => {}} />);
    });
    const dialog = dialogIn(doc);
    const live = getFocusableElements(dialog as unknown as Element) as unknown as FakeElement[];
    expect(live.map((el) => el.textContent)).toEqual(["Legend", "After"]);

    // Initial focus skips the fieldset-disabled control.
    const legend = buttonsIn(doc).find((button) => button.textContent === "Legend")!;
    const after = buttonsIn(doc).find((button) => button.textContent === "After")!;
    expect(doc.activeElement).toBe(legend);

    // Wrap-around also skips it: Tab on the last tabbable reaches the legend.
    after.focus();
    const wrapped = await fireKey(after, { type: "keydown", key: "Tab", shiftKey: false });
    expect(wrapped.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(legend);
  });

  it("excludes every negative tabindex, not only exactly -1", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<NegativeTabDialog onClose={() => {}} />);
    });
    const dialog = dialogIn(doc);
    const live = getFocusableElements(dialog as unknown as Element) as unknown as FakeElement[];
    expect(live.map((el) => el.textContent)).toEqual(["Mid"]);

    const mid = buttonsIn(doc).find((button) => button.textContent === "Mid")!;
    expect(doc.activeElement).toBe(mid);
    const tab = await fireKey(mid, { type: "keydown", key: "Tab", shiftKey: false });
    expect(tab.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(mid);
  });

  it("wraps Tab from the dialog itself once children become eligible", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<EnableDialog onClose={() => {}} />);
    });
    const dialog = dialogIn(doc);
    expect(doc.activeElement).toBe(dialog);

    const one = buttonsIn(doc).find((button) => button.textContent === "One")!;
    const two = buttonsIn(doc).find((button) => button.textContent === "Two")!;
    // React renders `disabled` as an attribute; clear both paths to enable.
    for (const button of [one, two]) {
      button.removeAttribute("disabled");
      button.disabled = false;
    }
    expect(getFocusableElements(dialog as unknown as Element)).toHaveLength(2);

    // Focus still sits on the dialog; Tab must wrap into the live list,
    // never fall through to the background.
    const forward = await fireKey(dialog, { type: "keydown", key: "Tab", shiftKey: false });
    expect(forward.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(one);

    dialog.focus();
    const backward = await fireKey(dialog, { type: "keydown", key: "Tab", shiftKey: true });
    expect(backward.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(two);
  });

  it("wraps Tab from a mid-list control that leaves the live tabbables", async () => {
    const { doc } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} labels={["A", "B", "C"]} />);
    });
    const dialogButtons = buttonsIn(doc).filter((button) => dialogIn(doc).contains(button));
    const [a, b, c] = dialogButtons;

    b!.focus();
    b!.disabled = true;
    const forward = await fireKey(b!, { type: "keydown", key: "Tab", shiftKey: false });
    expect(forward.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(a);

    b!.disabled = false;
    b!.focus();
    b!.disabled = true;
    const backward = await fireKey(b!, { type: "keydown", key: "Tab", shiftKey: true });
    expect(backward.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(c);
  });

  it("survives a removed opener without throwing or trapping", async () => {
    const { doc, opener } = await mountOpener();
    await act(async () => {
      root?.render(<ButtonDialog onClose={() => {}} />);
    });
    doc.body.removeChild(opener);
    expect(opener.isConnected).toBe(false);
    await act(async () => {
      root?.unmount();
    });
    root = null;
    const after = await fireDocKey(doc, { type: "keydown", key: "Tab", shiftKey: false });
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("getFocusableElements", () => {
  it("collects tabbables in order and skips disabled, hidden, and inert subtrees", async () => {
    const { doc } = await mountOpener();
    const host = doc.createElement("div") as FakeElement;
    doc.body.appendChild(host);
    const add = (tag: string, attrs: Record<string, string> = {}): FakeElement => {
      const el = doc.createElement(tag) as FakeElement;
      for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
      host.appendChild(el);
      return el;
    };

    const link = add("a", { href: "https://example.invalid" });
    add("a");
    const button = add("button");
    add("button", { disabled: "" });
    const input = add("input", { type: "text" });
    add("input", { type: "hidden" });
    const select = add("select");
    const area = add("textarea");
    const indexed = add("div", { tabindex: "0" });
    add("div", { tabindex: "-1" });
    add("span", { hidden: "" });
    const styled = add("button");
    styled.style.display = "none";
    const inertWrap = add("div", { inert: "" });
    const inertButton = doc.createElement("button") as FakeElement;
    inertWrap.appendChild(inertButton);

    const found = getFocusableElements(host as unknown as Element) as unknown as FakeElement[];
    expect(found.length).toBe(6);
    expect(found[0]).toBe(link);
    expect(found[1]).toBe(button);
    expect(found[2]).toBe(input);
    expect(found[3]).toBe(select);
    expect(found[4]).toBe(area);
    expect(found[5]).toBe(indexed);
  });

  it("exempts only the first legend of a disabled fieldset, per nesting level", async () => {
    const { doc } = await mountOpener();
    const host = doc.createElement("div") as FakeElement;
    doc.body.appendChild(host);

    const fieldset = doc.createElement("fieldset") as FakeElement;
    fieldset.setAttribute("disabled", "");
    host.appendChild(fieldset);
    const legend = doc.createElement("legend") as FakeElement;
    fieldset.appendChild(legend);
    const legendBtn = doc.createElement("button") as FakeElement;
    legend.appendChild(legendBtn);
    const nested = doc.createElement("fieldset") as FakeElement;
    nested.setAttribute("disabled", "");
    legend.appendChild(nested);
    const nestedBtn = doc.createElement("button") as FakeElement;
    nested.appendChild(nestedBtn);
    const innerBtn = doc.createElement("button") as FakeElement;
    fieldset.appendChild(innerBtn);
    const secondLegend = doc.createElement("legend") as FakeElement;
    fieldset.appendChild(secondLegend);
    const secondLegendBtn = doc.createElement("button") as FakeElement;
    secondLegend.appendChild(secondLegendBtn);
    const freeBtn = doc.createElement("button") as FakeElement;
    host.appendChild(freeBtn);

    const found = getFocusableElements(host as unknown as Element) as unknown as FakeElement[];
    expect(found.length).toBe(2);
    expect(found[0]).toBe(legendBtn);
    expect(found[1]).toBe(freeBtn);
    expect(found.indexOf(innerBtn)).toBe(-1);
    expect(found.indexOf(secondLegendBtn)).toBe(-1);
    expect(found.indexOf(nestedBtn)).toBe(-1);
  });
});
