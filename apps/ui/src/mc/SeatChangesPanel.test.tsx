import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SeatChangesRequest, SeatChangesResponse } from "../transport/seatChanges";
import type { McSession } from "./railLabel";
import type { Project } from "./projectModel";
import { SeatChangesEntry, SeatChangesPanel, selectedWorkerSeat } from "./SeatChangesPanel";
import { getFocusableElements } from "../components/useModalFocus";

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
    navigator: { userAgent: "node" },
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

/** React renders `disabled` as an attribute. */
function isDisabled(element: FakeElement): boolean {
  return element.getAttribute("disabled") !== null || element.disabled;
}

function bodyText(): string {
  return (document.body as unknown as FakeElement).textContent;
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const SEAT = "C:\\dev\\test-project-w3";

function response(overrides: Partial<SeatChangesResponse> = {}): SeatChangesResponse {
  return {
    schema: "meridian-seat-changes/v1",
    folder: SEAT,
    projectFolder: "C:\\dev\\test-project",
    seatId: "test-project-w3",
    branch: "slot/w3",
    detachedHead: false,
    headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    base: { ref: "main", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    ahead: 2,
    behind: 1,
    counts: { dirty: 1, untracked: 0, ignored: 0 },
    files: [
      { path: "src/a.ts", oldPath: null, status: "modified", staged: false, unstaged: true, additions: 3, deletions: 1, binary: false },
    ],
    sharedPaths: [],
    file: null,
    generatedAt: "2026-10-04T12:00:00.000Z",
    coverage: { scope: "worktree-vs-head", partial: false, notes: [] },
    truncation: { filesCapped: false, totalFiles: 1, fileCap: 200 },
    ...overrides,
  } as SeatChangesResponse;
}

function fileDiff(path: string): SeatChangesResponse["file"] {
  return { path, available: true, binary: false, untracked: false, diff: "@@ -1 +1,2 @@\n one\n+two\n", truncated: false, byteCap: 65536 } as SeatChangesResponse["file"];
}

// ── selectedWorkerSeat ──────────────────────────────────────────────────────

describe("selectedWorkerSeat", () => {
  const project = {
    name: "Test Project",
    folder: "C:\\dev\\test-project",
    workers: [{ id: "test-project-w3", folder: SEAT, label: "Worker 3" }],
  } as unknown as Project;
  const session = (id: string, folder: string): McSession => ({ id, harness: "claude", folder });

  it("names the active tile's registered worker seat", () => {
    expect(
      selectedWorkerSeat([project], "c:/dev/test-project/", [session("t1", "c:/DEV/test-project-w3/")], "t1"),
    ).toEqual({ folder: SEAT, label: "Worker 3" });
  });

  it("is null for no active tile, a non-worker tile, or another project's seat", () => {
    expect(selectedWorkerSeat([project], project.folder, [session("t1", SEAT)], null)).toBeNull();
    expect(selectedWorkerSeat([project], project.folder, [session("t1", project.folder)], "t1")).toBeNull();
    expect(selectedWorkerSeat([project], "C:\\dev\\other", [session("t1", SEAT)], "t1")).toBeNull();
    expect(selectedWorkerSeat([project], project.folder, [session("t2", SEAT)], "t1")).toBeNull();
  });
});

// ── Mounted panel and entry ─────────────────────────────────────────────────

describe("SeatChangesPanel", () => {
  let container: FakeElement;
  let root: Root;

  beforeEach(() => {
    installDom();
    container = document.createElement("div") as unknown as FakeElement;
    (document.body as unknown as FakeElement).appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  it("fetches once on open, then only on file selection and explicit refresh", async () => {
    const load = vi.fn(async (request: SeatChangesRequest) =>
      request.path ? response({ file: fileDiff(request.path) }) : response());
    await act(async () => {
      root.render(<SeatChangesPanel folder={SEAT} label="Worker 3" onClose={() => {}} load={load} />);
    });
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]?.[0]).toEqual({ folder: SEAT });
    expect(bodyText()).toContain("src/a.ts");

    // No polling: time passing alone fetches nothing.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(load).toHaveBeenCalledTimes(1);

    await fire(byTestId("seat-changes-file-src/a.ts")!, "click");
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(load.mock.calls[1]?.[0]).toEqual({ folder: SEAT, path: "src/a.ts" });
    expect(bodyText()).toContain("+two");

    await fire(buttonNamed("Refresh"), "click");
    await settle();
    expect(load).toHaveBeenCalledTimes(3);
    expect(load.mock.calls[2]?.[0]).toEqual({ folder: SEAT, path: "src/a.ts" });
  });

  it("keeps the last overview as stale when a refresh fails", async () => {
    let fail = false;
    const load = vi.fn(async () => {
      if (fail) throw new Error("Couldn't reach the seat-changes service. Try again.");
      return response();
    });
    await act(async () => {
      root.render(<SeatChangesPanel folder={SEAT} label="Worker 3" onClose={() => {}} load={load} />);
    });
    await settle();
    fail = true;
    await fire(buttonNamed("Refresh"), "click");
    await settle();
    expect(bodyText()).toContain("Showing cached data from 2026-10-04T12:00:00.000Z");
    expect(bodyText()).toContain("src/a.ts");
    expect(bodyText()).toContain("Couldn't reach the seat-changes service");
  });

  it("is read-only: no action that could change the seat", async () => {
    await act(async () => {
      root.render(<SeatChangesPanel folder={SEAT} label="Worker 3" onClose={() => {}} load={async () => response()} />);
    });
    await settle();
    const labels = buttons().map((b) => `${b.textContent} ${b.getAttribute("aria-label") ?? ""}`);
    expect(labels.join(" | ")).not.toMatch(/merge|accept|discard|reset|checkout|commit|apply/i);
  });

  it("closes on Escape from the focused control", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(<SeatChangesPanel folder={SEAT} label="Worker 3" onClose={onClose} load={async () => response()} />);
    });
    await settle();
    const focused = document.activeElement as unknown as FakeElement;
    expect(focused.tagName).toBe("BUTTON");
    expect(findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog")[0]?.contains(focused)).toBe(true);
    await fire(focused, "keydown", { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("SeatChangesEntry", () => {
  let container: FakeElement;
  let root: Root;

  beforeEach(() => {
    installDom();
    container = document.createElement("div") as unknown as FakeElement;
    (document.body as unknown as FakeElement).appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  it("is disabled until a worker seat is selected", async () => {
    await act(async () => {
      root.render(<SeatChangesEntry seat={null} load={async () => response()} />);
    });
    expect(isDisabled(buttonNamed("Changes"))).toBe(true);
  });

  it("opens the seat's changes and restores focus to the button on Escape", async () => {
    const load = vi.fn(async () => response());
    await act(async () => {
      root.render(<SeatChangesEntry seat={{ folder: SEAT, label: "Worker 3" }} load={load} />);
    });
    const open = buttonNamed("Changes");
    expect(isDisabled(open)).toBe(false);
    open.focus();
    await fire(open, "click");
    await settle();
    expect(load).toHaveBeenCalledWith({ folder: SEAT }, expect.anything());
    const dialog = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog")[0];
    expect(dialog?.getAttribute("aria-label")).toBe("Changes — Worker 3");
    await fire(document.activeElement as unknown as FakeElement, "keydown", { key: "Escape" });
    expect(findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog")).toHaveLength(0);
    expect(document.activeElement).toBe(open);
  });

  it("traps Tab inside the dialog and inerts the background until Escape", async () => {
    const load = vi.fn(async () => response());
    await act(async () => {
      root.render(<SeatChangesEntry seat={{ folder: SEAT, label: "Worker 3" }} load={load} />);
    });
    const open = buttonNamed("Changes");
    open.focus();
    await fire(open, "click");
    await settle();

    const dialog = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog")[0]!;
    expect(container.getAttribute("inert")).toBe("");
    expect(container.getAttribute("aria-hidden")).toBe("true");

    const items = getFocusableElements(dialog as unknown as Element) as unknown as FakeElement[];
    expect(items.length).toBeGreaterThan(1);
    const first = items[0]!;
    const last = items[items.length - 1]!;

    last.focus();
    const wrapped = await fire(last, "keydown", { key: "Tab", shiftKey: false });
    expect(wrapped.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(document.activeElement).not.toBe(open);

    await fire(document.activeElement as unknown as FakeElement, "keydown", { key: "Escape" });
    expect(findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog")).toHaveLength(0);
    expect(container.getAttribute("inert")).toBeNull();
    expect(container.getAttribute("aria-hidden")).toBeNull();
    expect(document.activeElement).toBe(open);
  });
});
