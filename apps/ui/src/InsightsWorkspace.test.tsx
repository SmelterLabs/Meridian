import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InsightsResponse } from "./transport/insights";
import { getFocusableElements } from "./components/useModalFocus";
import { InsightsWorkspace } from "./InsightsWorkspace";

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
    const index = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[index + 1] ?? null;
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

type StoredListener = { listener: (event: any) => void; capture: boolean };

class FakeElement extends FakeNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = {};
  className = "";
  title = "";
  disabled = false;
  multiple = false;
  private optionSelected = false;
  selectedIndex = -1;
  tabIndex = 0;
  id = "";
  private ownText = "";
  private attrs: Record<string, unknown> = {};
  private listeners = new Map<string, StoredListener[]>();

  constructor(tag: string) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get selected(): boolean {
    return this.optionSelected;
  }

  set selected(next: boolean) {
    this.optionSelected = next;
    if (!next || this.nodeName !== "OPTION") return;
    const parent = this.parentNode;
    if (!(parent instanceof FakeElement) || parent.nodeName !== "SELECT" || parent.multiple) return;
    for (const option of parent.options ?? []) {
      if (option !== this) option.optionSelected = false;
    }
  }

  get options(): FakeElement[] | undefined {
    if (this.nodeName !== "SELECT") return undefined;
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement && child.nodeName === "OPTION");
  }

  get value(): string {
    if (this.nodeName === "SELECT") {
      const selected = (this.options ?? []).find((option) => option.selected);
      if (selected) return selected.value;
    }
    if (Object.prototype.hasOwnProperty.call(this.attrs, "value")) {
      const stored = this.attrs.value;
      return stored == null ? "" : String(stored);
    }
    if (this.attrs.defaultValue != null) return String(this.attrs.defaultValue);
    return "";
  }

  set value(next: unknown) {
    this.attrs.value = next == null ? "" : String(next);
    if (this.nodeName === "SELECT") {
      const text = String(this.attrs.value);
      for (const option of this.options ?? []) option.selected = option.value === text;
    }
  }

  set defaultValue(next: unknown) {
    this.attrs.defaultValue = next == null ? "" : String(next);
  }

  get children() {
    return this.childNodes.filter((child) => child.nodeType === 1);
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
    if (key === "title") this.title = String(value);
    if (key === "disabled") this.disabled = true;
    if (key === "id") this.id = String(value);
    if (key === "tabindex") this.tabIndex = Number(value);
  }

  getAttribute(key: string) {
    return this.attrs[key] ?? null;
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

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node) {
      if (node === this.ownerDocument?.body || node === this.ownerDocument?.documentElement) return true;
      node = node.parentNode;
    }
    return false;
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
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  doc.defaultView = win;
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  (globalThis as any).HTMLElement = FakeElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;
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

function sampleOverview(): InsightsResponse {
  return {
    schema: "meridian-insights/v1",
    route: "overview",
    generatedAt: "2026-10-04T00:00:00Z",
    query: {
      project: "meridian",
      scope: "project",
      seat: null,
      harness: null,
      model: null,
      role: null,
      category: null,
      difficulty: null,
      confidence: null,
      range: "all",
      since: null,
      until: null,
      limit: 50,
      offset: 0,
      filterApplicability: { scores: "applied", facts: "applied" },
    },
    acceptedSlices: 3,
    reviewedAttempts: 4,
    firstPassAccepted: 2,
    firstPassKnown: 2,
    firstPassRate: 0.5,
    observedTokens: 12000,
    observedEvents: null,
    requestedTokens: null,
    unknownTokens: null,
    elapsedWorkMs: 600000,
    elapsedSampleCount: 1,
    uniqueNonMergeCommits: null,
    comparableRated: 1,
    smallSample: false,
    coverage: [{ source: "overview", state: "ok", sampleCount: 4, reason: null }],
    unsupported: [],
    partial: false,
    stale: false,
    attribution: {
      observed: [],
      requestedOnly: [],
      launchOnly: [],
      unknown: [],
      mixed: [],
    },
    modelContribution: [],
    contributionTotal: 0,
    recentWork: [],
    total: 0,
  };
}

