import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetModalFocusState } from "../components/useModalFocus";
import { modelDisplayName } from "../mc/modelDisplayName";
import { CLI_IDS, type CliUpdatesSnapshot } from "../transport/cliUpdates";
import type { CliUpdatesController } from "../cliUpdates/controller";
import type { FleetViewState } from "./controller";
import { FleetSection, type FleetControllerApi } from "./FleetPanel";
import type { ModelDefaultsHarness, ModelFleetSnapshot, ModelSelectionInput } from "../transport/modelFleet";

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
  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node?.parentNode) node = node.parentNode;
    return node === this.ownerDocument?.body || node === this.ownerDocument?.documentElement;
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
  disabled = false;
  selected = false;
  value = "";
  get options(): FakeElement[] {
    const found: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (!(child instanceof FakeElement)) continue;
        if (child.tagName === "OPTION") found.push(child);
        else visit(child);
      }
    };
    visit(this);
    return found;
  }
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
    if (key === "value") this.value = String(value);
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  hasAttribute(key: string) {
    return Object.prototype.hasOwnProperty.call(this.attrs, key);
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
    navigator: { userAgent: "node", clipboard: {} },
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
  if (!found) throw new Error(`no button "${name}" in: ${buttons().map((button) => button.textContent).join(" | ")}`);
  return found;
}

function selectNamed(name: string): FakeElement {
  const found = findAll(document.body as unknown as FakeNode, (el) => el.tagName === "SELECT" && el.getAttribute("aria-label") === name);
  if (!found[0]) throw new Error(`no select "${name}"`);
  return found[0];
}

async function fire(element: FakeElement, type: string, extra: Record<string, unknown> = {}) {
  const event: any = {
    type, bubbles: true, cancelable: true, target: element, defaultPrevented: false, cancelBubble: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.cancelBubble = true; },
    ...extra,
  };
  await act(async () => { element.dispatchEvent(event); });
  return event;
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function bodyText(): string {
  return (document.body as unknown as FakeElement).textContent;
}

const ORDER = ["muse", "codex", "claude", "grok", "antigravity", "opencode"] as const;

function fleetSnapshot(): ModelFleetSnapshot {
  const harnesses = {} as ModelFleetSnapshot["harnesses"];
  const defaults = {} as ModelFleetSnapshot["defaults"];
  const models: Record<ModelDefaultsHarness, ModelFleetSnapshot["harnesses"][ModelDefaultsHarness]> = {
    muse: { source: "static", models: [{ id: "subscription-default", label: "subscription-default", efforts: null }], error: null },
    codex: {
      source: "live",
      models: [
        { id: "gpt-6.1-sol", label: "old sol", efforts: ["low", "medium", "high"] },
        { id: "gpt-6.2-sol", label: "new sol", efforts: ["low", "medium", "high", "xhigh"] },
        { id: "2024", label: "Custom label", efforts: ["low"] },
      ],
      error: null,
    },
    claude: { source: "static", models: [{ id: "claude-opus-5-5", label: "Opus", efforts: null }, { id: "opus[1m]", label: "Opus 1m raw", efforts: null }], error: null },
    grok: { source: "static", models: [{ id: "grok-4.7", label: "Grok 4.7 raw", efforts: ["high"] }, { id: "grok-4.7-build-fast", label: "fast", efforts: ["high"] }], error: "grok models failed" },
    antigravity: { source: "live", models: [{ id: "gemini-4-hydrogen-high", label: "Hydrogen raw", efforts: ["high"] }], error: null },
    opencode: { source: "static", models: [{ id: "example-local/qwen9.9-11b", label: "qwen raw", efforts: null }], error: null },
  };
  for (const harness of ORDER) harnesses[harness] = models[harness];
  defaults.muse = { model: "subscription-default", effort: "n/a" };
  defaults.codex = { model: "gpt-6.1-sol", effort: "medium" };
  defaults.claude = { model: "claude-opus-5-5", effort: "high" };
  defaults.grok = { model: "grok-4.7", effort: "high" };
  defaults.antigravity = { model: "gemini-4-hydrogen-high", effort: "high" };
  defaults.opencode = { model: "example-local/qwen9.9-11b", effort: "n/a" };
  return {
    schema: "meridian-model-fleet/v1",
    refreshedAt: "2026-11-18T15:04:00.000Z",
    harnesses,
    defaults,
    lastChanges: [
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "superseded", profiles: 1, at: "2026-11-18T15:04:00.000Z" },
      { harness: "claude", from: "claude-opus-5-4", to: "claude-opus-5-5", reason: "default-changed", profiles: 2, at: "2026-11-18T15:05:00.000Z" },
      { harness: "grok", from: "grok-4.6", to: "grok-4.7", reason: "superseded", profiles: 1, at: "2026-11-18T15:06:00.000Z" },
    ],
  };
}

