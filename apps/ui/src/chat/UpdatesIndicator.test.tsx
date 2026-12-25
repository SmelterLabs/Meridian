import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_IDS, type CliId, type CliUpdateRow, type CliUpdatesSnapshot } from "../transport/cliUpdates";
import { CliUpdatesController } from "../cliUpdates/controller";
import { MODEL_FLEET_HARNESSES, type ModelDefaultsHarness, type ModelFleetSnapshot } from "../transport/modelFleet";
import {
  SEEN_PROVIDER_MODELS_KEY,
  UpdatesIndicator,
  type UpdatesIndicatorClient,
} from "./UpdatesIndicator";

/* ------------------------------------------------------------------ */
/*  Lightweight DOM harness (matches CliUpdatesPanel.test.tsx)         */
/* ------------------------------------------------------------------ */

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
  contains(candidate: FakeNode | null): boolean {
    if (!candidate) return false;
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
    this.nodeValue = String(value);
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
  private attrs: Record<string, string> = {};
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
    this.attrs[key] = String(value);
    if (key === "class") this.className = String(value);
    if (key === "disabled") this.disabled = true;
  }
  getAttribute(key: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key]! : null;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
    if (key === "disabled") this.disabled = false;
  }
  getBoundingClientRect() {
    return { top: 700, bottom: 730, left: 8, right: 64, width: 56, height: 30 };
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
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

let docListeners = new Map<string, Set<(event: any) => void>>();

function installDom() {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  docListeners = new Map();
  const doc: any = {
    nodeType: 9,
    visibilityState: "visible",
    createElement: (tag: string) => Object.assign(new FakeElement(tag), { ownerDocument: doc }),
    createElementNS: (_ns: string, tag: string) => Object.assign(new FakeElement(tag), { ownerDocument: doc }),
    createTextNode: (text: string) => Object.assign(new FakeText(text), { ownerDocument: doc }),
    createComment: () => Object.assign(new FakeNode(), { nodeType: 8, ownerDocument: doc }),
    addEventListener: (type: string, fn: (event: any) => void) => {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event: any) => void) => {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: any) => {
      for (const fn of docListeners.get(event.type) ?? []) fn(event);
      return true;
    },
  };
  doc.documentElement = Object.assign(new FakeElement("html"), { ownerDocument: doc });
  doc.body = Object.assign(new FakeElement("body"), { ownerDocument: doc });
  doc.documentElement.appendChild(doc.body);
  doc.defaultView = {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: new MemoryStorage(),
    addEventListener: () => {},
    removeEventListener: () => {},
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    Node: FakeNode,
    document: doc,
  };
  (globalThis as any).document = doc;
  (globalThis as any).window = doc.defaultView;
  (globalThis as any).HTMLElement = FakeElement;
  (globalThis as any).HTMLIFrameElement = FakeElement;
  (globalThis as any).Node = FakeNode;
  return doc;
}

function allElements(root: FakeNode): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    if (node instanceof FakeElement) out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findButton(root: FakeNode, matcher: string | RegExp): FakeElement | undefined {
  return allElements(root).find((el) => {
    if (el.tagName !== "BUTTON") return false;
    const label = el.getAttribute("aria-label") ?? "";
    const text = el.textContent;
    if (typeof matcher === "string") return label === matcher || text.trim() === matcher;
    return matcher.test(label) || matcher.test(text);
  });
}

function findByRole(root: FakeNode, role: string): FakeElement | undefined {
  return allElements(root).find((el) => el.getAttribute("role") === role);
}

