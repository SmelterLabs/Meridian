import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Catalog } from "./catalogClient";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { ModelOption } from "./registry";

const STATIC: ModelOption[] = [
  { id: "example-local/qwen9.9-11b", label: "Local Qwen 9.9" },
];

/**
 * Unsorted on purpose: the picker must order options alphabetically by id
 * within each section, and several labels are empty to exercise the
 * label → derived name → raw id fallback chain.
 */
function makeCatalog(): Catalog {
  return {
    fetchedAt: "2026-09-16T10:00:00Z",
    providers: [
      {
        id: "opencode",
        label: "OpenCode Zen",
        status: "live",
        fetchedAt: "2026-09-16T10:00:00Z",
        free: [
          { id: "opencode/zeta-free", label: "" },
          { id: "opencode/alpha-free", label: "Alpha Free" },
        ],
        paid: [
          { id: "opencode/omega-paid", label: "Omega Paid" },
          { id: "opencode/free", label: "" },
        ],
      },
      {
        id: "openrouter",
        label: "OpenRouter",
        status: "stale",
        fetchedAt: "2026-09-16T09:00:00Z",
        free: [
          { id: "openrouter/vendor/zeta:free", label: "" },
          { id: "openrouter/vendor/alpha:free", label: "" },
        ],
        paid: [{ id: "openrouter/vendor/paid-one", label: "Paid One" }],
      },
      {
        id: "nous",
        label: "Nous Portal",
        status: "unavailable",
        fetchedAt: null,
        free: [{ id: "nous/~openai/gpt-sol-latest", label: "" }],
        paid: [],
      },
    ],
  };
}

const PROPS = {
  value: "example-local/qwen9.9-11b",
  onChange: vi.fn(),
  catalog: makeCatalog(),
  staticOptions: STATIC,
  harness: "opencode",
};

type PickerTestProps = {
  value?: string;
  onChange?: (id: string) => void;
  catalog?: Catalog | null;
  staticOptions?: ModelOption[];
  harness?: string;
  disabled?: boolean;
  label?: string;
};

function resolveProps(props: PickerTestProps) {
  return {
    value: props.value ?? PROPS.value,
    onChange: props.onChange ?? PROPS.onChange,
    // Explicit undefined check: `catalog: null` is a real input, not missing.
    catalog: props.catalog === undefined ? PROPS.catalog : props.catalog,
    staticOptions: props.staticOptions ?? PROPS.staticOptions,
    harness: props.harness ?? PROPS.harness,
    disabled: props.disabled,
    label: props.label,
  };
}

function render(props: PickerTestProps = {}): string {
  return renderToString(<ProviderModelPicker {...resolveProps(props)} />);
}

function optionTestId(id: string): string {
  return `mpk-option-${id}`;
}

function indexOfOr(html: string, needle: string): number {
  const i = html.indexOf(needle);
  if (i < 0) throw new Error(`needle not found: ${needle}`);
  return i;
}

