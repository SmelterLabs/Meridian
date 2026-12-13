import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiagnosticsResponse } from "./transport/diagnostics";
import { DiagnosticsSection } from "./diagnostics/DiagnosticsSection";
import { diagnosticsPanelForTests } from "./diagnostics/diagnosticsStore";

// ── Minimal DOM (same approach as TerminalTile.search.test.tsx) ─────────────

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
  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node?.parentNode) node = node.parentNode;
    return node === this.ownerDocument?.body || node === this.ownerDocument?.documentElement;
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
  disabled = false;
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
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((stored) => stored.listener !== listener));
  }
  dispatchEvent(event: any) {
    if (!event.target) event.target = this;
    const path: FakeElement[] = [];
    for (let node: FakeNode | null = this; node; node = node.parentNode) {
      if (node instanceof FakeElement) path.push(node);
    }
    for (const node of [...path].reverse()) {
      for (const stored of node.listeners.get(event.type) ?? []) if (stored.capture) stored.listener(event);
      if (event.cancelBubble) return !event.defaultPrevented;
    }
    for (const node of path) {
      for (const stored of node.listeners.get(event.type) ?? []) if (!stored.capture) stored.listener(event);
      if (event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
}

class FakeHTMLIFrameElement extends FakeElement {}

function installDom(): void {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const doc: any = {
    nodeType: 9,
    createElement: (tag: string) => Object.assign(new FakeElement(tag), { ownerDocument: doc }),
    createElementNS: (_ns: string, tag: string) => Object.assign(new FakeElement(tag), { ownerDocument: doc }),
    createTextNode: (text: string) => Object.assign(new FakeText(text), { ownerDocument: doc }),
    createComment: () => ({ nodeType: 8, ownerDocument: doc }),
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
  doc.documentElement.appendChild(doc.body);
  doc.head = doc.createElement("head");
  doc.activeElement = doc.body;
  const win: any = {
    document: doc,
    navigator: { userAgent: "node", clipboard: clipboard },
    location: { href: "http://localhost/" },
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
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

function byTestId(id: string): FakeElement | null {
  return findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-testid") === id)[0] ?? null;
}

function buttons(): FakeElement[] {
  return findAll(document.body as unknown as FakeNode, (el) => el.tagName === "BUTTON");
}

function buttonNamed(name: string): FakeElement {
  const found = buttons().find((el) => el.textContent.trim() === name || el.getAttribute("aria-label") === name);
  if (!found) throw new Error(`no button "${name}" in: ${buttons().map((b) => b.textContent).join(" | ")}`);
  return found;
}

async function fire(element: FakeElement, type: string, extra: Record<string, unknown> = {}) {
  const event: any = {
    type,
    bubbles: true,
    cancelable: true,
    target: element,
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

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function bodyText(): string {
  return (document.body as unknown as FakeElement).textContent;
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const clipboard = { writeText: vi.fn(async (_text: string) => {}) };

function entry(source: "stamped" | "unstamped", sha: string | null) {
  return { version: "0.2.0", sha, date: sha ? "2026-10-04" : null, dirty: sha ? false : null, source };
}

function diagnostics(detail: string | null): DiagnosticsResponse {
  return {
    schema: "meridian-diagnostics/v1",
    build: { ui: entry("unstamped", null), bridge: entry("stamped", "abc1234"), runtime: entry("stamped", "abc1234") },
    health: {
      bridgeHttp: { state: "ok", checkedAt: "2026-10-04T12:00:00.000Z", detail },
      runtimeHttp: { state: "ok", checkedAt: "2026-10-04T12:00:00.000Z", detail },
      runtimeWs: { state: "unreachable", checkedAt: "2026-10-04T12:00:00.000Z", detail },
    },
    freshness: { lastActivityRefreshAt: null, state: "unknown" },
    lifecycle: { replayResyncCount: null, lastResyncAt: null, lastError: { state: "unknown", reason: "no last-error input supplied" } },
    unsupported: [{ source: "build.ui", reason: "the UI stamp is compiled into the browser bundle" }],
    generatedAt: "2026-10-04T12:00:00.000Z",
  } as DiagnosticsResponse;
}

const RAW = diagnostics("answered this request");
const EXPORTED = diagnostics(null);

describe("Diagnostics section (in the settings window)", () => {
  let container: FakeElement;
  let root: Root;
  type Load = (signal: AbortSignal) => Promise<DiagnosticsResponse>;
  let load: ReturnType<typeof vi.fn<Load>>;
  let loadExport: ReturnType<typeof vi.fn<Load>>;

  beforeEach(() => {
    installDom();
    clipboard.writeText.mockReset();
    clipboard.writeText.mockResolvedValue(undefined);
    load = vi.fn<Load>(async () => RAW);
    loadExport = vi.fn<Load>(async () => EXPORTED);
    diagnosticsPanelForTests.reset({ load, loadExport });
    container = document.createElement("div") as unknown as FakeElement;
    (document.body as unknown as FakeElement).appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    diagnosticsPanelForTests.reset();
  });

  async function openPanel(): Promise<void> {
    await act(async () => {
      root.render(<DiagnosticsSection />);
    });
    await settle();
  }

  it("fetches the view and the sanitized export once when shown, and only again on Refresh", async () => {
    await openPanel();
    expect(load).toHaveBeenCalledTimes(1);
    expect(loadExport).toHaveBeenCalledTimes(1);
    expect(bodyText()).toContain("System Health");
    expect(bodyText()).toContain("The terminal connection port did not respond.");
    expect(bodyText()).toContain("answered this request");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(load).toHaveBeenCalledTimes(1);
    await fire(buttonNamed("Refresh"), "click");
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(loadExport).toHaveBeenCalledTimes(2);
  });

  it("loads usage independently, switches periods, ignores late results and refreshes the selection", async () => {
    const requests: string[] = [];
    let release: () => void = () => {};
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (!url.pathname.endsWith("/token-usage")) return new Response("{}", { status: 404 });
      const period = url.searchParams.get("period")!;
      requests.push(period);
      if (period === "7d") await new Promise<void>((resolve) => { release = resolve; });
      if (period === "30d") return new Response("{}", { status: 500 });
      const empty = period === "today";
      const totals = empty ? { total: 0, input: null, output: null, cached: null, turns: 0 }
        : { total: 130, input: 100, output: 30, cached: null, turns: 2 };
      return Response.json({
        period, since: null, asOf: RAW.generatedAt, incomplete: false, totals,
        byModel: empty ? [] : [{ ...totals, provider: "codex", model: period === "7d" ? "late" : "test-model" }],
        byProject: empty ? [] : [{ ...totals, project: "sample-project" }],
      });
    });
    await openPanel();
    expect(bodyText()).toContain("No token usage recorded for this period.");
    await fire(buttonNamed("7d"), "click");
    expect(bodyText()).toContain("Loading token usage");
    await fire(buttonNamed("30d"), "click");
    expect(bodyText()).toContain("Could not load token usage");
    expect(bodyText()).not.toContain("No token usage recorded");
    await fire(buttonNamed("All time"), "click");
    release();
    await settle();
    expect(buttonNamed("All time").getAttribute("aria-pressed")).toBe("true");
    expect(bodyText()).toContain("Total tokens130Input100Output30Cached reads—");
    expect(bodyText()).toContain("codex / test-model");
    expect(bodyText()).toContain("sample-project");
    expect(bodyText()).not.toContain("codex / late");
    await fire(buttonNamed("Refresh"), "click");
    expect(requests).toEqual(["today", "7d", "30d", "all", "all"]);
  });

  it("copies the sanitized export, not the displayed response, and says so", async () => {
    await openPanel();
    await fire(byTestId("diagnostics-copy-export")!, "click");
    await settle();
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
    const copied = JSON.parse(String(clipboard.writeText.mock.calls[0]?.[0]));
    expect(copied).toEqual(EXPORTED);
    expect(String(clipboard.writeText.mock.calls[0]?.[0])).not.toContain("answered this request");
    expect(bodyText()).toContain("Copied the sanitized export to the clipboard.");
  });

  it("shows a visible failure when the clipboard refuses", async () => {
    clipboard.writeText.mockRejectedValue(new Error("Document is not focused."));
    await openPanel();
    await fire(byTestId("diagnostics-copy-export")!, "click");
    await settle();
    expect(bodyText()).toContain("Copy failed: Document is not focused.");
  });

  it("shows the load error with a retry when the Bridge cannot answer", async () => {
    diagnosticsPanelForTests.reset({
      load: vi.fn(async () => {
        throw new Error("Couldn't reach the diagnostics service. Try again.");
      }),
      loadExport: vi.fn(async () => EXPORTED),
    });
    await openPanel();
    expect(bodyText()).toContain("Couldn't reach the diagnostics service. Try again.");
    expect(byTestId("diagnostics-retry")).not.toBeNull();
  });
});
