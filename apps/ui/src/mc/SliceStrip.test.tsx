import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { SliceStrip } from "./SliceStrip";
import { applyBridgeActivitySnapshot, getWorkerActivity, subscribeWorkerActivity, _resetWorkerActivityForTests } from "./workerActivity";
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
  style: Record<string, unknown> = { setProperty(key: string, value: string) { this[key] = value; } };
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
afterEach(async () => { if (root) await act(async () => root?.unmount()); root = null; _resetWorkerActivityForTests(); });
const all = (node: any): any[] => [node, ...node.childNodes.flatMap(all)];
function Host({ measure, reducedMotion = false }: { measure: () => { viewportWidth: number; contentWidth: number }; reducedMotion?: boolean }) {
  const activity = useSyncExternalStore(subscribeWorkerActivity, () => getWorkerActivity("strip"), () => getWorkerActivity("strip"));
  return <SliceStrip activity={activity} measure={measure} reducedMotion={reducedMotion} />;
}
let revision = 0;
async function publish(slice: unknown, kind = "working", executionId = "strip-exec", freshness = "fresh") {
  const at = new Date().toISOString();
  const rows = parseActivitySnapshot({ epoch: "slice-test", revision: ++revision, bridgeTime: at, activities: [{
    sessionId: "strip", taskId: "task", executionId, revision, kind, slice, at, observedAt: at, freshness,
  }] });
  await act(async () => { publishActivityFreshness(rows); applyBridgeActivitySnapshot(rows); });
}
describe("mounted slice strip", () => {
  it("hides absent metadata, renders accessible slice text, and updates with the execution row", async () => {
    const container = installDom(); root = createRoot(container as any);
    await act(async () => root?.render(<Host measure={() => ({ viewportWidth: 500, contentWidth: 200 })} />));
    expect(container.textContent).toBe("");
    await publish({ id: "R-G2", title: "Runtime identity" });
    expect(container.textContent).toBe("R-G2 · Runtime identity");
    const strip = all(container).find((node) => node.className.includes("mc-slice-strip"));
    expect(strip.getAttribute("aria-label")).toBe("Slice R-G2: Runtime identity");
    expect(strip.getAttribute("title")).toBe("R-G2 · Runtime identity");
    expect(strip.className).not.toContain("--marquee");
    await publish({ id: "F-S", title: "Slice strip" }, "fixing", "new-exec");
    expect(container.textContent).toBe("F-S · Slice strip");
    await publish({ id: "F-S", title: "Slice strip" }, "unknown", "new-exec", "stale");
    expect(all(container).some((node) => node.className.includes("--dim"))).toBe(true);
    expect(container.textContent).toBe("F-S · Slice strip");
    await publish(null, "working", "respawn");
    expect(container.textContent).toBe("");
  });
  it("animates only measured overflow, and truncates instead with reduced motion", async () => {
    const container = installDom(); root = createRoot(container as any);
    await publish({ id: "R-G2", title: "Runtime identity" });
    await act(async () => root?.render(<Host measure={() => ({ viewportWidth: 100, contentWidth: 300 })} />));
    expect(all(container).some((node) => node.className.includes("--marquee"))).toBe(true);
    await act(async () => root?.render(<Host reducedMotion measure={() => ({ viewportWidth: 100, contentWidth: 300 })} />));
    expect(all(container).some((node) => node.className.includes("--marquee"))).toBe(false);
    expect(all(container).some((node) => node.className.includes("--reduced-motion"))).toBe(true);
    await act(async () => root?.render(<Host measure={() => ({ viewportWidth: 500, contentWidth: 300 })} />));
    expect(all(container).some((node) => node.className.includes("--marquee"))).toBe(false);
  });
});
