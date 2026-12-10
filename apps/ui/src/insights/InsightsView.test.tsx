import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InsightsView, type InsightsLoader } from "./InsightsView";
import type {
  InsightsModelItem,
  InsightsModelsResponse,
  InsightsOverviewResponse,
  InsightsQualityItem,
  InsightsQualityResponse,
  InsightsQueryEcho,
  InsightsQueryParams,
  InsightsResponse,
  InsightsRouteName,
  InsightsTokenTotals,
  InsightsUsageResponse,
  InsightsWorkItem,
  InsightsWorkResponse,
} from "../transport/insights";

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
  multiple = false;
  private optionSelected = false;
  selectedIndex = -1;
  tabIndex = 0;
  id = "";
  private ownText = "";
  private attrs: Record<string, unknown> = {};
  private listeners = new Map<string, StoredListener[]>();

  constructor(tag: string) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get selected(): boolean {
    return this.optionSelected;
  }

  set selected(next: boolean) {
    this.optionSelected = next;
    if (!next || this.nodeName !== "OPTION") return;
    const parent = this.parentNode;
    if (!(parent instanceof FakeElement) || parent.nodeName !== "SELECT" || parent.multiple) return;
    for (const option of parent.options ?? []) {
      if (option !== this) option.optionSelected = false;
    }
  }

  get options(): FakeElement[] | undefined {
    if (this.nodeName !== "SELECT") return undefined;
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement && child.nodeName === "OPTION");
  }

  get value(): string {
    if (this.nodeName === "SELECT") {
      const selected = (this.options ?? []).find((option) => option.selected);
      if (selected) return selected.value;
    }
    if (Object.prototype.hasOwnProperty.call(this.attrs, "value")) {
      const stored = this.attrs.value;
      return stored == null ? "" : String(stored);
    }
    if (this.attrs.defaultValue != null) return String(this.attrs.defaultValue);
    return "";
  }

  set value(next: unknown) {
    this.attrs.value = next == null ? "" : String(next);
    if (this.nodeName === "SELECT") {
      const text = String(this.attrs.value);
      for (const option of this.options ?? []) option.selected = option.value === text;
    }
  }

  set defaultValue(next: unknown) {
    this.attrs.defaultValue = next == null ? "" : String(next);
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
    if (key === "id") this.id = String(value);
    if (key === "tabindex") this.tabIndex = Number(value);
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

  addEventListener(type: string, listener: (event: any) => void, options?: boolean | { capture?: boolean }) {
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

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node) {
      if (node === this.ownerDocument?.body || node === this.ownerDocument?.documentElement) return true;
      node = node.parentNode;
    }
    return false;
  }

  focus() {
    if (!this.isConnected || !this.ownerDocument) return;
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
}

class FakeHTMLIFrameElement extends FakeElement {}

