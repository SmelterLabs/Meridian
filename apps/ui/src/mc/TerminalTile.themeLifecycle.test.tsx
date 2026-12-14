import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const themeHarness = vi.hoisted(() => ({
  current: "night-circuit" as "celestial" | "night-circuit",
  listeners: new Set<() => void>(),
  subscribed: 0,
  unsubscribed: 0,
}));

vi.mock("../theme/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../theme/theme")>();
  return {
    ...actual,
    getTheme: () => themeHarness.current,
    subscribeTheme(listener: () => void) {
      themeHarness.listeners.add(listener);
      themeHarness.subscribed += 1;
      return () => {
        themeHarness.listeners.delete(listener);
        themeHarness.unsubscribed += 1;
      };
    },
  };
});

const transportHarness = vi.hoisted(() => ({
  environment: "tauri" as "tauri" | "browser",
  call: vi.fn().mockResolvedValue([]),
  subscribe: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../transport", () => ({
  detectEnvironment: () => transportHarness.environment,
  getTransport: () => transportHarness,
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn().mockResolvedValue(""),
  readImage: vi.fn().mockRejectedValue(new Error("no image")),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

const terminalHarness = vi.hoisted(() => ({
  instances: [] as any[],
  optionAssignments: [] as Array<{ instance: number; property: string; value: unknown }>,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    loadAddon = vi.fn();
    open = vi.fn();
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    clear = vi.fn();
    dispose = vi.fn();
    write = vi.fn((_data: unknown, onComplete?: () => void) => onComplete?.());
    paste = vi.fn();
    onData = vi.fn();
    getSelection = vi.fn(() => "");
    attachCustomKeyEventHandler = vi.fn();
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));

    constructor(options: Record<string, unknown>) {
      const instance = terminalHarness.instances.length;
      this.options = new Proxy({ ...options }, {
        set(target, property, value) {
          terminalHarness.optionAssignments.push({
            instance,
            property: String(property),
            value,
          });
          return Reflect.set(target, property, value);
        },
      });
      terminalHarness.instances.push(this);
    }
  },
}));

vi.mock("@xterm/addon-serialize", () => ({
  SerializeAddon: class MockSerializeAddon {
    serialize() { return ""; }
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
import { registerTerminal } from "./terminalRegistry";
import { restoreAppearance, setAppearance } from "../theme/appearance";
import { celestialTerminalTheme, nightCircuitTerminalTheme } from "./terminalTheme";

class FakeNode {
  nodeType = 0;
  parentNode: FakeNode | null = null;
  ownerDocument: any = null;
  childNodes: FakeNode[] = [];

  get firstChild() { return this.childNodes[0] ?? null; }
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
  constructor(public nodeValue: string) { super(); }
  get textContent() { return this.nodeValue; }
  set textContent(value: string) { this.nodeValue = value; }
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
  private listeners = new Map<string, Array<(event: any) => void>>();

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
  getAttribute(key: string) { return this.attrs[key] ?? null; }
  removeAttribute(key: string) { delete this.attrs[key]; }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== listener));
  }
  dispatchEvent(event: any) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }
  getBoundingClientRect() { return { width: 800, height: 600 }; }
  checkVisibility() { return true; }
  focus() {}
  blur() {}
}

class FakeHTMLElement extends FakeElement {}
class FakeHTMLIFrameElement extends FakeHTMLElement {}

