import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProjectOverlaps, type ProjectOverlapsRequest, type ProjectOverlapsResponse } from "../transport/projectOverlaps";
import { ProjectOverlapsEntry, ProjectOverlapsPanel, type ProjectOverlapsLoader } from "./ProjectOverlapsEntry";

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

function response(projectKey = "demo", overrides: Partial<ProjectOverlapsResponse> = {}): ProjectOverlapsResponse {
  return {
    schema: "meridian-project-overlaps/v1",
    projectKey,
    generatedAt: "2026-10-10T12:00:00.000Z",
    scope: "worktree-vs-head",
    overlaps: [{ path: `${projectKey}/shared.ts`, seats: [`${projectKey}-w1`, `${projectKey}-w2`], renamed: false }],
    seats: [1, 2].map((n) => ({
      seatId: `${projectKey}-w${n}`,
      label: `Worker ${n}`,
      state: "scanned" as const,
      branch: `slot/w${n}`,
      detachedHead: false,
      headSha: String(n).repeat(40),
      base: { ref: "main", sha: "a".repeat(40) },
      changedPaths: 1,
      observedAt: "2026-10-10T11:59:59.000Z",
      note: null,
    })),
    coverage: { registeredSeats: 2, scannedSeats: 2, omittedSeats: 0, partial: false, notes: [] },
    ...overrides,
  };
}

type Pending = {
  request: ProjectOverlapsRequest;
  signal: AbortSignal;
  resolve: (value: ProjectOverlapsResponse) => void;
  reject: (reason: unknown) => void;
};

/** A loader whose answers the test releases one by one. */
function controlledLoader() {
  const pending: Pending[] = [];
  const load = vi.fn(
    (request: ProjectOverlapsRequest, signal: AbortSignal) =>
      new Promise<ProjectOverlapsResponse>((resolve, reject) => {
        pending.push({ request, signal, resolve, reject });
      }),
  );
  return { load, pending };
}

async function release(entry: Pending | undefined, value: ProjectOverlapsResponse | Error) {
  if (!entry) throw new Error("no pending request");
  await act(async () => {
    if (value instanceof Error) entry.reject(value);
    else entry.resolve(value);
  });
  await settle();
}

// ── Mounted panel and entry ─────────────────────────────────────────────────

