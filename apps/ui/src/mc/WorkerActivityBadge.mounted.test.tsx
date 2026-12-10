import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkerActivityDisplay } from "./WorkerActivityBadge";
import { applyBridgeActivitySnapshot, _resetWorkerActivityForTests } from "./workerActivity";
import { parseActivitySnapshot, publishActivityFreshness } from "../transport/workerActivity";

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
afterEach(async () => { if (root) await act(async () => root?.unmount()); root = null; _resetWorkerActivityForTests(); vi.useRealTimers(); });

describe("mounted truthful badge and frame", () => {
  it("paints confirmed Ready, Fixing, Reviewing, blocked and Unknown with matching evidence", async () => {
    const container = installDom();
    root = createRoot(container as any);
    await act(async () => root?.render(<WorkerActivityDisplay sessionId="mounted" />));
    const at = new Date().toISOString();
    const base = { sessionId: "mounted", taskId: "task", executionId: "exec", revision: 1, at,
      observedAt: at, freshness: "stale",
      evidence: "candidate; tests passed", submission: { evidence: "candidate; tests passed", at, executionId: "exec" },
      confidence: "pm-confirmed", handoff: { evidence: "PM confirmed stop", at } };
    const repaint = async (kind: string, revision: number) => {
      await act(async () => {
        const parsed = parseActivitySnapshot({ epoch: "mount", revision, bridgeTime: new Date(Date.parse(at) + 60000).toISOString(), activities: [{ ...base, kind, revision, reason: "Credential required" }] });
        publishActivityFreshness(parsed);
        applyBridgeActivitySnapshot(parsed);
      });
    };
    await repaint("ready", 1);
    expect(container.textContent).toContain("Ready for review");
    const all = (node: any): any[] => [node, ...node.childNodes.flatMap(all)];
    expect(all(container).some((node) => node.className === "mc-worker-frame mc-worker-frame--ready")).toBe(true);
    const badge = all(container).find((node) => node.className === "mc-worker-badge mc-worker-badge--ready");
    expect(badge.getAttribute("title")).toContain("candidate; tests passed");
    expect(badge.getAttribute("title")).toContain("Execution exec");
    expect(badge.getAttribute("title")).toContain("Observation stale");
    expect(badge.getAttribute("title")).toContain("Age 60s (Bridge clock)");
    for (const [kind, label, revision] of [["fixing", "Fixing", 2], ["reviewing", "Reviewing", 3], ["needs-input", "Needs input", 4], ["unknown", "Unknown", 5]] as const) {
      await repaint(kind, revision);
      expect(container.textContent).toContain(label);
      expect(all(container).some((node) => node.className === `mc-worker-frame mc-worker-frame--${kind}`)).toBe(true);
      expect(container.textContent).not.toContain("Ready for review");
      if (kind === "needs-input" || kind === "unknown") {
        expect(all(container).find((node) => node.className === `mc-worker-badge mc-worker-badge--${kind}`).getAttribute("title")).toContain("Credential required");
      }
    }
    await repaint("ready", 1); // reordered old response
    expect(container.textContent).toContain("Unknown");
  });

  it.skipIf(!process.env.MERIDIAN_ACTIVITY_RECEIPT)("replays the real isolated Muse handoff receipt in mounted UI", async () => {
    const receipt = JSON.parse(readFileSync(process.env.MERIDIAN_ACTIVITY_RECEIPT!, "utf8"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(receipt.confirmed.activities[0].at));
    const container = installDom();
    root = createRoot(container as any);
    await act(async () => {
      root?.render(<WorkerActivityDisplay sessionId={receipt.confirmed.activities[0].sessionId} />);
      applyBridgeActivitySnapshot(parseActivitySnapshot(receipt.confirmed));
    });
    expect(container.textContent).toContain("Ready for review");
    const classes: string[] = [];
    const walk = (node: any) => { classes.push(node.className ?? ""); node.childNodes.forEach(walk); };
    walk(container);
    expect(classes).toContain("mc-worker-frame mc-worker-frame--ready");
    expect(receipt.submitted.activities[0].kind).toBe("unknown");
    expect(receipt.permissionMode).toBe("yolo");
  });
});