function installDom(): FakeElement {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const doc: any = {
    nodeType: 9,
    createElement: (tag: string) => {
      const element = new FakeHTMLElement(tag);
      element.ownerDocument = doc;
      return element;
    },
    createElementNS: (_namespace: string, tag: string) => {
      const element = new FakeHTMLElement(tag);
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
      const fragment = new FakeHTMLElement("fragment");
      fragment.ownerDocument = doc;
      return fragment;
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
    navigator: { clipboard: {} },
    location: { href: "http://localhost/" },
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    devicePixelRatio: 1,
    getComputedStyle: () => ({ visibility: "visible" }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    setTimeout,
    clearTimeout,
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  (globalThis as any).HTMLElement = FakeHTMLElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;
  return doc.createElement("div");
}

let root: Root | null = null;

beforeEach(() => {
  transportHarness.environment = "tauri";
  themeHarness.current = "night-circuit";
  themeHarness.listeners.clear();
  themeHarness.subscribed = 0;
  themeHarness.unsubscribed = 0;
  terminalHarness.instances.length = 0;
  terminalHarness.optionAssignments.length = 0;
  // The tile stays read-only until its claim confirms; confirm it so these
  // theme tests exercise the owner path they were written for.
  transportHarness.call.mockReset().mockImplementation((name: string, args: Record<string, unknown> = {}) =>
    name === "pty_claim"
      ? Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 })
      : Promise.resolve([]),
  );
  transportHarness.subscribe.mockReset().mockResolvedValue(() => {});
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  restoreAppearance(null);
});

describe("TerminalTile theme lifecycle", () => {
  it("refits an unchanged frame on font changes without reopening the terminal", async () => {
    setAppearance({ density: "Compact", font: "Consolas" });
    root = createRoot(installDom() as any);
    await act(async () => {
      root?.render(<TerminalTile id="reading" program="codex" cwd="project" attach />);
    });
    const term = terminalHarness.instances[0];
    expect(term.options).toMatchObject({ fontSize: 12, fontFamily: '"Consolas", monospace' });
    const handle = vi.mocked(registerTerminal).mock.calls.find(([id]) => id === "reading")![1];
    const cell = { width: 8, height: 15 };
    term._core = { _renderService: { dimensions: { css: { cell } } } };
    handle.layoutTile(800, 600);
    handle.flushLayout();
    expect(term.resize).toHaveBeenLastCalledWith(100, 40);
    cell.width = 10;
    cell.height = 20;
    setAppearance({ density: "Comfortable" });
    await vi.waitFor(() => expect(term.resize).toHaveBeenLastCalledWith(80, 30));
    expect(term.options.fontSize).toBe(15);
    cell.width = 9;
    setAppearance({ font: "Custom", customFont: "Test Mono" });
    await vi.waitFor(() => expect(term.resize).toHaveBeenLastCalledWith(88, 30));
    expect(term.options.fontFamily).toBe('"Test Mono", monospace');
    expect(terminalHarness.instances).toHaveLength(1);
    expect(term.dispose).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    root = null;
    setAppearance({ density: "Default" });
    expect(term.options.fontSize).toBe(15);
  });

  it("constructs xterm from the current theme with a 4.5 dynamic contrast floor", async () => {
    root = createRoot(installDom() as any);
    await act(async () => {
      root?.render(
        <TerminalTile id="theme-options" program="codex" cwd="C:\\dev\\Project" attach />,
      );
      await Promise.resolve();
    });
    expect(terminalHarness.instances).toHaveLength(1);
    expect(terminalHarness.instances[0].options.theme).toBe(nightCircuitTerminalTheme);
    expect(terminalHarness.instances[0].options.minimumContrastRatio).toBe(4.5);
  });

  it("clears the serialized seed through panelApi without recreating the terminal", async () => {
    const updateParameters = vi.fn();
    root = createRoot(installDom() as any);
    const tile = (
      <TerminalTile
        id="seed-clear"
        program="codex"
        cwd="C:\\dev\\Project"
        attach
        serialized="seed-bytes"
        panelApi={{ updateParameters }}
      />
    );
    await act(async () => {
      root?.render(tile);
      await Promise.resolve();
    });
    expect(terminalHarness.instances).toHaveLength(1);
    expect(updateParameters).toHaveBeenCalledWith({ serialized: undefined });

    // Dockview now clears the param; re-rendering with it gone must not
    // dispose and recreate the terminal (the old task-6 incident).
    const disposeCalls = terminalHarness.instances[0].dispose.mock.calls.length;
    await act(async () => {
      root?.render(
        <TerminalTile
          id="seed-clear"
          program="codex"
          cwd="C:\\dev\\Project"
          attach
          panelApi={{ updateParameters }}
        />,
      );
      await Promise.resolve();
    });
    expect(terminalHarness.instances).toHaveLength(1);
    expect(terminalHarness.instances[0].dispose.mock.calls.length).toBe(disposeCalls);
  });

  it("holds WebSocket replay behind a delayed browser size adoption", async () => {
    transportHarness.environment = "browser";
    let resolveSize!: (size: number[]) => void;
    const size = new Promise<number[]>((resolve) => { resolveSize = resolve; });
    const callbacks = new Map<string, (payload: unknown) => void>();
    transportHarness.call.mockImplementation((name: string) => name === "pty_size" ? size : Promise.resolve([]));
    transportHarness.subscribe.mockImplementation(async (topic: string, cb: (payload: unknown) => void) => {
      callbacks.set(topic, cb);
      return () => callbacks.delete(topic);
    });
    const priorRaf = globalThis.requestAnimationFrame;
    const priorCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0) as unknown as number;
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      root = createRoot(installDom() as any);
      await act(async () => {
        root?.render(<TerminalTile id="delayed-size" program="codex" cwd="C:\\dev\\Project" attach />);
        await Promise.resolve();
      });
      const term = terminalHarness.instances[0];
      await act(async () => callbacks.get("pty:data:delayed-size")?.({ b64: btoa("history") }));
      await act(async () => callbacks.get("pty:data:delayed-size")?.({ b64: btoa("live") }));
      expect(term.write).not.toHaveBeenCalled();
      await act(async () => { resolveSize([57, 24]); await size; });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      expect(term.resize).toHaveBeenCalledWith(57, 24);
      expect(term.write.mock.calls.map(([bytes]: [Uint8Array]) => new TextDecoder().decode(bytes)).join(""))
        .toBe("historylive");
      expect(term.resize.mock.invocationCallOrder[0]).toBeLessThan(term.write.mock.invocationCallOrder[0]);
    } finally {
      globalThis.requestAnimationFrame = priorRaf;
      globalThis.cancelAnimationFrame = priorCancelRaf;
    }
  });

  it("hot-swaps only theme and cleans the subscription across StrictMode remounts", async () => {
    root = createRoot(installDom() as any);
    await act(async () => {
      root?.render(
        <StrictMode>
          <TerminalTile id="theme-lifecycle" program="codex" cwd="C:\\dev\\Project" attach />
        </StrictMode>,
      );
      await Promise.resolve();
    });

    expect(terminalHarness.instances).toHaveLength(2);
    expect(terminalHarness.instances.map((term) => term.options.theme))
      .toEqual([nightCircuitTerminalTheme, nightCircuitTerminalTheme]);
    expect(themeHarness.subscribed).toBe(2);
    expect(themeHarness.unsubscribed).toBe(1);
    expect(themeHarness.listeners.size).toBe(1);

    const before = terminalHarness.instances.map((term) => ({
      dispose: term.dispose.mock.calls.length,
      resize: term.resize.mock.calls.length,
      clear: term.clear.mock.calls.length,
      open: term.open.mock.calls.length,
    }));
    themeHarness.current = "celestial";
    await act(async () => themeHarness.listeners.forEach((listener) => listener()));

    expect(terminalHarness.optionAssignments).toEqual([{
      instance: 1,
      property: "theme",
      value: celestialTerminalTheme,
    }]);
    expect(terminalHarness.instances).toHaveLength(2);
    expect(terminalHarness.instances.map((term) => ({
      dispose: term.dispose.mock.calls.length,
      resize: term.resize.mock.calls.length,
      clear: term.clear.mock.calls.length,
      open: term.open.mock.calls.length,
    }))).toEqual(before);

    await act(async () => root?.unmount());
    root = null;
    expect(themeHarness.unsubscribed).toBe(themeHarness.subscribed);
    expect(themeHarness.listeners.size).toBe(0);
    expect(terminalHarness.instances[1].dispose).toHaveBeenCalledTimes(1);

    const assignmentsAfterUnmount = terminalHarness.optionAssignments.length;
    themeHarness.current = "night-circuit";
    themeHarness.listeners.forEach((listener) => listener());
    expect(terminalHarness.optionAssignments).toHaveLength(assignmentsAfterUnmount);
  });
});
