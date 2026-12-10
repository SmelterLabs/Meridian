/**
 * A small DOM stand-in for mounting the review rail in Vitest's Node environment, shared by the
 * rail's test files. Only what React and these tests touch is implemented.
 */
import { vi } from "vitest";

/* ------------------------------------------------------------------ */
/*  Lightweight DOM stub for Node Vitest environment                   */
/* ------------------------------------------------------------------ */

export class TestNode extends EventTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName: string;
  readonly ownerDocument: TestDocument;
  parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  nodeValue = "";
  private _value = "";
  checked = false;
  disabled = false;
  private _selected = false;
  defaultSelected = false;
  tabIndex = 0;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  selectionStart = 0;
  selectionEnd = 0;
  focused = false;
  scrolledIntoView = false;
  rectHeight = 240;

  get selected(): boolean {
    return this._selected;
  }

  set selected(val: boolean) {
    const next = Boolean(val);
    this._selected = next;
    if (next && this.tagName === "OPTION" && this.parentNode?.tagName === "SELECT") {
      for (const opt of this.parentNode.options) {
        if (opt !== this) opt._selected = false;
      }
    }
  }

  get value(): string {
    if (this.tagName === "SELECT") {
      const selectedOpt = this.options.find((opt) => opt.selected);
      if (selectedOpt) return selectedOpt.value;
      return this._value || this.options[0]?.value || "";
    }
    return this._value;
  }

  set value(val: string) {
    this._value = String(val ?? "");
    if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt.selected = opt.value === this._value;
      }
    }
  }

  constructor(ownerDocument: TestDocument, name: string, nodeType = 1) {
    super();
    this.ownerDocument = ownerDocument;
    this.nodeName = name;
    this.tagName = name;
    this.nodeType = nodeType;
  }

  get options(): TestNode[] {
    return this.children.filter((n) => n.tagName === "OPTION");
  }
  get firstChild(): TestNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): TestNode | null {
    if (!this.parentNode) return null;
    return this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
  }
  get children(): TestNode[] { return this.childNodes.filter((n) => n.nodeType === 1); }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(Object.assign(new TestNode(this.ownerDocument, "#text", 3), { nodeValue: value }));
  }

  appendChild(child: TestNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: TestNode, ref: TestNode | null) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  removeChild(child: TestNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "value") this.value = value;
    if (name === "disabled") this.disabled = true;
    if (name === "checked") this.checked = true;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "checked") this.checked = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  focus() {
    this.focused = true;
    this.ownerDocument.activeElement = this;
  }

  scrollIntoView() {
    this.scrolledIntoView = true;
  }

  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      right: 300,
      bottom: this.rectHeight,
      width: 300,
      height: this.rectHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  setPointerCapture() {}
  releasePointerCapture() {}

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  contains(other: TestNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  dispatchEvent(event: Event): boolean {
    let current: TestNode | null = this;
    const origTarget = Object.getOwnPropertyDescriptor(event, "target");
    if (!origTarget) {
      Object.defineProperty(event, "target", { configurable: true, value: this });
    }
    while (current) {
      Object.defineProperty(event, "currentTarget", { configurable: true, value: current });
      super.dispatchEvent.call(current, event);
      if (!event.bubbles) break;
      current = current.parentNode;
    }
    if (event.bubbles) {
      Object.defineProperty(event, "currentTarget", { configurable: true, value: this.ownerDocument });
      this.ownerDocument.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }

  querySelectorAll(selector: string): TestNode[] {
    const out: TestNode[] = [];
    const visit = (node: TestNode) => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function matchesSimpleSelector(node: TestNode, selector: string): boolean {
  const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.some((part) => {
    if (part.startsWith("[data-testid=")) {
      const m = part.match(/^\[data-testid="([^"]+)"\]$/);
      return m ? node.getAttribute("data-testid") === m[1] : false;
    }
    if (part.includes("button") && node.tagName === "BUTTON" && !node.disabled) return true;
    return false;
  });
}

export class TestDocument extends EventTarget {
  readonly nodeType = 9;
  readonly documentElement: TestNode;
  readonly body: TestNode;
  activeElement: TestNode | null = null;
  defaultView: unknown = null;

  constructor() {
    super();
    this.documentElement = new TestNode(this, "HTML");
    this.body = new TestNode(this, "BODY");
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new TestNode(this, tag.toUpperCase());
  }

  createElementNS(_ns: string, tag: string) {
    return new TestNode(this, tag.toUpperCase());
  }

  createTextNode(text: string) {
    const node = new TestNode(this, "#text", 3);
    node.nodeValue = text;
    return node;
  }
}

export function findAll(root: TestNode, predicate: (node: TestNode) => boolean): TestNode[] {
  const out: TestNode[] = [];
  const visit = (node: TestNode) => {
    if (predicate(node)) out.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}

export function findOne(root: TestNode, predicate: (node: TestNode) => boolean): TestNode {
  const match = findAll(root, predicate)[0];
  if (!match) throw new Error("Expected matching node");
  return match;
}

export function findOptional(root: TestNode, predicate: (node: TestNode) => boolean): TestNode | undefined {
  return findAll(root, predicate)[0];
}

export function byTestId(root: TestNode, id: string): TestNode {
  return findOne(root, (n) => n.getAttribute("data-testid") === id);
}

export function byTestIdOptional(root: TestNode, id: string): TestNode | undefined {
  return findOptional(root, (n) => n.getAttribute("data-testid") === id);
}

/** Installs the stand-in document, window and localStorage as globals; returns a mount point. */
export function installTestDom(): { doc: TestDocument; container: TestNode } {
  const doc = new TestDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const storage = new Map<string, string>();
  const win = Object.assign(new EventTarget(), {
    innerWidth: 1400,
    innerHeight: 900,
    Element: TestNode,
    HTMLElement: TestNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: TestNode,
    matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  });
  doc.defaultView = win;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("Element", TestNode);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("HTMLIFrameElement", win.HTMLIFrameElement);
  vi.stubGlobal("Node", TestNode);
  vi.stubGlobal("requestAnimationFrame", win.requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", win.cancelAnimationFrame);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  return { doc, container };
}