function clickElement(el: FakeElement) {
  el.dispatchEvent({
    type: "click",
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  });
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/* ------------------------------------------------------------------ */
/*  Fixtures                                                           */
/* ------------------------------------------------------------------ */

function makeCliSnapshot(
  overrides: Partial<Record<CliId, Partial<CliUpdateRow>>> = {},
  snapOverrides: Partial<CliUpdatesSnapshot> = {},
): CliUpdatesSnapshot {
  return {
    schema: "meridian-cli-updates/v1",
    checkedAt: "2026-12-08T12:00:00.000Z",
    running: false,
    jobId: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    rows: CLI_IDS.map((id) => ({
      id,
      name: id[0]!.toUpperCase() + id.slice(1),
      version: "1.0.0",
      previousVersion: null,
      latestVersion: "1.0.0",
      updateAvailable: false,
      installation: `C:/cli/${id}`,
      state: "ready",
      detail: "Ready to update",
      canUpdate: true,
      activeSessions: 0,
      ...overrides[id],
    })),
    ...snapOverrides,
  };
}

function makeFleetSnapshot(
  modelsByHarness: Partial<Record<ModelDefaultsHarness, { id: string; label: string }[]>> = {},
): ModelFleetSnapshot {
  const harnesses = {} as ModelFleetSnapshot["harnesses"];
  const defaults = {} as ModelFleetSnapshot["defaults"];
  for (const h of MODEL_FLEET_HARNESSES) {
    const models = (modelsByHarness[h] ?? [{ id: `${h}-default`, label: `${h} Default` }]).map((m) => ({
      ...m,
      efforts: null,
    }));
    harnesses[h] = { source: "live", models, error: null };
    defaults[h] = { model: models[0]!.id, effort: "medium" };
  }
  return {
    schema: "meridian-model-fleet/v1",
    refreshedAt: "2026-12-08T12:00:00.000Z",
    harnesses,
    defaults,
    lastChanges: [],
  };
}

function makeClient(overrides: Partial<UpdatesIndicatorClient> = {}): UpdatesIndicatorClient {
  return {
    getCliUpdates: vi.fn(async () => makeCliSnapshot()),
    refreshCliUpdates: vi.fn(async () => makeCliSnapshot()),
    runCliUpdates: vi.fn(async () => makeCliSnapshot()),
    getModelFleet: vi.fn(async () => makeFleetSnapshot()),
    refreshModelFleet: vi.fn(async () => makeFleetSnapshot()),
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe("UpdatesIndicator", () => {
  let doc: any;
  let container: FakeElement;
  let root: Root;
  let storage: MemoryStorage;

  beforeEach(() => {
    doc = installDom();
    storage = new MemoryStorage();
    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.restoreAllMocks();
  });

  it("stays hidden when there are 0 CLI updates and 0 new models, and seeds localStorage on first run", async () => {
    const client = makeClient({
      getCliUpdates: vi.fn(async () => makeCliSnapshot()),
      getModelFleet: vi.fn(async () =>
        makeFleetSnapshot({
          claude: [{ id: "claude-opus-4-6", label: "Claude Opus 4.6" }],
        }),
      ),
    });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    expect(client.getCliUpdates).toHaveBeenCalledTimes(1);
    expect(client.getModelFleet).toHaveBeenCalledTimes(1);
    expect(findButton(doc.body, /update/i)).toBeUndefined();

    const seededRaw = storage.getItem(SEEN_PROVIDER_MODELS_KEY);
    expect(seededRaw).not.toBeNull();
    const seeded = JSON.parse(seededRaw!);
    expect(seeded.seen).toHaveProperty("claude:claude-opus-4-6");
    expect(seeded.seededProviders).toHaveProperty("claude", true);
  });

  it("seeds per provider only on its first clean non-empty list so failed/empty harnesses do not flood later", async () => {
    const firstFleet = makeFleetSnapshot({
      claude: [{ id: "claude-opus-4-6", label: "Claude Opus 4.6" }],
    });
    // Simulate Codex starting in a failed static fallback and Grok starting empty
    firstFleet.harnesses.codex = {
      source: "static",
      models: [{ id: "codex-fallback", label: "Codex Fallback", efforts: null }],
      error: "CLI timed out",
    };
    firstFleet.harnesses.grok = { source: "live", models: [], error: null };

    const recoveredFleet = makeFleetSnapshot({
      claude: [{ id: "claude-opus-4-6", label: "Claude Opus 4.6" }],
      codex: [
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
        { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
      ],
      grok: [{ id: "grok-4.7", label: "Grok 4.7" }],
    });

    const getModelFleet = vi
      .fn<UpdatesIndicatorClient["getModelFleet"]>()
      .mockResolvedValueOnce(firstFleet)
      .mockResolvedValueOnce(recoveredFleet);

    const client = makeClient({ getModelFleet });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const afterFirst = JSON.parse(storage.getItem(SEEN_PROVIDER_MODELS_KEY)!);
    expect(afterFirst.seededProviders.claude).toBe(true);
    expect(afterFirst.seededProviders.codex).toBeUndefined();
    expect(afterFirst.seededProviders.grok).toBeUndefined();

    // Unmount and remount when Codex and Grok return live lists: they should seed cleanly, not flood as new
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    expect(findButton(doc.body, /update/i)).toBeUndefined();
    const afterRecover = JSON.parse(storage.getItem(SEEN_PROVIDER_MODELS_KEY)!);
    expect(afterRecover.seededProviders.codex).toBe(true);
    expect(afterRecover.seededProviders.grok).toBe(true);
    expect(afterRecover.seen).toHaveProperty("codex:gpt-6.2-sol");
    expect(afterRecover.seen).toHaveProperty("grok:grok-4.7");
  });

  it("fails silently on network/404 errors without breaking render", async () => {
    const client = makeClient({
      getCliUpdates: vi.fn(async () => {
        throw new Error("404 Not Found");
      }),
      getModelFleet: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    expect(container.childNodes).toHaveLength(0);
  });

  it("flags newly added provider models after seeding and clears them on dismiss or mark all seen", async () => {
    storage.setItem(
      SEEN_PROVIDER_MODELS_KEY,
      JSON.stringify({
        seen: {
          "claude:claude-opus-4-6": { id: "claude-opus-4-6", provider: "claude", label: "Claude Opus 4.6", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "codex:codex-default": { id: "codex-default", provider: "codex", label: "codex Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "grok:grok-default": { id: "grok-default", provider: "grok", label: "grok Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "antigravity:antigravity-default": { id: "antigravity-default", provider: "antigravity", label: "antigravity Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "opencode:opencode-default": { id: "opencode-default", provider: "opencode", label: "opencode Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "muse:muse-default": { id: "muse-default", provider: "muse", label: "muse Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
        },
        seededProviders: {
          claude: true,
          codex: true,
          grok: true,
          antigravity: true,
          opencode: true,
          muse: true,
        },
      }),
    );

    const client = makeClient({
      getModelFleet: vi.fn(async () =>
        makeFleetSnapshot({
          claude: [
            { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
            { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
          ],
          codex: [
            { id: "codex-default", label: "codex Default" },
            { id: "gpt-6.3-nova", label: "GPT-6.3 Nova" },
          ],
        }),
      ),
    });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const trigger = findButton(doc.body, "2 updates available");
    expect(trigger).toBeDefined();
    expect(trigger!.textContent).toContain("2");

    await act(async () => {
      clickElement(trigger!);
    });

    const dialog = findByRole(doc.body, "dialog");
    expect(dialog).toBeDefined();
    expect(dialog!.textContent).toContain("Sonnet 5");
    expect(dialog!.textContent).not.toContain("Claude Sonnet 5");
    expect(dialog!.textContent).toContain("GPT-6.3 Nova");

    // Dismiss one model
    const dismissOne = findButton(doc.body, "Dismiss Sonnet 5");
    expect(dismissOne).toBeDefined();
    await act(async () => {
      clickElement(dismissOne!);
    });
    expect(dialog!.textContent).not.toContain("Sonnet 5");
    expect(findButton(doc.body, "1 update available")).toBeDefined();
    expect(JSON.parse(storage.getItem(SEEN_PROVIDER_MODELS_KEY)!).seen).toHaveProperty("claude:claude-sonnet-5");

    // Mark all seen clears remaining models
    const markAll = findButton(doc.body, "Mark all seen");
    expect(markAll).toBeDefined();
    await act(async () => {
      clickElement(markAll!);
    });
    expect(dialog!.textContent).not.toContain("GPT-6.3 Nova");
    expect(dialog!.textContent).toContain("All caught up");
    expect(JSON.parse(storage.getItem(SEEN_PROVIDER_MODELS_KEY)!).seen).toHaveProperty("codex:gpt-6.3-nova");

    // Closing popover on Escape hides the button when count is 0
    await act(async () => {
      doc.dispatchEvent({ type: "keydown", key: "Escape", stopPropagation: () => {} });
    });
    expect(findByRole(doc.body, "dialog")).toBeUndefined();
    expect(findButton(doc.body, /update/i)).toBeUndefined();
  });

  it("combines CLI updates and new models, runs POST /cli-updates/run, polls to completion, and handles Recheck errors", async () => {
    storage.setItem(
      SEEN_PROVIDER_MODELS_KEY,
      JSON.stringify({
        seen: {
          "claude:claude-default": { id: "claude-default", provider: "claude", label: "claude Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "codex:codex-default": { id: "codex-default", provider: "codex", label: "codex Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "grok:grok-default": { id: "grok-default", provider: "grok", label: "grok Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "antigravity:antigravity-default": { id: "antigravity-default", provider: "antigravity", label: "antigravity Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "opencode:opencode-default": { id: "opencode-default", provider: "opencode", label: "opencode Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
          "muse:muse-default": { id: "muse-default", provider: "muse", label: "muse Default", firstSeenAt: "2026-12-01T00:00:00.000Z" },
        },
        seededProviders: {
          claude: true,
          codex: true,
          grok: true,
          antigravity: true,
          opencode: true,
          muse: true,
        },
      }),
    );

    const initialCli = makeCliSnapshot({
      claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true },
      codex: { version: "0.9.0", latestVersion: "0.10.0", updateAvailable: true },
    });
    const runningCli = makeCliSnapshot(
      {
        claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true, state: "running", detail: "Updating...", canUpdate: false },
        codex: { version: "0.9.0", latestVersion: "0.10.0", updateAvailable: true, canUpdate: false },
      },
      { running: true, jobId: "job-1" },
    );
    const doneCli = makeCliSnapshot(
      {
        claude: { version: "2.2.0", previousVersion: "2.1.0", latestVersion: "2.2.0", updateAvailable: false, state: "updated", detail: "Updated from 2.1.0 to 2.2.0" },
        codex: { version: "0.9.0", latestVersion: "0.10.0", updateAvailable: true },
      },
      { running: false, jobId: "job-1" },
    );

    const getCliUpdates = vi
      .fn<UpdatesIndicatorClient["getCliUpdates"]>()
      .mockResolvedValueOnce(initialCli)
      .mockResolvedValueOnce(initialCli)
      .mockResolvedValueOnce(doneCli);
    const runCliUpdates = vi.fn<UpdatesIndicatorClient["runCliUpdates"]>(async () => runningCli);
    const refreshCliUpdates = vi.fn<UpdatesIndicatorClient["refreshCliUpdates"]>(async () => {
      throw new Error("Registry offline");
    });
    const onOpenSettings = vi.fn();

    const client = makeClient({
      getCliUpdates,
      runCliUpdates,
      refreshCliUpdates,
      getModelFleet: vi.fn(async () =>
        makeFleetSnapshot({
          antigravity: [
            { id: "antigravity-default", label: "antigravity Default" },
            { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          ],
        }),
      ),
    });

    await act(async () => {
      root.render(
        <UpdatesIndicator
          client={client}
          storage={storage}
          pollIntervalMs={0}
          runningPollMs={10}
          onOpenSettings={onOpenSettings}
        />,
      );
    });
    await flushMicrotasks();

    // 2 CLI updates + 1 new model = 3 updates available
    const trigger = findButton(doc.body, "3 updates available");
    expect(trigger).toBeDefined();

    await act(async () => {
      clickElement(trigger!);
    });

    const dialog = findByRole(doc.body, "dialog")!;
    expect(dialog.textContent).toContain("2.1.0 → 2.2.0");
    expect(dialog.textContent).toContain("0.9.0 → 0.10.0");
    expect(findButton(doc.body, "Update all (2)")).toBeDefined();
    expect(dialog.textContent).toContain("Gemini 4 Neon");

    // Click Update Claude
    const updateClaude = findButton(doc.body, "Update Claude")!;
    await act(async () => {
      clickElement(updateClaude);
    });
    await flushMicrotasks();
    expect(runCliUpdates).toHaveBeenCalledWith(["claude"]);
    expect(dialog.textContent).toContain("Updating…");

    // Wait for runningPollMs (10ms) to poll doneCli
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await flushMicrotasks();

    expect(dialog.textContent).toContain("Updated to 2.2.0");
    expect(findButton(doc.body, "2 updates available")).toBeDefined();

    // Recheck surfaces error cleanly
    const recheckBtn = findButton(doc.body, "Recheck")!;
    await act(async () => {
      clickElement(recheckBtn);
    });
    await flushMicrotasks();

    expect(refreshCliUpdates).toHaveBeenCalledTimes(1);
    const alert = findByRole(doc.body, "alert");
    expect(alert).toBeDefined();
    expect(alert!.textContent).toContain("Registry offline");

    // Open Settings closes popover and invokes callback
    const settingsBtn = findButton(doc.body, "Open Settings")!;
    await act(async () => {
      clickElement(settingsBtn);
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(findByRole(doc.body, "dialog")).toBeUndefined();
  });

  it("re-arms progress polling after a transient poll error and recovers to Updated", async () => {
    const initialCli = makeCliSnapshot({
      claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true },
    });
    const runningCli = makeCliSnapshot(
      {
        claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true, state: "running", detail: "Updating...", canUpdate: false },
      },
      { running: true, jobId: "job-2" },
    );
    const doneCli = makeCliSnapshot(
      {
        claude: { version: "2.2.0", previousVersion: "2.1.0", latestVersion: "2.2.0", updateAvailable: false, state: "updated", detail: "Updated from 2.1.0 to 2.2.0" },
      },
      { running: false, jobId: "job-2" },
    );

    const getCliUpdates = vi
      .fn<UpdatesIndicatorClient["getCliUpdates"]>()
      .mockResolvedValueOnce(initialCli)
      .mockResolvedValueOnce(initialCli)
      .mockRejectedValueOnce(new Error("Transient network blip"))
      .mockResolvedValueOnce(doneCli);

    const client = makeClient({
      getCliUpdates,
      runCliUpdates: vi.fn(async () => runningCli),
    });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} runningPollMs={15} />);
    });
    await flushMicrotasks();

    await act(async () => {
      clickElement(findButton(doc.body, "1 update available")!);
    });
    await act(async () => {
      clickElement(findButton(doc.body, "Update Claude")!);
    });
    await flushMicrotasks();

    // First poll fails transiently and shows an alert, then re-arms
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await flushMicrotasks();
    expect(findByRole(doc.body, "alert")?.textContent).toContain("Transient network blip");

    // Second poll succeeds, clears the error, and completes the update
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    await flushMicrotasks();
    expect(findByRole(doc.body, "alert")).toBeUndefined();
    expect(findByRole(doc.body, "dialog")?.textContent).toContain("Updated to 2.2.0");
  });

  it("syncs immediately when Settings cliUpdatesController updates and refetches on visibilitychange", async () => {
    const outdatedCli = makeCliSnapshot({
      claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true },
    });
    const updatedCli = makeCliSnapshot({
      claude: { version: "2.2.0", previousVersion: "2.1.0", latestVersion: "2.2.0", updateAvailable: false, state: "updated" },
    });

    const sharedController = new CliUpdatesController({
      get: vi.fn(async () => updatedCli),
      refresh: vi.fn(async () => updatedCli),
      run: vi.fn(async () => updatedCli),
    });

    const getCliUpdates = vi
      .fn<UpdatesIndicatorClient["getCliUpdates"]>()
      .mockResolvedValueOnce(outdatedCli)
      .mockResolvedValueOnce(outdatedCli);

    const client = makeClient({ getCliUpdates });

    await act(async () => {
      root.render(
        <UpdatesIndicator
          client={client}
          cliController={sharedController}
          storage={storage}
          pollIntervalMs={0}
        />,
      );
    });
    await flushMicrotasks();

    expect(findButton(doc.body, "1 update available")).toBeDefined();

    // Returning to visible triggers a quiet refetch
    await act(async () => {
      doc.visibilityState = "visible";
      doc.dispatchEvent({ type: "visibilitychange" });
    });
    await flushMicrotasks();
    expect(getCliUpdates).toHaveBeenCalledTimes(2);

    // Settings -> Updates opens and receives an updated snapshot: indicator clears immediately
    await act(async () => {
      sharedController.open();
    });
    await flushMicrotasks();
    expect(findButton(doc.body, /update/i)).toBeUndefined();
    sharedController.close();
  });

  it("keeps Update pressable while another program uses the CLI, names the program, and never says to close it", async () => {
    const busyCli = makeCliSnapshot({
      codex: {
        version: "0.177.4",
        latestVersion: "0.178.0",
        updateAvailable: true,
        state: "ready",
        whenFree: true,
        detail: "In use by Code.exe. The update waits for a free moment.",
        blocker: { kind: "outside", program: "Code.exe", pid: 111228 },
        canUpdate: true,
      },
    });
    const unlockedCli = makeCliSnapshot({
      codex: {
        version: "0.177.4",
        latestVersion: "0.178.0",
        updateAvailable: true,
        state: "ready",
        detail: "Ready to update",
        canUpdate: true,
      },
    });

    const getCliUpdates = vi
      .fn<UpdatesIndicatorClient["getCliUpdates"]>()
      .mockResolvedValueOnce(busyCli)
      .mockResolvedValueOnce(busyCli)
      .mockResolvedValueOnce(unlockedCli);

    const client = makeClient({ getCliUpdates });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const trigger = findButton(doc.body, "1 update available")!;
    await act(async () => {
      clickElement(trigger);
    });
    await flushMicrotasks();

    const waitsBtn = findButton(doc.body, "Update when free Codex")!;
    expect(waitsBtn.disabled).toBe(false);
    // What uses it is on the row in words, with the process id only as a secondary detail.
    const inUseText = findByRole(doc.body, "dialog")!.textContent;
    expect(inUseText).toContain("In use by Code.exe. The update waits for a free moment.");
    expect(inUseText).toContain("Process ID 111228");
    expect(inUseText).not.toMatch(/External process|Close it|cmd\.exe/);

    // Close and reopen once the external process has exited
    await act(async () => {
      clickElement(trigger);
    });
    await act(async () => {
      clickElement(trigger);
    });
    await flushMicrotasks();

    const readyBtn = findButton(doc.body, "Update Codex")!;
    expect(readyBtn.disabled).toBe(false);
    expect(findByRole(doc.body, "dialog")!.textContent).not.toContain("In use by");
  });

  it("a press leads to a wait that is shown, with Cancel, never back to a button that is off", async () => {
    const inUse = makeCliSnapshot({
      codex: {
        version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true, whenFree: true,
        detail: "In use by Code.exe. The update waits for a free moment.", blocker: { kind: "outside", program: "Code.exe", pid: 4100 },
      },
    });
    const waiting = makeCliSnapshot({
      codex: {
        version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true, state: "waiting", canUpdate: false,
        detail: "Version 0.200.0 is downloaded and checked. Waiting for Code.exe to stop using Codex.",
        blocker: { kind: "outside", program: "Code.exe", pid: 4100 },
      },
    });
    const done = makeCliSnapshot({
      codex: { version: "0.200.0", previousVersion: "0.199.0", latestVersion: "0.200.0", updateAvailable: false, state: "updated", detail: "Updated from 0.199.0 to 0.200.0.", canUpdate: false },
    });
    let current = inUse;
    const client = makeClient({
      getCliUpdates: vi.fn(async () => current),
      runCliUpdates: vi.fn(async () => (current = waiting)),
      cancelCliUpdates: vi.fn(async () => (current = inUse)),
    });
    const { dialog } = await openWith(client, "1 update available", { waitingPollMs: 10 });

    await act(async () => {
      clickElement(findButton(doc.body, "Update when free Codex")!);
    });
    await flushMicrotasks();
    // The wait is said, it can be cancelled, and no Update button sits there switched off.
    expect(dialog.textContent).toContain("Version 0.200.0 is downloaded and checked. Waiting for Code.exe to stop using Codex.");
    expect(dialog.textContent).toContain("Waiting");
    expect(findButton(doc.body, "Cancel the Codex update")!.disabled).toBe(false);
    expect(findButton(doc.body, /^Update (when free )?Codex$/)).toBeUndefined();

    // The program lets go: the page, which keeps reading while a wait is on, shows the result by itself.
    current = done;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await flushMicrotasks();
    expect(dialog.textContent).toContain("Updated to 0.200.0");
    expect(findButton(doc.body, "Cancel the Codex update")).toBeUndefined();
  });

  it("updates a CLI that is swapped while in use with one quiet line, whatever runs on it", async () => {
    const quiet = "Running sessions keep the old version until they are started again.";
    const before = makeCliSnapshot({
      claude: { version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, whileInUse: true, detail: quiet, activeSessions: 2 },
    });
    const running = makeCliSnapshot({
      claude: { version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, whileInUse: true, state: "running", detail: "Downloading 2.1.358...", canUpdate: false },
    }, { running: true, jobId: "job" });
    const done = makeCliSnapshot({
      claude: {
        version: "2.1.358", previousVersion: "2.1.356", latestVersion: "2.1.358", updateAvailable: false, whileInUse: true, state: "updated",
        detail: "Updated from 2.1.356 to 2.1.358. Running sessions keep 2.1.356 until they are started again.", canUpdate: false,
      },
    });
    let current = before;
    const client = makeClient({
      getCliUpdates: vi.fn(async () => current),
      runCliUpdates: vi.fn(async () => { const shown = running; current = done; return shown; }),
    });
    const { dialog } = await openWith(client, "1 update available");

    // Two terminal tiles are open on it: the row says the one line and the button is simply Update.
    expect(dialog.textContent).toContain(quiet);
    expect(dialog.textContent).not.toMatch(/Close|In use|terminal tile/);
    const update = findButton(doc.body, "Update Claude")!;
    expect(update.disabled).toBe(false);
    await act(async () => {
      clickElement(update);
    });
    await flushMicrotasks();
    expect(dialog.textContent).toContain("Updating…");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await flushMicrotasks();
    expect(dialog.textContent).toContain("Updated to 2.1.358");
    expect(dialog.textContent).toContain(quiet);
    expect(findButton(doc.body, "Update Claude")).toBeUndefined();
  });

  async function openWith(client: UpdatesIndicatorClient, label: string | RegExp, props: { waitingPollMs?: number } = {}) {
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} runningPollMs={10} {...props} />);
    });
    await flushMicrotasks();
    const trigger = findButton(doc.body, label)!;
    expect(trigger).toBeDefined();
    await act(async () => {
      clickElement(trigger);
    });
    await flushMicrotasks();
    return { trigger, dialog: findByRole(doc.body, "dialog")! };
  }

  it("lists only CLIs with something to do, so the badge equals the listed updates", async () => {
    const snapshot = makeCliSnapshot({
      claude: { version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true },
      // Up to date, whatever is running on them: not listed, and never offered an update.
      codex: { version: "0.200.0", latestVersion: "0.200.0", updateAvailable: false, state: "current", detail: "Up to date", canUpdate: false },
      opencode: { version: "2.4.0", latestVersion: "2.4.0", updateAvailable: false, state: "current", detail: "Up to date", canUpdate: false },
    });
    const { dialog } = await openWith(makeClient({ getCliUpdates: vi.fn(async () => snapshot) }), "1 update available");

    const text = dialog.textContent;
    expect(text).toContain("CLI & model updates1");
    expect(text).toContain("Claude");
    expect(text).not.toContain("Codex");
    expect(text).not.toContain("Opencode");
    expect(text).not.toContain("Up to date");
    expect(findButton(doc.body, "Update Claude")).toBeDefined();
    expect(findButton(doc.body, "Update Codex")).toBeUndefined();
    expect(findButton(doc.body, "Update Opencode")).toBeUndefined();
    expect(findButton(doc.body, /^Update all/)).toBeUndefined();
  });

  it("shows a just-updated CLI as a result with no button, and drops it on Recheck and on the next opening", async () => {
    const before = makeCliSnapshot({
      claude: { version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true },
      codex: { version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true },
    });
    const done = makeCliSnapshot({
      claude: { version: "2.1.358", previousVersion: "2.1.356", latestVersion: "2.1.358", updateAvailable: false, state: "updated", detail: "Updated from 2.1.356 to 2.1.358", canUpdate: false },
      codex: { version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true },
    });
    // What a later check makes of the same CLI: current, or in use by something. Neither is an update.
    const later = makeCliSnapshot({
      claude: { version: "2.1.358", latestVersion: "2.1.358", updateAvailable: false, state: "current", detail: "Up to date", canUpdate: false },
      codex: { version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true },
    });
    let current = before;
    const client = makeClient({
      getCliUpdates: vi.fn(async () => current),
      runCliUpdates: vi.fn(async () => (current = done)),
      refreshCliUpdates: vi.fn(async () => (current = later)),
    });
    const { trigger, dialog } = await openWith(client, "2 updates available");

    await act(async () => {
      clickElement(findButton(doc.body, "Update Claude")!);
    });
    await flushMicrotasks();
    expect(dialog.textContent).toContain("Updated to 2.1.358");
    expect(findButton(doc.body, "Update Claude")).toBeUndefined();
    expect(findButton(doc.body, "1 update available")).toBeDefined();

    await act(async () => {
      clickElement(findButton(doc.body, "Recheck")!);
    });
    await flushMicrotasks();
    expect(dialog.textContent).not.toContain("Claude");
    expect(findButton(doc.body, "Update Codex")).toBeDefined();

    // The same on a new opening, without a recheck: an updated row is not carried over.
    current = done;
    await act(async () => {
      clickElement(trigger);
    });
    await act(async () => {
      clickElement(trigger);
    });
    await flushMicrotasks();
    const reopened = findByRole(doc.body, "dialog")!;
    expect(reopened.textContent).not.toContain("Claude");
    expect(reopened.textContent).toContain("Codex");
  });

  it("arms an update that Meridian's own replies hold up, shows what it waits for, and cancels it", async () => {
    const inUse = makeCliSnapshot({
      claude: {
        version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, whenFree: true,
        detail: "In use by 2 Meridian chats (1 replying, 1 idle).",
      },
    });
    const waiting = makeCliSnapshot({
      claude: {
        version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, state: "waiting", canUpdate: false,
        detail: "Waiting for 1 reply to finish. 1 new turn is waiting and starts after the update.",
      },
    });
    let current = inUse;
    const cancelCliUpdates = vi.fn(async () => (current = inUse));
    const client = makeClient({
      getCliUpdates: vi.fn(async () => current),
      runCliUpdates: vi.fn(async () => (current = waiting)),
      cancelCliUpdates,
    });
    const { dialog } = await openWith(client, "1 update available", { waitingPollMs: 10 });

    expect(dialog.textContent).toContain("In use by 2 Meridian chats (1 replying, 1 idle).");
    expect(dialog.textContent).not.toContain("External");
    const arm = findButton(doc.body, "Update when free Claude")!;
    expect(arm.disabled).toBe(false);
    expect(arm.textContent).toBe("Update when free");

    await act(async () => {
      clickElement(arm);
    });
    await flushMicrotasks();
    expect(client.runCliUpdates).toHaveBeenCalledWith(["claude"]);
    expect(dialog.textContent).toContain("Waiting for 1 reply to finish. 1 new turn is waiting and starts after the update.");
    expect(findButton(doc.body, /^Update/)).toBeUndefined();
    // Still counted: the update has not been installed yet.
    expect(findButton(doc.body, "1 update available")).toBeDefined();

    // It follows the wait without being asked.
    const reads = (client.getCliUpdates as ReturnType<typeof vi.fn>).mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 45));
    });
    expect((client.getCliUpdates as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(reads);

    await act(async () => {
      clickElement(findButton(doc.body, "Cancel the Claude update")!);
    });
    await flushMicrotasks();
    expect(cancelCliUpdates).toHaveBeenCalledWith(["claude"]);
    expect(findButton(doc.body, "Update when free Claude")).toBeDefined();
  });

  it("keeps a failed update listed with why it failed and a Retry", async () => {
    const failed = makeCliSnapshot({
      codex: {
        version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true, state: "failed",
        detail: "The update ended with an error (exit code 1). Nothing else was changed.",
      },
    });
    const client = makeClient({ getCliUpdates: vi.fn(async () => failed) });
    const { dialog } = await openWith(client, "1 update available");

    expect(dialog.textContent).toContain("The update ended with an error (exit code 1). Nothing else was changed.");
    const retry = findButton(doc.body, "Retry Codex")!;
    expect(retry.disabled).toBe(false);
    await act(async () => {
      clickElement(retry);
    });
    await flushMicrotasks();
    expect(client.runCliUpdates).toHaveBeenCalledWith(["codex"]);
  });

  it("says which Meridian terminal tile a CLI is open in, and Update all takes every CLI with an update", async () => {
    const snapshot = makeCliSnapshot({
      claude: { version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, whenFree: true, detail: "In use by 1 Meridian review." },
      codex: { version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true },
      opencode: {
        version: "2.3.0", latestVersion: "2.4.0", updateAvailable: true, whenFree: true, activeSessions: 1,
        detail: "Open in a Meridian terminal tile (storefront). The update waits for a free moment.", blocker: { kind: "tile" },
      },
    });
    const client = makeClient({ getCliUpdates: vi.fn(async () => snapshot) });
    const { dialog } = await openWith(client, "3 updates available");

    expect(dialog.textContent).toContain("Open in a Meridian terminal tile (storefront). The update waits for a free moment.");
    expect(findButton(doc.body, "Update when free Opencode")!.disabled).toBe(false);
    await act(async () => {
      clickElement(findButton(doc.body, "Update all (3)")!);
    });
    await flushMicrotasks();
    // The ones in use go too: each waits for its own free moment, by the same rule as its own button.
    expect(client.runCliUpdates).toHaveBeenCalledWith(["claude", "codex", "opencode"]);
  });
});