function sampleUsage(): InsightsResponse {
  const tokens = { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null };
  const overview = sampleOverview();
  if (overview.route !== "overview") return overview;
  return {
    schema: "meridian-insights/v1",
    route: "usage",
    generatedAt: "2026-10-04T00:00:00Z",
    query: overview.query,
    tokens,
    observedEvents: null,
    sessions: null,
    turns: null,
    byDay: [],
    dayTotal: 0,
    byModel: [],
    modelTotal: 0,
    byProject: [],
    projectTotal: 0,
    unassigned: { events: null, tokens },
    harnessCoverage: [],
    requestedSeparate: tokens,
    unknownSeparate: tokens,
    cost: { kind: "unavailable", amount: null, currency: null, priceSourceDate: null, reason: "no price" },
    subscriptionNote: "Subscription usage percentages are quota metrics, not slice tokens or dollars.",
    coverage: [],
    unsupported: [],
    total: 0,
    partial: false,
    stale: false,
  };
}

describe("InsightsWorkspace component", () => {
  let container: FakeElement;
  let root: Root;

  beforeEach(() => {
    installDom();
    const doc = (globalThis as any).document;
    const opener = doc.createElement("button");
    opener.setAttribute("id", "opener-btn");
    doc.body.appendChild(opener);
    opener.focus();

    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
  });

  it("renders five tabs, loads overview, and handles Close button and Escape dismissal with focus return", async () => {
    const loadFn = vi.fn().mockResolvedValue(sampleOverview());
    const mockLoader = { load: loadFn };

    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button
            type="button"
            id="titlebar-opener"
            className="atlas-titlebar-insights"
            onClick={() => setOpen(true)}
          >
            Insights
          </button>
          {open ? (
            <InsightsWorkspace
              onClose={() => setOpen(false)}
              loader={mockLoader}
              projects={[{ key: "meridian", label: "Meridian" }]}
              currentProjectKey="meridian"
            />
          ) : null}
        </div>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    const doc = (globalThis as any).document;
    const opener = findAll(doc.body, (el) => el.getAttribute("id") === "titlebar-opener")[0]!;
    expect(opener).toBeDefined();

    // 1. Focus opener and open workspace
    opener.focus();
    expect(doc.activeElement).toBe(opener);

    await act(async () => {
      opener.dispatchEvent({ type: "click" });
    });

    // Check dialog exists
    const dialogs = findAll(doc.body, (el) => el.getAttribute("role") === "dialog");
    expect(dialogs).toHaveLength(1);

    // Check five tabs
    const tabs = findAll(doc.body, (el) => el.getAttribute("role") === "tab");
    expect(tabs).toHaveLength(5);
    const tabLabels = tabs.map((t) => t.textContent.trim());
    expect(tabLabels).toEqual(["Overview", "Models", "Work", "Usage", "Quality"]);

    // Check loader was called with overview
    expect(loadFn).toHaveBeenCalledWith("overview", expect.objectContaining({ project: "meridian" }), expect.anything());

    // Check Close button exists and was focused on mount (now holds focus)
    const closeBtn = findAll(doc.body, (el) => el.tagName === "BUTTON" && el.textContent.trim() === "Close")[0]!;
    expect(closeBtn).toBeDefined();
    expect(doc.activeElement).toBe(closeBtn);

    // 2. Dispatch Escape on the element that actually holds focus (closeBtn), not on the dialog
    await act(async () => {
      doc.activeElement.dispatchEvent({
        type: "keydown",
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
    });

    // Assert workspace actually unmounts and focus returns to the Titlebar opener
    expect(findAll(doc.body, (el) => el.getAttribute("role") === "dialog")).toHaveLength(0);
    expect(doc.activeElement).toBe(opener);

    // 3. Open again and test Close button click unmounts and returns focus
    await act(async () => {
      opener.dispatchEvent({ type: "click" });
    });
    expect(findAll(doc.body, (el) => el.getAttribute("role") === "dialog")).toHaveLength(1);
    const closeBtn2 = findAll(doc.body, (el) => el.tagName === "BUTTON" && el.textContent.trim() === "Close")[0]!;
    expect(doc.activeElement).toBe(closeBtn2);

    await act(async () => {
      closeBtn2.dispatchEvent({ type: "click" });
    });
    expect(findAll(doc.body, (el) => el.getAttribute("role") === "dialog")).toHaveLength(0);
    expect(doc.activeElement).toBe(opener);
  });

  it("contains Tab inside the dialog and inerts the titlebar opener until close", async () => {
    const loadFn = vi.fn().mockResolvedValue(sampleOverview());
    const mockLoader = { load: loadFn };

    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button
            type="button"
            id="titlebar-opener"
            className="atlas-titlebar-insights"
            onClick={() => setOpen(true)}
          >
            Insights
          </button>
          {open ? (
            <InsightsWorkspace
              onClose={() => setOpen(false)}
              loader={mockLoader}
              projects={[{ key: "meridian", label: "Meridian" }]}
              currentProjectKey="meridian"
            />
          ) : null}
        </div>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    const doc = (globalThis as any).document;
    const opener = findAll(doc.body, (el) => el.getAttribute("id") === "titlebar-opener")[0]!;
    opener.focus();
    await act(async () => {
      opener.dispatchEvent({ type: "click" });
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    const dialog = findAll(doc.body, (el) => el.getAttribute("role") === "dialog")[0]!;
    expect(opener.getAttribute("inert")).toBe("");
    expect(opener.getAttribute("aria-hidden")).toBe("true");

    const items = getFocusableElements(dialog as unknown as Element) as unknown as FakeElement[];
    expect(items.length).toBeGreaterThan(1);
    const first = items[0]!;
    const last = items[items.length - 1]!;

    const tabEvent = (shiftKey: boolean): any => ({
      type: "keydown",
      key: "Tab",
      shiftKey,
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
    });

    // Tab on the last control wraps to the first — it never reaches the opener.
    last.focus();
    const wrapped = tabEvent(false);
    await act(async () => {
      last.dispatchEvent(wrapped);
    });
    expect(wrapped.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(first);
    expect(doc.activeElement).not.toBe(opener);

    first.focus();
    const wrappedBack = tabEvent(true);
    await act(async () => {
      first.dispatchEvent(wrappedBack);
    });
    expect(wrappedBack.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(last);

    // Escape closes, removes inert, and returns focus to the opener.
    await act(async () => {
      doc.activeElement.dispatchEvent({
        type: "keydown",
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
    });
    expect(findAll(doc.body, (el) => el.getAttribute("role") === "dialog")).toHaveLength(0);
    expect(opener.hasAttribute("inert")).toBe(false);
    expect(opener.hasAttribute("aria-hidden")).toBe(false);
    expect(doc.activeElement).toBe(opener);
  });

  it("fetches /projects with Authorization header and renders them, showing unavailable state on 401", async () => {
    const mockLoader = { load: vi.fn().mockResolvedValue(sampleOverview()) };
    const authHeaderSent: Array<string | null> = [];

    const customFetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? null;
      authHeaderSent.push(auth);
      if (auth !== "Bearer test-daemon-token") {
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: "unauthorized" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          { key: "proj-alpha", name: "Project Alpha" },
          { key: "proj-beta", name: "Project Beta" },
        ],
      };
    });

    // 1. Mount with valid token: header is sent and projects render
    await act(async () => {
      root.render(
        <InsightsWorkspace
          onClose={() => {}}
          loader={mockLoader}
          fetchImpl={customFetch as any}
          token="test-daemon-token"
        />,
      );
    });

    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(authHeaderSent).toContain("Bearer test-daemon-token");
    const doc = (globalThis as any).document;
    const select = findAll(doc.body, (el) => el.tagName === "SELECT")[0];
    expect(select).toBeDefined();
    const options = (select!.options ?? []).map((o) => o.value);
    expect(options).toContain("proj-alpha");
    expect(options).toContain("proj-beta");
    expect(findAll(doc.body, (el) => el.textContent.includes("Projects unavailable"))).toHaveLength(0);

    // 2. Mount with invalid token / 401: shows "Projects unavailable" state
    authHeaderSent.length = 0;
    await act(async () => {
      root.render(
        <InsightsWorkspace
          onClose={() => {}}
          loader={mockLoader}
          fetchImpl={customFetch as any}
          token="wrong-token"
        />,
      );
    });

    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(authHeaderSent).toContain("Bearer wrong-token");
    const unavailableElements = findAll(doc.body, (el) => el.textContent.includes("Projects unavailable"));
    expect(unavailableElements.length).toBeGreaterThanOrEqual(1);
  });

  it("opens on the project the cockpit has selected, not the first one in the list", async () => {
    const mockLoader = { load: vi.fn().mockResolvedValue(sampleOverview()) };
    const customFetch = vi.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { key: "meridian", name: "Meridian", folder: "C:\\Dev\\Meridian" },
        { key: "slate", name: "Slate", folder: "C:\\dev\\Slate" },
      ],
    }));
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const store = new Map<string, string>([["meridian.activeWorkspace", "C:/dev/Slate/"]]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } },
    });
    try {
      await act(async () => {
        root.render(
          <InsightsWorkspace onClose={() => {}} loader={mockLoader} fetchImpl={customFetch as any} token="t" />,
        );
      });
      for (let i = 0; i < 5; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const lastQuery = mockLoader.load.mock.calls.at(-1)?.[1] as { project?: string } | undefined;
      expect(lastQuery?.project).toBe("slate");
    } finally {
      if (saved) Object.defineProperty(globalThis, "localStorage", saved);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it("includes current project and All registered projects in project selector", async () => {
    const onClose = vi.fn();
    const loadFn = vi.fn().mockResolvedValue(sampleOverview());
    const mockLoader = { load: loadFn };

    await act(async () => {
      root.render(
        <InsightsWorkspace
          onClose={onClose}
          loader={mockLoader}
          projects={[
            { key: "proj-1", label: "Project 1" },
            { key: "proj-2", label: "Project 2" },
          ]}
          currentProjectKey="proj-1"
        />,
      );
    });

    const doc = (globalThis as any).document;
    const select = findAll(doc.body, (el) => el.tagName === "SELECT")[0];
    expect(select).toBeDefined();
    const options = select!.options ?? [];
    const values = options.map((opt) => opt.value);
    expect(values).toContain("proj-1");
    expect(values).toContain("all");
  });

  it("posts Collect usage with the bearer token, shows running then the result, and reloads the current tab", async () => {
    const loadFn = vi.fn(async (route: string) => (route === "usage" ? sampleUsage() : sampleOverview()));
    let release: (value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void = () => {};
    const pending = new Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>((resolve) => {
      release = resolve;
    });
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const customFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ url: String(url), method: init?.method ?? "GET", auth: headers?.Authorization ?? null });
      return pending;
    });

    await act(async () => {
      root.render(
        <InsightsWorkspace
          onClose={() => {}}
          loader={{ load: loadFn }}
          projects={[{ key: "meridian", label: "Meridian" }]}
          currentProjectKey="meridian"
          fetchImpl={customFetch as unknown as typeof fetch}
          token="test-daemon-token"
        />,
      );
    });

    const doc = (globalThis as any).document;
    const button = findAll(doc.body, (el) => el.tagName === "BUTTON" && el.textContent.trim() === "Collect usage")[0];
    expect(button).toBeDefined();
    expect(button!.tagName).toBe("BUTTON");
    expect(button!.disabled).toBe(false);

    const usageTab = findAll(doc.body, (el) => el.getAttribute("role") === "tab" && el.textContent.trim() === "Usage")[0];
    expect(usageTab).toBeDefined();
    await act(async () => {
      usageTab!.dispatchEvent({ type: "click" });
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    const usageLoads = () => loadFn.mock.calls.filter((call) => call[0] === "usage").length;
    const before = usageLoads();
    expect(before).toBeGreaterThan(0);

    await act(async () => {
      button!.dispatchEvent({ type: "click" });
    });
    expect(doc.body.textContent).toContain("Collecting usage");
    expect(button!.disabled).toBe(true);
    expect(calls[0]?.url.endsWith("/insights/collect")).toBe(true);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.auth).toBe("Bearer test-daemon-token");
    expect(usageLoads()).toBe(before);

    await act(async () => {
      release({
        ok: true,
        status: 200,
        json: async () => ({
          partial: false,
          harnesses: [{ harness: "claude", state: "ok", reason: null, appended: 2 }],
        }),
      });
      await Promise.resolve();
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(doc.body.textContent).toContain("Usage collected");
    expect(doc.body.textContent).toContain("claude ok");
    expect(doc.body.textContent).not.toContain("Collecting usage");
    expect(usageLoads()).toBe(before + 1);
    expect(button!.disabled).toBe(false);
  });

  it("shows a fixed failure and does not echo the response or reload", async () => {
    const loadFn = vi.fn().mockResolvedValue(sampleOverview());
    const customFetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "C:\\secret-marker\\facts.jsonl" }),
    }));

    await act(async () => {
      root.render(
        <InsightsWorkspace
          onClose={() => {}}
          loader={{ load: loadFn }}
          projects={[{ key: "meridian", label: "Meridian" }]}
          currentProjectKey="meridian"
          fetchImpl={customFetch as unknown as typeof fetch}
          token="test-daemon-token"
        />,
      );
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    const before = loadFn.mock.calls.length;
    const doc = (globalThis as any).document;
    const button = findAll(doc.body, (el) => el.tagName === "BUTTON" && el.textContent.trim() === "Collect usage")[0];
    await act(async () => {
      button!.dispatchEvent({ type: "click" });
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(doc.body.textContent).toContain("Usage collect failed");
    expect(doc.body.textContent).not.toContain("secret-marker");
    expect(doc.body.textContent).not.toContain("facts.jsonl");
    expect(loadFn.mock.calls.length).toBe(before);
  });

  it("shows a partial collect as partial", async () => {
    const loadFn = vi.fn().mockResolvedValue(sampleOverview());
    const customFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        partial: true,
        harnesses: [{ harness: "codex", state: "partial", reason: "time_limit", appended: 0 }],
      }),
    }));

    await act(async () => {
      root.render(
        <InsightsWorkspace
          onClose={() => {}}
          loader={{ load: loadFn }}
          projects={[{ key: "meridian", label: "Meridian" }]}
          currentProjectKey="meridian"
          fetchImpl={customFetch as unknown as typeof fetch}
          token="test-daemon-token"
        />,
      );
    });
    const doc = (globalThis as any).document;
    const button = findAll(doc.body, (el) => el.tagName === "BUTTON" && el.textContent.trim() === "Collect usage")[0];
    await act(async () => {
      button!.dispatchEvent({ type: "click" });
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    const status = findAll(doc.body, (el) => el.className === "insights-workspace-collect-status")[0];
    expect(status?.textContent).toContain("Usage collect partial");
    expect(status?.textContent).toContain("codex partial");
    expect(status?.getAttribute("data-state")).toBe("partial");
  });
});
