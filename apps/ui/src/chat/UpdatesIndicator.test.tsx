import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_IDS, type CliId, type CliUpdateRow, type CliUpdatesSnapshot } from "../transport/cliUpdates";
import { CliUpdatesController } from "../cliUpdates/controller";
import type { NewModel } from "../transport/modelFleet";
import { PHONE_QUERY } from "../smallScreen";
import {
  SEEN_PROVIDER_MODELS_KEY,
  UpdatesIndicator,
  updateBlockedReason,
  updatesTriggerLabel,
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

const SONNET: NewModel = { provider: "claude", id: "claude-sonnet-5", label: "Claude Sonnet 5" };
const NOVA: NewModel = { provider: "codex", id: "gpt-6.3-nova", label: "GPT-6.3 Nova" };
const NEON: NewModel = { provider: "antigravity", id: "gemini-4-neon", label: "Gemini 4 Neon" };

/**
 * The Bridge's side of the new models, shared by every client made from it: one list of what nobody has
 * marked seen, as `seen-models.json` is one file for every browser that opens the install.
 */
function makeModelsBridge(initial: readonly NewModel[] = []) {
  const bridge = {
    unseen: [...initial],
    getNewModels: vi.fn(async () => [...bridge.unseen]),
    markModelsSeen: vi.fn(async (models: readonly NewModel[]) => {
      bridge.unseen = bridge.unseen.filter((left) => !models.some((seen) => seen.provider === left.provider && seen.id === left.id));
      return [...bridge.unseen];
    }),
  };
  return bridge;
}

function makeClient(overrides: Partial<UpdatesIndicatorClient> = {}): UpdatesIndicatorClient {
  return {
    getCliUpdates: vi.fn(async () => makeCliSnapshot()),
    refreshCliUpdates: vi.fn(async () => makeCliSnapshot()),
    runCliUpdates: vi.fn(async () => makeCliSnapshot()),
    getNewModels: vi.fn(async () => []),
    markModelsSeen: vi.fn(async () => []),
    refreshModelFleet: vi.fn(async () => undefined),
    ...overrides,
  };
}

/** What a browser from before the Bridge kept the list had saved: every provider read once, one model seen. */
const OLD_BROWSER_LIST = JSON.stringify({
  seen: { "claude:claude-opus-4-6": { id: "claude-opus-4-6", provider: "claude", label: "Claude Opus 4.6", firstSeenAt: "2026-12-01T00:00:00.000Z" } },
  seededProviders: { claude: true, codex: true, grok: true, antigravity: true, opencode: true, muse: true },
});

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

  it("stays hidden with 0 CLI updates and 0 new models, and drops the list an earlier version kept in this browser", async () => {
    // The old list would have announced every model it did not hold. The Bridge says none is new.
    storage.setItem(SEEN_PROVIDER_MODELS_KEY, OLD_BROWSER_LIST);
    const client = makeClient();

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    expect(client.getCliUpdates).toHaveBeenCalledTimes(1);
    expect(client.getNewModels).toHaveBeenCalledTimes(1);
    expect(findButton(doc.body, /update|model/i)).toBeUndefined();
    expect(storage.getItem(SEEN_PROVIDER_MODELS_KEY)).toBeNull();
  });

  it("announces nothing from the browser's old list when the Bridge cannot say what is new", async () => {
    storage.setItem(SEEN_PROVIDER_MODELS_KEY, OLD_BROWSER_LIST);
    const client = makeClient({
      getNewModels: vi.fn(async () => {
        throw new Error("The new models could not be read (HTTP 404).");
      }),
    });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    expect(container.childNodes).toHaveLength(0);
    // Kept until a Bridge that keeps the list has answered; it is read by nothing meanwhile.
    expect(storage.getItem(SEEN_PROVIDER_MODELS_KEY)).toBe(OLD_BROWSER_LIST);
  });

  it("fails silently on network/404 errors without breaking render", async () => {
    const client = makeClient({
      getCliUpdates: vi.fn(async () => {
        throw new Error("404 Not Found");
      }),
      getNewModels: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    expect(container.childNodes).toHaveLength(0);
  });

  it("counts only CLI updates in the badge: new models are a dot and a heading of their own", async () => {
    expect(updatesTriggerLabel(0, 0)).toBe("Updates");
    expect(updatesTriggerLabel(1, 0)).toBe("1 update available");
    expect(updatesTriggerLabel(2, 1)).toBe("2 updates available, 1 new model");
    expect(updatesTriggerLabel(0, 3)).toBe("3 new models");

    // Ten things to tell: two CLI updates and eight new models. The number is two.
    const eight = Array.from({ length: 8 }, (_, n): NewModel => ({ provider: "opencode", id: `local-${n}`, label: `Local ${n}` }));
    const client = makeClient({
      getCliUpdates: vi.fn(async () => makeCliSnapshot({
        claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true },
        codex: { version: "0.9.0", latestVersion: "0.10.0", updateAvailable: true },
        // Listed, since it failed, but not an update that is available: it is not counted.
        grok: { state: "failed", detail: "The update ended with an error.", updateAvailable: false },
      })),
      getNewModels: makeModelsBridge(eight).getNewModels,
    });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const trigger = findButton(container, "2 updates available, 8 new models")!;
    expect(trigger).toBeDefined();
    const badge = allElements(trigger).find((el) => el.className === "project-chat-updates-badge")!;
    expect(badge.textContent).toBe("2");
    expect(allElements(trigger).some((el) => el.className === "project-chat-updates-dot")).toBe(true);

    await act(async () => {
      clickElement(trigger);
    });
    const dialog = findByRole(doc.body, "dialog")!;
    expect(dialog.textContent).toContain("CLI & model updates2");
    const sections = allElements(dialog).filter((el) => el.tagName === "SECTION").map((el) => el.getAttribute("aria-label"));
    expect(sections).toEqual(["CLI updates", "New models"]);
    const models = allElements(dialog).find((el) => el.getAttribute("aria-label") === "New models")!;
    expect(allElements(models).filter((el) => el.tagName === "LI")).toHaveLength(8);
  });

  it("shows new models alone as a dot with no number, and marks them seen on the Bridge", async () => {
    const bridge = makeModelsBridge([SONNET, NOVA]);
    const client = makeClient({ getNewModels: bridge.getNewModels, markModelsSeen: bridge.markModelsSeen });

    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const trigger = findButton(doc.body, "2 new models")!;
    expect(trigger).toBeDefined();
    expect(allElements(trigger).some((el) => el.className === "project-chat-updates-badge")).toBe(false);
    expect(allElements(trigger).some((el) => el.className === "project-chat-updates-dot")).toBe(true);

    await act(async () => {
      clickElement(trigger);
    });

    const dialog = findByRole(doc.body, "dialog")!;
    expect(dialog.textContent).toContain("Sonnet 5");
    expect(dialog.textContent).not.toContain("Claude Sonnet 5");
    expect(dialog.textContent).toContain("GPT-6.3 Nova");

    // Dismiss one model: the Bridge is told which, and says what is left.
    await act(async () => {
      clickElement(findButton(doc.body, "Dismiss Sonnet 5")!);
    });
    await flushMicrotasks();
    expect(bridge.markModelsSeen).toHaveBeenCalledWith([SONNET]);
    const listed = () => allElements(dialog).filter((el) => el.tagName === "LI").map((el) => el.textContent);
    expect(listed()).toEqual(["GPT-6.3 NovaCodexgpt-6.3-nova"]);
    expect(findByRole(doc.body, "status")!.textContent).toBe("Sonnet 5 marked as seen.");
    expect(findButton(doc.body, "1 new model")).toBeDefined();

    // Mark all seen clears the rest
    await act(async () => {
      clickElement(findButton(doc.body, "Mark all seen")!);
    });
    await flushMicrotasks();
    expect(bridge.markModelsSeen).toHaveBeenLastCalledWith([NOVA]);
    expect(listed()).toEqual([]);
    expect(dialog.textContent).toContain("All caught up");
    expect(bridge.unseen).toEqual([]);

    // Closing popover on Escape hides the button when there is nothing left
    await act(async () => {
      doc.dispatchEvent({ type: "keydown", key: "Escape", stopPropagation: () => {} });
    });
    expect(findByRole(doc.body, "dialog")).toBeUndefined();
    expect(findButton(doc.body, /update|model/i)).toBeUndefined();
  });

  it("keeps a model listed and says why when the Bridge could not mark it seen", async () => {
    const bridge = makeModelsBridge([SONNET]);
    let release!: () => void;
    const markModelsSeen = vi.fn<UpdatesIndicatorClient["markModelsSeen"]>(() => new Promise((_resolve, reject) => {
      release = () => reject(new Error("The models could not be marked seen. Try again."));
    }));
    const client = makeClient({ getNewModels: bridge.getNewModels, markModelsSeen });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();
    await act(async () => {
      clickElement(findButton(doc.body, "1 new model")!);
    });
    await act(async () => {
      clickElement(findButton(doc.body, "Mark all seen")!);
    });
    // The press answers at once, before the Bridge does.
    expect(findButton(doc.body, "Marking…")!.disabled).toBe(true);
    await act(async () => {
      release();
    });
    await flushMicrotasks();
    expect(findByRole(doc.body, "alert")!.textContent).toBe("The models could not be marked seen. Try again.");
    expect(findByRole(doc.body, "dialog")!.textContent).toContain("Sonnet 5");
    expect(findButton(doc.body, "Mark all seen")!.disabled).toBe(false);
  });

  it("shows two devices of one install the same number, and a model marked seen on one is gone from the other", async () => {
    const bridge = makeModelsBridge([SONNET, NOVA]);
    const cli = makeCliSnapshot({ claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true } });
    const device = () => makeClient({
      getCliUpdates: vi.fn(async () => cli),
      getNewModels: bridge.getNewModels,
      markModelsSeen: bridge.markModelsSeen,
    });
    // The phone's browser still holds its own old list; the PC's holds none. Neither list is read.
    const phoneStorage = new MemoryStorage();
    phoneStorage.setItem(SEEN_PROVIDER_MODELS_KEY, OLD_BROWSER_LIST);
    const phone = doc.createElement("div");
    doc.body.appendChild(phone);
    const phoneRoot = createRoot(phone as unknown as HTMLElement);
    await act(async () => {
      root.render(<UpdatesIndicator client={device()} storage={storage} pollIntervalMs={0} />);
      phoneRoot.render(<UpdatesIndicator client={device()} storage={phoneStorage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const same = "1 update available, 2 new models";
    expect(findButton(container, same)).toBeDefined();
    expect(findButton(phone, same)).toBeDefined();
    expect(phoneStorage.getItem(SEEN_PROVIDER_MODELS_KEY)).toBeNull();

    // On the PC: open the list and mark the models seen.
    await act(async () => {
      clickElement(findButton(container, same)!);
    });
    await act(async () => {
      clickElement(findButton(doc.body, "Mark all seen")!);
    });
    await flushMicrotasks();
    expect(findButton(container, "1 update available")).toBeDefined();

    // The phone looks again when it comes back to the front: same number, and nothing new.
    await act(async () => {
      doc.dispatchEvent({ type: "visibilitychange" });
    });
    await flushMicrotasks();
    expect(findButton(phone, "1 update available")).toBeDefined();
    expect(findButton(phone, same)).toBeUndefined();

    await act(async () => {
      phoneRoot.unmount();
    });
  });

  it("opens on a phone as a sheet resting on the bottom bar, wherever the button is, and closes again", async () => {
    // A 384 by 832 phone whose bar along the bottom starts at 780.
    doc.defaultView.innerWidth = 384;
    doc.defaultView.innerHeight = 832;
    doc.defaultView.matchMedia = (query: string) => ({ matches: query === PHONE_QUERY });
    doc.querySelector = (selector: string) =>
      selector === ".phone-pane-bar" ? { getBoundingClientRect: () => ({ top: 780, bottom: 832, height: 52 }) } : null;
    const client = makeClient({
      getCliUpdates: vi.fn(async () => makeCliSnapshot({ claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true } })),
    });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();

    const trigger = findButton(doc.body, "1 update available")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      clickElement(trigger);
    });
    const sheet = findByRole(doc.body, "dialog")!;
    expect(sheet).toBeDefined();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(sheet.getAttribute("data-sheet")).toBe("true");
    // From the left edge, its bottom on the bar's top: 832 - 780 above the bottom of the screen.
    expect(sheet.style).toMatchObject({ left: "0px", bottom: "52px" });
    // Rendered on the body, not inside the scrolling task list.
    expect(sheet.parentNode).toBe(doc.body);

    // The tap that opened it does not close it: the press lands on the button, not outside.
    await act(async () => {
      doc.dispatchEvent({ type: "mousedown", target: trigger });
    });
    expect(findByRole(doc.body, "dialog")).toBeDefined();

    await act(async () => {
      clickElement(findButton(doc.body, "Close updates")!);
    });
    expect(findByRole(doc.body, "dialog")).toBeUndefined();
    // And a second tap opens it again.
    await act(async () => {
      clickElement(findButton(doc.body, "1 update available")!);
    });
    expect(findByRole(doc.body, "dialog")!.getAttribute("data-sheet")).toBe("true");
    // A press anywhere else puts it away.
    await act(async () => {
      doc.dispatchEvent({ type: "mousedown", target: doc.body });
    });
    expect(findByRole(doc.body, "dialog")).toBeUndefined();
  });

  it("stays beside its button on a wider screen", async () => {
    const client = makeClient({
      getCliUpdates: vi.fn(async () => makeCliSnapshot({ claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true } })),
    });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();
    await act(async () => {
      clickElement(findButton(doc.body, "1 update available")!);
    });
    const popover = findByRole(doc.body, "dialog")!;
    expect(popover.getAttribute("data-sheet")).toBeNull();
    expect(popover.style).toMatchObject({ left: "8px", bottom: "108px" });
  });

  it("answers a press on Update and on Recheck at once, and says what Recheck found", async () => {
    const available = makeCliSnapshot({ claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true } });
    let started!: (snapshot: CliUpdatesSnapshot) => void;
    const runCliUpdates = vi.fn<UpdatesIndicatorClient["runCliUpdates"]>(() => new Promise((resolve) => {
      started = resolve;
    }));
    const client = makeClient({
      getCliUpdates: vi.fn(async () => available),
      refreshCliUpdates: vi.fn(async () => available),
      runCliUpdates,
    });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();
    await act(async () => {
      clickElement(findButton(doc.body, "1 update available")!);
    });

    await act(async () => {
      clickElement(findButton(doc.body, "Recheck")!);
    });
    await flushMicrotasks();
    expect(client.refreshModelFleet).toHaveBeenCalledTimes(1);
    expect(findByRole(doc.body, "status")!.textContent).toBe("Checked: 1 CLI update available.");

    await act(async () => {
      clickElement(findButton(doc.body, "Update Claude")!);
    });
    // Before the Bridge has answered, the pressed button already says the update is starting.
    const pressed = findButton(doc.body, "Update Claude")!;
    expect(pressed.textContent).toBe("Starting…");
    expect(pressed.disabled).toBe(true);
    await act(async () => {
      started(makeCliSnapshot({ claude: { version: "2.2.0", previousVersion: "2.1.0", latestVersion: "2.2.0", updateAvailable: false, state: "updated", detail: "Updated from 2.1.0 to 2.2.0" } }));
    });
    await flushMicrotasks();
    expect(findByRole(doc.body, "dialog")!.textContent).toContain("Updated to 2.2.0");
  });

  it("forgets the last notice and error when the list is closed, whichever way it was closed", async () => {
    const available = makeCliSnapshot({ claude: { version: "2.1.0", latestVersion: "2.2.0", updateAvailable: true } });
    const refreshCliUpdates = vi.fn<UpdatesIndicatorClient["refreshCliUpdates"]>()
      .mockResolvedValueOnce(available)
      .mockRejectedValueOnce(new Error("Registry offline"))
      .mockResolvedValueOnce(available);
    const client = makeClient({ getCliUpdates: vi.fn(async () => available), refreshCliUpdates });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();
    const open = async () => {
      await act(async () => {
        clickElement(findButton(doc.body, "1 update available")!);
      });
    };
    const recheck = async () => {
      await act(async () => {
        clickElement(findButton(doc.body, "Recheck")!);
      });
      await flushMicrotasks();
    };

    // A notice, then closed with the X.
    await open();
    await recheck();
    expect(findByRole(doc.body, "status")).toBeDefined();
    await act(async () => {
      clickElement(findButton(doc.body, "Close updates")!);
    });
    await open();
    expect(findByRole(doc.body, "status")).toBeUndefined();

    // An error, then closed with Escape.
    await recheck();
    expect(findByRole(doc.body, "alert")!.textContent).toBe("Registry offline");
    await act(async () => {
      doc.dispatchEvent({ type: "keydown", key: "Escape", stopPropagation: () => {} });
    });
    await open();
    expect(findByRole(doc.body, "alert")).toBeUndefined();

    // A notice, then closed by a press outside.
    await recheck();
    expect(findByRole(doc.body, "status")).toBeDefined();
    await act(async () => {
      doc.dispatchEvent({ type: "mousedown", target: doc.body });
    });
    await open();
    expect(findByRole(doc.body, "status")).toBeUndefined();
    expect(findByRole(doc.body, "alert")).toBeUndefined();
  });

  it("says why an update cannot run, also when the Bridge gave no reason", async () => {
    const row = makeCliSnapshot({
      claude: { updateAvailable: true, latestVersion: "2.2.0", canUpdate: false, state: "busy", detail: "" },
      codex: { updateAvailable: true, latestVersion: "0.10.0", canUpdate: false, state: "busy", detail: "In use by codex.exe, outside Meridian. Close it, then update." },
      grok: { updateAvailable: true, latestVersion: "1.9.4" },
      muse: { updateAvailable: false },
    }).rows;
    const by = (id: CliId) => row.find((entry) => entry.id === id)!;
    expect(updateBlockedReason(by("claude"), false)).toBe("This update cannot run from here. Open Settings for the details.");
    // The Bridge's own reason is on the row already: it is not said twice.
    expect(updateBlockedReason(by("codex"), false)).toBeNull();
    expect(updateBlockedReason(by("grok"), false)).toBeNull();
    expect(updateBlockedReason(by("grok"), true)).toBe("Waiting for the update that is running to finish.");
    expect(updateBlockedReason(by("codex"), true)).toBe("Waiting for the update that is running to finish.");
    expect(updateBlockedReason(by("muse"), true)).toBeNull();

    const client = makeClient({ getCliUpdates: vi.fn(async () => makeCliSnapshot({ claude: by("claude"), codex: by("codex") })) });
    await act(async () => {
      root.render(<UpdatesIndicator client={client} storage={storage} pollIntervalMs={0} />);
    });
    await flushMicrotasks();
    await act(async () => {
      clickElement(findButton(doc.body, "2 updates available")!);
    });
    const text = findByRole(doc.body, "dialog")!.textContent;
    expect(text).toContain("This update cannot run from here. Open Settings for the details.");
    expect(text).toContain("In use by codex.exe, outside Meridian. Close it, then update.");
    expect(findButton(doc.body, "Update Claude")!.disabled).toBe(true);
  });

  it("combines CLI updates and new models, runs POST /cli-updates/run, polls to completion, and handles Recheck errors", async () => {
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
      getNewModels: makeModelsBridge([NEON]).getNewModels,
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

    // 2 CLI updates and 1 new model: the number is the 2
    const trigger = findButton(doc.body, "2 updates available, 1 new model");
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
    // The other update has to wait for this one, and its row says so.
    expect(dialog.textContent).toContain("Waiting for the update that is running to finish.");

    // Wait for runningPollMs (10ms) to poll doneCli
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await flushMicrotasks();

    expect(dialog.textContent).toContain("Updated to 2.2.0");
    expect(findButton(doc.body, "1 update available, 1 new model")).toBeDefined();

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
