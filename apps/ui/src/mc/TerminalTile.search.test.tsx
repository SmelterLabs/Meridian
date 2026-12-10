import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const themeHarness = vi.hoisted(() => ({
  current: "night-circuit" as "celestial" | "night-circuit",
  listeners: new Set<() => void>(),
}));

vi.mock("../theme/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../theme/theme")>();
  return {
    ...actual,
    getTheme: () => themeHarness.current,
    subscribeTheme: (listener: () => void) => {
      themeHarness.listeners.add(listener);
      return () => {
        themeHarness.listeners.delete(listener);
      };
    },
  };
});

const transportHarness = vi.hoisted(() => ({
  call: vi.fn().mockResolvedValue([]),
  subscribe: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../transport", () => ({
  detectEnvironment: () => "tauri",
  getTransport: () => transportHarness,
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn().mockResolvedValue(""),
  readImage: vi.fn().mockRejectedValue(new Error("no image")),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

const terminalHarness = vi.hoisted(() => ({
  instances: [] as any[],
  lines: ["Error one", "ok line", "ERROR two"],
  cellLines: null as string[][] | null,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    buffer: any;
    selection: { column: number; row: number; length: number } | null = null;
    selectionListeners: Array<() => void> = [];
    resizeListeners: Array<(size: { cols: number; rows: number }) => void> = [];
    keyHandler: ((event: any) => boolean) | null = null;
    loadAddon = vi.fn();
    open = vi.fn();
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    clear = vi.fn();
    dispose = vi.fn();
    focus = vi.fn();
    write = vi.fn((_data: unknown, onComplete?: () => void) => onComplete?.());
    paste = vi.fn();
    onData = vi.fn();
    getSelection = vi.fn(() => {
      if (!this.selection) return "";
      const line = terminalHarness.lines[this.selection.row] ?? "";
      return line.slice(this.selection.column, this.selection.column + 100);
    });
    select = vi.fn((column: number, row: number, length: number) => {
      this.selection = { column, row, length };
      for (const listener of this.selectionListeners) listener();
    });
    clearSelection = vi.fn(() => {
      this.selection = null;
    });
    scrollToLine = vi.fn();
    onResize = vi.fn((listener: (size: { cols: number; rows: number }) => void) => {
      this.resizeListeners.push(listener);
      return { dispose: vi.fn() };
    });
    writeParsedListeners: Array<() => void> = [];
    lineFeedListeners: Array<() => void> = [];
    onWriteParsed = vi.fn((listener: () => void) => {
      this.writeParsedListeners.push(listener);
      return { dispose: vi.fn() };
    });
    onLineFeed = vi.fn((listener: () => void) => {
      this.lineFeedListeners.push(listener);
      return { dispose: vi.fn() };
    });
    attachCustomKeyEventHandler = vi.fn((handler: (event: any) => boolean) => {
      this.keyHandler = handler;
    });
    onSelectionChange = vi.fn((listener: () => void) => {
      this.selectionListeners.push(listener);
      return { dispose: vi.fn() };
    });

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      this.buffer = {
        active: {
          type: "normal",
          viewportY: 0,
          baseY: 0,
          cursorX: 0,
          cursorY: 0,
          get length() {
            if (terminalHarness.cellLines) return terminalHarness.cellLines.length;
            return terminalHarness.lines.length;
          },
          getNullCell: () => ({}),
          getLine: (y: number) => {
            if (terminalHarness.cellLines) {
              const cells = terminalHarness.cellLines[y];
              if (cells === undefined) return undefined;
              return {
                // Deliberately disagrees with the cells: proves the tile
                // searches real cells, not the string line.
                translateToString: () => "zz-no-match-zz",
                getCell: (x: number) => {
                  // Real xterm widths: padding past content is width 1,
                  // a "" inside the line is a wide continuation (width 0).
                  const padding = x >= cells.length;
                  const chars = padding ? "" : cells[x];
                  return {
                    getChars: () => chars,
                    getWidth: () => (padding || chars !== "" ? 1 : 0),
                  };
                },
              };
            }
            const text = terminalHarness.lines[y];
            if (text === undefined) return undefined;
            return {
              translateToString: (trimRight?: boolean) =>
                trimRight === true ? text.trimEnd() : text,
            };
          },
        },
      };
      terminalHarness.instances.push(this);
    }
  },
}));

vi.mock("@xterm/addon-serialize", () => ({
  SerializeAddon: class MockSerializeAddon {
    serialize() {
      return "";
    }
  },
}));

vi.mock("./webglRenderer", () => ({
  tryLoadWebglAddon: () => ({ dispose: vi.fn() }),
}));

vi.mock("./terminalRegistry", () => ({
  registerTerminal: vi.fn(),
  unregisterTerminal: vi.fn(),
  recordOutputBytes: vi.fn(),
}));

import { TerminalTile } from "./TerminalTile";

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
    this.nodeValue = value;
  }
}

