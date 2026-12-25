import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliUpdatesEntry } from "./CliUpdatesPanel";
import { CliUpdatesController, type CliUpdatesClient } from "./controller";
import { CLI_IDS, getCliUpdates, refreshCliUpdates, runCliUpdates, type CliUpdatesSnapshot } from "../transport/cliUpdates";
const clipboard = {};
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
    if (key === "disabled") this.disabled = true;
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
    if (key === "disabled") this.disabled = false;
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
    navigator: { userAgent: "node", clipboard: clipboard },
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

function bodyText(): string {
  return (document.body as unknown as FakeElement).textContent;
}

function snapshot(): CliUpdatesSnapshot {
  return { schema: "meridian-cli-updates/v1", checkedAt: null, running: false, jobId: null, startedAt: null, finishedAt: null, error: null,
    rows: CLI_IDS.map((id) => ({ id, name: id, version: "1.2", latestVersion: "1.3", updateAvailable: true, previousVersion: null, installation: `C:/very/long/path/${id}`, state: "ready", detail: "Ready to update", canUpdate: true, activeSessions: 0 })) };
}

describe("CLI updates panel", () => {
  let root: Root;
  let client: { get: ReturnType<typeof vi.fn<CliUpdatesClient["get"]>>; refresh: ReturnType<typeof vi.fn<CliUpdatesClient["refresh"]>>; run: ReturnType<typeof vi.fn<CliUpdatesClient["run"]>> };
  let controller: CliUpdatesController;
  beforeEach(() => {
    installDom();
    client = { get: vi.fn<CliUpdatesClient["get"]>().mockResolvedValue(snapshot()), refresh: vi.fn<CliUpdatesClient["refresh"]>().mockResolvedValue(snapshot()), run: vi.fn<CliUpdatesClient["run"]>().mockResolvedValue(snapshot()) };
    controller = new CliUpdatesController(client);
    const container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); });
  async function open() {
    await act(async () => root.render(<CliUpdatesEntry controller={controller} />));
    expect(client.get).not.toHaveBeenCalled();
    const opener = buttonNamed("Update CLIs"); opener.focus(); await fire(opener, "click"); await settle(); return opener;
  }
  it("opens six rows, explains host scope, refreshes and restores focus on Escape", async () => {
    const opener = await open();
    expect(findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("role") === "dialog")).toHaveLength(1);
    for (const id of CLI_IDS) { expect(bodyText()).toContain(`C:/very/long/path/${id}`); expect(buttonNamed(`Update ${id}`).disabled).toBe(false); }
    expect(bodyText()).toContain("Updates apply to all projects on this computer"); expect(bodyText()).toContain("Open terminal tiles: 0");
    await fire(buttonNamed("Refresh versions"), "click"); await settle(); expect(client.refresh).toHaveBeenCalledTimes(1);
    await fire(document.activeElement as unknown as FakeElement, "keydown", { key: "Escape" }); expect(controller.getSnapshot().open).toBe(false); expect(document.activeElement).toBe(opener);
  });
  it("updates one or all explicitly and disables duplicate actions while waiting", async () => {
    let resolve!: (data: CliUpdatesSnapshot) => void;
    client.run.mockReturnValueOnce(new Promise((done) => { resolve = done; })); await open();
    await fire(buttonNamed("Update codex"), "click");
    expect(buttonNamed("Update all").disabled).toBe(true); expect(buttonNamed("Refresh versions").disabled).toBe(true);
    expect(client.run).toHaveBeenCalledExactlyOnceWith(["codex"], expect.any(AbortSignal));
    await act(async () => resolve(snapshot())); await settle();
    await fire(buttonNamed("Update all"), "click"); await settle(); expect(client.run.mock.calls[1]).toEqual([CLI_IDS, expect.any(AbortSignal)]);
  });
  it("disables current and unverified rows even when an older Bridge says ready", async () => {
    const data = snapshot();
    client.get.mockResolvedValue({ ...data, rows: data.rows.map((row, i) => ({
      ...row, updateAvailable: i === 0 ? undefined : false, latestVersion: i === 0 ? null : row.version,
    })) });
    await open();
    expect(bodyText()).toContain("Latest version unknown");
    expect(bodyText()).toContain("v1.2Up to date");
    expect(bodyText()).not.toContain("Ready to update");
    expect(bodyText()).not.toContain("→");
    for (const id of CLI_IDS) expect(buttonNamed(`Update ${id}`).disabled).toBe(true);
    expect(buttonNamed("Update all").disabled).toBe(true);
  });
  it("explains an unverified retry and enables it after a confirmed refresh", async () => {
    const data = snapshot();
    const failed = { ...data.rows[0]!, state: "failed" as const, detail: "Update failed" };
    client.get.mockResolvedValue({ ...data, rows: [{ ...failed, latestVersion: null, updateAvailable: undefined, canUpdate: false }] });
    client.refresh.mockResolvedValue({ ...data, rows: [failed] });
    await open();
    expect(bodyText()).toContain("Choose Refresh versions");
    expect(buttonNamed("Retry claude").disabled).toBe(true);
    expect(buttonNamed("Update all").disabled).toBe(true);
    await fire(buttonNamed("Refresh versions"), "click");
    await settle();
    expect(bodyText()).not.toContain("Choose Refresh versions");
    expect(buttonNamed("Retry claude").disabled).toBe(false);
  });
  it("sends only confirmed, safe updates in a mixed batch", async () => {
    const data = snapshot();
    client.get.mockResolvedValue({ ...data, rows: data.rows.map((row) => ({
      ...row, version: "v1.2", updateAvailable: row.id === "codex" || row.id === "claude",
      canUpdate: row.id !== "claude",
    })) });
    await open();
    expect(bodyText()).toContain("v1.2 → v1.3");
    expect(buttonNamed("Update codex").disabled).toBe(false);
    expect(buttonNamed("Update claude").disabled).toBe(true);
    await fire(buttonNamed("Update all"), "click");
    expect(client.run).toHaveBeenCalledExactlyOnceWith(["codex"], expect.any(AbortSignal));
  });
  it("retains partial failures, Unknown versions and honest no-change labels with retry", async () => {
    const data = snapshot(); client.run.mockResolvedValue({ ...data, rows: data.rows.map((row, index) => ({ ...row,
      state: index === 0 ? "failed" : index === 1 ? "current" : "updated", detail: index === 0 ? "Locked binary" : "Updater exited successfully", version: index === 0 ? null : row.version, updateAvailable: index === 0 ? true : undefined })) });
    await open(); await fire(buttonNamed("Update all"), "click"); await settle();
    expect(bodyText()).toContain("Failed"); expect(bodyText()).toContain("Locked binary"); expect(bodyText()).toContain("Unknown"); expect(bodyText()).toContain("No version change"); expect(bodyText()).toContain("Updated");
    expect(bodyText()).not.toContain("Latest"); expect(buttonNamed("Retry claude").disabled).toBe(false);
    await fire(buttonNamed("Retry claude"), "click"); await settle(); expect(client.run.mock.calls[1]).toEqual([["claude"], expect.any(AbortSignal)]);
  });
  it("shows skipped and unavailable states without enabling unsafe rows", async () => {
    const data = snapshot(); client.get.mockResolvedValue({ ...data, rows: data.rows.map((row, index) => ({ ...row,
      state: index === 0 ? "busy" : index === 1 ? "unsupported" : "missing", canUpdate: false, activeSessions: index === 0 ? 2 : null })) });
    await open(); for (const label of ["In use", "Unsupported", "Not installed", "Open terminal tiles: 2"]) expect(bodyText()).toContain(label);
    expect(buttonNamed("Update all").disabled).toBe(true); for (const id of CLI_IDS) expect(buttonNamed(`Update ${id}`).disabled).toBe(true);
  });
  it("offers Update when free for a CLI Meridian's own replies hold up, and Cancel while it waits", async () => {
    const data = snapshot();
    const cancel = vi.fn<NonNullable<CliUpdatesClient["cancel"]>>();
    controller = new CliUpdatesController({ ...client, cancel });
    const shown: CliUpdatesSnapshot = { ...data, rows: data.rows.map((row, index) => index === 0
      ? { ...row, whenFree: true, detail: "In use by 2 Meridian chats (1 replying, 1 idle)." }
      : index === 1 ? { ...row, state: "waiting", canUpdate: false, detail: "Waiting for 1 review to finish." }
      // Nothing to install: "Up to date", whatever is running on it, and no update offered.
      : index === 2 ? { ...row, latestVersion: "1.2", updateAvailable: false, state: "current", detail: "Up to date", canUpdate: false, activeSessions: 1 }
      : row) };
    client.get.mockResolvedValue(shown); cancel.mockResolvedValue(shown);
    await open();
    expect(bodyText()).toContain("In use by 2 Meridian chats (1 replying, 1 idle).");
    expect(bodyText()).toContain("Waiting for 1 review to finish.");
    expect(bodyText()).toContain("Up to date");
    expect(bodyText()).not.toContain("External");
    expect(buttonNamed(`Update when free ${CLI_IDS[0]}`).disabled).toBe(false);
    expect(buttonNamed(`Update ${CLI_IDS[2]}`).disabled).toBe(true);
    await fire(buttonNamed(`Cancel the ${CLI_IDS[1]} update`), "click"); await settle();
    expect(cancel.mock.calls[0]).toEqual([[CLI_IDS[1]], expect.any(AbortSignal)]);
    await fire(buttonNamed(`Update when free ${CLI_IDS[0]}`), "click"); await settle();
    expect(client.run.mock.calls[0]).toEqual([[CLI_IDS[0]], expect.any(AbortSignal)]);
  });
  it("keeps Update on for a CLI in use: one quiet line for one that is swapped, a shown wait for one that is not", async () => {
    const data = snapshot();
    const cancel = vi.fn<NonNullable<CliUpdatesClient["cancel"]>>();
    controller = new CliUpdatesController({ ...client, cancel });
    const quiet = "Running sessions keep the old version until they are started again.";
    const before: CliUpdatesSnapshot = { ...data, rows: data.rows.map((row, index) => index === 0
      // Swapped while in use: two tiles open, and nothing about them but the count.
      ? { ...row, whileInUse: true, detail: quiet, activeSessions: 2 }
      : index === 1 ? { ...row, whenFree: true, detail: "In use by Code.exe. The update waits for a free moment.", blocker: { kind: "outside" as const, program: "Code.exe", pid: 4100 } }
      : row) };
    const waiting: CliUpdatesSnapshot = { ...before, rows: before.rows.map((row, index) => index === 1
      ? { ...row, state: "waiting", canUpdate: false, whenFree: undefined as never, detail: "Version 1.1 is downloaded and checked. Waiting for Code.exe to stop using codex." }
      : row) };
    client.get.mockResolvedValue(before); client.run.mockResolvedValue(waiting); cancel.mockResolvedValue(before);
    await open();
    expect(bodyText()).toContain(quiet);
    expect(bodyText()).toContain("In use by Code.exe. The update waits for a free moment.");
    expect(bodyText()).toContain("Process ID 4100");
    expect(bodyText()).not.toMatch(/Close it|Close them|blocked/);
    expect(buttonNamed(`Update ${CLI_IDS[0]}`).disabled).toBe(false);
    expect(buttonNamed(`Update when free ${CLI_IDS[1]}`).disabled).toBe(false);

    // The press leads to a wait that is said, with Cancel: not to an Update button that is off.
    await fire(buttonNamed(`Update when free ${CLI_IDS[1]}`), "click"); await settle();
    expect(client.run.mock.calls[0]).toEqual([[CLI_IDS[1]], expect.any(AbortSignal)]);
    expect(bodyText()).toContain("Waiting to update");
    expect(bodyText()).toContain("Waiting for Code.exe to stop using codex.");
    expect(buttonNamed(`Cancel the ${CLI_IDS[1]} update`).disabled).toBe(false);
    await fire(buttonNamed(`Cancel the ${CLI_IDS[1]} update`), "click"); await settle();
    expect(cancel.mock.calls[0]).toEqual([[CLI_IDS[1]], expect.any(AbortSignal)]);
    expect(buttonNamed(`Update when free ${CLI_IDS[1]}`).disabled).toBe(false);
  });
  it("shows read failure and explicit reconciliation without trusting cached eligibility", async () => {
    await open(); client.refresh.mockRejectedValue(new Error("Safety unavailable")); await fire(buttonNamed("Refresh versions"), "click"); await settle();
    expect(bodyText()).toContain("Safety unavailable"); expect(bodyText()).toContain("Availability is unverified"); expect(bodyText()).toContain("C:/very/long/path/codex");
    expect(buttonNamed("Update codex").disabled).toBe(true); await fire(buttonNamed("Reconcile status"), "click"); await settle(); expect(buttonNamed("Update codex").disabled).toBe(false);
  });
  it("reopens through GET after closing during a POST and keeps all mutations disabled", async () => {
    let resolve!: (data: CliUpdatesSnapshot) => void; client.run.mockReturnValue(new Promise((done) => { resolve = done; }));
    await open(); await fire(buttonNamed("Update all"), "click"); await fire(buttonNamed("Close"), "click"); await fire(buttonNamed("Update CLIs"), "click"); await settle();
    expect(client.get).toHaveBeenCalledTimes(2); expect(buttonNamed("Update all").disabled).toBe(true); expect(buttonNamed("Refresh versions").disabled).toBe(true);
    await act(async () => resolve(snapshot())); await settle(); expect(client.get).toHaveBeenCalledTimes(3); expect(client.run).toHaveBeenCalledTimes(1);
  });
  it("renders an old Bridge error from fixture HTTP and retries through GET without an installer", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockImplementation(async () => new Response(JSON.stringify(snapshot())));
    const options = { fetchImpl, baseUrl: "http://fixture", token: "" };
    controller = new CliUpdatesController({ get: (signal) => getCliUpdates({ ...options, signal }), refresh: (signal) => refreshCliUpdates({ ...options, signal }), run: (ids, signal) => runCliUpdates({ ...options, signal }, ids) });
    await open(); expect(bodyText()).toContain("activate the updated Bridge"); expect(buttonNamed("Update all").disabled).toBe(true);
    await fire(buttonNamed("Reconcile status"), "click"); await settle(); expect(buttonNamed("Update all").disabled).toBe(false);
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([["http://fixture/cli-updates", "GET"], ["http://fixture/cli-updates", "GET"]]);
  });
});
