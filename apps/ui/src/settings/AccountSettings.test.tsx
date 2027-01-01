import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountClientError,
  AccountInUseError,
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
  ProviderPolicy,
  PublicAccount,
} from "./harnessTypes";
vi.mock("../transport/github", () => ({
  getGitHubStatus: async () => ({ installed: true, authenticated: true, username: "sample" }),
}));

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

  get options() {
    return this.children;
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

function policy(revision = 7): AccountPolicyDocument {
  return {
    schemaVersion: 1,
    revision,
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

function truth(revision = 7): AccountServiceTruth {
  return {
    policy: policy(revision), accounts,
    singleLoginProviders: [
      { provider: "opencode", installed: true, authentication: "configured" },
      { provider: "grok", installed: true, authentication: "missing" },
      { provider: "antigravity", installed: false, authentication: "unknown" },
      { provider: "muse", installed: true, authentication: "unknown" },
    ],
  };
}

function services(
  load = vi.fn(async (_signal: AbortSignal) => truth()),
  save = vi.fn(async ({ policy: next }: Parameters<AccountSettingsServices["save"]>[0]) => ({
    policy: { ...next, revision: next.revision + 1 },
    applies: "next_turn" as const,
  })),
): AccountSettingsServices {
  return {
    load, save,
    edit: vi.fn(async (change, revision) => ({
      policy: policy(revision + 1), id: change.action === "add" ? "codex_1234567890abcdef1234567890abcdef" : change.id,
    })),
    check: vi.fn(async (_action, id) => ({ ...(accounts.find((row) => row.id === id) ?? { ...accounts[0]!, id, label: "Team" }), state: "ready" as const, identityVerified: true })),
  };
}

function button(container: FakeNode, name: string) {
  const found = walk(container, (el) => el.tagName === "BUTTON" && el.textContent === name)[0];
  if (!found) throw new Error("Button missing " + name);
  return found;
}

async function changeValue(input: FakeElement, value: string) {
  const key = Object.keys(input).find((k) => k.startsWith("__reactProps"))!;
  await act(async () => (input as any)[key].onChange({ currentTarget: { value } }));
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

  it("shows only returned accounts, the four independent logins and GitHub under Integrations", async () => {
    const pending = deferred<AccountServiceTruth>();
    const load = vi.fn().mockReturnValue(pending.promise);
    const { container } = await mount({ services: services(load), harness: undefined });
    expect(container.textContent).toContain("Checking accounts");
    pending.resolve({ ...truth(), accounts: accounts.slice(0, 4) });
    await settle();
    expect(byAttr(container, "role", "dialog").getAttribute("aria-modal")).toBe("true");
    expect(container.textContent).toContain("Multiple logins per provider");
    expect(container.textContent).toContain("automatic rollover");
    expect(walk(container, (node) => node.className === "login-row")).toHaveLength(4);
    expect(container.textContent).not.toMatch(/Routing is|Revision|Restart or Open|Opened from|Enable Meridian/);
    expect(container.textContent).toContain("Single-login providers");
    expect(container.textContent).toContain("Sign-in saved");
    expect(container.textContent).toContain("Not installed");
    expect(container.textContent).toContain("Sign-in unknown");
    expect(container.textContent).toContain("Integrations");
    expect(byTestId(container, "settings-github").textContent).toContain("Connected as @sample");
    await click(button(container, "Sign-in help"));
    expect(container.textContent).toContain("opencode auth login");
    await click(button(container, "Check again"));
    expect(load).toHaveBeenCalledTimes(2);
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("adds, signs in, verifies, renames and confirms removal of a generated account", async () => {
    const service = services();
    const id = "codex_1234567890abcdef1234567890abcdef";
    const { container, win } = await mount({ services: service });
    const changed = vi.fn();
    win.addEventListener("meridian:accounts-changed", changed);
    await click(byAttr(container, "aria-label", "Add Codex account"));
    const submit = async (name?: string) => {
      if (name) await changeValue(walk(container, (el) => el.tagName === "INPUT")[0]!, name);
      await dispatch(walk(container, (el) => el.tagName === "FORM")[0]!, "submit");
    };
    await submit("  Team  ");
    expect(service.edit).toHaveBeenCalledWith({ action: "add", provider: "codex", label: "Team" }, 7, expect.anything());
    const row = () => byTestId(container, "account-row-" + id);
    expect(byAttr(row(), "aria-label", "Codex Team role").disabled).toBe(true);
    await click(button(row(), "Sign in"));
    await click(button(row(), "Verify"));
    expect(service.check).toHaveBeenCalledWith("sign-in", id, expect.anything());
    expect(service.check).toHaveBeenCalledWith("verify", id, expect.anything());
    await click(byAttr(row(), "aria-label", "Rename Codex Team"));
    await submit("Studio");
    expect(service.edit).toHaveBeenCalledWith({ action: "rename", id, label: "Studio" }, 8, expect.anything());
    await click(byAttr(row(), "aria-label", "Remove Codex Studio"));
    expect(service.edit).toHaveBeenCalledTimes(2);
    await submit();
    expect(service.edit).toHaveBeenCalledWith({ action: "remove", id }, 9, expect.anything());
    expect(container.textContent).not.toContain("Studio");
    expect(changed).toHaveBeenCalledTimes(5);
  });

  it("keeps a referenced account and shows the blocking terminal profiles in its row", async () => {
    const service = services();
    vi.mocked(service.edit).mockRejectedValueOnce(new AccountInUseError(["daily", "alternate"]));
    const { container, win } = await mount({ services: service });
    const changed = vi.fn();
    win.addEventListener("meridian:accounts-changed", changed);
    const row = byTestId(container, "account-row-claude_work");
    await click(byAttr(row, "aria-label", "Remove Claude Work"));
    await dispatch(walk(row, (el) => el.tagName === "FORM")[0]!, "submit");
    expect(byAttr(row, "role", "alert").textContent).toContain("terminal profiles daily and alternate");
    expect(row.textContent).not.toContain("Remove account");
    expect(changed).not.toHaveBeenCalled();
    await click(button(row, "Close"));
    expect(byAttr(row, "aria-label", "Remove Claude Work").disabled).toBe(false);
  });

  it("saves primary and ordered fallback changes immediately and preserves the other provider", async () => {
    const initial = truth();
    initial.policy.policies[1]!.primary = "claude_personal";
    const load = vi.fn(async () => ({ ...initial, accounts: accounts.map((row) =>
      ({ ...row, state: "ready" as const, identityVerified: true })) }));
    const service = services(load);
    const { container } = await mount({ services: service });
    const choose = (label: string, role: string) => changeValue(byAttr(container, "aria-label", label + " role"), role);
    await choose("Claude Work", "fallback");
    await choose("Claude Work 2", "fallback");
    await click(byAttr(container, "aria-label", "Move Claude Work 2 up"));
    expect(container.textContent).toContain("Rollover order for Claude is now Personal → Work 2 → Work.");
    expect(service.save).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 9, policy: expect.objectContaining({ policies: [
        initial.policy.policies[0],
        { provider: "claude", primary: "claude_personal", automaticFallback: true, fallbackOrder: ["claude_work_2", "claude_work"] },
      ] }),
    }));
    await choose("Claude Work", "manual");
    await choose("Codex Work1", "primary");
    expect(service.save).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 11, policy: expect.objectContaining({ policies: [
        { provider: "codex", primary: "codex_work_1", automaticFallback: true, fallbackOrder: ["codex_personal"] },
        { provider: "claude", primary: "claude_personal", automaticFallback: true, fallbackOrder: ["claude_work_2"] },
      ] }),
    }));
    expect(byAttr(container, "aria-label", "Remove Codex Work1").disabled).toBe(true);
  });

  it("names a refused payment, and lets a signed-in account that was refused be chosen again", async () => {
    const initial = truth();
    const load = vi.fn(async () => ({ ...initial, accounts: accounts.map((row) => row.id === "claude_work"
      ? { ...row, state: "payment_required" as const, identityVerified: true } : row) }));
    const service = services(load);
    const { container } = await mount({ services: service });
    const row = byTestId(container, "account-row-claude_work");
    expect(row.textContent).toContain("Payment refused");
    expect(row.textContent).not.toContain("Verified");
    expect(row.textContent).not.toContain("Ready");
    const role = byAttr(container, "aria-label", "Claude Work role");
    expect(role.disabled).toBe(false);
    // The person's choice is always tried once: the account is offered as primary and as a fallback.
    expect(walk(role, (el) => el.tagName === "OPTION").map((el) => [el.textContent, Boolean(el.disabled)])).toEqual([
      ["Make primary", false], ["Use as fallback", false], ["Manual only", false],
    ]);
    // One that is signed out still is not.
    expect(byAttr(container, "aria-label", "Claude Work 2 role").disabled).toBe(true);
    await changeValue(role, "primary");
    expect(service.save).toHaveBeenLastCalledWith(expect.objectContaining({
      policy: expect.objectContaining({ policies: expect.arrayContaining([expect.objectContaining({ provider: "claude", primary: "claude_work" })]) }),
    }));
    expect(container.textContent).toContain("Work is now primary for Claude. Every project uses it from the next message.");
  });

  it("shows which account is in use, why when rolled over, rollover order, and keeps old primary on Make primary", async () => {
    const base = truth();
    const refusedTruth: AccountServiceTruth = {
      ...base,
      policy: {
        schemaVersion: 1,
        revision: 7,
        policies: [
          { provider: "codex", primary: "codex_personal", fallbackOrder: ["codex_work_1"], automaticFallback: true },
          { provider: "claude", primary: "claude_personal", fallbackOrder: ["claude_work"], automaticFallback: true },
        ],
      },
      accounts: [
        { id: "codex_personal", provider: "codex", label: "Personal", state: "ready", checkedAt: "2026-09-07T08:00:00.000Z", resetAt: null, identityVerified: true },
        { id: "codex_work_1", provider: "codex", label: "Work1", state: "exhausted", checkedAt: "2026-09-07T08:01:00.000Z", resetAt: "2026-09-08T17:30:00.000Z", identityVerified: true, heldUntil: "2099-01-01T00:00:00.000Z" },
        { id: "claude_personal", provider: "claude", label: "Personal", state: "payment_required", checkedAt: "2026-09-07T08:02:00.000Z", resetAt: null, identityVerified: true, heldUntil: "2099-01-01T00:00:00.000Z" },
        { id: "claude_work", provider: "claude", label: "Work", state: "ready", checkedAt: "2026-09-07T08:02:00.000Z", resetAt: null, identityVerified: true },
        { id: "claude_work_2", provider: "claude", label: "Work 2", state: "ready", checkedAt: "2026-09-07T08:02:00.000Z", resetAt: null, identityVerified: true },
      ],
      launchAccounts: { claude: "claude_work", codex: "codex_personal" },
    };
    const service = services(vi.fn(async () => refusedTruth));
    const { container } = await mount({ services: service });

    // Claude rolled over from Personal (payment refused) to Work.
    expect(byTestId(container, "provider-in-use-claude").textContent).toBe("Personal: payment refused. Using Work.");
    expect(byTestId(container, "provider-rollover-claude").textContent).toBe("Rollover order: Personal → Work");
    // Codex primary is ready, but its only fallback is exhausted.
    expect(byTestId(container, "provider-in-use-codex").textContent).toBe("In use now: Personal");
    expect(byTestId(container, "provider-rollover-codex").textContent).toContain("Rollover order: Personal → Work1");
    expect(byTestId(container, "provider-rollover-codex").textContent).toContain("No fallback currently available.");
    // Real states on rows.
    expect(byTestId(container, "account-row-claude_personal").textContent).toContain("Payment refused");
    expect(byTestId(container, "account-row-claude_work").textContent).toContain("Ready");
    expect(byTestId(container, "account-row-codex_work_1").textContent).toContain("Limit reached · Resets");

    // Choosing a Manual-only account (Work 2) as primary keeps the old primary (Personal, even while payment_required) as Fallback 1.
    await changeValue(byAttr(container, "aria-label", "Claude Work 2 role"), "primary");
    expect(service.save).toHaveBeenLastCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        policies: expect.arrayContaining([
          { provider: "claude", primary: "claude_work_2", automaticFallback: true, fallbackOrder: ["claude_personal", "claude_work"] },
        ]),
      }),
    }));
    expect(container.textContent).toContain("Work 2 is now primary for Claude. Every project uses it from the next message.");
    expect(byTestId(container, "provider-in-use-claude").textContent).toBe("In use now: Work 2");
    expect(byTestId(container, "provider-rollover-claude").textContent).toBe("Rollover order: Work 2 → Personal → Work");
  });

  describe("whether accounts switch by themselves", () => {
    /** Claude with Personal as primary and every account signed in, unless a row says otherwise. */
    async function claude(row: Partial<ProviderPolicy>, patch: Partial<Record<string, Partial<PublicAccount>>> = {}) {
      const base = truth();
      base.policy.policies[1] = { provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false, ...row };
      const service = services(vi.fn(async () => ({ ...base, accounts: accounts.map((account) =>
        ({ ...account, state: "ready" as const, resetAt: null, identityVerified: true, ...patch[account.id] })) })));
      const { container } = await mount({ services: service });
      return {
        choose: (label: string, role: string) => changeValue(byAttr(container, "aria-label", `Claude ${label} role`), role),
        saved: () => vi.mocked(service.save).mock.lastCall![0].policy.policies.find((saved) => saved.provider === "claude"),
        said: () => walk(container, (el) => el.getAttribute("role") === "status")[0]?.textContent,
        rollover: () => byTestId(container, "provider-rollover-claude").textContent,
      };
    }
    const PRIMARY = "Work is now primary for Claude. Every project uses it from the next message.";

    it("off, another primary: stays off", async () => {
      const page = await claude({});
      await page.choose("Work", "primary");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_work", fallbackOrder: [], automaticFallback: false });
      expect(page.said()).toBe(`${PRIMARY} Automatic rollover is still off.`);
      expect(page.rollover()).toBe("Automatic rollover: off (no fallback chosen).");
      // And back again: still off.
      await page.choose("Personal", "primary");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false });
    });

    it("on, another primary: stays on, and the old primary is the first fallback", async () => {
      const page = await claude({ fallbackOrder: ["claude_work_2"], automaticFallback: true });
      await page.choose("Work", "primary");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_work", fallbackOrder: ["claude_personal", "claude_work_2"], automaticFallback: true });
      expect(page.said()).toBe(`${PRIMARY} Automatic rollover is still on, with Personal as the first fallback.`);
    });

    it("off, Use as fallback: turns on", async () => {
      const page = await claude({});
      await page.choose("Work", "fallback");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_personal", fallbackOrder: ["claude_work"], automaticFallback: true });
      expect(page.said()).toBe("Work is now a fallback for Claude. Automatic rollover is now on.");
    });

    it("on, Use as fallback: stays on, with the account last in the order", async () => {
      const page = await claude({ fallbackOrder: ["claude_work_2"], automaticFallback: true });
      await page.choose("Work", "fallback");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_personal", fallbackOrder: ["claude_work_2", "claude_work"], automaticFallback: true });
      expect(page.said()).toBe("Work is now a fallback for Claude.");
    });

    it("on, the only fallback made primary over one that is signed out: stays on and says no fallback is left to use", async () => {
      const page = await claude({ fallbackOrder: ["claude_work"], automaticFallback: true },
        { claude_personal: { state: "login_required", identityVerified: false } });
      await page.choose("Work", "primary");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_work", fallbackOrder: [], automaticFallback: true });
      expect(page.said()).toBe(`${PRIMARY} Personal is not verified, so it was not added as a fallback. Automatic rollover is still on, but no fallback is chosen.`);
      expect(page.rollover()).toBe("Automatic rollover: on, but no fallback is chosen.");
    });

    it("off with an order kept from before: another primary leaves that order, unused, and Use as fallback does not bring it back", async () => {
      const page = await claude({ fallbackOrder: ["claude_work", "claude_work_2"] });
      await page.choose("Work", "primary");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_work", fallbackOrder: ["claude_work_2"], automaticFallback: false });
      await page.choose("Personal", "fallback");
      expect(page.saved()).toEqual({ provider: "claude", primary: "claude_work", fallbackOrder: ["claude_personal"], automaticFallback: true });
    });

    it("says what Manual only and the arrows did", async () => {
      const page = await claude({ fallbackOrder: ["claude_work", "claude_work_2"], automaticFallback: true });
      await page.choose("Work 2", "manual");
      expect(page.said()).toBe("Work 2 is now manual only for Claude.");
      await page.choose("Work", "manual");
      expect(page.saved()).toMatchObject({ fallbackOrder: [], automaticFallback: false });
      expect(page.said()).toBe("Work is now manual only for Claude. Automatic rollover is now off, because no fallback is left.");
    });
  });

  it("says when automatic rollover has no fallback chosen", async () => {
    const base = truth();
    base.policy.policies[1] = { provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false };
    const service = services(vi.fn(async () => base));
    const { container } = await mount({ services: service });
    expect(byTestId(container, "provider-in-use-claude").textContent).toBe("In use now: Personal");
    expect(byTestId(container, "provider-rollover-claude").textContent).toBe("Automatic rollover: off (no fallback chosen).");
  });

  it.each([
    [new AccountRevisionConflictError(policy(12)), "changed elsewhere", 2],
    [new AccountClientError("internal", "request_failed", 409), "Verify the primary", 1],
    [new Error("internal"), "Couldn’t update", 1],
  ] as const)("handles a failed save without exposing details (%s)", async (error, message, calls) => {
    const service = services(undefined, vi.fn(async () => { throw error; }));
    const { container } = await mount({ services: service });
    await changeValue(byAttr(container, "aria-label", "Claude Personal role"), "primary");
    expect(container.textContent).toContain(message);
    expect(container.textContent).not.toMatch(/internal|order saved/);
    expect(service.load).toHaveBeenCalledTimes(calls);
  });

  it("keeps GitHub available on a load failure and allows retry", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce(truth());
    const { container } = await mount({ services: services(load) });
    expect(container.textContent).not.toContain("private");
    expect(byTestId(container, "settings-github")).toBeTruthy();
    await click(byTestId(container, "account-settings-retry"));
    expect(container.textContent).toContain("Single-login providers");
  });

  it("ignores stale focus responses", async () => {
    const first = deferred<AccountServiceTruth>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(truth());
    const { container, win } = await mount({ services: services(load) });
    await act(async () => win.dispatchEvent({ type: "focus" }));
    first.resolve({ ...truth(), accounts: [] });
    await settle();
    expect(byTestId(container, "account-row-codex_personal")).toBeTruthy();
  });

  it("defers a focus refresh until saving completes", async () => {
    const pending = deferred<SavedAccountPolicy>();
    const service = services(undefined, vi.fn(() => pending.promise));
    const { container, win } = await mount({ services: service });
    await changeValue(byAttr(container, "aria-label", "Claude Personal role"), "primary");
    await act(async () => win.dispatchEvent({ type: "focus" }));
    expect(service.load).toHaveBeenCalledTimes(1);
    pending.resolve({ policy: policy(8), applies: "next_turn" });
    await settle();
    expect(service.load).toHaveBeenCalledTimes(2);
  });

  it("aborts stale work after close and refetches on every reopen", async () => {
    const pending = deferred<AccountServiceTruth>();
    const load = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(truth(31));
    const service = services(load);
    const { container, props } = await mount({ services: service });
    const firstSignal = load.mock.calls[0]?.[0] as AbortSignal;

    await act(async () => root?.render(<AccountSettings {...props} open={false} />));
    expect(firstSignal.aborted).toBe(true);
    pending.resolve(truth(2));
    await settle();
    expect(container.textContent).toBe("");

    await act(async () => root?.render(<AccountSettings {...props} open />));
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Single-login providers");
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