class FakeElement extends FakeNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = {};
  className = "";
  value = "";
  type = "";
  private ownText = "";
  private attrs: Record<string, unknown> = {};
  private listeners = new Map<string, Array<{ listener: (event: any) => void; capture: boolean }>>();

  constructor(tag: string) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.ownText || this.childNodes.map((child: any) => child.textContent ?? "").join("");
  }
  set textContent(value: string) {
    this.ownText = String(value);
    this.childNodes = [];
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
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
  }
  closest(selector: string): FakeElement | null {
    const wantClass = selector.startsWith(".") ? selector.slice(1) : null;
    for (let node: FakeNode | null = this; node; node = node.parentNode) {
      if (!(node instanceof FakeElement)) continue;
      if (wantClass !== null) {
        if (node.className.split(/\s+/).includes(wantClass)) return node;
      } else if (node.tagName === selector.toUpperCase()) {
        return node;
      }
    }
    return null;
  }
  addEventListener(type: string, listener: (event: any) => void, options?: any) {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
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
  getBoundingClientRect() {
    return { width: 800, height: 600 };
  }
  checkVisibility() {
    return true;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
}

class FakeHTMLIFrameElement extends FakeElement {}

const clipboardHarness = vi.hoisted(() => ({
  writeText: vi.fn().mockResolvedValue(undefined),
  readText: vi.fn().mockResolvedValue(""),
}));

function installDom(): void {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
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
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    documentElement: null,
    body: null,
    head: null,
    defaultView: null,
  };
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.head = doc.createElement("head");
  doc.activeElement = doc.body;
  const win: any = {
    document: doc,
    navigator: { userAgent: "node", clipboard: clipboardHarness },
    location: { href: "http://localhost/" },
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    devicePixelRatio: 1,
    getComputedStyle: () => ({ visibility: "visible", getPropertyValue: () => "" }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    setTimeout,
    clearTimeout,
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  Object.defineProperty(globalThis, "navigator", {
    value: win.navigator,
    configurable: true,
  });
  (globalThis as any).HTMLElement = FakeElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;
}

function findAll(root: FakeNode, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) found.push(node);
    node.childNodes.forEach(visit);
  };
  visit(root);
  return found;
}

function byAria(root: FakeNode, label: string): FakeElement {
  const found = findAll(root, (element) => element.getAttribute("aria-label") === label);
  if (found.length === 0) throw new Error(`Missing [aria-label="${label}"]`);
  return found[0];
}

function byClass(root: FakeNode, className: string): FakeElement[] {
  return findAll(root, (element) => element.className.split(/\s+/).includes(className));
}

async function fire(element: FakeElement, type: string, extra: Record<string, unknown> = {}) {
  const event: any = {
    type,
    bubbles: true,
    cancelable: true,
    target: element,
    currentTarget: null,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
    ...extra,
  };
  await act(async () => {
    element.dispatchEvent(event);
  });
  return event;
}

