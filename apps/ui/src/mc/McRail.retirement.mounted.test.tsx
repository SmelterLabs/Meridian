import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { call, profileRead } = vi.hoisted(() => ({ call: vi.fn(), profileRead: vi.fn(async (): Promise<{ profiles: any[] }> => ({ profiles: [] })) }));
vi.mock("../transport", () => ({ getTransport: () => ({ call }) }));
vi.mock("../transport/profiles", () => ({ getProfiles: profileRead }));
vi.mock("../transport/accounts", () => ({ loadAccountOptions: async () => ({ accounts: [], policy: { enabled: false, policies: [] } }) }));
vi.mock("./harnesses", () => ({ useModelCatalog: () => null }));
vi.mock("./ProjectsRail", () => ({ ProjectsRail: () => null }));
import { McRail } from "./McRail";
import { resetModalFocusState } from "../components/useModalFocus";
import { RETIRE_SEAT_EVENT } from "./TerminalTab";
import { WorkerRosterDialog } from "./WorkerRosterDialog";
import { getCachedSeatRoster, publishSeatRoster, resetSeatRosterForTesting } from "./seatPresentation";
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
  get options(): FakeElement[] { return this.childNodes.flatMap((node: any) => node.tagName === "OPTION" ? [node] : node.options ?? []); }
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
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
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
  const events = new EventTarget();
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
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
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
let container: FakeElement;
const worker = { id: "fixture-w2", folder: "C:/fixture/w2", label: "Worker 2", harness: "codex", number: 2 };
const project = { name: "Fixture", folder: "C:/fixture", workers: [worker], createdAt: "", lastActiveAt: "" };
const all = (node: any): any[] => [node, ...node.childNodes.flatMap(all)];
function button(label: string) { return [...all(container), ...all(document.body)].find((node) => node.tagName === "BUTTON" && node.textContent === label); }
async function click(node: any) {
  expect(node).toBeTruthy();
  const props = node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  await act(async () => { await props.onClick({ stopPropagation() {}, preventDefault() {}, currentTarget: node, target: node }); });
}
const services = { call, reloadBridge: vi.fn(), refreshProjects: vi.fn(), openWorker: vi.fn(), workerRemoved: vi.fn(), listProfiles: profileRead };
beforeEach(() => { resetSeatRosterForTesting(); resetModalFocusState(); call.mockReset(); profileRead.mockReset().mockResolvedValue({ profiles: [] }); container = installDom(); root = createRoot(container as any); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; resetSeatRosterForTesting(); resetModalFocusState(); });
async function mount(kind: string) {
  await act(async () => {
    root!.render(kind === "rail" ? <McRail {...({ rows: [], activeId: null, onFocus() {}, onClose() {}, onTidy() {}, onSpawnAll() {}, fleetProject: project } as any)} />
      : <WorkerRosterDialog {...({ project, onClose() {}, services, catalog: null, profiles: [] } as any)} />);
  });
}
async function arm(kind: string) {
  if (kind === "rail") await act(async () => { window.dispatchEvent(new CustomEvent(RETIRE_SEAT_EVENT, { detail: { folder: worker.folder } })); });
  else {
    await click([...all(container), ...all(document.body)].find((node) => node.getAttribute?.("data-testid") === `mc-roster-actions-${worker.id}-trigger`));
    await click([...all(container), ...all(document.body)].find((node) => node.getAttribute?.("data-testid") === `mc-roster-actions-${worker.id}-retire`));
  }
}
const bad = [null, {}, [null], ["bad"], [{ id: 42, folder: worker.folder }], [{ id: "pty", folder: null }], [{ id: "pty" }]];
for (const kind of ["rail", "dialog"]) {
  it(`${kind} mounted authoritative empty allows removal`, async () => {
    call.mockImplementation(async (command) => {
      if (command === "pty_list_sessions" || command === "list_workers") return [];
      if (command === "remove_worker") return { removed: worker, folder: worker.folder, folderDeleted: true };
    });
    await mount(kind); await arm(kind); await click(button(kind === "rail" ? "Confirm" : "Confirm remove"));
    expect(call).toHaveBeenCalledWith("remove_worker", expect.objectContaining({ workerId: worker.id }));
  });
  it.each(bad.map((value) => [value]))(`${kind} mounted confirm refuses malformed response %j and preserves prior liveness`, async (value) => {
    call.mockImplementation(async (command) => command === "pty_list_sessions" ? [] : undefined);
    await mount(kind); await arm(kind);
    const known = [{ id: "known", folder: "C:/fixture/other" }];
    await act(async () => publishSeatRoster({ ...getCachedSeatRoster(), ptySessions: known }));
    call.mockImplementation(async (command) => command === "pty_list_sessions" ? value : undefined);
    await click(button(kind === "rail" ? "Confirm" : "Confirm remove"));
    expect(call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(getCachedSeatRoster().ptySessions).toEqual(known);
    expect(container.textContent).toContain("Could not confirm live terminals");
  });
  it.each(bad.map((value) => [value]))(`${kind} mounted keepFolder cannot bypass malformed response %j`, async (value) => {
    call.mockImplementation(async (command) => {
      if (command === "pty_list_sessions") return [];
      if (command === "remove_worker") throw new Error(JSON.stringify({ ok: false, error: { code: "worker_worktree_dirty", message: "Dirty", branch: "slot/w2", folder: worker.folder } }));
    });
    await mount(kind); await arm(kind);
    await click(button(kind === "rail" ? "Confirm" : "Confirm remove"));
    call.mockClear(); call.mockImplementation(async (command) => command === "pty_list_sessions" ? value : undefined);
    await click(button("Remove row, keep folder"));
    expect(call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(container.textContent).toContain("Could not confirm live terminals");
  });
}

it("mounted account event bursts coalesce and unmount drops the pending latest refresh", async () => {
  const pending: ((value: { profiles: any[] }) => void)[] = [];
  profileRead.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  call.mockResolvedValue([]);
  await mount("rail"); expect(pending).toHaveLength(1);
  await act(async () => { for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("meridian:accounts-changed")); });
  expect(pending).toHaveLength(1);
  await act(async () => { pending[0]({ profiles: [{ id: "stale", label: "Stale", harness: "codex" }] }); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(pending).toHaveLength(2);
  expect(getCachedSeatRoster().profiles.some((profile) => profile.id === "stale")).toBe(false);
  await act(async () => { for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("meridian:accounts-changed")); root!.unmount(); }); root = null;
  await act(async () => { pending[1]({ profiles: [{ id: "late", label: "Late", harness: "codex" }] }); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(pending).toHaveLength(2);
  expect(getCachedSeatRoster().profiles.some((profile) => profile.id === "late")).toBe(false);
});

function dialogEl(): any {
  return [...all(container), ...all(document.body)].find((node) => node.getAttribute?.("role") === "dialog");
}

async function fireKey(node: any, key: string) {
  await act(async () => {
    node.dispatchEvent({ type: "keydown", key, preventDefault() {}, stopPropagation() {} });
  });
}

it("roster dialog keeps initial focus inside and Escape closes it (mounted)", async () => {
  const onClose = vi.fn();
  call.mockResolvedValue([]);
  await act(async () => {
    root!.render(<WorkerRosterDialog {...({ project, onClose, services, catalog: null } as any)} />);
  });
  const dialog = dialogEl();
  expect(dialog).toBeTruthy();
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(dialog.contains((document as any).activeElement)).toBe(true);
  await fireKey(dialog, "Escape");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("rail retire confirm keeps focus inside, and Escape dismisses without deleting (mounted)", async () => {
  call.mockImplementation(async (command: string) => (command === "pty_list_sessions" ? [] : undefined));
  await mount("rail");
  await arm("rail");
  const dialog = dialogEl();
  expect(dialog).toBeTruthy();
  expect(dialog.textContent).toContain("Permanently delete");
  expect(dialog.contains((document as any).activeElement)).toBe(true);
  await fireKey(dialog, "Tab");
  expect(dialogEl()).toBeTruthy();
  expect(dialog.contains((document as any).activeElement)).toBe(true);
  await fireKey(dialog, "Escape");
  expect(dialogEl()).toBeFalsy();
  expect(call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
});
