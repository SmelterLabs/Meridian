import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpTransportError, TransportUnavailableError } from "../transport/types";
import { clearViewerIdForTesting, setViewerIdForTesting } from "./viewerOwnership";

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
  calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  subscribers: new Map<string, Array<(payload: unknown) => void>>(),
  claimImpl: null as null | ((args: Record<string, unknown>) => unknown),
  startImpl: null as null | ((args: Record<string, unknown>) => unknown),
  sizeImpl: null as null | (() => unknown),
  writeImpl: null as null | (() => unknown),
  ownerImpl: null as null | ((args: Record<string, unknown>) => unknown),
  reconnectListeners: [] as Array<() => void>,
}));

vi.mock("../transport", () => ({
  detectEnvironment: () => "browser",
  getTransport: () => ({
    call: async (name: string, args: Record<string, unknown> = {}) => {
      transportHarness.calls.push({ name, args });
      if (name === "pty_start" && transportHarness.startImpl) {
        return transportHarness.startImpl(args);
      }
      if (name === "pty_claim") {
        if (transportHarness.claimImpl) return transportHarness.claimImpl(args);
        return { ok: true, owner: args.viewer, epoch: 1, version: 1 };
      }
      if (name === "pty_size") {
        if (transportHarness.sizeImpl) return transportHarness.sizeImpl();
        return [100, 30];
      }
      if (name === "pty_write" && transportHarness.writeImpl) {
        return transportHarness.writeImpl();
      }
      if (name === "pty_owner") {
        if (transportHarness.ownerImpl) return transportHarness.ownerImpl(args);
        return { owner: "viewer-test", epoch: 1, version: 1 };
      }
      return undefined;
    },
    addReconnectListener: (cb: () => void) => {
      transportHarness.reconnectListeners.push(cb);
      return () => {
        transportHarness.reconnectListeners = transportHarness.reconnectListeners.filter(
          (c) => c !== cb,
        );
      };
    },
    subscribe: async (topic: string, cb: (payload: unknown) => void) => {
      const list = transportHarness.subscribers.get(topic) ?? [];
      list.push(cb);
      transportHarness.subscribers.set(topic, list);
      return () => {
        const kept = (transportHarness.subscribers.get(topic) ?? []).filter((c) => c !== cb);
        transportHarness.subscribers.set(topic, kept);
      };
    },
    assetUrl: (path: string) => path,
  }),
}));

