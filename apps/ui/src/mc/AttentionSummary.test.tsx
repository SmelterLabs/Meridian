// Extensionless import on purpose: this file is the regression that
// `./AttentionSummary` resolves to the COMPONENT on case-insensitive
// filesystems (the selector now lives in attentionSummaryModel.ts).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionSummary } from "./AttentionSummary";
import {
  applyBridgeActivitySnapshot,
  dispatchWorkerActivity,
  _resetWorkerActivityForTests,
} from "./workerActivity";
import {
  parseActivitySnapshot,
  publishActivityFreshness,
} from "../transport/workerActivity";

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

type StoredListener = { listener: (event: any) => void; capture: boolean };

class FakeElement extends FakeNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = {};
  className = "";
  type = "";
  private ownText = "";
  private attrs: Record<string, unknown> = {};
  private listeners = new Map<string, StoredListener[]>();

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
    if (key === "type") this.type = String(value);
  }
  getAttribute(key: string) { return this.attrs[key] ?? null; }
  removeAttribute(key: string) { delete this.attrs[key]; }
  hasAttribute(key: string) { return key in this.attrs; }
  getAttributeNames() { return Object.keys(this.attrs); }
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
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  attachEvent() {}
  detachEvent() {}
  getBoundingClientRect() { return { width: 800, height: 600 }; }
  checkVisibility() { return true; }
  remove() { this.parentNode?.removeChild(this); }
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
    navigator: { userAgent: "node", clipboard: {} },
    location: { href: "http://localhost/" },
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    getSelection: () => ({
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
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

function findAll(root: FakeNode, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) found.push(node);
    node.childNodes.forEach(visit);
  };
  visit(root);
  return found;
}

function byTestId(root: FakeNode, id: string): FakeElement | undefined {
  return findAll(root, (element) => element.getAttribute("data-testid") === id)[0];
}

function attentionRows(root: FakeNode): FakeElement[] {
  return findAll(root, (element) => element.getAttribute("data-testid") === "attention-row");
}

function currentReadyChips(root: FakeNode): FakeElement[] {
  return findAll(root, (element) => element.className.split(/\s+/).includes("is-current"));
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
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.cancelBubble = true; },
    ...extra,
  };
  await act(async () => {
    element.dispatchEvent(event);
  });
  return event;
}

const PROJECTS = [
  {
    name: "Meridian",
    folder: "C:\\Projects\\Meridian",
    workers: [{ id: "seat-6", folder: "C:\\Projects\\Meridian\\w6", label: "w6", number: 6 }],
  },
  { name: "Atlas", folder: "C:\\Projects\\Atlas", workers: [] },
];