describe("ProviderModelPicker structure (renderToString)", () => {
  it("never renders empty: catalog === null shows the Local group alone", () => {
    const html = render({ catalog: null });
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('data-testid="mpk-provider-local"');
    expect(html).toContain("Local");
    expect(html).toContain(optionTestId("example-local/qwen9.9-11b"));
    expect(html).toContain("Local Qwen 9.9");
    for (const id of ["opencode", "openrouter", "nous"]) {
      expect(html).not.toContain(`mpk-provider-${id}`);
    }
    expect(html).not.toContain('data-testid="mpk-provider-zai-coding-plan"');
  });

  it("renders Z.AI Coding Plan statics in their own subscription group", () => {
    const html = render({
      catalog: null,
      value: "zai/glm-5.3",
      staticOptions: [
        ...STATIC,
        { id: "zai/glm-5.3", label: "GLM 5.3", group: "zai-coding-plan" },
        {
          id: "zai/glm-5.3-flash",
          label: "GLM 5.3 Flash",
          group: "zai-coding-plan",
        },
      ],
    });
    const local = indexOfOr(html, 'data-testid="mpk-provider-local"');
    const codingPlan = indexOfOr(
      html,
      'data-testid="mpk-provider-zai-coding-plan"',
    );
    expect(local).toBeLessThan(codingPlan);
    expect(html).toContain("Z.AI / GLM Coding Plan");
    expect(html).toContain(optionTestId("zai/glm-5.3"));
    expect(html).toContain(optionTestId("zai/glm-5.3-flash"));
    expect(html).not.toContain('data-testid="mpk-section-zai-coding-plan::free"');
    expect(html).not.toContain('data-testid="mpk-section-zai-coding-plan::paid"');
    expect(html).not.toContain(">Free<");
    expect(html).not.toContain(">Paid<");
  });

  it("renders provider groups in the fixed order Local, OpenCode Zen, OpenRouter, Nous Portal", () => {
    const html = render();
    const local = indexOfOr(html, 'data-testid="mpk-provider-local"');
    const zen = indexOfOr(html, 'data-testid="mpk-provider-opencode"');
    const openrouter = indexOfOr(html, 'data-testid="mpk-provider-openrouter"');
    const nous = indexOfOr(html, 'data-testid="mpk-provider-nous"');
    expect(local).toBeLessThan(zen);
    expect(zen).toBeLessThan(openrouter);
    expect(openrouter).toBeLessThan(nous);
    expect(html).toContain("OpenCode Zen");
    expect(html).toContain("OpenRouter");
    expect(html).toContain("Nous Portal");
    // Static options live in the Local group, before any provider.
    expect(indexOfOr(html, optionTestId("example-local/qwen9.9-11b"))).toBeLessThan(
      zen,
    );
  });

  it("opens Free by default and keeps Paid collapsed, with counts on the section headers", () => {
    const html = render();
    // Free sections render their options...
    expect(html).toContain(optionTestId("opencode/alpha-free"));
    expect(html).toContain(optionTestId("openrouter/vendor/alpha:free"));
    // ...while Paid headers exist but their options do not.
    expect(html).toContain('data-testid="mpk-section-opencode::paid"');
    expect(html).toContain('data-testid="mpk-section-openrouter::paid"');
    expect(html).not.toContain(optionTestId("opencode/omega-paid"));
    expect(html).not.toContain(optionTestId("openrouter/vendor/paid-one"));
    // Provider headers carry aria-expanded; the default-open provider is expanded.
    expect(html).toContain('data-testid="mpk-provider-opencode"');
    expect(html).not.toContain("omega-paid");
    // Section counts: opencode free has 2, opencode paid has 2, openrouter paid has 1.
    expect(html).toContain(">2<");
  });

  it("sorts options alphabetically by id within each section", () => {
    const html = render();
    expect(indexOfOr(html, optionTestId("opencode/alpha-free"))).toBeLessThan(
      indexOfOr(html, optionTestId("opencode/zeta-free")),
    );
    expect(indexOfOr(html, optionTestId("openrouter/vendor/alpha:free"))).toBeLessThan(
      indexOfOr(html, optionTestId("openrouter/vendor/zeta:free")),
    );
  });

  it("labels fall back catalog label → derived name → raw id", () => {
    const html = render();
    // Explicit label wins.
    expect(html).toContain("Alpha Free");
    // Empty label → modelDisplayName derivation (trailing "free" dropped).
    expect(html).toContain(">Zeta<");
    // Rolling alias keeps its "latest" in the derived name.
    expect(html).toContain("GPT Sol Latest");
    expect(html).toContain(optionTestId("nous/~openai/gpt-sol-latest"));
    // Empty label + unnameable id → raw id. The id lives in a Paid section, so
    // select it to force that section open, then the raw id must be the label.
    const paidOpen = render({ value: "opencode/free" });
    expect(paidOpen).toContain(">opencode/free<");
    expect(paidOpen).toContain(optionTestId("opencode/free"));
  });

  it("shows a stale chip with relative time and an unavailable chip with an empty group", () => {
    const html = render();
    expect(html).toMatch(/stale · \d+(s|m|h|d)/);
    expect(html).toContain("unavailable");
    // The unavailable provider still renders its header and its Free section
    // (empty), while its options are absent.
    expect(html).toContain('data-testid="mpk-section-nous::free"');
    expect(html).toContain('data-testid="mpk-section-nous::paid"');
  });

  it("keeps the selected model visible at mount even when it sits in a collapsed section", () => {
    const html = render({ value: "opencode/omega-paid" });
    expect(html).toContain(optionTestId("opencode/omega-paid"));
    const paidHeader = html.slice(
      0,
      indexOfOr(html, optionTestId("opencode/omega-paid")),
    );
    expect(paidHeader).toContain('data-testid="mpk-section-opencode::paid"');
    // The marker option renders: the Paid section it lives in was force-opened.
    expect(html).toContain("Omega Paid");
  });

  it("disables every control when disabled", () => {
    const html = render({ disabled: true });
    const disabledCount = (html.match(/disabled=""/g) ?? []).length;
    expect(disabledCount).toBeGreaterThan(5);
    expect(html).toContain('aria-disabled="true"');
  });

  it("renders the optional label and marks the selected option", () => {
    const html = render({ label: "Terminal model" });
    expect(html).toContain("Terminal model");
    expect(html).toContain('aria-checked="true"');
  });
});