describe("ProjectOverlapsPanel", () => {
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

  const mount = async (props: { projectKey: string; projectLabel?: string; load: ProjectOverlapsLoader; onClose?: () => void }) => {
    await act(async () => {
      root.render(
        <ProjectOverlapsPanel
          projectKey={props.projectKey}
          projectLabel={props.projectLabel ?? "Demo"}
          onClose={props.onClose ?? (() => {})}
          load={props.load}
        />,
      );
    });
    await settle();
  };

  it("scans once on open and again only on explicit Refresh", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    expect(load).toHaveBeenCalledTimes(1);
    expect(pending[0]?.request).toEqual({ projectKey: "demo" });
    expect(bodyText()).toContain("Scanning seats…");
    expect(isDisabled(buttonNamed("Refresh shared changed paths for Demo"))).toBe(true);
    await release(pending[0], response());
    expect(bodyText()).toContain("demo/shared.ts");
    expect(bodyText()).toContain("Worker 1 (slot/w1), Worker 2 (slot/w2)");
    expect(bodyText()).toContain("2026-10-10T12:00:00.000Z");
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    // A re-render with a new loader identity is not a reason to rescan.
    await mount({ projectKey: "demo", load: vi.fn(load) });
    expect(load).toHaveBeenCalledTimes(1);
    await fire(buttonNamed("Refresh shared changed paths for Demo"), "click");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the last successful scan as stale when a refresh fails", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    await release(pending[0], response());
    await fire(buttonNamed("Refresh shared changed paths for Demo"), "click");
    await release(pending[1], new Error("Couldn't reach the project overlap service. Try again."));
    const text = bodyText();
    expect(text).toContain("demo/shared.ts");
    expect(text).toContain("Showing the last successful scan from 2026-10-10T12:00:00.000Z; the latest refresh failed");
    expect(text).toContain("Couldn't reach the project overlap service");
  });

  it("shows an error with Retry when the first scan fails", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    await release(pending[0], new Error("Unknown project."));
    expect(bodyText()).toContain("Unknown project.");
    expect(bodyText()).not.toContain("Showing the last successful scan");
    await fire(buttonNamed("Retry"), "click");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("ignores a superseded answer that arrives after a newer one", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    await release(pending[0], response());
    await fire(buttonNamed("Refresh shared changed paths for Demo"), "click");
    await settle();
    // Switching project supersedes the demo refresh still in flight.
    await mount({ projectKey: "beta", projectLabel: "Beta", load });
    expect(pending[1]?.signal.aborted).toBe(true);
    await release(pending[2], response("beta"));
    expect(bodyText()).toContain("beta/shared.ts");
    // The aborted demo refresh resolves late; it must not replace beta's data.
    await release(pending[1], response("demo", { overlaps: [{ path: "late.ts", seats: ["demo-w1", "demo-w2"], renamed: false }] }));
    expect(bodyText()).toContain("beta/shared.ts");
    expect(bodyText()).not.toContain("late.ts");
  });

  it("drops the previous project's data on project change instead of showing it stale", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    await release(pending[0], response());
    await mount({ projectKey: "beta", projectLabel: "Beta", load });
    expect(bodyText()).not.toContain("demo/shared.ts");
    expect(bodyText()).toContain("Scanning seats…");
    await release(pending[1], new Error("Scan failed."));
    expect(bodyText()).not.toContain("demo/shared.ts");
    expect(bodyText()).not.toContain("Showing the last successful scan");
  });

  it("rejects an answer naming another project", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    await release(pending[0], response("other"));
    expect(bodyText()).toContain("The scan answered for a different project");
    expect(bodyText()).not.toContain("other/shared.ts");
  });

  it("aborts the scan in flight when closed", async () => {
    const { load, pending } = controlledLoader();
    const onClose = vi.fn();
    await mount({ projectKey: "demo", load, onClose });
    await fire(buttonNamed("Close"), "click");
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    expect(pending[0]?.signal.aborted).toBe(true);
    root = createRoot(container as unknown as HTMLElement);
  });

  it("through the real transport, rejects a contradictory 'complete' answer and keeps the last success stale", async () => {
    const valid = response();
    const contradictory = response("demo", {
      overlaps: [],
      seats: [
        ...valid.seats,
        { ...valid.seats[0]!, seatId: "demo-w3", label: "Worker 3", state: "failed", branch: null, headSha: null, base: null, changedPaths: null, observedAt: null, note: "not a readable git worktree" },
      ],
      coverage: { registeredSeats: 3, scannedSeats: 3, omittedSeats: 0, partial: false, notes: [] },
    });
    const bodies: unknown[] = [valid, contradictory, contradictory];
    const fetchImpl = vi.fn(
      async () => ({ ok: true, status: 200, json: async () => bodies.shift(), text: async () => "" }) as unknown as Response,
    );
    const load: ProjectOverlapsLoader = (request, signal) =>
      getProjectOverlaps({ fetchImpl: fetchImpl as unknown as typeof fetch, token: "t", baseUrl: "http://bridge", signal }, request);
    await mount({ projectKey: "demo", load });
    expect(bodyText()).toContain("demo/shared.ts");
    await fire(buttonNamed("Refresh shared changed paths for Demo"), "click");
    await settle();
    let text = bodyText();
    expect(text).toContain("Showing the last successful scan from 2026-10-10T12:00:00.000Z; the latest refresh failed");
    expect(text).toContain("invalid response");
    expect(text).toContain("demo/shared.ts");
    expect(text).not.toContain("Worker 3");
    expect(text).not.toContain("3 of 3 registered seats read");
    // A first scan that is contradictory shows only the error, never its numbers.
    await act(async () => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await mount({ projectKey: "demo", load });
    text = bodyText();
    expect(text).toContain("invalid response");
    expect(text).not.toContain("Not read");
    expect(text).not.toContain("registered seats were read");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("distinguishes a complete clean scan from a partial empty one", async () => {
    const { load, pending } = controlledLoader();
    await mount({ projectKey: "demo", load });
    await release(pending[0], response("demo", { overlaps: [] }));
    expect(bodyText()).toContain("No shared changed paths: all 2 registered seats were read");
    expect(bodyText()).not.toContain("Partial coverage");
    await fire(buttonNamed("Refresh shared changed paths for Demo"), "click");
    await release(
      pending[1],
      response("demo", {
        overlaps: [],
        coverage: { registeredSeats: 2, scannedSeats: 1, omittedSeats: 0, partial: true, notes: ["1 seat could not be read"] },
      }),
    );
    expect(bodyText()).toContain("Partial coverage");
    expect(bodyText()).toContain("Coverage is partial");
    expect(bodyText()).not.toContain("all 2 registered seats were read");
    expect(bodyText()).toContain("1 seat could not be read");
  });
});

describe("ProjectOverlapsEntry", () => {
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

  const mount = async (projectKey: string | null, load: ProjectOverlapsLoader) => {
    await act(async () => {
      root.render(<ProjectOverlapsEntry projectKey={projectKey} projectLabel="Demo" load={load} />);
    });
    await settle();
  };

  it("is disabled without a project and scans nothing until opened", async () => {
    const { load } = controlledLoader();
    await mount(null, load);
    expect(isDisabled(buttonNamed("Shared paths"))).toBe(true);
    await mount("demo", load);
    expect(isDisabled(buttonNamed("Shared paths"))).toBe(false);
    expect(load).not.toHaveBeenCalled();
    await fire(buttonNamed("Shared paths"), "click");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("closes and aborts when the project goes away, and does not reopen by itself", async () => {
    const { load, pending } = controlledLoader();
    await mount("demo", load);
    await fire(buttonNamed("Shared paths"), "click");
    await mount(null, load);
    expect(pending[0]?.signal.aborted).toBe(true);
    expect(buttons().some((button) => button.textContent.trim() === "Close")).toBe(false);
    await mount("beta", load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("closes on a non-null project change while open: the old scan aborts and the new project needs its own open (I-WIRE-U)", async () => {
    const { load, pending } = controlledLoader();
    await mount("demo", load);
    await fire(buttonNamed("Shared paths"), "click");
    // A → B while open: close/remount is the minimal behavior, so the old
    // project's data can never appear under the new project's label.
    await mount("beta", load);
    expect(pending[0]?.signal.aborted).toBe(true);
    expect(buttons().some((button) => button.textContent.trim() === "Close")).toBe(false);
    // No scan for the new project until it is opened explicitly.
    expect(load).toHaveBeenCalledTimes(1);
    await fire(buttonNamed("Shared paths"), "click");
    expect(load).toHaveBeenCalledTimes(2);
    expect(pending[1]?.request).toEqual({ projectKey: "beta" });
  });

  it("A → B → A does not silently reopen the first project's panel; the stale open intent is discarded (correction 1)", async () => {
    const { load, pending } = controlledLoader();
    await mount("demo", load);
    await fire(buttonNamed("Shared paths"), "click");
    expect(load).toHaveBeenCalledTimes(1);
    // Away to B and back to A: returning to the first project must not reopen
    // its panel or rescan on its own.
    await mount("beta", load);
    await mount("demo", load);
    expect(buttons().some((button) => button.textContent.trim() === "Close")).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(pending).toHaveLength(1);
    // An explicit open scans for the current project again.
    await fire(buttonNamed("Shared paths"), "click");
    expect(load).toHaveBeenCalledTimes(2);
    expect(pending[1]?.request).toEqual({ projectKey: "demo" });
  });
});