async function settleScans(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
}

describe("TerminalTile search and export", () => {
  let container: FakeElement;
  let root: Root | null = null;

  const term = () => terminalHarness.instances[terminalHarness.instances.length - 1] as any;

  const renderTile = async (props: Record<string, unknown> = {}) => {
    await act(async () => {
      root?.render(
        <TerminalTile id="search-1" program="muse" cwd="C:/fixture" {...(props as any)} />,
      );
    });
  };

  const openSearch = async () => {
    const handler = term().attachCustomKeyEventHandler.mock.calls[0][0] as (
      event: any,
    ) => boolean;
    let result: boolean | undefined;
    await act(async () => {
      result = handler({ type: "keydown", ctrlKey: true, shiftKey: true, key: "F" });
    });
    expect(result).toBe(false);
    return byAria(container, "Search terminal");
  };

  const typeQuery = async (input: FakeElement, query: string) => {
    input.value = query;
    await fire(input, "input");
    await settleScans();
  };

  const countText = () => byClass(container, "mc-search-count")[0]?.textContent ?? "";

  beforeEach(() => {
    installDom();
    terminalHarness.instances.length = 0;
    terminalHarness.lines = ["Error one", "ok line", "ERROR two"];
    terminalHarness.cellLines = null;
    clipboardHarness.writeText.mockClear();
    clipboardHarness.readText.mockClear();
    transportHarness.call.mockClear();
    transportHarness.subscribe.mockClear();
    container = document.createElement("div") as unknown as FakeElement;
    document.body?.appendChild(container as any);
    root = createRoot(container as any);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.parentNode?.removeChild(container);
    vi.restoreAllMocks();
  });

  it("opens on Ctrl+Shift+F and jumps to the first match", async () => {
    await renderTile();
    expect(byClass(container, "mc-search-bar")).toHaveLength(0);
    const input = await openSearch();
    expect(byClass(container, "mc-search-bar")).toHaveLength(1);
    expect(document.activeElement).toBe(input);
    await typeQuery(input, "error");
    expect(countText()).toBe("1/2");
    expect(term().scrollToLine).toHaveBeenCalledWith(0);
    expect(term().select).toHaveBeenCalledWith(0, 0, 5);
  });

  it("passes plain Ctrl+F through and never opens on it", async () => {
    await renderTile();
    const handler = term().attachCustomKeyEventHandler.mock.calls[0][0] as (
      event: any,
    ) => boolean;
    let result: boolean | undefined;
    await act(async () => {
      result = handler({ type: "keydown", ctrlKey: true, key: "f" });
    });
    expect(result).toBe(true);
    expect(byClass(container, "mc-search-bar")).toHaveLength(0);
  });

  it("opens from the tile container chord and navigates with wraparound", async () => {
    await renderTile();
    const tile = byClass(container, "mc-terminal-tile")[0];
    await fire(tile, "keydown", { ctrlKey: true, shiftKey: true, key: "F" });
    const input = byAria(container, "Search terminal");
    await typeQuery(input, "error");
    expect(countText()).toBe("1/2");
    await fire(input, "keydown", { key: "Enter" });
    expect(countText()).toBe("2/2");
    expect(term().select).toHaveBeenLastCalledWith(0, 2, 5);
    await fire(input, "keydown", { key: "Enter" });
    expect(countText()).toBe("1/2");
    await fire(input, "keydown", { key: "Enter", shiftKey: true });
    expect(countText()).toBe("2/2");
    const next = byAria(container, "Next match");
    await fire(next, "click");
    expect(countText()).toBe("1/2");
    const prev = byAria(container, "Previous match");
    await fire(prev, "click");
    expect(countText()).toBe("2/2");
  });

  it("re-scans when the case toggle flips", async () => {
    await renderTile();
    const input = await openSearch();
    await typeQuery(input, "Error");
    expect(countText()).toBe("1/2");
    const toggle = byAria(container, "Match case");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await fire(toggle, "click");
    await settleScans();
    expect(countText()).toBe("1/1");
    expect(byAria(container, "Match case").getAttribute("aria-pressed")).toBe("true");
  });

  it("Esc closes, clears the selection and returns focus to the terminal", async () => {
    await renderTile();
    const input = await openSearch();
    await typeQuery(input, "error");
    expect(term().select).toHaveBeenCalled();
    await fire(input, "keydown", { key: "Escape" });
    expect(byClass(container, "mc-search-bar")).toHaveLength(0);
    expect(term().clearSelection).toHaveBeenCalled();
    expect(term().focus).toHaveBeenCalled();
  });

  it("the close button exits exactly like Esc", async () => {
    await renderTile();
    await openSearch();
    const close = byAria(container, "Close search");
    await fire(close, "click");
    expect(byClass(container, "mc-search-bar")).toHaveLength(0);
    expect(term().clearSelection).toHaveBeenCalled();
    expect(term().focus).toHaveBeenCalled();
  });

  it("swallows search-box keys so CLI shortcuts are never forwarded", async () => {
    await renderTile();
    const input = await openSearch();
    transportHarness.call.mockClear();
    clipboardHarness.writeText.mockClear();
    const event = await fire(input, "keydown", { ctrlKey: true, key: "c" });
    expect(event.cancelBubble).toBe(true);
    expect(transportHarness.call).not.toHaveBeenCalledWith(
      "pty_write",
      expect.anything(),
    );
    expect(clipboardHarness.writeText).not.toHaveBeenCalled();
  });

  it("match navigation never copies; a real user selection still does", async () => {
    await renderTile();
    const input = await openSearch();
    clipboardHarness.writeText.mockClear();
    await typeQuery(input, "error");
    await fire(input, "keydown", { key: "Enter" });
    expect(term().select).toHaveBeenCalled();
    // The programmatic match selections above must not reach the clipboard.
    await settleScans();
    expect(clipboardHarness.writeText).not.toHaveBeenCalled();
    // A genuine user drag-selection still copies on select.
    const fake = term();
    fake.selection = { column: 0, row: 1, length: 7 };
    await act(async () => {
      for (const listener of fake.selectionListeners) listener();
      await Promise.resolve();
    });
    expect(clipboardHarness.writeText).toHaveBeenCalledWith("ok line");
  });

  it("hands the transcript payload to onExport and touches nothing itself", async () => {
    const onExport = vi.fn();
    await renderTile({ onExport });
    await openSearch();
    const exportButton = byAria(container, "Export transcript");
    await fire(exportButton, "click");
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport).toHaveBeenCalledWith({
      text: "Error one\nok line\nERROR two",
      lines: { from: 0, to: 2 },
      truncated: false,
      capped: false,
      label: "lines 0–2 of 3",
      note: null,
    });
    expect(clipboardHarness.writeText).not.toHaveBeenCalled();
  });

  it("searches real xterm cells when the buffer exposes them", async () => {
    terminalHarness.cellLines = [[..."needle"], ["e\u0301", "x"]]; // e + combining acute in one cell
    await renderTile();
    const input = await openSearch();
    await typeQuery(input, "needle");
    expect(countText()).toBe("1/1");
    expect(term().select).toHaveBeenCalledWith(0, 0, 6);
  });

  it("restarts the scan when geometry changes mid-scan and never reveals stale rows", async () => {
    // Twelve chunks: the old scan cannot complete before the resize below,
    // however the test's own awaits interleave — the resize always lands
    // mid-scan, deterministically.
    terminalHarness.lines = Array.from({ length: 6000 }, (_, index) =>
      index === 100 ? "old needle early" : index === 5000 ? "old needle late" : `filler ${index}`,
    );
    await renderTile();
    const input = await openSearch();
    input.value = "needle";
    await fire(input, "input");
    terminalHarness.lines = Array.from({ length: 10 }, (_, index) =>
      index === 5 ? "needle here" : `new ${index}`,
    );
    term().rows = 30;
    await act(async () => {
      for (const listener of term().resizeListeners) listener({ cols: 80, rows: 30 });
    });
    await settleScans();
    expect(countText()).toBe("1/1");
    expect(term().select).toHaveBeenCalledWith(0, 5, 6);
    for (const [, row] of term().select.mock.calls as Array<[number, number, number]>) {
      expect(row).toBeLessThan(10);
    }
  });

  it("abandons the old terminal on cwd change and rescans the new one", async () => {
    // Twelve chunks: the old scan cannot publish before the swap below,
    // however the test's own awaits interleave.
    terminalHarness.lines = Array.from({ length: 6000 }, (_, index) =>
      index === 1 ? "old needle one" : index === 5000 ? "old needle-500" : `old filler ${index}`,
    );
    await renderTile({ cwd: "C:/a" });
    const first = term();
    const input = await openSearch();
    input.value = "needle";
    await fire(input, "input");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    terminalHarness.lines = ["new zero", "new one", "new needle two"];
    first.select.mockClear();
    await act(async () => {
      root?.render(<TerminalTile id="search-1" program="muse" cwd="C:/b" />);
    });
    const second = term();
    expect(second).not.toBe(first);
    await settleScans();
    expect(first.select).not.toHaveBeenCalled();
    expect(second.select).toHaveBeenCalledWith(4, 2, 6);
    expect(countText()).toBe("1/1");
  });

  it("never reveals a stale row after capped scrollback shifts at fixed geometry", async () => {
    terminalHarness.lines = ["needle zero", "filler one", "filler two"];
    await renderTile();
    const input = await openSearch();
    await typeQuery(input, "needle");
    expect(countText()).toBe("1/1");
    expect(term().select).toHaveBeenLastCalledWith(0, 0, 6);
    // Cap eviction: same length, same dimensions, shifted rows.
    terminalHarness.lines = ["filler one", "filler two", "needle three"];
    term().select.mockClear();
    // Next BEFORE any write signal lands: the reveal guard must catch
    // the shift itself, not depend on the rescan having run.
    await fire(input, "keydown", { key: "Enter" });
    for (const [, row] of term().select.mock.calls as Array<[number, number, number]>) {
      expect(row).not.toBe(0);
    }
    await settleScans();
    expect(countText()).toBe("1/1");
    expect(term().select).toHaveBeenLastCalledWith(0, 2, 6);
  });

  it("resets the scan when the terminal reports parsed output", async () => {
    terminalHarness.lines = ["needle zero", "filler one", "filler two"];
    await renderTile();
    const input = await openSearch();
    await typeQuery(input, "needle");
    expect(countText()).toBe("1/1");
    expect(term().onWriteParsed).toHaveBeenCalled();
    terminalHarness.lines = ["filler one", "filler two", "needle three"];
    term().select.mockClear();
    await act(async () => {
      for (const listener of term().writeParsedListeners) listener();
    });
    await settleScans();
    expect(countText()).toBe("1/1");
    expect(term().select).toHaveBeenLastCalledWith(0, 2, 6);
    for (const [, row] of term().select.mock.calls as Array<[number, number, number]>) {
      expect(row).toBe(2);
    }
  });

  it("never reveals after unmount mid-scan", async () => {
    // Twelve chunks: the scan cannot publish before the unmount below.
    terminalHarness.lines = Array.from({ length: 6000 }, (_, index) =>
      index === 5000 ? "a needle here" : `filler line ${index}`,
    );
    await renderTile();
    const input = await openSearch();
    input.value = "needle";
    await fire(input, "input");
    const dead = term();
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(dead.select).not.toHaveBeenCalled();
  });
});