const SESSIONS = new Map([
  ["c:\\projects\\meridian", [
    { id: "s-need", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
    { id: "s-sub", folder: "C:\\Projects\\Meridian\\w6", status: "live" },
  ]],
  ["c:\\projects\\atlas", [
    { id: "s-ready", folder: "C:\\Projects\\Atlas", status: "live" },
    { id: "s-unknown", folder: "C:\\Projects\\Atlas", status: "live" },
  ]],
]);

const BRIDGE_TIME = "2026-10-10T12:00:30.000Z";
const OBSERVED_AT = "2026-10-10T12:00:00.000Z";
/** Reported ages come from the report stamp, so pin the reading clock. */
const READ_AT = "2026-10-10T12:00:35.000Z";

function parse(rows: Record<string, unknown>[]) {
  return parseActivitySnapshot({
    bridgeTime: BRIDGE_TIME,
    activities: rows.map((row) => ({
      observedAt: OBSERVED_AT,
      freshness: "fresh",
      ...row,
    })),
  });
}

function publish(rows: Record<string, unknown>[]) {
  const parsed = parse(rows);
  publishActivityFreshness(parsed);
  applyBridgeActivitySnapshot(parsed);
  return parsed;
}

/** Freshness cache only: moves the observed revision without touching session state. */
function publishFreshnessOnly(rows: Record<string, unknown>[]) {
  publishActivityFreshness(parse(rows));
}

/** Session store only: moves a session revision without a new observation. */
function applyOnly(rows: Record<string, unknown>[]) {
  applyBridgeActivitySnapshot(parse(rows));
}

let root: Root | null = null;

async function mount(
  sessions: Map<string, readonly { id: string; folder: string; status?: string }[]> = SESSIONS,
) {
  const container = installDom();
  const onFocus = vi.fn();
  root = createRoot(container as any);
  await act(async () => {
    root?.render(
      <AttentionSummary projects={PROJECTS} sessionsByWorkspace={sessions} onFocus={onFocus} />,
    );
  });
  return { container, onFocus };
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  _resetWorkerActivityForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("mounted AttentionSummary", () => {
  it("renders the two sections, separating submission from confirmed Ready", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(READ_AT));
    publish([
      { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" },
      { sessionId: "s-sub", taskId: "task-b", executionId: "exec-b", revision: 1, kind: "ready", evidence: "candidate 1; tests green", at: BRIDGE_TIME, freshness: "stale" },
      {
        sessionId: "s-ready", taskId: "task-c", executionId: "exec-c", revision: 1, kind: "ready",
        evidence: "candidate 2; tests green", confidence: "pm-confirmed", at: BRIDGE_TIME,
        handoff: { evidence: "PM confirmed stop", at: BRIDGE_TIME },
      },
      { sessionId: "s-unknown", taskId: "task-d", executionId: "exec-d", revision: 1, kind: "unknown", reason: "Reconnecting; activity unverified" },
    ]);
    const { container } = await mount();
    // The extensionless import resolved the component, not the model.
    expect(byTestId(container, "attention-summary")).toBeTruthy();
    expect(byTestId(container, "attention-section-needs-input")).toBeTruthy();
    expect(byTestId(container, "attention-section-submitted")).toBeTruthy();
    // An Unknown row with no submission is the PM's; its tile pill shows it.
    expect(byTestId(container, "attention-section-unverified")).toBeFalsy();
    const rows = attentionRows(container);
    expect(rows).toHaveLength(3);
    expect(rows.some((row) => row.getAttribute("data-session") === "s-unknown")).toBe(false);
    // A waiting report never changes, so the observation's "stale" word
    // carried nothing the age does not already say.
    for (const row of rows) {
      expect(row.textContent).not.toContain("stale");
      expect(row.getAttribute("aria-label")).not.toContain("stale");
      expect(row.getAttribute("title")).not.toContain("stale");
    }

    const need = rows.find((row) => row.getAttribute("data-session") === "s-need")!;
    expect(need.tagName).toBe("BUTTON");
    expect(need.getAttribute("aria-label")).toContain("Needs input: Meridian w6");
    expect(need.getAttribute("aria-label")).toContain("Credential required");

    const sub = rows.find((row) => row.getAttribute("data-session") === "s-sub")!;
    expect(sub.textContent).toContain("Submitted");
    // Age is the REPORT's age (reported 12:00:30, read 12:00:35), not the
    // 30s-old observation.
    expect(sub.textContent).toContain("5s ago");

    const ready = rows.find((row) => row.getAttribute("data-session") === "s-ready")!;
    expect(ready.textContent).toContain("Ready");
    expect(currentReadyChips(container)).toHaveLength(1);
    expect(currentReadyChips(container)[0].textContent).toBe("Ready");
  });

  it("acknowledged and unconfirmed-dispatch rows leave the panel at its empty state", async () => {
    publish([
      {
        sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 6, kind: null,
        evidence: "candidate 1; tests green", confidence: "unverified",
        submission: { evidence: "candidate 1; tests green", at: BRIDGE_TIME, executionId: "exec-a" },
      },
      { sessionId: "s-unknown", taskId: "task-d", executionId: "exec-d", revision: 2, kind: "unknown", reason: "Instruction not confirmed submitted" },
    ]);
    const { container } = await mount();
    expect(attentionRows(container)).toHaveLength(0);
    expect(byTestId(container, "attention-empty")).toBeTruthy();
    expect(container.textContent).toContain("Nothing needs you right now.");
  });

  it("shows a compact empty state when nobody reports", async () => {
    const { container } = await mount();
    expect(byTestId(container, "attention-empty")).toBeTruthy();
    expect(container.textContent).toContain("Nothing needs you right now.");
    expect(attentionRows(container)).toHaveLength(0);
  });

  it("activates onFocus from a row click, and rows are real buttons (keyboard reachable)", async () => {
    publish([
      { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" },
    ]);
    const { container, onFocus } = await mount();
    const row = attentionRows(container).find((element) => element.getAttribute("data-session") === "s-need")!;
    expect(row.tagName).toBe("BUTTON");
    expect(row.getAttribute("type")).toBe("button");
    await fire(row, "click");
    expect(onFocus).toHaveBeenCalledWith("s-need");
  });

  it("repaints from the shared stores without remounting: a Bridge ack clears the row", async () => {
    publish([
      { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" },
    ]);
    const { container } = await mount();
    expect(attentionRows(container)).toHaveLength(1);
    await act(async () => {
      publish([
        { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 2, kind: null, evidence: null },
      ]);
    });
    expect(attentionRows(container)).toHaveLength(0);
    expect(byTestId(container, "attention-empty")).toBeTruthy();
  });

  it("never issues a request of its own", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no fetch expected"));
    publish([
      { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" },
    ]);
    await mount();
    await act(async () => {
      publish([
        { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 2, kind: null, evidence: null },
      ]);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("dedups a live session id that appears under two projects", async () => {
    const dupSessions = new Map([
      ["c:\\projects\\meridian", [{ id: "s-dup", folder: "C:\\Projects\\Meridian\\w6", status: "live" }]],
      ["c:\\projects\\atlas", [{ id: "s-dup", folder: "C:\\Projects\\Atlas", status: "live" }]],
    ]);
    publish([
      { sessionId: "s-dup", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Once only" },
    ]);
    const { container } = await mount(dupSessions);
    const rows = attentionRows(container);
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("aria-label")).toContain("Meridian");
  });

  it("omits dead sessions, and a dead duplicate cannot shadow the live row", async () => {
    const dupSessions = new Map([
      ["c:\\projects\\meridian", [{ id: "s-dup", folder: "C:\\Projects\\Meridian\\w6", status: "dead" }]],
      ["c:\\projects\\atlas", [{ id: "s-dup", folder: "C:\\Projects\\Atlas", status: "live" }]],
    ]);
    publish([
      { sessionId: "s-dup", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Live row wins" },
    ]);
    const { container } = await mount(dupSessions);
    const rows = attentionRows(container);
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("aria-label")).toContain("Atlas");

    // Dead-only: nothing renders even for a PM-confirmed report.
    publish([
      {
        sessionId: "s-gone", taskId: "task-b", executionId: "exec-b", revision: 1, kind: "ready",
        evidence: "candidate; tests green", confidence: "pm-confirmed", at: BRIDGE_TIME,
        handoff: { evidence: "PM confirmed stop", at: BRIDGE_TIME },
      },
    ]);
    const deadOnly = new Map([
      ["c:\\projects\\meridian", [{ id: "s-gone", folder: "C:\\Projects\\Meridian\\w6", status: "dead" }]],
    ]);
    const deadContainer = installDom();
    root = createRoot(deadContainer as any);
    await act(async () => {
      root?.render(<AttentionSummary projects={PROJECTS} sessionsByWorkspace={deadOnly} onFocus={() => {}} />);
    });
    expect(attentionRows(deadContainer)).toHaveLength(0);
    expect(byTestId(deadContainer, "attention-empty")).toBeTruthy();
  });

  it("a newer observed revision cannot keep an older confirmed report green", async () => {
    publish([
      {
        sessionId: "s-ready", taskId: "task-c", executionId: "exec-ahead", revision: 1, kind: "ready",
        evidence: "candidate; tests green", confidence: "pm-confirmed", at: BRIDGE_TIME,
        handoff: { evidence: "PM confirmed stop", at: BRIDGE_TIME },
      },
    ]);
    const { container } = await mount();
    expect(currentReadyChips(container)).toHaveLength(1);
    // The Bridge observes revision 9 of the same execution from another seat:
    // the session still holds revision 1, so it is no longer current-ready.
    await act(async () => {
      publishFreshnessOnly([
        { sessionId: "s-other", taskId: "task-x", executionId: "exec-ahead", revision: 9, kind: "working" },
      ]);
    });
    expect(currentReadyChips(container)).toHaveLength(0);
    const ready = attentionRows(container).find((row) => row.getAttribute("data-session") === "s-ready")!;
    expect(ready.textContent).toContain("Ready");
  });

  it("an older observed revision cannot green a newer confirmed report", async () => {
    publish([
      {
        sessionId: "s-ready", taskId: "task-c", executionId: "exec-behind", revision: 1, kind: "ready",
        evidence: "candidate; tests green", confidence: "pm-confirmed", at: BRIDGE_TIME,
        handoff: { evidence: "PM confirmed stop", at: BRIDGE_TIME },
      },
    ]);
    const { container } = await mount();
    expect(currentReadyChips(container)).toHaveLength(1);
    // The session advances to revision 3 without a new observation landing.
    await act(async () => {
      applyOnly([
        {
          sessionId: "s-ready", taskId: "task-c", executionId: "exec-behind", revision: 3, kind: "ready",
          evidence: "newer candidate", confidence: "pm-confirmed", at: BRIDGE_TIME,
          handoff: { evidence: "PM confirmed stop", at: BRIDGE_TIME },
        },
      ]);
    });
    expect(currentReadyChips(container)).toHaveLength(0);
  });

  it("stops listening after unmount", async () => {
    publish([
      { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" },
    ]);
    const { container } = await mount();
    expect(attentionRows(container)).toHaveLength(1);
    await act(async () => {
      root?.unmount();
    });
    root = null;
    expect(container.childNodes).toHaveLength(0);
    // A store emit after unmount must not touch the gone tree.
    await act(async () => {
      dispatchWorkerActivity("s-need", { type: "output" });
    });
    expect(container.childNodes).toHaveLength(0);
  });
});

describe("mounted AttentionSummary list coverage honesty (I-WIRE-U)", () => {
  async function mountWithCoverage(
    coverage: { status: "unknown" | "available" | "unavailable"; staleRows: boolean } | undefined,
    sessions: Map<string, readonly { id: string; folder: string; status?: string }[]> = new Map(),
  ) {
    const container = installDom();
    root = createRoot(container as any);
    await act(async () => {
      root?.render(
        <AttentionSummary
          projects={PROJECTS}
          sessionsByWorkspace={sessions}
          onFocus={() => {}}
          {...(coverage ? { listCoverage: coverage } : {})}
        />,
      );
    });
    return container;
  }

  it("defaults to an available all-clear when no coverage is supplied (established behavior)", async () => {
    const container = await mountWithCoverage(undefined);
    expect(container.textContent).toContain("Nothing needs you right now.");
    expect(byTestId(container, "attention-summary")?.getAttribute("data-coverage")).toBe("available");
  });

  it("an unknown first read stays a loading state, never an all-clear", async () => {
    const container = await mountWithCoverage({ status: "unknown", staleRows: false });
    expect(byTestId(container, "attention-empty")).toBeTruthy();
    expect(container.textContent).toContain("waiting for the terminal list");
    expect(container.textContent).not.toContain("Nothing needs you right now");
    expect(byTestId(container, "attention-summary")?.getAttribute("data-coverage")).toBe("unknown");
  });

  it("a failed read with no retained rows is honest about being unable to summarize", async () => {
    const container = await mountWithCoverage({ status: "unavailable", staleRows: false });
    expect(byTestId(container, "attention-empty")).toBeTruthy();
    expect(container.textContent).toContain("Attention is unavailable right now");
    expect(container.textContent).not.toContain("Nothing needs you right now");
  });

  it("an authoritative empty successful read IS the all-clear", async () => {
    const container = await mountWithCoverage({ status: "available", staleRows: false });
    expect(container.textContent).toContain("Nothing needs you right now.");
  });

  it("rows retained after a failed read carry a stale banner instead of an all-clear claim", async () => {
    publish([
      { sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" },
    ]);
    const container = await mountWithCoverage({ status: "unavailable", staleRows: true }, SESSIONS);
    expect(attentionRows(container)).toHaveLength(1);
    expect(byTestId(container, "attention-coverage-stale")).toBeTruthy();
    expect(container.textContent).toContain("rows may be outdated");
  });

  it("retained rows remain visibly uncertain during a pending refresh", async () => {
    publish([{ sessionId: "s-need", taskId: "task-a", executionId: "exec-a", revision: 1, kind: "needs-input", reason: "Credential required" }]);
    const container = await mountWithCoverage({ status: "unknown", staleRows: true }, SESSIONS);
    expect(attentionRows(container)).toHaveLength(1);
    expect(byTestId(container, "attention-coverage-stale")).toBeTruthy();
    expect(container.textContent).toContain("Refreshing attention data");
  });

  it("a failed read with NO retained rows never claims the stale banner", async () => {
    const container = await mountWithCoverage({ status: "unavailable", staleRows: false }, SESSIONS);
    expect(byTestId(container, "attention-coverage-stale")).toBeFalsy();
  });
});
