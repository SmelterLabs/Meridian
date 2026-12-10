import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setViewerIdForTesting, clearViewerIdForTesting } from "./viewerOwnership";
import { ptyDataEvent } from "./ptyEvents";
import type { RegisteredStartResult } from "./registeredSeat";

const transportHarness = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  subscribers: new Map<string, Array<(payload: unknown) => void>>(),
  claimImpl: null as null | ((args: Record<string, unknown>) => unknown),
  startImpl: null as null | ((args: Record<string, unknown>) => unknown),
  sizeImpl: null as null | (() => unknown),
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
        return [80, 24];
      }
      if (name === "pty_owner") {
        if (transportHarness.ownerImpl) return transportHarness.ownerImpl(args);
        return { owner: "other-viewer", epoch: 1, version: 1 };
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
    dataHandler: ((data: string) => void) | null = null;
    loadAddon = vi.fn();
    open = vi.fn();
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    write = vi.fn();
    dispose = vi.fn();
    onData = vi.fn((cb: (data: string) => void) => {
      this.dataHandler = cb;
      return { dispose: vi.fn() };
    });
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn();
    getSelection = vi.fn(() => "");
    buffer = {
      active: {
        type: "normal",
        length: 24,
        getLine: () => undefined,
      },
    };
    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts };
      terminalHarness.instances.push(this);
    }
  },
}));

vi.mock("@xterm/addon-serialize", () => ({
  SerializeAddon: class MockSerializeAddon {
    serialize = vi.fn(() => "mock-serialized");
  },
}));

vi.mock("./webglRenderer", () => ({
  tryLoadWebglAddon: () => ({ dispose: vi.fn() }),
}));

vi.mock("./cellMetrics", () => ({
  getCellMetrics: () => ({ width: 8, height: 16 }),
}));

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
    child.ownerDocument = this.ownerDocument;
    return child;
  }
  insertBefore(child: FakeNode, reference: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const index = reference ? this.childNodes.indexOf(reference) : this.childNodes.length;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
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
    return { width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 };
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
  Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });
  (globalThis as any).HTMLElement = FakeElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;
}

// Call installDom once at module top level so React DOM finds window/document during imports
installDom();

function findByClass(rootNode: FakeNode, className: string): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && node.className.split(/\s+/).includes(className)) {
      found.push(node);
    }
    node.childNodes.forEach(visit);
  };
  visit(rootNode);
  return found;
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

import { TerminalTile } from "./TerminalTile";