function cliSnapshot(): CliUpdatesSnapshot {
  return {
    schema: "meridian-cli-updates/v1", checkedAt: null, running: false, jobId: null, startedAt: null, finishedAt: null, error: null,
    rows: CLI_IDS.map((id) => ({ id, name: id, version: "1", previousVersion: null, installation: `C:/${id}`, state: "ready", detail: "Available", canUpdate: false, activeSessions: 0 })),
  };
}

function closedState(patch: Partial<FleetViewState> = {}): FleetViewState {
  return { open: false, pending: false, savingHarness: null, data: fleetSnapshot(), error: null, ...patch };
}

function harness(initial: FleetViewState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  const set = (patch: Partial<FleetViewState>) => { state = { ...state, ...patch }; emit(); };
  const controller: FleetControllerApi = {
    getSnapshot: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    open: vi.fn(() => set({ open: true })),
    close: vi.fn(() => set({ open: false })),
    refresh: vi.fn(),
    setDefault: vi.fn<(input: ModelSelectionInput) => void>(),
  };
  let cliState = { open: false, pending: false, mutationPending: false, trusted: true, data: cliSnapshot(), error: null };
  const setCli = (data: CliUpdatesSnapshot) => { cliState = { ...cliState, data }; emit(); };
  const cliUpdates = {
    getSnapshot: () => cliState,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    open: vi.fn(),
    close: vi.fn(),
    refresh: vi.fn(),
    run: vi.fn(),
    reconcile: vi.fn(),
    canRun: () => false,
  } as unknown as CliUpdatesController;
  return { get state() { return state; }, set, setCli, controller, cliUpdates };
}

