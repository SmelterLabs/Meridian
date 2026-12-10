import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transportHarness = vi.hoisted(() => ({
  call: vi.fn(),
}));

vi.mock("../transport", () => ({
  detectEnvironment: () => "test",
  getTransport: () => transportHarness,
}));

import { WorkerDetailsToggle, boundText, shortId } from "./WorkerDetails";
import {
  applyBridgeActivitySnapshot,
  _resetWorkerActivityForTests,
} from "./workerActivity";
import { parseActivitySnapshot, publishActivityFreshness } from "../transport/workerActivity";
import { publishSeatRoster, resetSeatRosterForTesting } from "./seatPresentation";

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
  getAttributeNames() {
    return Object.keys(this.attrs);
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

function installDom(): void {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const docListeners = new Map<string, Array<(event: any) => void>>();
  const doc: any = {
    nodeType: 9,
    __listeners: docListeners,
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
      docListeners.set(type, [...(docListeners.get(type) ?? []), listener]);
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((item) => item !== listener));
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
    innerWidth: 1280,
    innerHeight: 800,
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

function findAll(root: FakeNode, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) found.push(node);
    node.childNodes.forEach(visit);
  };
  visit(root);
  return found;
}

function dialog(): FakeElement | null {
  const found = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog");
  return found[0] ?? null;
}