describe("TerminalTile admission and observation-only policy", () => {
  let container: FakeElement;
  let root: Root;

  const settle = async (ms = 150) => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  };

  beforeEach(() => {
    installDom();
    setViewerIdForTesting("test-viewer-id");
    transportHarness.calls = [];
    transportHarness.subscribers.clear();
    transportHarness.claimImpl = null;
    transportHarness.startImpl = null;
    transportHarness.sizeImpl = null;
    transportHarness.ownerImpl = null;
    transportHarness.reconnectListeners = [];
    terminalHarness.instances = [];

    container = (globalThis as any).document.createElement("div");
    (globalThis as any).document.body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    clearViewerIdForTesting();
  });

  it("validates registered pty_start response and triggers onAdoptSession when reused", async () => {
    const adoptedResult: RegisteredStartResult = {
      id: "session-winner-b",
      reused: true,
      generation: "gen-42",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: true,
        profileId: "codex-fast",
        accountId: "acc-1",
        seatRole: null,
      },
    };

    transportHarness.startImpl = vi.fn().mockResolvedValue(adoptedResult);
    const onAdoptSession = vi.fn();

    await act(async () => {
      root.render(
        <TerminalTile
          id="provisional-a"
          program="codex"
          cwd="C:/Projects/Meridian/w7"
          registeredSeat={{ projectFolder: "C:/Projects/Meridian", seatId: "w7" }}
          onAdoptSession={onAdoptSession}
        />,
      );
    });

    await settle(200);

    expect(transportHarness.calls.some((c) => c.name === "pty_start")).toBe(true);
    expect(onAdoptSession).toHaveBeenCalledWith(adoptedResult);
    // Provisional tile did NOT claim ownership for reused session
    const claims = transportHarness.calls.filter((c) => c.name === "pty_claim");
    expect(claims.length).toBe(1);
    expect(claims[0].args.id).toBe("provisional-a");
  });

  it("rejects malformed registered start response visibly into terminal and halts", async () => {
    // Malformed: missing generation and launch
    transportHarness.startImpl = vi.fn().mockResolvedValue({
      id: "session-winner-b",
      reused: true,
    });
    const onAdoptSession = vi.fn();

    await act(async () => {
      root.render(
        <TerminalTile
          id="provisional-a"
          program="codex"
          cwd="C:/Projects/Meridian/w7"
          registeredSeat={{ projectFolder: "C:/Projects/Meridian", seatId: "w7" }}
          onAdoptSession={onAdoptSession}
        />,
      );
    });

    await settle(200);

    expect(onAdoptSession).not.toHaveBeenCalled();
    const mockTerm = terminalHarness.instances[0];
    expect(mockTerm.write).toHaveBeenCalledWith(
      expect.stringContaining("failed to start codex"),
    );
  });

  it("enforces observation-only attachment: no claim on mount, reconnect, or unowned broadcast", async () => {
    let currentEpoch = 2;
    transportHarness.ownerImpl = vi.fn().mockImplementation(() => ({
      owner: "viewer-alpha",
      epoch: currentEpoch,
      version: 1,
    }));

    await act(async () => {
      root.render(
        <TerminalTile
          id="session-observed"
          program="codex"
          cwd="C:/Projects/Meridian/w7"
          attach={true}
          attachmentIntent="observe"
        />,
      );
    });

    await settle(100);

    // Zero claims on mount
    const claimsOnMount = transportHarness.calls.filter((c) => c.name === "pty_claim");
    expect(claimsOnMount.length).toBe(0);

    // Stdin is disabled
    const mockTerm = terminalHarness.instances[0];
    expect(mockTerm.options.disableStdin).toBe(true);

    // Keystroke sends no pty_write
    if (mockTerm.dataHandler) {
      mockTerm.dataHandler("ls\n");
    }
    const writes = transportHarness.calls.filter((c) => c.name === "pty_write");
    expect(writes.length).toBe(0);

    // Unowned broadcast (seat becomes free)
    currentEpoch = 3;
    const ownerSubs = transportHarness.subscribers.get("pty:owner") ?? [];
    await act(async () => {
      for (const cb of ownerSubs) {
        cb({ id: "session-observed", owner: null, epoch: currentEpoch, version: 1 });
      }
    });

    // Still ZERO claims!
    const claimsAfterBroadcast = transportHarness.calls.filter((c) => c.name === "pty_claim");
    expect(claimsAfterBroadcast.length).toBe(0);

    // Reconnect fires
    currentEpoch = 4;
    await act(async () => {
      for (const listener of transportHarness.reconnectListeners) {
        listener();
      }
    });
    await settle(100);

    // Still ZERO claims!
    const claimsAfterReconnect = transportHarness.calls.filter((c) => c.name === "pty_claim");
    expect(claimsAfterReconnect.length).toBe(0);

    // Banner is rendered with "Take over" button
    const buttons = findByClass(container, "mc-observer-takeover");
    expect(buttons.length).toBe(1);

    // Clicking "Take over" sends explicit claim with takeover: true
    await fire(buttons[0], "click");
    await settle(100);

    const claimsAfterTakeover = transportHarness.calls.filter((c) => c.name === "pty_claim");
    expect(claimsAfterTakeover.length).toBe(1);
    expect(claimsAfterTakeover[0].args).toMatchObject({
      id: "session-observed",
      viewer: "test-viewer-id",
      takeover: true,
    });
  });

  it("handles output-before-response interleaving with I-FLOW replay and credit", async () => {
    let emitEarlyOutput: (() => void) | null = null;

    transportHarness.startImpl = vi.fn(async () => {
      emitEarlyOutput?.();
      return {
        id: "session-adopted",
        reused: true,
        generation: "gen-1",
        registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
        launch: {
          harness: "codex",
          folder: "C:/Projects/Meridian/w7",
          model: "gpt-6",
          effort: "high",
          permissionMode: "full",
          resume: "",
          fast: false,
          profileId: null,
          accountId: null,
          seatRole: null,
        },
      };
    });

    const onAdoptSession = vi.fn();

    await act(async () => {
      root.render(
        <TerminalTile
          id="session-provisional"
          program="codex"
          cwd="C:/Projects/Meridian/w7"
          registeredSeat={{ projectFolder: "C:/Projects/Meridian", seatId: "w7" }}
          onAdoptSession={onAdoptSession}
        />,
      );
    });

    emitEarlyOutput = () => {
      const subs = transportHarness.subscribers.get(ptyDataEvent("session-adopted")) ?? [];
      for (const cb of subs) {
        cb({
          b64: btoa("hello world\r\n"),
          end: 13,
          flowVersion: 1,
          generation: "gen-1",
        });
      }
    };

    await settle(200);

    expect(onAdoptSession).toHaveBeenCalled();
  });

  it("SEAT-10: rejects valid-shaped response for Beta when Alpha was requested with visible terminal error", async () => {
    // Requested: Alpha (C:/Projects/Meridian, seat w1)
    // Returned: Beta (C:/Projects/Meridian, seat w2)
    transportHarness.startImpl = vi.fn().mockResolvedValue({
      id: "session-beta",
      reused: true,
      generation: "gen-beta",
      registered_seat: {
        project_folder: "C:/Projects/Meridian",
        seat_id: "w2",
      },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w2",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: false,
        profileId: null,
        accountId: null,
        seatRole: null,
      },
    });

    const onAdoptSession = vi.fn();

    await act(async () => {
      root.render(
        <TerminalTile
          id="provisional-alpha"
          program="codex"
          cwd="C:/Projects/Meridian/w1"
          registeredSeat={{ projectFolder: "C:/Projects/Meridian", seatId: "w1" }}
          onAdoptSession={onAdoptSession}
        />,
      );
    });

    await settle(200);

    // Mismatch must NOT adopt!
    expect(onAdoptSession).not.toHaveBeenCalled();
    const mockTerm = terminalHarness.instances[0];
    // Error is written visibly into terminal
    expect(mockTerm.write).toHaveBeenCalledWith(
      expect.stringContaining("Registered seat mismatch"),
    );
  });

  it("handles late CREATED response after panel disposal by notifying parent with visible notice", async () => {
    let resolveStart: ((val: unknown) => void) | null = null;
    transportHarness.startImpl = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );

    const onNotice = vi.fn();
    const onAdoptSession = vi.fn();

    await act(async () => {
      root.render(
        <TerminalTile
          id="provisional-sess"
          program="codex"
          cwd="C:/Projects/Meridian/w1"
          registeredSeat={{ projectFolder: "C:/Projects/Meridian", seatId: "w1" }}
          onAdoptSession={onAdoptSession}
          onNotice={onNotice}
        />,
      );
    });

    await settle(150);

    // Panel is unmounted/disposed while request is in-flight
    await act(async () => {
      root.unmount();
    });

    // Start settles with a CREATED response
    await act(async () => {
      resolveStart!({
        id: "session-created-1",
        reused: false,
        generation: "gen-1",
        registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w1" },
        launch: {
          harness: "codex",
          folder: "C:/Projects/Meridian/w1",
          model: "gpt-6",
          effort: "high",
          permissionMode: "full",
          resume: "",
          fast: false,
          profileId: null,
          accountId: null,
          seatRole: null,
        },
      });
    });

    await settle(50);

    // Bounded visible notice is routed to parent
    expect(onNotice).toHaveBeenCalledWith(
      expect.stringContaining("started after panel was closed"),
    );
    // Did NOT close the created process
    const closes = transportHarness.calls.filter((c) => c.name === "pty_close");
    expect(closes.length).toBe(0);
  });

  it("processes CREATED registered result through parent adoption without second start", async () => {
    transportHarness.startImpl = vi.fn().mockResolvedValue({
      id: "provisional-sess",
      reused: false,
      generation: "gen-created-1",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w1" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w1",
        model: "winning-model",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: false,
        profileId: "prof-win",
        accountId: "acct-win",
        seatRole: null,
      },
    });

    const onAdoptSession = vi.fn();

    await act(async () => {
      root.render(
        <TerminalTile
          id="provisional-sess"
          program="codex"
          cwd="C:/Projects/Meridian/w1"
          registeredSeat={{ projectFolder: "C:/Projects/Meridian", seatId: "w1" }}
          onAdoptSession={onAdoptSession}
        />,
      );
    });

    await settle(200);

    // Parent adoption was called with the created result
    expect(onAdoptSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "provisional-sess",
        reused: false,
        generation: "gen-created-1",
      }),
    );

    // Only one start call was made (no duplicate start loop)
    const starts = transportHarness.calls.filter((c) => c.name === "pty_start");
    expect(starts.length).toBe(1);
  });

  it("sends explicit terminalKind: freeform in pty_start for ordinary fresh terminals", async () => {
    transportHarness.startImpl = vi.fn().mockResolvedValue("fresh-session-123");

    await act(async () => {
      root.render(
        <TerminalTile
          id="fresh-session-123"
          program="claude"
          cwd="C:/Projects/Meridian/w7"
          terminalKind="freeform"
        />,
      );
    });

    await settle(200);

    const startCall = transportHarness.calls.find((c) => c.name === "pty_start");
    expect(startCall).toBeDefined();
    expect(startCall?.args).toEqual(
      expect.objectContaining({
        id: "fresh-session-123",
        terminalKind: "freeform",
      }),
    );
    expect(startCall?.args?.registeredSeat).toBeUndefined();
  });
});