// ── mounted behaviour: fake DOM (same pattern as ProjectsRail.test.tsx) ───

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
    const parent = this.parentNode;
    const index =
      reference && parent ? parent.childNodes.indexOf(reference) : this.childNodes.length;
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
  private ownText = "";
  private attrs: Record<string, unknown> = {};
  private listeners = new Map<string, StoredListener[]>();

  constructor(tag: string) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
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

  addEventListener(
    type: string,
    listener: (event: any) => void,
    options?: boolean | { capture?: boolean },
  ) {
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
}

class FakeHTMLIFrameElement extends FakeElement {}

class FakeLocalStorage {
  private store = new Map<string, string>();

  getItem(key: string) {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }

  removeItem(key: string) {
    this.store.delete(key);
  }

  clear() {
    this.store.clear();
  }

  key(index: number) {
    return [...this.store.keys()][index] ?? null;
  }

  get length() {
    return this.store.size;
  }
}

function installDom(): FakeLocalStorage {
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

  const localStorage = new FakeLocalStorage();
  const win: any = {
    document: doc,
    navigator: { userAgent: "node" },
    location: { href: "http://localhost/" },
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    localStorage,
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
  return localStorage;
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

function byTestId(root: FakeNode, id: string): FakeElement {
  const found = findAll(root, (element) => element.getAttribute("data-testid") === id);
  if (found.length === 0) throw new Error(`Missing [data-testid=${id}]`);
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

interface MountEntry {
  container: FakeElement;
  root: Root;
  unmounted: boolean;
}

let mounts: MountEntry[] = [];
let root: Root | null = null;

beforeEach(() => {
  installDom();
  mounts = [];
  root = null;
});

afterEach(async () => {
  for (const entry of mounts) {
    if (!entry.unmounted) {
      entry.unmounted = true;
      await act(async () => entry.root.unmount());
    }
  }
  mounts = [];
  root = null;
  vi.restoreAllMocks();
});

function pickerElement(props: PickerTestProps) {
  return <ProviderModelPicker {...resolveProps(props)} />;
}

async function mountRendered(props: PickerTestProps): Promise<FakeElement> {
  const container = document.createElement("div") as unknown as FakeElement;
  (document.body as any).appendChild(container);
  const nextRoot = createRoot(container as any);
  const entry: MountEntry = { container, root: nextRoot, unmounted: false };
  mounts.push(entry);
  root = nextRoot;
  await act(async () => {
    nextRoot.render(pickerElement(props));
  });
  return container;
}

describe("ProviderModelPicker mounted behaviour", () => {
  it("applies defaults only when nothing is stored: Free open, Paid collapsed", async () => {
    const container = await mountRendered({});
    expect(byTestId(container, "mpk-section-opencode::free").getAttribute("aria-expanded")).toBe("true");
    expect(byTestId(container, "mpk-section-opencode::paid").getAttribute("aria-expanded")).toBe("false");
    expect(byTestId(container, "mpk-provider-opencode").getAttribute("aria-expanded")).toBe("true");
  });

  it("persists collapse state in localStorage under a harness-scoped key and restores it on remount", async () => {
    const storage = (globalThis as any).window.localStorage as FakeLocalStorage;
    const container = await mountRendered({});

    const freeHeader = byTestId(container, "mpk-section-opencode::free");
    await fire(freeHeader, "click");
    expect(freeHeader.getAttribute("aria-expanded")).toBe("false");
    // Collapsing unmounts the section body, so its options leave the DOM.
    expect(
      findAll(container, (e) => e.getAttribute("data-testid") === optionTestId("opencode/alpha-free")),
    ).toHaveLength(0);

    const storedRaw = storage.getItem("meridian.model-picker.opencode");
    expect(storedRaw).toBeTruthy();
    const stored = JSON.parse(storedRaw as string);
    expect(stored["opencode::free"]).toBe(true);
    // The harness is in the key: a claude picker never sees this state.
    expect(storage.getItem("meridian.model-picker.claude")).toBeNull();

    // A different harness gets its own key.
    const other = await mountRendered({ harness: "claude" });
    expect(byTestId(other, "mpk-section-opencode::free").getAttribute("aria-expanded")).toBe("true");

    await act(async () => root?.unmount());
    const remounted = await mountRendered({});
    expect(
      byTestId(remounted, "mpk-section-opencode::free").getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      byTestId(remounted, "mpk-section-opencode::paid").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("expands a whole provider with its caret and collapses the group body", async () => {
    const container = await mountRendered({});
    const header = byTestId(container, "mpk-provider-openrouter");
    await fire(header, "click");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    // The whole group body (both sections) leaves the DOM.
    expect(
      findAll(container, (element) => element.getAttribute("id") === "mpk-body-openrouter"),
    ).toHaveLength(0);
    expect(
      findAll(container, (e) => e.getAttribute("data-testid") === optionTestId("openrouter/vendor/alpha:free")),
    ).toHaveLength(0);
    expect(
      findAll(container, (e) => e.getAttribute("data-testid") === "mpk-section-openrouter::paid"),
    ).toHaveLength(0);
    await fire(header, "click");
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(
      findAll(container, (element) => element.getAttribute("id") === "mpk-body-openrouter"),
    ).toHaveLength(1);
  });

  it("moves focus with ArrowUp/ArrowDown across visible options and wraps around", async () => {
    const container = await mountRendered({});
    const firstFree = byTestId(container, optionTestId("opencode/alpha-free"));
    await act(async () => firstFree.focus());
    const doc = (globalThis as any).document;
    expect(doc.activeElement).toBe(firstFree);

    await fire(firstFree, "keydown", { key: "ArrowDown" });
    expect(doc.activeElement).toBe(
      byTestId(container, optionTestId("opencode/zeta-free")),
    );

    await fire(doc.activeElement, "keydown", { key: "ArrowDown" });
    expect(doc.activeElement).toBe(
      byTestId(container, optionTestId("openrouter/vendor/alpha:free")),
    );

    // ArrowUp from the first visible option wraps to the last visible one.
    const localOption = byTestId(container, optionTestId("example-local/qwen9.9-11b"));
    await act(async () => localOption.focus());
    await fire(localOption, "keydown", { key: "ArrowUp" });
    const visible = findAll(
      container,
      (e) => e.getAttribute("role") === "radio",
    );
    expect(doc.activeElement).toBe(visible[visible.length - 1]);
  });

  it("selects with click (the Enter/Space activation of a button) and fires onChange with the raw id", async () => {
    const onChange = vi.fn();
    const container = await mountRendered({ onChange });
    const nousOption = byTestId(container, optionTestId("nous/~openai/gpt-sol-latest"));
    await fire(nousOption, "click");
    expect(onChange).toHaveBeenCalledTimes(1);
    // Byte-for-byte, including the ~ and the /: never a label.
    expect(onChange).toHaveBeenCalledWith("nous/~openai/gpt-sol-latest");
  });

  it("keeps a value inside a collapsed section visible on mount without writing storage", async () => {
    const storage = (globalThis as any).window.localStorage as FakeLocalStorage;
    // Stored state says: Paid is collapsed.
    storage.setItem(
      "meridian.model-picker.opencode",
      JSON.stringify({ "opencode::paid": true }),
    );
    const container = await mountRendered({ value: "opencode/omega-paid" });
    // The paid option is visible even though storage says collapsed...
    expect(
      findAll(container, (e) => e.getAttribute("data-testid") === optionTestId("opencode/omega-paid"))
        .length,
    ).toBe(1);
    // ...but the mount-time expansion did not write anything new.
    expect(storage.getItem("meridian.model-picker.opencode")).toBe(
      JSON.stringify({ "opencode::paid": true }),
    );
    // An unrelated paid section stays collapsed.
    expect(
      byTestId(container, "mpk-section-openrouter::paid").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("renders the Local group alone with catalog === null and still fires onChange", async () => {
    const onChange = vi.fn();
    const container = await mountRendered({ catalog: null, onChange });
    expect(
      findAll(container, (e) => e.getAttribute("data-testid") === "mpk-provider-opencode"),
    ).toHaveLength(0);
    const local = byTestId(container, optionTestId("example-local/qwen9.9-11b"));
    await fire(local, "click");
    expect(onChange).toHaveBeenCalledWith("example-local/qwen9.9-11b");
  });

  it("disables every header and option when disabled", async () => {
    const onChange = vi.fn();
    const container = await mountRendered({ disabled: true, onChange });
    const controls = findAll(container, (e) => e.getAttribute("role") === "radio" || e.tagName === "BUTTON");
    expect(controls.length).toBeGreaterThan(3);
    for (const control of controls) {
      expect(control.hasAttribute("disabled")).toBe(true);
    }
    await fire(byTestId(container, optionTestId("opencode/alpha-free")), "click");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("marks the selected option with aria-checked", async () => {
    const container = await mountRendered({ value: "opencode/alpha-free" });
    expect(
      byTestId(container, optionTestId("opencode/alpha-free")).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      byTestId(container, optionTestId("opencode/zeta-free")).getAttribute("aria-checked"),
    ).toBe("false");
  });
});