const terminalHarness = vi.hoisted(() => ({
  instances: [] as any[],
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    buffer: any;
    dataHandler: ((data: string) => void) | null = null;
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
    onData = vi.fn((handler: (data: string) => void) => {
      this.dataHandler = handler;
      return { dispose: vi.fn() };
    });
    getSelection = vi.fn(() => "");
    select = vi.fn();
    clearSelection = vi.fn();
    scrollToLine = vi.fn();
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    onWriteParsed = vi.fn(() => ({ dispose: vi.fn() }));
    onLineFeed = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn((handler: (event: any) => boolean) => {
      this.keyHandler = handler;
    });
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      this.buffer = {
        active: {
          type: "normal",
          viewportY: 0,
          baseY: 0,
          cursorX: 0,
          cursorY: 0,
          length: 0,
          getNullCell: () => ({}),
          getLine: () => undefined,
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

const registryHarness = vi.hoisted(() => ({
  apis: new Map<string, any>(),
}));

vi.mock("./terminalRegistry", () => ({
  registerTerminal: vi.fn((id: string, api: any) => {
    registryHarness.apis.set(id, api);
  }),
  unregisterTerminal: vi.fn((id: string) => {
    registryHarness.apis.delete(id);
  }),
  recordOutputBytes: vi.fn(),
}));

vi.mock("./cellMetrics", () => ({
  getCellMetrics: () => ({ width: 8, height: 16 }),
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
    navigator: { userAgent: "node" },
    location: { href: "http://localhost/" },
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    devicePixelRatio: 1,
    getComputedStyle: () => ({ visibility: "visible", getPropertyValue: () => "" }),
    listeners: new Map<string, Set<(event: any) => void>>(),
    addEventListener(type: string, listener: (event: any) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      this.listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: { type: string }) {
      for (const listener of this.listeners.get(event.type) ?? []) listener(event);
      return true;
    },
    setTimeout,
    clearTimeout,
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });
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

function byClass(root: FakeNode, className: string): FakeElement[] {
  return findAll(root, (element) => element.className.split(/\s+/).includes(className));
}

function byAria(root: FakeNode, label: string): FakeElement {
  const found = findAll(root, (element) => element.getAttribute("aria-label") === label);
  if (found.length === 0) throw new Error(`Missing [aria-label="${label}"]`);
  return found[0];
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

function conflictError(holder: string): HttpTransportError {
  return new HttpTransportError(`owned by ${holder}`, 409, {
    code: "owner_conflict",
    owner: holder,
    epoch: 1,
  });
}

describe("TerminalTile viewer ownership", () => {
  let container: FakeElement;
  let root: Root | null = null;

  const term = () => terminalHarness.instances[terminalHarness.instances.length - 1] as any;
  /** What was asked of the transport. A write's order numbers (ptyWriteQueue.ts) are left out: these tests are about what is sent and when. */
  const calls = (name: string) =>
    transportHarness.calls.filter((c) => c.name === name).map(({ args }) => {
      const { orderStream: _stream, orderSeq: _seq, orderBase: _base, ...rest } = args as Record<string, unknown>;
      return rest;
    });

  const settle = async (ms = 120) => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  };

  const renderTile = async (id = "own-1") => {
    await act(async () => {
      root?.render(<TerminalTile id={id} program="codex" cwd="C:/fixture" attach />);
    });
    await settle();
  };

  const emitOwner = async (payload: unknown) => {
    const subs = transportHarness.subscribers.get("pty:owner") ?? [];
    await act(async () => {
      for (const cb of subs) cb(payload);
    });
    await settle(20);
  };

  const fireReconnect = async () => {
    await act(async () => {
      for (const cb of [...transportHarness.reconnectListeners]) cb();
    });
    await settle();
  };

  beforeEach(() => {
    installDom();
    setViewerIdForTesting("viewer-test");
    terminalHarness.instances.length = 0;
    registryHarness.apis.clear();
    transportHarness.calls.length = 0;
    transportHarness.subscribers.clear();
    transportHarness.claimImpl = null;
    transportHarness.startImpl = null;
    transportHarness.sizeImpl = null;
    transportHarness.writeImpl = null;
    transportHarness.ownerImpl = null;
    transportHarness.reconnectListeners.length = 0;
    const doc = (globalThis as any).document;
    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    clearViewerIdForTesting();
  });

  it("claims ownership on mount and watches ownership changes", async () => {
    await renderTile();
    expect(calls("pty_claim")).toEqual([
      { id: "own-1", viewer: "viewer-test", version: 1, takeover: false },
    ]);
    expect(transportHarness.subscribers.has("pty:owner")).toBe(true);
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
  });

  it("an observer is read-only: no input, no resize pushes, banner shown", async () => {
    transportHarness.claimImpl = () => {
      throw conflictError("viewer-desktop");
    };
    await renderTile();
    expect(term().options.disableStdin).toBe(true);
    const banners = byClass(container, "mc-observer-banner");
    expect(banners).toHaveLength(1);
    expect(banners[0].textContent).toContain("viewer-desktop");
    expect(byClass(container, "mc-observer-takeover")).toHaveLength(1);

    // Typing goes nowhere.
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);

    // A phone-portrait layout push never reaches the desktop-owned PTY.
    const api = registryHarness.apis.get("own-1");
    expect(api).toBeTruthy();
    await act(async () => {
      api.layoutTile(390, 700);
    });
    await settle(250);
    expect(calls("pty_resize")).toHaveLength(0);
  });

  it("reclaims after an attach=false tile starts a missing PTY", async () => {
    let claimCount = 0;
    transportHarness.claimImpl = (args) => {
      claimCount += 1;
      if (claimCount === 1) {
        throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
      }
      return { ok: true, owner: args.viewer, epoch: 1, version: 1 };
    };
    let startCount = 0;
    transportHarness.startImpl = () => {
      startCount += 1;
      return "fresh-session";
    };

    await act(async () => {
      root?.render(<TerminalTile id="fresh-session" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);

    expect(startCount).toBe(1);
    expect(calls("pty_claim")).toHaveLength(2);
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(0);
  });

  it("a fresh tile sends the terminal's startup answer once its claim confirms, and never held typing", async () => {
    // A program can ask the terminal a question before drawing. On a fresh
    // session the claim is confirmed only after pty_start returns, so xterm's
    // answer arrives while the tile is still read-only.
    let claimCount = 0;
    let confirmClaim: ((value: unknown) => void) | null = null;
    transportHarness.claimImpl = (args) => {
      claimCount += 1;
      if (claimCount === 1) {
        throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
      }
      return new Promise((resolve) => {
        confirmClaim = () => resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      });
    };
    transportHarness.startImpl = () => "fresh-probe";

    await act(async () => {
      root?.render(<TerminalTile id="fresh-probe" program="grok" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    expect(calls("pty_claim")).toHaveLength(2);

    await act(async () => {
      term().dataHandler?.("\x1b[24;1R");
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);

    await act(async () => {
      confirmClaim?.(undefined);
    });
    await settle(20);
    expect(calls("pty_write")).toEqual([{ id: "fresh-probe", data: "\x1b[24;1R" }]);
  });

  it("a tile on an empty screen sends its cursor at home with the start", async () => {
    // With the cursor the Runtime answers the console's opening cursor
    // question itself, with the answer this terminal would give.
    transportHarness.startImpl = (args) => args.id;
    await act(async () => {
      root?.render(<TerminalTile id="fresh-empty" program="cmd" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    expect(calls("pty_start")).toHaveLength(1);
    expect(calls("pty_start")[0]).toMatchObject({ cursorRow: 1, cursorCol: 1 });
  });

  it("a notice written ahead of the program is parsed before the start reads the cursor", async () => {
    // Restart under another account writes a line into the new terminal. The
    // program must be drawn below it, so the start waits for xterm to parse
    // the line and sends the row after it.
    transportHarness.startImpl = (args) => args.id;
    await act(async () => {
      root?.render(<TerminalTile id="fresh-notice" program="cmd" cwd="C:/fixture" attach={false} />);
    });
    let parsed: (() => void) | null = null;
    term().write = vi.fn((_data: unknown, onComplete?: () => void) => {
      parsed = onComplete ?? null;
    });
    await act(async () => {
      registryHarness.apis.get("fresh-notice").write("Restarted under another account\r\n");
    });
    await settle(250);
    expect(calls("pty_start")).toHaveLength(0);

    term().buffer.active.cursorY = 1;
    await act(async () => {
      parsed?.();
    });
    await settle(20);
    expect(calls("pty_start")).toHaveLength(1);
    expect(calls("pty_start")[0]).toMatchObject({ cursorRow: 2, cursorCol: 1 });
  });

  it("a seeded tile leaves the question to the terminal", async () => {
    transportHarness.startImpl = (args) => args.id;
    await act(async () => {
      root?.render(
        <TerminalTile id="fresh-seeded" program="cmd" cwd="C:/fixture" attach={false} serialized="old screen\r\n" />,
      );
    });
    await settle(250);
    expect(calls("pty_start")).toHaveLength(1);
    expect(calls("pty_start")[0]).not.toHaveProperty("cursorRow");
    expect(calls("pty_start")[0]).not.toHaveProperty("cursorCol");
  });

  it("a scrolled screen leaves the question to the terminal", async () => {
    transportHarness.startImpl = (args) => args.id;
    await act(async () => {
      root?.render(<TerminalTile id="fresh-scrolled" program="cmd" cwd="C:/fixture" attach={false} />);
    });
    term().buffer.active.baseY = 5;
    await settle(250);
    expect(calls("pty_start")).toHaveLength(1);
    expect(calls("pty_start")[0]).not.toHaveProperty("cursorRow");
  });

  it("a tile starts its program at its own measured grid and holds that grid from the first byte", async () => {
    // A read-only tile is never laid out, so the first terminal of a page had
    // no grid and started at 80x24, to be resized after its program had drawn.
    transportHarness.startImpl = (args) => args.id;
    const rect = vi.spyOn(FakeElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 960, bottom: 480, width: 960, height: 480, x: 0, y: 0,
    } as any);
    try {
      await act(async () => {
        root?.render(<TerminalTile id="fresh-grid" program="claude" cwd="C:/fixture" attach={false} />);
      });
      await settle(250);
    } finally {
      rect.mockRestore();
    }
    expect(calls("pty_start")).toHaveLength(1);
    // 960x480 at the mocked 8x16 cell.
    expect(calls("pty_start")[0]).toMatchObject({ cols: 120, rows: 30 });
    expect(term().resize).toHaveBeenCalledWith(120, 30);
    expect(calls("pty_resize")).toHaveLength(0);
  });

  it("an answer held for one program is never delivered to another", async () => {
    // The terminal's answer to program A's question is held while A's claim
    // is in flight. The tile then moves to terminal B (a quick Restart): B's
    // confirmed claim must not send A's answer into B.
    let confirmFirst: ((value: unknown) => void) | null = null;
    let claims = 0;
    transportHarness.claimImpl = (args) => {
      claims += 1;
      if (claims === 1) {
        throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
      }
      if (args.id === "prog-a") {
        return new Promise((resolve) => {
          confirmFirst = () => resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
        });
      }
      return { ok: true, owner: args.viewer, epoch: 1, version: 1 };
    };
    transportHarness.startImpl = (args) => args.id;

    await act(async () => {
      root?.render(<TerminalTile id="prog-a" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    const termA = term();
    await act(async () => {
      termA.dataHandler?.("\x1b[5;1R");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);

    // Same tile, another terminal.
    await act(async () => {
      root?.render(<TerminalTile id="prog-b" program="codex" cwd="C:/fixture" attach />);
    });
    await settle(250);
    expect(calls("pty_claim").some((args) => args.id === "prog-b")).toBe(true);
    expect(calls("pty_write")).toHaveLength(0);

    // A's claim confirms late: the answer held for A is gone, not sent on.
    await act(async () => {
      confirmFirst?.(undefined);
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);

    // B still works: its own terminal's typing goes to B only.
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toEqual([{ id: "prog-b", data: "x" }]);
  });

  it("an answer held by a tile that was closed is not sent when its claim confirms late", async () => {
    let confirm: ((value: unknown) => void) | null = null;
    let claims = 0;
    transportHarness.claimImpl = (args) => {
      claims += 1;
      if (claims === 1) {
        throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
      }
      return new Promise((resolve) => {
        confirm = () => resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      });
    };
    transportHarness.startImpl = (args) => args.id;
    await act(async () => {
      root?.render(<TerminalTile id="prog-closed" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    await act(async () => {
      term().dataHandler?.("\x1b[5;1R");
    });
    await act(async () => {
      root?.render(<div />);
    });
    await act(async () => {
      confirm?.(undefined);
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("a fresh tile keeps the terminal able to answer while its own start is in flight", async () => {
    // The claim at mount names a terminal that does not exist yet. Blocking on
    // it switched off xterm's input, and xterm then drops its own answers
    // before they can be held.
    let claimCount = 0;
    transportHarness.claimImpl = (args) => {
      claimCount += 1;
      if (claimCount === 1) {
        throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
      }
      return { ok: true, owner: args.viewer, epoch: 1, version: 1 };
    };
    let finishStart: ((value: unknown) => void) | null = null;
    transportHarness.startImpl = () => new Promise((resolve) => {
      finishStart = resolve;
    });

    await act(async () => {
      root?.render(<TerminalTile id="fresh-slow" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    expect(calls("pty_start")).toHaveLength(1);
    expect(calls("pty_claim")).toHaveLength(1);
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(0);

    // Still read-only: an answer is held, typing is dropped.
    await act(async () => {
      term().dataHandler?.("\x1b[?1;2c");
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);

    await act(async () => {
      finishStart?.("fresh-slow");
    });
    await settle(20);
    expect(calls("pty_claim")).toHaveLength(2);
    expect(calls("pty_write")).toEqual([{ id: "fresh-slow", data: "\x1b[?1;2c" }]);
  });

  it("a fresh tile is not blocked when the answer to its early claim arrives after its start returned", async () => {
    // Out of order on a slow link: pty_start has returned and the second claim
    // is still in flight when the first claim's 404 comes in.
    let rejectFirst: ((error: unknown) => void) | null = null;
    let confirmSecond: ((value: unknown) => void) | null = null;
    let claimCount = 0;
    transportHarness.claimImpl = (args) => {
      claimCount += 1;
      if (claimCount === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise((resolve) => {
        confirmSecond = () => resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      });
    };
    transportHarness.startImpl = (args) => args.id;

    await act(async () => {
      root?.render(<TerminalTile id="fresh-late" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    expect(calls("pty_start")).toHaveLength(1);
    expect(calls("pty_claim")).toHaveLength(2);

    await act(async () => {
      rejectFirst?.(new HttpTransportError("no such session", 404, { code: "no_such_session" }));
    });
    await settle(20);
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(0);

    await act(async () => {
      term().dataHandler?.("\x1b[?1;2c");
    });
    await act(async () => {
      confirmSecond?.(undefined);
    });
    await settle(20);
    expect(calls("pty_write")).toEqual([{ id: "fresh-late", data: "\x1b[?1;2c" }]);
  });

  it("a fresh tile whose start fails is read-only with the reason shown", async () => {
    transportHarness.claimImpl = () => {
      throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
    };
    transportHarness.startImpl = () => {
      throw new Error("spawn refused");
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      root?.render(<TerminalTile id="fresh-failed" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    consoleError.mockRestore();

    expect(calls("pty_claim")).toHaveLength(2);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(1);
    expect(term().options.disableStdin).toBe(true);
  });

  it("a fresh tile is still blocked by a claim that fails for another reason", async () => {
    let finishStart: ((value: unknown) => void) | null = null;
    transportHarness.claimImpl = () => {
      throw new HttpTransportError("busy", 503, {});
    };
    transportHarness.startImpl = () => new Promise((resolve) => {
      finishStart = resolve;
    });

    await act(async () => {
      root?.render(<TerminalTile id="fresh-busy" program="codex" cwd="C:/fixture" attach={false} />);
    });
    await settle(250);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(1);
    expect(term().options.disableStdin).toBe(true);
    await act(async () => {
      finishStart?.("fresh-busy");
    });
    await settle(20);
  });

  it("an observer's terminal answers are dropped, not held for a later takeover", async () => {
    transportHarness.claimImpl = (args) => {
      if (args.takeover) return { ok: true, owner: args.viewer, epoch: 2, version: 1 };
      throw conflictError("viewer-desktop");
    };
    await renderTile();
    await act(async () => {
      term().dataHandler?.("\x1b[24;1R");
    });
    const takeover = byClass(container, "mc-observer-takeover")[0];
    await fire(takeover, "click");
    await settle();
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("blocks a missing ownership transport and sends no input or resize", async () => {
    transportHarness.claimImpl = () => {
      throw new TransportUnavailableError("pty_claim");
    };
    await renderTile();
    const blocked = byClass(container, "mc-blocked-banner");
    expect(blocked).toHaveLength(1);
    expect(blocked[0].textContent).toContain("Transport is unavailable");
    expect(term().options.disableStdin).toBe(true);

    await act(async () => {
      term().dataHandler?.("x");
      registryHarness.apis.get("own-1")?.layoutTile(390, 700);
    });
    await settle(250);
    expect(calls("pty_write")).toHaveLength(0);
    expect(calls("pty_resize")).toHaveLength(0);
  });

  it("drops a claim failure from before a newer owner broadcast", async () => {
    let rejectClaim!: (error: unknown) => void;
    transportHarness.claimImpl = () => new Promise((_resolve, reject) => {
      rejectClaim = reject;
    });
    await renderTile();
    expect(rejectClaim).toBeTypeOf("function");

    await emitOwner({ id: "own-1", owner: "viewer-phone", epoch: 5 });
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    await act(async () => {
      rejectClaim(new HttpTransportError("busy", 503, {}));
    });
    await settle(20);

    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(0);
    expect(term().options.disableStdin).toBe(true);
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("takeover promotes the observer back to a writer", async () => {
    transportHarness.claimImpl = (args) => {
      if (args.takeover === true) return { ok: true, owner: "viewer-test", epoch: 2, version: 1 };
      throw conflictError("viewer-desktop");
    };
    await renderTile();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);

    await fire(byClass(container, "mc-observer-takeover")[0], "click");
    await settle();
    expect(calls("pty_claim")).toContainEqual({
      id: "own-1",
      viewer: "viewer-test",
      version: 1,
      takeover: true,
    });
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);

    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(1);
  });

  it("keys still waiting when control is lost are not sent after it is regained", async () => {
    const answers: Array<() => void> = [];
    transportHarness.writeImpl = () => new Promise<void>((resolve) => { answers.push(resolve); });
    await renderTile();
    for (const key of "abcdefgh") term().dataHandler?.(key);
    expect(calls("pty_write")).toHaveLength(6);

    // Every write is still unanswered while the terminal goes to another viewer and comes back.
    await emitOwner({ id: "own-1", owner: "viewer-desktop", epoch: 2, version: 1 });
    transportHarness.claimImpl = (args) => ({ ok: true, owner: args.viewer, epoch: 3, version: 1 });
    await fire(byClass(container, "mc-observer-takeover")[0], "click");
    await settle();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    term().dataHandler?.("x");
    for (const answer of answers.splice(0)) answer();
    await settle(20);
    expect(calls("pty_write").map(({ data }) => data)).toEqual(["a", "b", "c", "d", "e", "f", "x"]);
  });

  it("an ownership broadcast demotes the tile without a write round-trip", async () => {
    // Mount claim confirms epoch 1; the re-claim after the self-naming
    // broadcast confirms the live epoch 3 (a stale epoch would be dropped).
    transportHarness.claimImpl = (args) => ({
      ok: true,
      owner: args.viewer,
      epoch: calls("pty_claim").length <= 1 ? 1 : 3,
      version: 1,
    });
    await renderTile();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    await emitOwner({ id: "own-1", owner: "viewer-phone", epoch: 2 });
    expect(term().options.disableStdin).toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    // Another terminal's broadcast is none of this tile's business.
    await emitOwner({ id: "other", owner: "viewer-phone", epoch: 2 });
    await emitOwner({ id: "own-1", owner: "viewer-test", epoch: 3 });
    expect(calls("pty_claim")).toHaveLength(2);
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
  });

  it("a conflicting write demotes an owner that missed the broadcast", async () => {
    await renderTile();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    transportHarness.writeImpl = () => {
      throw conflictError("viewer-phone");
    };
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle();
    expect(term().options.disableStdin).toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
  });

  it("the owner releases on unmount; an observer sends no release", async () => {
    await renderTile("own-release");
    await act(async () => {
      root?.unmount();
    });
    root = null;
    await settle(20);
    expect(calls("pty_release")).toEqual([{ id: "own-release", viewer: "viewer-test" }]);

    transportHarness.calls.length = 0;
    transportHarness.claimImpl = () => {
      throw conflictError("viewer-desktop");
    };
    const doc = (globalThis as any).document;
    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    await renderTile("own-observe");
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    await act(async () => {
      root?.unmount();
    });
    root = null;
    await settle(20);
    expect(calls("pty_release")).toHaveLength(0);
  });

  it("the owner releases on pagehide (reload/close never runs unmount)", async () => {
    await renderTile("own-pagehide");
    const win = (globalThis as any).window;
    await act(async () => {
      win.dispatchEvent({ type: "pagehide" });
    });
    await settle(20);
    expect(calls("pty_release")).toEqual([{ id: "own-pagehide", viewer: "viewer-test" }]);
  });

  it("an observer adopts the owner grid for display without pushing it", async () => {
    transportHarness.claimImpl = () => {
      throw conflictError("viewer-desktop");
    };
    transportHarness.sizeImpl = () => [100, 30];
    await renderTile();
    expect(term().resize).toHaveBeenCalledWith(100, 30);
    expect(calls("pty_resize")).toHaveLength(0);
  });

  it("search and export stay available while observing", async () => {
    transportHarness.claimImpl = () => {
      throw conflictError("viewer-desktop");
    };
    const exported: unknown[] = [];
    await act(async () => {
      root?.render(
        <TerminalTile
          id="own-search"
          program="codex"
          cwd="C:/fixture"
          attach
          onExport={(payload) => exported.push(payload)}
        />,
      );
    });
    await settle();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    let handled: boolean | undefined;
    await act(async () => {
      handled = term().keyHandler?.({ type: "keydown", ctrlKey: true, shiftKey: true, key: "F" });
    });
    expect(handled).toBe(false);
    expect(byAria(container, "Search terminal")).toBeTruthy();
    expect(byAria(container, "Export transcript")).toBeTruthy();
  });

  it("a pre-ownership server leaves the single viewer fully usable", async () => {
    transportHarness.claimImpl = () => {
      throw new HttpTransportError("missing", 404, {});
    };
    await renderTile();
    expect(term().options.disableStdin).not.toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(1);
  });

  it("a version mismatch blocks the tile read-only with the reason visible", async () => {
    transportHarness.claimImpl = () => {
      throw new HttpTransportError(
        "unsupported viewer protocol version 9; this runtime speaks version 1",
        400,
        { code: "version_mismatch" },
      );
    };
    await renderTile();
    expect(term().options.disableStdin).toBe(true);
    const banners = byClass(container, "mc-blocked-banner");
    expect(banners).toHaveLength(1);
    expect(banners[0].textContent).toContain("version 1");
    expect(byClass(container, "mc-observer-takeover")).toHaveLength(0);
    expect(byClass(container, "mc-ownership-retry")).toHaveLength(1);

    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
    const api = registryHarness.apis.get("own-1");
    await act(async () => {
      api.layoutTile(390, 700);
    });
    await settle(250);
    expect(calls("pty_resize")).toHaveLength(0);
  });

  it("a failed claim retries into ownership without a remount", async () => {
    let attempts = 0;
    transportHarness.claimImpl = (args) => {
      attempts += 1;
      if (attempts === 1) throw new HttpTransportError("busy", 503, {});
      return { ok: true, owner: args.viewer, epoch: 1, version: 1 };
    };
    await renderTile();
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(1);

    await fire(byClass(container, "mc-ownership-retry")[0], "click");
    await settle();
    expect(calls("pty_claim")).toHaveLength(2);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(0);
    expect(term().options.disableStdin).not.toBe(true);
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(1);
  });

  it("a 404 naming the missing terminal blocks instead of assuming legacy", async () => {
    transportHarness.claimImpl = () => {
      throw new HttpTransportError("no such session", 404, { code: "no_such_session" });
    };
    await renderTile();
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(1);
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("a claim echo from an unknown protocol version blocks the tile", async () => {
    transportHarness.claimImpl = (args) => ({ ok: true, owner: args.viewer, epoch: 1, version: 99 });
    await renderTile();
    const banners = byClass(container, "mc-blocked-banner");
    expect(banners).toHaveLength(1);
    expect(banners[0].textContent).toContain("99");
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("a broadcast naming this tab re-confirms the claim instead of promoting", async () => {
    transportHarness.claimImpl = (args) => {
      // The in-flight claim is already recorded when the impl runs.
      if (calls("pty_claim").length <= 1) throw conflictError("viewer-desktop");
      return { ok: true, owner: args.viewer, epoch: 3, version: 1 };
    };
    await renderTile();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    // The server now names this tab: the tile re-claims to confirm rather
    // than trusting the broadcast alone.
    await emitOwner({ id: "own-1", owner: "viewer-test", epoch: 3 });
    expect(calls("pty_claim")).toHaveLength(2);
    expect(calls("pty_claim")[1]).toMatchObject({ takeover: false });
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    expect(term().options.disableStdin).not.toBe(true);
  });

  it("a reconnect after a takeover shows observer and sends nothing", async () => {
    await renderTile();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    transportHarness.ownerImpl = () => ({ owner: "viewer-phone", epoch: 5, version: 1 });
    await fireReconnect();
    expect(calls("pty_owner")).toEqual([{ id: "own-1" }]);
    expect(term().options.disableStdin).toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);

    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
    const api = registryHarness.apis.get("own-1");
    await act(async () => {
      api.layoutTile(390, 700);
    });
    await settle(250);
    expect(calls("pty_resize")).toHaveLength(0);
  });

  it("forwards owner input once on either side of reconnect without repeating earlier keys", async () => {
    await renderTile();
    transportHarness.ownerImpl = () => ({ owner: "viewer-test", epoch: 1, version: 1 });
    // A socket drop is silent to the tile until the hub announces the reopen.
    await act(async () => {
      term().dataHandler?.("a");
    });
    await settle(20);
    expect(calls("pty_write")).toEqual([{ id: "own-1", data: "a" }]);
    await fireReconnect();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(0);
    expect(byClass(container, "mc-blocked-banner")).toHaveLength(0);
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toEqual([
      { id: "own-1", data: "a" },
      { id: "own-1", data: "x" },
    ]);
  });

  it("a reconnect whose owner lookup fails blocks with the reason", async () => {
    await renderTile();
    transportHarness.ownerImpl = () => {
      throw new HttpTransportError("busy", 503, {});
    };
    await fireReconnect();
    const banners = byClass(container, "mc-blocked-banner");
    expect(banners).toHaveLength(1);
    expect(banners[0].textContent).toContain("busy");
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("a delayed pre-takeover claim response is dropped after a newer broadcast", async () => {
    let resolveClaim!: (value: unknown) => void;
    transportHarness.claimImpl = () => new Promise((resolve) => {
      resolveClaim = resolve;
    });
    await renderTile();
    // Still unconfirmed: nothing may be sent.
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);

    await emitOwner({ id: "own-1", owner: "viewer-phone", epoch: 5 });
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);

    await act(async () => {
      resolveClaim({ ok: true, owner: "viewer-test", epoch: 1, version: 1 });
    });
    await settle();
    // Stale epoch: ignored, the observer view stands.
    expect(term().options.disableStdin).toBe(true);
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    expect(byClass(container, "mc-observer-banner")[0].textContent).toContain("viewer-phone");
    await act(async () => {
      term().dataHandler?.("x");
    });
    await settle(20);
    expect(calls("pty_write")).toHaveLength(0);
  });

  it("a failed takeover blocks with the reason instead of failing silent", async () => {
    transportHarness.claimImpl = (args) => {
      if (args.takeover === true) throw new HttpTransportError("busy", 503, {});
      throw conflictError("viewer-desktop");
    };
    await renderTile();
    expect(byClass(container, "mc-observer-banner")).toHaveLength(1);
    await fire(byClass(container, "mc-observer-takeover")[0], "click");
    await settle();
    const banners = byClass(container, "mc-blocked-banner");
    expect(banners).toHaveLength(1);
    expect(banners[0].textContent).toContain("busy");
  });
});
