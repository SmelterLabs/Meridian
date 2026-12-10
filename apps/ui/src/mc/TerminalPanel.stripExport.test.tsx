import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tileHarness = vi.hoisted(() => ({ props: null as any }));

vi.mock("./TerminalTile", () => ({
  TerminalTile: (props: any) => {
    tileHarness.props = props;
    return <div data-testid="tile" />;
  },
}));

import { TerminalPanel, type TermParams } from "./TerminalPanel";
import {
  applyBridgeActivitySnapshot,
  _resetWorkerActivityForTests,
} from "./workerActivity";
import { parseActivitySnapshot, publishActivityFreshness } from "../transport/workerActivity";

class FakeNode {
  nodeType = 0;
  parentNode: FakeNode | null = null;
  ownerDocument: any = null;
  childNodes: FakeNode[] = [];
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
  addEventListener() {}
  removeEventListener() {}
  getBoundingClientRect() {
    return { width: 800, height: 600 };
  }
  focus() {}
  blur() {}
}

class FakeHTMLIFrameElement extends FakeElement {}

function installDom(): FakeElement {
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
  (globalThis as any).HTMLElement = FakeElement;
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

function hasClass(element: FakeElement, name: string): boolean {
  return element.className.split(/\s+/).includes(name);
}

describe("TerminalPanel strip and export preservation", () => {
  let root: Root | null = null;
  let container: FakeElement;

  const renderPanel = async (sessionId: string) => {
    await act(async () => {
      root?.render(
        <TerminalPanel
          {...({
            params: { harness: "codex", folder: "C:\\fixture", sessionId } as TermParams,
            api: { updateParameters() {} },
            containerApi: {},
          } as unknown as Parameters<typeof TerminalPanel>[0])}
        />,
      );
    });
  };

  beforeEach(() => {
    container = installDom();
    tileHarness.props = null;
    root = createRoot(container as any);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    _resetWorkerActivityForTests();
  });

  it("keeps the full-width strip row above the terminal with export wired through", async () => {
    const at = new Date().toISOString();
    await act(async () => {
      const parsed = parseActivitySnapshot({
        epoch: "strip", revision: 1, bridgeTime: at,
        activities: [{
          sessionId: "pty-strip", taskId: "task", executionId: "exec", revision: 1,
          kind: "working", at, slice: { id: "F-C", title: "Worker details" },
        }],
      });
      publishActivityFreshness(parsed);
      applyBridgeActivitySnapshot(parsed);
    });
    await renderPanel("pty-strip");
    const body = findAll(container, (el) => hasClass(el, "mc-panel-body"))[0];
    expect(body).toBeTruthy();
    const strip = findAll(body, (el) => hasClass(el, "mc-slice-strip"))[0];
    expect(strip).toBeTruthy();
    expect(strip.textContent).toContain("F-C");
    const terminal = findAll(body, (el) => hasClass(el, "mc-panel-terminal"))[0];
    expect(terminal).toBeTruthy();
    // The strip row stays above the terminal wrapper in the same panel body.
    expect(body.childNodes.indexOf(strip)).toBeLessThan(body.childNodes.indexOf(terminal));
    // The local transcript export callback still reaches the tile.
    expect(typeof tileHarness.props?.onExport).toBe("function");
    await act(async () => {
      tileHarness.props.onExport({ text: "hello", lines: { from: 0, to: 0 }, truncated: false, capped: false, label: "lines 0–0 of 1", note: null });
    });
    // Fake DOM has no blob URLs, so the panel reports the failure visibly
    // instead of dropping it — the wiring itself is what this pins.
    expect(container.textContent).toContain("Export failed");
    expect(findAll(container, (el) => hasClass(el, "mc-slice-strip"))).toHaveLength(1);
  });
});