function installDom() {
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

function textOf(node: FakeNode): string {
  return (node as FakeElement).textContent ?? "";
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
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

interface MountEntry {
  container: FakeElement;
  root: Root;
  unmounted: boolean;
}

let mounts: MountEntry[] = [];

beforeEach(() => {
  installDom();
  mounts = [];
});

afterEach(async () => {
  for (const entry of mounts) {
    if (!entry.unmounted) {
      entry.unmounted = true;
      await act(async () => entry.root.unmount());
    }
  }
  mounts = [];
  vi.restoreAllMocks();
});

function echo(): InsightsQueryEcho {
  return {
    project: "meridian",
    scope: "project",
    seat: null,
    harness: null,
    model: null,
    role: null,
    category: null,
    difficulty: null,
    confidence: null,
    range: "30d",
    since: null,
    until: null,
    limit: 50,
    offset: 0,
    filterApplicability: { scores: "applied", facts: "applied" },
  };
}

function emptyAttribution() {
  return { observed: [], requestedOnly: [], launchOnly: [], unknown: [], mixed: [] };
}

function tokens(total: number | null = null): InsightsTokenTotals {
  return { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total };
}

function overview(over: Partial<InsightsOverviewResponse> = {}): InsightsOverviewResponse {
  return {
    schema: "meridian-insights/v1",
    route: "overview",
    generatedAt: "2026-10-03T15:00:00.000Z",
    query: echo(),
    acceptedSlices: 2,
    reviewedAttempts: 3,
    firstPassAccepted: 1,
    firstPassKnown: 2,
    firstPassRate: 0.5,
    observedTokens: null,
    observedEvents: null,
    requestedTokens: null,
    unknownTokens: null,
    elapsedWorkMs: 3900000,
    elapsedSampleCount: 1,
    uniqueNonMergeCommits: null,
    comparableRated: 1,
    smallSample: true,
    coverage: [{ source: "git", state: "unsupported", sampleCount: null, reason: "not on the record" }],
    unsupported: [],
    attribution: emptyAttribution(),
    modelContribution: [
      {
        observedModel: "=1+1",
        harness: "grok",
        role: "implementer",
        acceptedSlices: 1,
        attemptedSlices: 1,
        shareOfObservedAccepted: null,
        comparableRated: 1,
        smallSample: true,
      },
    ],
    contributionTotal: 1,
    recentWork: [],
    total: 0,
    partial: false,
    stale: false,
    ...over,
  };
}

function modelItem(model: string, accepted: number): InsightsModelItem {
  return {
    observedModel: model,
    harness: "grok",
    role: "implementer",
    configuration: null,
    acceptedSlices: accepted,
    attemptedSlices: accepted,
    reviewRoles: ["implementer"],
    firstPassRate: null,
    firstPassKnown: 0,
    quality: {
      correctness: 5,
      validation: 1,
      maintainability: 1,
      scope: 1,
      reporting: 1,
      overall: 2.6,
      rubricVersion: 1,
      judgment: "pm",
    },
    sendBacks: 0,
    takeovers: 0,
    tokensPerAcceptedSlice: null,
    elapsedMedianMs: 2000,
    sampleCount: accepted,
    comparableRated: 1,
    smallSample: true,
  };
}

function models(items: readonly InsightsModelItem[]): InsightsModelsResponse {
  return {
    schema: "meridian-insights/v1",
    route: "models",
    generatedAt: "2026-10-03T15:00:00.000Z",
    query: echo(),
    items,
    total: items.length,
    attribution: emptyAttribution(),
    coverage: [],
    unsupported: [],
    partial: false,
    stale: false,
  };
}

function workItem(): InsightsWorkItem {
  return {
    recordId: "w1",
    projectKey: "meridian",
    seatId: "w8",
    sessionId: "sess-1",
    taskId: null,
    sliceId: "S-1",
    attempt: 1,
    outcome: "accepted",
    accepted: true,
    reviewer: { agent: "the maintainer", harness: null, model: null },
    baseSha: "abc",
    candidateShas: ["def"],
    mergeSha: null,
    sourceCommits: null,
    changedFiles: null,
    additions: null,
    deletions: null,
    fileKinds: null,
    category: "feature",
    difficulty: "medium",
    observedModel: "grok-4",
    requestedModel: null,
    launchedModel: null,
    modelConfidence: "observed",
    evidence: [{ kind: "diff", ref: "abc1234" }],
    startedAt: null,
    submittedAt: null,
    reviewedAt: null,
    acceptedAt: null,
    recordedAt: "2026-10-03T12:00:00.000Z",
  };
}

function work(): InsightsWorkResponse {
  return {
    schema: "meridian-insights/v1",
    route: "work",
    generatedAt: "2026-10-03T15:00:00.000Z",
    query: echo(),
    items: [workItem()],
    total: 1,
    coverage: [],
    unsupported: [],
    partial: false,
    stale: false,
  };
}

function usage(over: Partial<InsightsUsageResponse> = {}): InsightsUsageResponse {
  return {
    schema: "meridian-insights/v1",
    route: "usage",
    generatedAt: "2026-10-03T15:00:00.000Z",
    query: echo(),
    tokens: tokens(null),
    observedEvents: null,
    sessions: null,
    turns: null,
    byDay: [],
    dayTotal: 0,
    byModel: [],
    modelTotal: 0,
    byProject: [],
    projectTotal: 0,
    unassigned: { events: null, tokens: tokens(null) },
    harnessCoverage: [],
    requestedSeparate: tokens(null),
    unknownSeparate: tokens(null),
    cost: {
      kind: "unavailable",
      amount: null,
      currency: null,
      priceSourceDate: null,
      reason: "No price source is stored on usage facts.",
    },
    subscriptionNote: "Subscription usage percentages are quota metrics, not slice tokens or dollars.",
    coverage: [],
    unsupported: [],
    total: 0,
    partial: false,
    stale: false,
    ...over,
  };
}

function qualityItem(): InsightsQualityItem {
  return {
    recordId: "q1",
    projectKey: "meridian",
    sliceId: "S-1",
    attempt: 1,
    role: "implementer",
    category: "feature",
    difficulty: "medium",
    observedModel: "grok-4",
    requestedModel: null,
    modelConfidence: "observed",
    scores: { correctness: 5, validation: 1, maintainability: 1, scope: 1, reporting: 1 },
    rubricVersion: 1,
    judgment: "pm",
    overall: 2.6,
    firstPass: true,
    sendBacks: 1,
    pmTakeover: false,
    failureAttribution: "none",
    countsTowardModelQuality: true,
    reviewer: { agent: null, harness: null, model: null },
    evidence: [],
    recordedAt: "2026-10-03T12:00:00.000Z",
    smallSample: false,
  };
}

function quality(): InsightsQualityResponse {
  return {
    schema: "meridian-insights/v1",
    route: "quality",
    generatedAt: "2026-10-03T15:00:00.000Z",
    query: echo(),
    items: [qualityItem()],
    total: 1,
    summary: {
      comparableRated: 5,
      smallSample: false,
      dimensionMeans: {
        correctness: 5,
        validation: 1,
        maintainability: 1,
        scope: 1,
        reporting: 1,
        overall: 2.6,
        rubricVersion: 1,
        judgment: "pm",
      },
      firstPassRate: 1,
      firstPassKnown: 1,
      sendBacks: 1,
      takeovers: 0,
      separatedFailureCount: 0,
    },
    coverage: [],
    unsupported: [],
    partial: false,
    stale: false,
  };
}

interface Call {
  route: InsightsRouteName;
  query: InsightsQueryParams;
  signal: AbortSignal;
}

function harness(handler: (route: InsightsRouteName, query: InsightsQueryParams) => InsightsResponse | Promise<InsightsResponse>) {
  const calls: Call[] = [];
  const loader: InsightsLoader = {
    load(route, query, signal) {
      calls.push({ route, query, signal });
      return Promise.resolve(handler(route, query));
    },
  };
  return { calls, loader };
}

function standard(route: InsightsRouteName): InsightsResponse {
  if (route === "overview") return overview();
  if (route === "models") return models([modelItem("alpha", 1), modelItem("zeta", 9)]);
  if (route === "work") return work();
  if (route === "usage") return usage();
  return quality();
}

async function mount(loader: InsightsLoader): Promise<FakeElement> {
  const container = document.createElement("div") as unknown as FakeElement;
  (document.body as unknown as FakeElement).appendChild(container);
  const root = createRoot(container as unknown as Element);
  mounts.push({ container, root, unmounted: false });
  await act(async () => {
    root.render(
      <InsightsView
        loader={loader}
        projects={[
          { key: "meridian", label: "Meridian" },
          { key: "atlas", label: "Atlas" },
        ]}
        currentProjectKey="meridian"
      />,
    );
  });
  await flush();
  return container;
}

describe("InsightsView states", () => {
  it("shows loading, then an error with Try again, and does not poll", async () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    let release: (value: InsightsResponse) => void = () => {};
    const pending = harness(
      () =>
        new Promise<InsightsResponse>((resolve) => {
          release = resolve;
        }),
    );
    const loading = await mount(pending.loader);
    expect(textOf(loading)).toContain("Loading insights…");
    expect(byTestId(loading, "insights-tab-overview").getAttribute("aria-selected")).toBe("true");
    expect(interval).not.toHaveBeenCalled();
    release(overview());
    await flush();

    const failed = harness(() => Promise.reject(new Error("score store failed")));
    const container = await mount(failed.loader);
    const alert = findAll(container, (element) => element.getAttribute("role") === "alert");
    expect(alert.length).toBe(1);
    expect(textOf(alert[0])).toContain("score store failed");
    const retry = findAll(alert[0], (element) => element.tagName === "BUTTON" && element.textContent.includes("Try again"))[0];
    expect(retry).toBeTruthy();
    await fire(retry, "click");
    await flush();
    expect(failed.calls.length).toBe(2);
    expect(interval).not.toHaveBeenCalled();
  });

  it("shows an empty window, a stale banner with the figures, and a partial banner with the figures", async () => {
    const emptyLoader = harness((route) =>
      route === "overview"
        ? overview({
            reviewedAttempts: 0,
            acceptedSlices: 0,
            modelContribution: [],
            recentWork: [],
            contributionTotal: 0,
          })
        : standard(route),
    );
    const empty = await mount(emptyLoader.loader);
    expect(byTestId(empty, "insights-empty").textContent).toContain("Nothing matches these filters.");

    const staleLoader = harness((route) => (route === "overview" ? overview({ stale: true }) : standard(route)));
    const stale = await mount(staleLoader.loader);
    expect(byTestId(stale, "insights-stale").textContent).toContain("These figures are more than a day behind the clock.");
    expect(textOf(stale)).toContain("Accepted slices");
    expect(textOf(stale)).toContain("2");

    const partialLoader = harness((route) => (route === "overview" ? overview({ partial: true }) : standard(route)));
    const partial = await mount(partialLoader.loader);
    expect(byTestId(partial, "insights-partial").textContent).toContain(
      "Some records or metrics are incomplete. See the coverage strip.",
    );
    expect(textOf(partial)).toContain("not on the record");
  });

  it("keeps the chart in text, labels PM judgment, and never offers merge, reset, or accept", async () => {
    const { loader } = harness(standard);
    const container = await mount(loader);
    const caption = findAll(container, (element) => element.tagName === "FIGCAPTION")[0];
    expect(caption.textContent).toContain("Accepted slices by observed model. Not a ranking.");
    expect(textOf(container)).toContain("=1+1");
    expect(findAll(container, (element) => element.tagName === "CANVAS")).toHaveLength(0);
    await fire(byTestId(container, "insights-tab-quality"), "click");
    await flush();
    expect(textOf(container)).toContain("PM judgment · rubric v1");
    const labels = findAll(container, (element) => element.tagName === "BUTTON").map((element) =>
      element.textContent.trim().toLowerCase(),
    );
    for (const label of labels) {
      expect(["merge", "reset", "accept"]).not.toContain(label);
    }
  });
});

describe("InsightsView interaction", () => {
  it("moves tab focus with the arrow keys and loads that tab", async () => {
    const { calls, loader } = harness(standard);
    const container = await mount(loader);
    await fire(byTestId(container, "insights-tab-overview"), "keydown", { key: "ArrowRight" });
    await flush();
    expect((document as any).activeElement).toBe(byTestId(container, "insights-tab-models"));
    expect(calls.some((call) => call.route === "models")).toBe(true);
  });

  it("moves between model rows and drills into work without clearing the project", async () => {
    const { calls, loader } = harness(standard);
    const container = await mount(loader);
    await fire(byTestId(container, "insights-tab-models"), "click");
    await flush();
    const rows = findAll(container, (element) => element.getAttribute("data-testid") === "insights-model-row");
    expect(rows).toHaveLength(2);
    await fire(rows[0], "keydown", { key: "ArrowDown" });
    expect((document as any).activeElement).toBe(rows[1]);
    await fire((document as any).activeElement, "keydown", { key: "Enter" });
    await flush();
    const drilled = calls.filter((call) => call.route === "work");
    expect(drilled.length).toBeGreaterThan(0);
    expect(drilled[drilled.length - 1]?.query).toMatchObject({
      project: "meridian",
      model: "zeta",
      harness: "grok",
      role: "worker",
      range: "30d",
      limit: 50,
      offset: 0,
    });
    expect(textOf(byTestId(container, "insights-scope"))).toContain("meridian");
    expect((byTestId(container, "insights-filter-role") as any).value).toBe("worker");
    const active = (document as any).activeElement as FakeElement;
    const panel = byTestId(container, "insights-panel");
    expect(active.isConnected).toBe(true);
    expect(panel.contains(active)).toBe(true);
    expect(active.getAttribute("data-testid")).toBe("insights-panel");
    expect(byTestId(container, "insights-tab-work").getAttribute("aria-selected")).toBe("true");
  });

  it("does not move focus onto a detached node", () => {
    const loose = document.createElement("button") as unknown as FakeElement;
    const before = (document as any).activeElement;
    loose.focus();
    expect((document as any).activeElement).toBe(before);
    (document.body as unknown as FakeElement).appendChild(loose);
    loose.focus();
    expect((document as any).activeElement).toBe(loose);
  });

  it("pages fifty rows at a time and resets the offset when the project changes", async () => {
    const { calls, loader } = harness((route) =>
      route === "overview" ? overview({ total: 80, recentWork: [workItem()] }) : standard(route),
    );
    const container = await mount(loader);
    expect(calls[0]?.query).toMatchObject({ limit: 50, offset: 0 });
    expect(byTestId(container, "insights-paging").getAttribute("aria-label")).toBe("Insights pages");
    expect((byTestId(container, "insights-page-prev") as any).disabled).toBe(true);
    expect(byTestId(container, "insights-page-status").textContent).toBe("Showing 1-1 of 80");
    await fire(byTestId(container, "insights-page-next"), "click");
    await flush();
    const paged = calls.filter((call) => call.route === "overview");
    expect(paged[paged.length - 1]?.query.offset).toBe(50);
    expect(paged[paged.length - 1]?.query.limit).toBe(50);
    expect(byTestId(container, "insights-page-status").textContent).toBe("Showing 51-51 of 80");
    const project = byTestId(container, "insights-filter-project");
    (project as any).value = "atlas";
    await fire(project, "change");
    await flush();
    const moved = calls.filter((call) => call.route === "overview");
    expect(moved[moved.length - 1]?.query).toMatchObject({ project: "atlas", offset: 0, limit: 50 });
  });

  it("commits a text filter on Enter, refreshes on demand, and sorts by the chosen column", async () => {
    const { calls, loader } = harness(standard);
    const container = await mount(loader);
    const seat = byTestId(container, "insights-filter-seat");
    (seat as any).value = "w8";
    await fire(seat, "input");
    await fire(seat, "change");
    await flush();
    expect(calls).toHaveLength(1);
    await fire(seat, "keydown", { key: "Enter" });
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.query.seat).toBe("w8");
    expect(calls[1]?.query.project).toBe("meridian");

    await fire(byTestId(container, "insights-refresh"), "click");
    await flush();
    expect(calls).toHaveLength(3);

    await fire(byTestId(container, "insights-tab-models"), "click");
    await flush();
    await fire(byTestId(container, "insights-sort-acceptedSlices"), "click");
    await flush();
    const sorted = calls.filter((call) => call.route === "models");
    expect(sorted[sorted.length - 1]?.query.sort).toBe("acceptedSlices");
    expect(sorted[sorted.length - 1]?.query.seat).toBe("w8");
  });

  it("expands a work row from the keyboard and shows unsupported line counts", async () => {
    const { loader } = harness(standard);
    const container = await mount(loader);
    await fire(byTestId(container, "insights-tab-work"), "click");
    await flush();
    await fire(byTestId(container, "insights-work-row"), "keydown", { key: "Enter" });
    expect(textOf(container)).toContain("diff");
    expect(textOf(container)).toContain("abc1234");
    expect(textOf(container)).toContain("Source commits unsupported");
    expect(textOf(container)).not.toContain("the change landed");
  });

  it("shows unknown tokens as unknown and a reported zero as zero", async () => {
    const unknownLoader = harness((route) => (route === "usage" ? usage() : standard(route)));
    const unknown = await mount(unknownLoader.loader);
    await fire(byTestId(unknown, "insights-tab-usage"), "click");
    await flush();
    expect(byTestId(unknown, "insights-token-total").textContent).toContain("unknown");
    expect(textOf(unknown)).not.toContain("Provider reported zero.");
    expect(textOf(unknown)).toContain("Subscription usage percentages are quota metrics, not slice tokens or dollars.");

    const zeroLoader = harness((route) =>
      route === "usage" ? usage({ tokens: tokens(0), observedEvents: 1 }) : standard(route),
    );
    const zero = await mount(zeroLoader.loader);
    await fire(byTestId(zero, "insights-tab-usage"), "click");
    await flush();
    expect(byTestId(zero, "insights-token-total").textContent).toContain("0");
    expect(textOf(zero)).toContain("Provider reported zero.");
  });

  it("exports a neutralized CSV of the loaded view", async () => {
    const exported: string[] = [];
    const { loader } = harness(standard);
    const container = document.createElement("div") as unknown as FakeElement;
    (document.body as unknown as FakeElement).appendChild(container);
    const root = createRoot(container as unknown as Element);
    mounts.push({ container, root, unmounted: false });
    await act(async () => {
      root.render(
        <InsightsView
          loader={loader}
          projects={[{ key: "meridian", label: "Meridian" }]}
          currentProjectKey="meridian"
          onExport={(_kind, filename, body) => exported.push(`${filename}\n${body}`)}
        />,
      );
    });
    await flush();
    await fire(byTestId(container, "insights-export-csv"), "click");
    const box = byTestId(container, "insights-export-body") as any;
    expect(box.value).toContain("'=1+1");
    expect(exported[0]).toContain("insights-overview.csv");
    expect(exported[0]).toContain("'=1+1");
  });

  it("aborts the in-flight load on unmount", async () => {
    const { calls, loader } = harness(() => new Promise<InsightsResponse>(() => {}));
    const container = await mount(loader);
    const entry = mounts.find((item) => item.container === container);
    expect(entry).toBeTruthy();
    entry!.unmounted = true;
    await act(async () => entry!.root.unmount());
    expect(calls[0]?.signal.aborted).toBe(true);
  });
});
