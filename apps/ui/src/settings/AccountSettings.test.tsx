import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountRevisionConflictError,
  type AccountServiceTruth,
  type SavedAccountPolicy,
} from "./accountClient";
import {
  AccountSettings,
  type AccountSettingsServices,
} from "./AccountSettings";
import { getFocusableElements } from "../components/useModalFocus";
import type {
  AccountPolicyDocument,
  PublicAccount,
} from "./harnessTypes";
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

type StoredListener = { listener: (event: any) => void; capture: boolean };

class FakeElement extends FakeNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = {};
  dataset: Record<string, string> = {};
  className = "";
  title = "";
  value = "";
  name = "";
  type = "";
  checked = false;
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

  get isConnected(): boolean {
    return !!this.ownerDocument?.documentElement?.contains(this);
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
    if (key === "value" && !(key in this.attrs)) return this.value;
    if (key === "name" && !(key in this.attrs)) return this.name;
    if (key === "type" && !(key in this.attrs)) return this.type;
    return this.attrs[key] ?? null;
  }

  removeAttribute(key: string) {
    delete this.attrs[key];
    if (key === "disabled") this.disabled = false;
  }

  hasAttribute(key: string) {
    return key in this.attrs;
  }

  querySelectorAll(selector: string) {
    const descendants = walk(this, (element) => element !== this);
    if (selector.startsWith("input")) {
      return descendants.filter((element) => element.tagName === "INPUT");
    }
    return descendants;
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
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
}

class FakeHTMLElement extends FakeElement {}
class FakeHTMLIFrameElement extends FakeHTMLElement {}

type ListenerMap = Map<string, Set<(event: any) => void>>;

function eventTarget(listeners: ListenerMap) {
  return {
    addEventListener(type: string, listener: (event: any) => void) {
      const entries = listeners.get(type) ?? new Set();
      entries.add(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: any) {
      for (const listener of listeners.get(event.type) ?? []) listener(event);
      return !event.defaultPrevented;
    },
  };
}

function installDom(storageSet: (key: string, value: string) => void) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const documentListeners: ListenerMap = new Map();
  const windowListeners: ListenerMap = new Map();
  const docEvents = eventTarget(documentListeners);
  const winEvents = eventTarget(windowListeners);
  const doc: any = {
    nodeType: 9,
    ...docEvents,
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
      const element = new FakeHTMLElement("fragment");
      element.ownerDocument = doc;
      return element;
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
    documentElement: null,
    body: null,
    head: null,
    defaultView: null,
  };
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.head = doc.createElement("head");
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  const storage: Storage = {
    length: 0,
    clear: vi.fn(),
    getItem: vi.fn(() => null),
    key: vi.fn(() => null),
    removeItem: vi.fn(),
    setItem: storageSet,
  };
  const win: any = {
    ...winEvents,
    document: doc,
    localStorage: storage,
    sessionStorage: storage,
    navigator: { userAgent: "node" },
    location: { href: "http://localhost/" },
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  (globalThis as any).HTMLElement = FakeHTMLElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;

  const container = doc.createElement("div") as FakeElement;
  doc.body.appendChild(container);
  return { container, doc, win, documentListeners, windowListeners };
}

function walk(node: FakeNode, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const own = node instanceof FakeElement && predicate(node) ? [node] : [];
  return own.concat(node.childNodes.flatMap((child) => walk(child, predicate)));
}

function byAttr(container: FakeNode, name: string, value: string): FakeElement {
  const found = walk(container, (element) => String(element.getAttribute(name)) === value)[0];
  if (!found) throw new Error(`Missing [${name}=${value}]`);
  return found;
}

function byTestId(container: FakeNode, id: string): FakeElement {
  return byAttr(container, "data-testid", id);
}

async function dispatch(element: FakeElement, type: string) {
  const event: any = {
    type,
    bubbles: true,
    cancelable: true,
    target: element,
    currentTarget: null,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.cancelBubble = true; },
  };
  await act(async () => element.dispatchEvent(event));
}