describe("Fleet panel", () => {
  let root: Root;
  beforeEach(() => {
    installDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    resetModalFocusState();
  });

  async function render(ui: ReturnType<typeof harness>, patch?: Partial<FleetViewState>) {
    if (patch) ui.set(patch);
    await act(async () => root.render(<FleetSection controller={ui.controller} cliUpdates={ui.cliUpdates} />));
    await settle();
  }

  it("shows the three sections, snapshot order, sources, labels and last changes", async () => {
    const ui = harness(closedState());
    await render(ui);
    expect(ui.cliUpdates.open).toHaveBeenCalled();
    expect(bodyText()).toContain("Update CLIs");
    expect(bodyText()).toContain("Nothing is closed or stopped for an update");
    expect(bodyText()).toContain("Models");
    expect(bodyText()).toContain("Defaults");
    expect(bodyText()).toContain("From the CLI");
    expect(bodyText()).toContain("Built-in list");
    expect(bodyText()).toContain("grok models failed");
    expect(bodyText()).toContain("3 models");
    expect(bodyText()).toContain("1 model");
    expect(bodyText()).toContain("Codex: GPT-6.1 Sol replaced by GPT-6.2 Sol (1 profile)");
    expect(bodyText()).toContain("Claude: Opus 5.4 replaced by Opus 5.5 (2 profiles)");
    expect(bodyText()).toContain("Grok: Grok 4.6 replaced by Grok 4.7 (1 profile)");
    const models = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-section") === "models")[0];
    expect(findAll(models, (el) => el.tagName === "STRONG").map((el) => el.textContent)).toEqual(["Muse", "Codex", "Claude", "Grok", "Antigravity", "Opencode"]);
    const time = findAll(models, (el) => el.tagName === "TIME")[0];
    expect(time.getAttribute("datetime") ?? time.getAttribute("dateTime")).toBe("2026-11-18T15:04:00.000Z");
    const codexOptions = selectNamed("Codex model").childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
    expect(codexOptions.map((option) => option.textContent)).toEqual([
      modelDisplayName("gpt-6.1-sol"),
      modelDisplayName("gpt-6.2-sol"),
      "Custom label",
    ]);
    expect(selectNamed("Codex effort").childNodes.filter((node): node is FakeElement => node instanceof FakeElement).map((option) => option.textContent)).toEqual(["Low", "Medium", "High"]);
    expect(selectNamed("Claude effort").textContent).toContain("Extra high");
    const muse = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-harness") === "muse")[0];
    expect(findAll(muse, (el) => el.tagName === "SELECT")).toHaveLength(0);
    expect(muse.textContent).toContain("Muse");
    expect(muse.textContent).not.toContain("Subscription Default");
    expect(muse.textContent).toContain("n/a");
    const grok = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-harness") === "grok")[0];
    expect(findAll(grok, (el) => el.tagName === "SELECT")).toHaveLength(1);
    expect(grok.textContent).toContain("High");
    await fire(buttonNamed("Refresh models"), "click");
    expect(ui.controller.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps relative and local refresh times beside the action as time passes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const date = new Date("2026-11-18T15:04:00.000Z");
    vi.setSystemTime(date);
    const ui = harness(closedState());
    await render(ui);
    const actions = buttonNamed("Refresh models").parentNode as FakeElement;
    expect(actions.textContent).toContain(`Last refreshed: just now (${date.toLocaleString()})`);
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    expect(actions.textContent).toContain(`Last refreshed: 5 minutes ago (${date.toLocaleString()})`);
  });

  it("warns next to model refresh when even a busy CLI is behind and clears on update", async () => {
    const ui = harness(closedState());
    await render(ui);
    const models = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-section") === "models")[0];
    const warning = "Update your CLIs first — model lists come from your installed CLIs.";
    const snapshot = cliSnapshot();
    expect(models.textContent).not.toContain(warning);
    await act(async () => ui.setCli({ ...snapshot, rows: snapshot.rows.map((row) =>
      row.id === "codex" ? { ...row, state: "busy", activeSessions: 1, updateAvailable: true } : row) }));
    expect(models.textContent).toContain(warning);
    expect(buttonNamed("Refresh models").disabled).toBe(false);
    await act(async () => ui.setCli({ ...snapshot, rows: snapshot.rows.map((row) =>
      row.id === "codex" ? { ...row, state: "updated", updateAvailable: false } : row) }));
    expect(models.textContent).not.toContain(warning);
  });

  it("aligns editable and fixed defaults under one set of column headings", async () => {
    await render(harness(closedState()));
    const table = findAll(document.body as unknown as FakeNode, (el) => el.tagName === "TABLE")[0];
    expect(findAll(table, (el) => el.getAttribute("scope") === "col").map((el) => el.textContent))
      .toEqual(["CLI", "Default Model", "Default Effort"]);
    const rows = findAll(table, (el) => el.tagName === "TR" && el.hasAttribute("data-harness"));
    expect(rows.map((row) => row.getAttribute("data-harness"))).toEqual(ORDER);
    for (const row of rows) expect(row.childNodes).toHaveLength(3);
    expect(rows[1].childNodes[1].contains(selectNamed("Codex model"))).toBe(true);
    expect(rows[1].childNodes[2].contains(selectNamed("Codex effort"))).toBe(true);
  });

  it("saves a default change immediately", async () => {
    const ui = harness(closedState());
    await render(ui);
    const select = selectNamed("Codex model");
    select.value = "gpt-6.2-sol";
    await fire(select, "change");
    expect(ui.controller.setDefault).toHaveBeenCalledWith({ harness: "codex", model: "gpt-6.2-sol", effort: "medium" });
  });

  it("sends the new model's own effort when the saved effort is not one of its choices", async () => {
    const data = fleetSnapshot();
    data.harnesses.codex = {
      source: "live",
      models: [
        { id: "gpt-6.1-sol", label: "old sol", efforts: ["low", "medium", "high", "ultra"] },
        { id: "gpt-6.2-sol", label: "new sol", efforts: ["low", "medium", "high"] },
      ],
      error: null,
    };
    data.defaults.codex = { model: "gpt-6.1-sol", effort: "ultra" };
    const ui = harness(closedState({ data }));
    await render(ui);
    const select = selectNamed("Codex model");
    select.value = "gpt-6.2-sol";
    await fire(select, "change");
    expect(ui.controller.setDefault).toHaveBeenCalledWith({ harness: "codex", model: "gpt-6.2-sol", effort: "low" });
  });

  it("disables the pending row and marks the busy sections", async () => {
    const ui = harness(closedState({ open: true, pending: true }));
    await render(ui);
    const models = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-section") === "models")[0];
    expect(models.getAttribute("aria-busy")).toBe("true");
    expect(buttonNamed("Refresh models").disabled).toBe(true);
    expect(selectNamed("Codex model").disabled).toBe(true);
    await act(async () => { ui.set({ pending: false, savingHarness: "codex" }); });
    const codex = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-harness") === "codex")[0];
    expect(codex.getAttribute("aria-busy")).toBe("true");
    expect(selectNamed("Codex model").disabled).toBe(true);
    expect(selectNamed("Claude model").disabled).toBe(false);
    const defaults = findAll(document.body as unknown as FakeNode, (el) => el.getAttribute("data-section") === "defaults")[0];
    expect(defaults.getAttribute("aria-busy")).toBe("true");
  });

  it("renders a 404 as a plain not-available message", async () => {
    const ui = harness(closedState({ open: true, data: null, error: "Model fleet is not available on this Bridge yet." }));
    await render(ui);
    expect(bodyText()).toContain("not available on this Bridge yet");
    expect(bodyText()).toContain("Update CLIs");
    expect(bodyText()).toContain("Models");
    expect(bodyText()).toContain("Defaults");
    expect(bodyText()).toContain("Never refreshed");
    expect(bodyText()).toContain("No changes yet");
    expect(findAll(document.body as unknown as FakeNode, (el) => el.tagName === "SELECT")).toHaveLength(0);
  });

  it("closes both controllers when the section unmounts", async () => {
    const ui = harness(closedState());
    await render(ui);
    expect(ui.controller.open).toHaveBeenCalled();
    await act(async () => root.render(<></>));
    expect(ui.controller.close).toHaveBeenCalled();
    expect(ui.cliUpdates.close).toHaveBeenCalled();
  });
});