function toggleButton(): FakeElement {
  const found = findAll(document.body as unknown as FakeNode,
    (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "Worker details");
  if (found.length === 0) throw new Error("Worker details toggle missing");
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

async function fireDocument(type: string, target: FakeElement) {
  const listeners = ((document as any).__listeners as Map<string, Array<(event: any) => void>>).get(type) ?? [];
  await act(async () => {
    for (const listener of listeners) listener({ type, target });
  });
}

const PARAMS = {
  harness: "codex",
  model: "gpt-6",
  accountId: "codex_personal",
  profileId: "codex",
  effort: "medium",
  folder: "C:\\Projects\\Meridian\\w3",
};

function publishRoster() {
  publishSeatRoster({
    workers: [
      { id: "meridian-w3", folder: "C:\\Projects\\Meridian\\w3", label: "Meridian W3", number: 3, harness: "codex", model: "gpt-6-sol" },
    ],
    profiles: [{ id: "codex", label: "Codex", harness: "codex", model: "gpt-6-sol" }],
    accounts: [
      { id: "codex_personal", label: "Codex Personal", provider: "codex" },
      { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
    ],
    accountPolicy: null,
  } as any);
}

function block(panel: FakeElement, testId: string): FakeElement {
  const found = findAll(panel, (el) => el.getAttribute("data-testid") === testId);
  if (found.length === 0) throw new Error(`Missing ${testId}`);
  return found[0];
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("boundText and shortId", () => {
  it("passes short strings through and truncates long ones with the full text kept", () => {
    expect(boundText("gpt-6-sol", 80)).toEqual({ text: "gpt-6-sol", full: undefined });
    const long = "e".repeat(300);
    const bounded = boundText(long, 160);
    expect(bounded.text).toBe(`${"e".repeat(159)}…`);
    expect(bounded.full).toBe(long);
  });

  it("shortens long ids to a head plus ellipsis", () => {
    expect(shortId("exec")).toEqual({ text: "exec", full: undefined });
    expect(shortId("b4af1bb7-1388-45e1-bf0e-97371da36a6b")).toEqual({
      text: "b4af1bb7…",
      full: "b4af1bb7-1388-45e1-bf0e-97371da36a6b",
    });
  });
});

describe("WorkerDetailsToggle", () => {
  let root: Root | null = null;

  const renderToggle = async (params = PARAMS, sessionId = "pty-1") => {
    await act(async () => {
      root?.render(
        <div className="mc-tab-standin">
          <WorkerDetailsToggle sessionId={sessionId} params={params} />
        </div>,
      );
    });
  };

  const openDetails = async () => {
    await fire(toggleButton(), "click");
  };

  const applySnapshot = async (activities: unknown[], revision: number) => {
    await act(async () => {
      const parsed = parseActivitySnapshot({ epoch: "details", revision, activities });
      publishActivityFreshness(parsed);
      applyBridgeActivitySnapshot(parsed);
    });
  };

  beforeEach(() => {
    installDom();
    publishRoster();
    transportHarness.call.mockReset();
    transportHarness.call.mockResolvedValue([]);
    root = createRoot(document.body as any);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    _resetWorkerActivityForTests();
    resetSeatRosterForTesting();
    vi.restoreAllMocks();
  });

  it("stays a single compact toggle until opened and fetches nothing", async () => {
    await renderToggle();
    const toggle = toggleButton();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("ⓘ");
    expect(dialog()).toBeNull();
    expect(transportHarness.call).not.toHaveBeenCalled();
  });

  it("opens requested identity with sources while observed stays Unknown", async () => {
    let resolveCall!: (value: unknown) => void;
    transportHarness.call.mockReturnValueOnce(new Promise((resolve) => { resolveCall = resolve; }));
    await renderToggle();
    await openDetails();
    const panel = dialog();
    expect(panel).not.toBeNull();
    expect(toggleButton().getAttribute("aria-expanded")).toBe("true");
    const requested = block(panel!, "worker-details-requested");
    expect(requested.textContent).toContain("gpt-6");
    expect(requested.textContent).toContain("tile launch params");
    const observed = block(panel!, "worker-details-observed");
    expect(observed.textContent).toContain("Unknown");
    expect(observed.textContent).toContain("No observation source");
    expect(block(panel!, "worker-details-launched").textContent).toContain("Loading session record");
    await act(async () => {
      resolveCall([]);
    });
    await flushAsync();
  });

  it("resolves launched identity from the PTY session record", async () => {
    transportHarness.call.mockResolvedValueOnce([
      { id: "pty-1", harness: "codex", model: "gpt-6-sol", account_id: "codex_work_1", profile_id: "codex" },
      { id: "other", harness: "grok", model: "grok-4.7" },
    ]);
    await renderToggle();
    await openDetails();
    await flushAsync();
    expect(transportHarness.call).toHaveBeenCalledWith("pty_list_sessions");
    const launched = block(dialog()!, "worker-details-launched");
    expect(launched.textContent).toContain("gpt-6-sol");
    expect(launched.textContent).toContain("Codex Work 1");
    expect(launched.textContent).toContain("PTY session record");
    expect(launched.textContent).not.toContain("grok-4.7");
  });

  it("shows launched Unknown when the session record is missing or the call fails", async () => {
    transportHarness.call.mockResolvedValueOnce([]);
    await renderToggle();
    await openDetails();
    await flushAsync();
    expect(block(dialog()!, "worker-details-launched").textContent).toContain("Unknown");
    expect(block(dialog()!, "worker-details-launched").textContent).toContain("session record unavailable");
    await fire(toggleButton(), "click");
    expect(dialog()).toBeNull();
    transportHarness.call.mockRejectedValueOnce(new Error("pty down"));
    await openDetails();
    await flushAsync();
    expect(block(dialog()!, "worker-details-launched").textContent).toContain("Unknown");
  });

  it("truncates long evidence and ids, keeping the full text in titles", async () => {
    const evidence = "e".repeat(300);
    const at = new Date().toISOString();
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-9f63c2aa-11ce-4d9b", executionId: "exec-b4af1bb7-1388-45e1",
      revision: 1, kind: "ready", evidence, at,
      submission: { evidence: evidence.slice(0, 280), at, executionId: "exec-b4af1bb7-1388-45e1" },
    }], 1);
    await renderToggle();
    await openDetails();
    await flushAsync();
    const report = block(dialog()!, "worker-details-report");
    expect(report.textContent).toContain(`${"e".repeat(159)}…`);
    const evidenceNode = findAll(report, (el) => el.getAttribute("title") === evidence.slice(0, 280))[0];
    expect(evidenceNode).toBeTruthy();
    expect(report.textContent).toContain("task-9f6…");
    expect(report.textContent).toContain("exec-b4a…");
  });

  it("refreshes on new snapshots; old evidence never attaches to a new execution", async () => {
    const at = new Date().toISOString();
    await renderToggle();
    await openDetails();
    await flushAsync();
    expect(block(dialog()!, "worker-details-report").textContent).toContain("No task-bound report");
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-a", executionId: "exec-a", revision: 1,
      kind: "ready", evidence: "sealed-evidence-aaa", at,
      submission: { evidence: "sealed-evidence-aaa", at, executionId: "exec-a" },
    }], 1);
    expect(block(dialog()!, "worker-details-report").textContent).toContain("sealed-evidence-aaa");
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-b", executionId: "exec-b", revision: 2, kind: "working", at,
    }], 2);
    const report = block(dialog()!, "worker-details-report");
    expect(report.textContent).toContain("No task-bound report");
    expect(report.textContent).not.toContain("sealed-evidence-aaa");
  });

  it("distinguishes a worker submission from a PM-confirmed report", async () => {
    const at = new Date().toISOString();
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-a", executionId: "exec-a", revision: 1,
      kind: "ready", evidence: "candidate words", at,
      submission: { evidence: "candidate words", at, executionId: "exec-a" },
    }], 1);
    await renderToggle();
    await openDetails();
    await flushAsync();
    expect(block(dialog()!, "worker-details-report").textContent).toContain("Worker submission");
    expect(block(dialog()!, "worker-details-report").textContent).not.toContain("PM-confirmed");
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-a", executionId: "exec-a", revision: 2,
      kind: "ready", evidence: "candidate words", at, confidence: "pm-confirmed",
      submission: { evidence: "candidate words", at, executionId: "exec-a" },
      handoff: { evidence: "PM verified", at },
    }], 2);
    expect(block(dialog()!, "worker-details-report").textContent).toContain("PM-confirmed");
  });

  it("shows submission and confirmation times on a PM-confirmed report", async () => {
    const submitted = "2026-10-03T12:00:00Z";
    const confirmed = "2026-10-03T12:05:00Z";
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-a", executionId: "exec-a", revision: 1,
      kind: "ready", evidence: "candidate words", at: submitted, confidence: "pm-confirmed",
      submission: { evidence: "candidate words", at: submitted, executionId: "exec-a" },
      handoff: { evidence: "PM verified", at: confirmed },
    }], 1);
    await renderToggle();
    await openDetails();
    await flushAsync();
    const report = block(dialog()!, "worker-details-report");
    expect(report.textContent).toContain("PM-confirmed");
    const times = findAll(report, (el) => el.tagName === "TIME");
    expect(times.map((time) => time.getAttribute("dateTime"))).toEqual([submitted, confirmed]);
    expect(report.textContent).toContain("Submitted");
    expect(report.textContent).toContain("Confirmed");
  });

  it("shows next-launch settings from row and policy, apart from the running session", async () => {
    await renderToggle();
    await openDetails();
    await flushAsync();
    const next = block(dialog()!, "worker-details-next");
    expect(next.textContent).toContain("gpt-6-sol");
    expect(next.textContent).toContain("seat launch resolution");
    expect(next.textContent).toContain("Codex Personal");
    expect(next.textContent).toContain("harness default");
    expect(next.textContent).toContain("not this session");
    expect(block(dialog()!, "worker-details-requested").textContent).toContain("gpt-6");
  });

  it("renders provider text as text, never HTML", async () => {
    const at = new Date().toISOString();
    const evil = "<img src=x onerror=alert(1)>";
    await applySnapshot([{
      sessionId: "pty-1", taskId: "task-a", executionId: "exec-a", revision: 1,
      kind: "ready", evidence: evil, at,
      submission: { evidence: evil, at, executionId: "exec-a" },
    }], 1);
    await renderToggle();
    await openDetails();
    await flushAsync();
    const report = block(dialog()!, "worker-details-report");
    expect(report.textContent).toContain(evil);
    expect(findAll(report, (el) => el.tagName === "IMG")).toHaveLength(0);
  });

  it("moves focus into the dialog on open and Escape closes it from the keyboard path", async () => {
    await renderToggle();
    toggleButton().focus();
    await openDetails();
    await flushAsync();
    expect(dialog()).not.toBeNull();
    const active = () => (document as unknown as { activeElement: unknown }).activeElement as FakeElement | null;
    expect(active() === dialog()).toBe(true);
    await fire(active() as FakeElement, "keydown", { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(active() === toggleButton()).toBe(true);
  });

  it("traps Tab inside the dialog instead of letting it escape to the background", async () => {
    await renderToggle();
    toggleButton().focus();
    await openDetails();
    await flushAsync();
    const panel = dialog()!;
    expect(panel.getAttribute("aria-modal")).toBe("true");
    await fire(panel, "keydown", { key: "Tab" });
    expect(dialog()).not.toBeNull();
    const active = (document as unknown as { activeElement: unknown }).activeElement;
    expect(active === panel).toBe(true);
    await fire(panel, "keydown", { key: "Tab", shiftKey: true });
    expect(dialog()).not.toBeNull();
    expect((document as unknown as { activeElement: unknown }).activeElement === panel).toBe(true);
  });

  it("closes on toggle click and on outside press", async () => {
    await renderToggle();
    await openDetails();
    await flushAsync();
    expect(dialog()).not.toBeNull();
    await fire(toggleButton(), "click");
    expect(dialog()).toBeNull();
    await openDetails();
    await flushAsync();
    const inner = findAll(dialog()!, (el) => el.tagName === "H3")[0];
    await fireDocument("pointerdown", inner);
    expect(dialog()).not.toBeNull();
    await fireDocument("pointerdown", document.body as unknown as FakeElement);
    expect(dialog()).toBeNull();
  });

  it("portals the popover to the body, leaving the tab subtree with only the toggle", async () => {
    await renderToggle();
    await openDetails();
    await flushAsync();
    const panel = dialog()!;
    expect(panel.parentNode).toBe(document.body);
    const standin = findAll(document.body as unknown as FakeNode,
      (el) => el.className.split(/\s+/).includes("mc-tab-standin"))[0];
    expect(standin.contains(toggleButton())).toBe(true);
    expect(standin.contains(panel)).toBe(false);
  });
});