async function click(element: FakeElement) {
  await dispatch(element, "click");
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function policy(revision = 7, enabled = false): AccountPolicyDocument {
  return {
    schemaVersion: 1,
    revision,
    enabled,
    policies: [
      {
        provider: "codex",
        primary: "codex_personal",
        fallbackOrder: ["codex_work_1"],
        automaticFallback: true,
      },
      {
        provider: "claude",
        primary: "claude_personal_2",
        fallbackOrder: [],
        automaticFallback: false,
      },
    ],
  };
}

const accounts: PublicAccount[] = [
  {
    id: "codex_personal",
    provider: "codex",
    label: "Personal",
    state: "ready",
    checkedAt: "2026-09-07T08:00:00.000Z",
    resetAt: null,
    identityVerified: true,
  },
  {
    id: "codex_work_1",
    provider: "codex",
    label: "Work1",
    state: "exhausted",
    checkedAt: "2026-09-07T08:01:00.000Z",
    resetAt: "2026-09-08T17:30:00.000Z",
    identityVerified: true,
  },
  {
    id: "claude_personal",
    provider: "claude",
    label: "Personal",
    state: "ready",
    checkedAt: "2026-09-07T08:02:00.000Z",
    resetAt: null,
    identityVerified: true,
  },
  {
    id: "claude_personal_2",
    provider: "claude",
    label: "Personal 2",
    state: "unknown",
    checkedAt: null,
    resetAt: null,
    identityVerified: false,
  },
  {
    id: "claude_work",
    provider: "claude",
    label: "Work",
    state: "login_required",
    checkedAt: null,
    resetAt: null,
    identityVerified: false,
  },
  {
    id: "claude_work_2",
    provider: "claude",
    label: "Work 2",
    state: "login_required",
    checkedAt: null,
    resetAt: null,
    identityVerified: false,
  },
];

function truth(revision = 7, enabled = false): AccountServiceTruth {
  return { policy: policy(revision, enabled), accounts };
}

function services(
  load = vi.fn(async (_signal: AbortSignal) => truth()),
  save = vi.fn(async ({ policy: next }: Parameters<AccountSettingsServices["save"]>[0]) => ({
    policy: { ...next, revision: next.revision + 1 },
    applies: "next_turn" as const,
  })),
): AccountSettingsServices {
  return { load, save };
}

let root: Root | null = null;
let storageSet: ReturnType<typeof vi.fn<(key: string, value: string) => void>>;

beforeEach(() => {
  storageSet = vi.fn<(key: string, value: string) => void>();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

async function mount(
  props: Partial<React.ComponentProps<typeof AccountSettings>> = {},
) {
  const dom = installDom(storageSet);
  root = createRoot(dom.container as any);
  const merged = {
    open: true,
    harness: "codex" as const,
    onClose: vi.fn(),
    services: services(),
    ...props,
  };
  await act(async () => root?.render(<AccountSettings {...merged} />));
  return { ...dom, props: merged };
}

describe("AccountSettings", () => {
  it("renders and fetches nothing while closed, without stealing composer focus", async () => {
    const service = services();
    const { container, doc } = await mount({ open: false, services: service });
    const composer = doc.createElement("textarea") as FakeElement;
    doc.body.appendChild(composer);
    composer.focus();

    await settle();

    expect(container.textContent).toBe("");
    expect(service.load).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(composer);
  });

  it("loads one global disabled-by-default panel and renders all six truthful rows", async () => {
    const pending = deferred<AccountServiceTruth>();
    const { container } = await mount({
      services: services(vi.fn(() => pending.promise)),
    });
    expect(container.textContent).toContain("Loading Meridian chat accounts");
    pending.resolve(truth());
    await settle();

    expect(byAttr(container, "role", "dialog").getAttribute("aria-modal")).toBe("true");
    expect(container.textContent).toContain("Applies to all Meridian Codex/Claude chat tiles");
    expect(container.textContent).toContain("Routing is off. Existing chat account behavior stays unchanged.");
    expect(container.textContent).toContain("Opened from a Codex tile");
    expect(walk(container, (element) => element.className.includes("account-settings-account-row"))).toHaveLength(6);
    expect(container.textContent).toContain("PersonalIdentity verifiedReady");
    expect(container.textContent).toContain("Work1Identity verifiedExhausted");
    expect(container.textContent).toContain("Resets Sep 8, 12:30 PM");
    expect(container.textContent).toContain("Personal 2Selected · identity unverifiedUnknown");
    expect(container.textContent).toContain("WorkIdentity unknownLogin required");
    expect(byTestId(container, "account-row-claude_personal_2").className).toContain("is-unavailable");
    expect(byTestId(container, "account-row-claude_work").className).toContain("is-unavailable");
  });

  it("renders the rail-initiated panel without an originating tile or origin line", async () => {
    const { container } = await mount({ harness: undefined });
    await settle();

    const panel = byAttr(container, "role", "dialog");
    expect(panel).toBeTruthy();
    expect(panel.getAttribute("data-initiating-harness")).toBeNull();
    expect(container.textContent).not.toContain("Opened from a");
    // Everything else still renders when no harness is given.
    expect(container.textContent).toContain("Applies to all Meridian Codex/Claude chat tiles");
    expect(
      walk(container, (element) => element.className.includes("account-settings-account-row")),
    ).toHaveLength(6);
    expect(byTestId(container, "account-settings-close")).toBeTruthy();
  });

  it("lets either verified Codex account become primary and saves the other as fallback", async () => {
    const save = vi.fn(async ({ policy: next }: Parameters<AccountSettingsServices["save"]>[0]) => ({
      policy: { ...next, revision: next.revision + 1 },
      applies: "next_turn" as const,
    }));
    const switchableAccounts = accounts.map((account) =>
      account.id === "codex_work_1" ? { ...account, state: "ready" as const } : account,
    );
    const { container } = await mount({
      services: services(vi.fn(async () => ({ policy: policy(), accounts: switchableAccounts })), save),
    });
    await settle();

    const personal = byTestId(container, "codex-primary");
    const work1 = byTestId(container, "codex-primary-work1");
    expect(personal.checked).toBe(true);
    expect(personal.disabled).toBe(false);
    expect(work1.disabled).toBe(false);

    work1.checked = true;
    await click(work1);
    await click(byTestId(container, "account-settings-save"));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        policies: expect.arrayContaining([expect.objectContaining({
          provider: "codex",
          primary: "codex_work_1",
          fallbackOrder: ["codex_personal"],
        })]),
      }),
    }));

    personal.checked = true;
    await click(personal);
    await click(byTestId(container, "account-settings-save"));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        policies: expect.arrayContaining([expect.objectContaining({
          provider: "codex",
          primary: "codex_personal",
          fallbackOrder: ["codex_work_1"],
        })]),
      }),
    }));
  });

  it("says a changed pick is not saved yet and keeps it when the window regains focus", async () => {
    const switchableAccounts = accounts.map((account) =>
      account.id === "codex_work_1" ? { ...account, state: "ready" as const } : account,
    );
    const load = vi.fn(async () => ({ policy: policy(), accounts: switchableAccounts }));
    const { container, win } = await mount({ services: services(load) });
    await settle();
    expect(container.textContent).not.toContain("Not saved yet");

    const work1 = byTestId(container, "codex-primary-work1");
    work1.checked = true;
    await click(work1);
    expect(byTestId(container, "account-settings-unsaved").textContent).toContain("Not saved yet");
    expect(container.textContent).toContain("Close without saving");

    // Switching to another window and back reloads the saved policy; the pick stays.
    await act(async () => win.dispatchEvent({ type: "focus" }));
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(byTestId(container, "codex-primary-work1").checked).toBe(true);
    expect(container.textContent).toContain("Not saved yet");
  });


  it("disables an unverified Codex account and names the current fallback", async () => {
    const unverified = accounts.map((account) =>
      account.id === "codex_work_1"
        ? { ...account, state: "ready" as const, identityVerified: false }
        : account,
    );
    const first = await mount({
      services: services(vi.fn(async () => ({ policy: policy(), accounts: unverified }))),
    });
    await settle();
    expect(byTestId(first.container, "codex-primary-work1").disabled).toBe(true);
    expect(first.container.textContent).toContain("Choose the primary account. Launches use only the primary");
    expect(first.container.textContent).toContain("Automatic fallback to Work1 is unavailable");

    await act(async () => root?.unmount());
    root = null;
    const workPrimary = policy();
    workPrimary.policies[0] = {
      ...workPrimary.policies[0],
      primary: "codex_work_1",
      fallbackOrder: ["codex_personal"],
    };
    const second = await mount({
      services: services(vi.fn(async () => ({
        policy: workPrimary,
        accounts: accounts.map((account) =>
          account.id === "codex_work_1" ? { ...account, state: "ready" as const } : account,
        ),
      }))),
    });
    await settle();
    expect(byTestId(second.container, "codex-primary-work1").checked).toBe(true);
    expect(second.container.textContent).toContain("Automatic fallback to Personal is unavailable");
  });

  it("keeps the Claude group manual and unchanged", async () => {
    const { container } = await mount();
    await settle();

    const claudeChoices = walk(
      container,
      (element) => element.getAttribute("name") === "account-settings-claude-primary",
    );
    expect(claudeChoices).toHaveLength(4);
    expect(claudeChoices.map((choice) => choice.value)).toEqual([
      "claude_personal",
      "claude_personal_2",
      "claude_work",
      "claude_work_2",
    ]);
    expect(claudeChoices.map((choice) => choice.disabled)).toEqual([false, true, true, true]);
    expect(walk(
      container,
      (element) => String(element.getAttribute("aria-label")).includes("Automatic Claude fallback"),
    )).toHaveLength(0);
  });

  it("preserves the whole policy and loaded revision when one control is edited and saved", async () => {
    const pendingSave = deferred<SavedAccountPolicy>();
    const save = vi.fn(() => pendingSave.promise);
    const load = vi.fn()
      .mockResolvedValueOnce(truth())
      .mockResolvedValueOnce({ ...truth(8, true), policy: {
        ...policy(8, true),
        policies: [policy(8, true).policies[0], {
          ...policy(8, true).policies[1],
          primary: "claude_personal",
        }],
      } });
    const service = services(load, save);
    const { container } = await mount({ services: service });
    await settle();

    const enable = byTestId(container, "account-settings-enabled");
    enable.checked = true;
    await click(enable);
    // Automatic fallback is exposed but not executed by any launch path, so
    // the toggle is disabled; the stored value must survive the save as-is.
    const codexAutomaticFallback = byTestId(container, "account-settings-codex-auto");
    expect(codexAutomaticFallback.disabled).toBe(true);
    expect(codexAutomaticFallback.checked).toBe(true);
    const claudePersonal = byAttr(container, "value", "claude_personal");
    claudePersonal.checked = true;
    await click(claudePersonal);
    await click(byTestId(container, "account-settings-save"));

    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: 7,
      policy: {
        schemaVersion: 1,
        revision: 7,
        enabled: true,
        policies: [
          {
            provider: "codex",
            primary: "codex_personal",
            fallbackOrder: ["codex_work_1"],
            automaticFallback: true,
          },
          {
            provider: "claude",
            primary: "claude_personal",
            fallbackOrder: [],
            automaticFallback: false,
          },
        ],
      },
    }));
    expect(container.textContent).toContain("Saving");
    pendingSave.resolve({
      policy: {
        ...policy(8, true),
        policies: [policy(8, true).policies[0], {
          ...policy(8, true).policies[1],
          primary: "claude_personal",
        }],
      },
      applies: "next_turn",
    });
    await settle();
    expect(container.textContent).toContain("Saved — applies to the next Restart or Open of a tile");
    expect(container.textContent).toContain("Revision 8");
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("promises next Restart/Open on save and marks automatic fallback unavailable (R10)", async () => {
    const { container } = await mount();
    await settle();
    expect(byTestId(container, "account-settings-save").textContent).toBe(
      "Save for next Restart/Open",
    );
    expect(container.textContent).not.toContain("Save for next turn");
    const codexAutomaticFallback = byTestId(container, "account-settings-codex-auto");
    expect(codexAutomaticFallback.disabled).toBe(true);
    expect(container.textContent).toContain("Automatic fallback to Work1 is unavailable");
    expect(container.textContent).toContain("Launches use only the primary");
    expect(container.textContent).not.toContain("The other one is the fallback");
  });

  it("shows safe readiness and revision-conflict guidance without claiming success", async () => {
    const readinessSave = vi.fn(async () => {
      throw Object.assign(new Error("Account request failed (409). Try again."), {
        name: "AccountClientError",
        code: "request_failed",
        status: 409,
      });
    });
    const first = await mount({ services: services(undefined, readinessSave) });
    await settle();
    await click(byTestId(first.container, "account-settings-save"));
    await settle();
    expect(first.container.textContent).toContain("Selected accounts are not ready");
    expect(first.container.textContent).not.toContain("Saved —");

    await act(async () => root?.unmount());
    root = null;
    const conflictSave = vi.fn(async () => {
      throw new AccountRevisionConflictError(policy(12, true));
    });
    const second = await mount({ services: services(undefined, conflictSave) });
    await settle();
    await click(byTestId(second.container, "account-settings-save"));
    await settle();
    expect(second.container.textContent).toContain("changed on another device");
    expect(second.container.textContent).toContain("Revision 12");
    expect(second.container.textContent).toContain("review it and save again");
    expect(second.container.textContent).not.toContain("Saved —");
  });

  it("uses fixed bounded load/save failures and never renders native details", async () => {
    const hostile = "Bearer secret-sentinel C:\\Users\\dev\\private-auth.json";
    const service = services(
      vi.fn(async () => { throw new Error(hostile); }),
      vi.fn(async () => { throw new Error(hostile); }),
    );
    const { container } = await mount({ services: service });
    await settle();
    expect(container.textContent).toContain("Couldn't load Meridian chat accounts. Try again.");
    expect(container.textContent).not.toContain("secret-sentinel");

    await click(byTestId(container, "account-settings-retry"));
    await settle();
    expect(container.textContent).not.toContain("private-auth");
  });

  it("lets newer focus refreshes replace stale service responses", async () => {
    const first = deferred<AccountServiceTruth>();
    const second = deferred<AccountServiceTruth>();
    const load = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { container, win } = await mount({ services: services(load) });

    await act(async () => win.dispatchEvent({ type: "focus" }));
    second.resolve(truth(22, true));
    await settle();
    expect(container.textContent).toContain("Revision 22");
    expect(container.textContent).toContain("Routing is on");

    first.resolve(truth(3, false));
    await settle();
    expect(container.textContent).toContain("Revision 22");
    expect(container.textContent).not.toContain("Revision 3");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("defers focus refresh while saving so service responses cannot cross", async () => {
    const pendingSave = deferred<SavedAccountPolicy>();
    const load = vi.fn()
      .mockResolvedValueOnce(truth())
      .mockResolvedValueOnce(truth(9, true));
    const save = vi.fn(() => pendingSave.promise);
    const { container, win } = await mount({ services: services(load, save) });
    await settle();

    await click(byTestId(container, "account-settings-save"));
    await act(async () => win.dispatchEvent({ type: "focus" }));
    expect(load).toHaveBeenCalledTimes(1);

    pendingSave.resolve({ policy: policy(8, true), applies: "next_turn" });
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Revision 9");
    expect(container.textContent).toContain("Saved — applies to the next Restart or Open of a tile");
  });

  it("aborts stale work after close and refetches on every reopen", async () => {
    const pending = deferred<AccountServiceTruth>();
    const load = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(truth(31, true));
    const service = services(load);
    const { container, props } = await mount({ services: service });
    const firstSignal = load.mock.calls[0]?.[0] as AbortSignal;

    await act(async () => root?.render(<AccountSettings {...props} open={false} />));
    expect(firstSignal.aborted).toBe(true);
    pending.resolve(truth(2, false));
    await settle();
    expect(container.textContent).toBe("");

    await act(async () => root?.render(<AccountSettings {...props} open />));
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Revision 31");
  });

  it("focuses the dialog, closes on Escape/button, and restores the initiating control", async () => {
    const onClose = vi.fn();
    const dom = installDom(storageSet);
    const trigger = dom.doc.createElement("button") as FakeElement;
    dom.doc.body.appendChild(trigger);
    trigger.focus();
    root = createRoot(dom.container as any);
    const service = services();

    await act(async () => root?.render(
      <AccountSettings open harness="claude" onClose={onClose} services={service} />,
    ));
    expect(dom.doc.activeElement).toBe(byTestId(dom.container, "account-settings-close"));
    expect(dom.container.textContent).toContain("Opened from a Claude tile");

    await act(async () => dom.doc.dispatchEvent({
      type: "keydown",
      key: "Escape",
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    }));
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root?.render(
      <AccountSettings open={false} harness="claude" onClose={onClose} services={service} />,
    ));
    expect(dom.doc.activeElement).toBe(trigger);
    expect(dom.documentListeners.get("keydown")?.size ?? 0).toBe(0);

    await act(async () => root?.render(
      <AccountSettings open harness="claude" onClose={onClose} services={service} />,
    ));
    await click(byTestId(dom.container, "account-settings-close"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("contains Tab inside the panel and inerts the background until close", async () => {
    const onClose = vi.fn();
    const dom = installDom(storageSet);
    const trigger = dom.doc.createElement("button") as FakeElement;
    dom.doc.body.appendChild(trigger);
    trigger.focus();
    root = createRoot(dom.container as any);
    const service = services();

    await act(async () => root?.render(
      <AccountSettings open harness="claude" onClose={onClose} services={service} />,
    ));
    await settle();

    expect(trigger.getAttribute("inert")).toBe("");
    expect(trigger.getAttribute("aria-hidden")).toBe("true");

    const panel = byAttr(dom.container, "role", "dialog");
    const items = getFocusableElements(panel as unknown as Element) as unknown as FakeElement[];
    expect(items.length).toBeGreaterThan(1);
    const first = items[0]!;
    const last = items[items.length - 1]!;

    last.focus();
    const wrapped: any = {
      type: "keydown",
      key: "Tab",
      shiftKey: false,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      cancelBubble: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.cancelBubble = true; },
    };
    await act(async () => last.dispatchEvent(wrapped));
    expect(wrapped.defaultPrevented).toBe(true);
    expect(dom.doc.activeElement).toBe(first);
    expect(dom.doc.activeElement).not.toBe(trigger);

    await act(async () => root?.render(
      <AccountSettings open={false} harness="claude" onClose={onClose} services={service} />,
    ));
    expect(trigger.hasAttribute("inert")).toBe(false);
    expect(trigger.hasAttribute("aria-hidden")).toBe(false);
    expect(dom.doc.activeElement).toBe(trigger);
  });

});
