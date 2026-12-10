import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McRail } from "./McRail";
import { ProjectsRail } from "./ProjectsRail";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import type { WorkerRosterDialogProps } from "./WorkerRosterDialog";
import type { Project } from "./projectModel";
import { HttpTransportError } from "../transport/types";
import type { WorkspaceState } from "./workspaces";
import {
  publishSeatRoster,
  resetSeatRosterForTesting,
} from "./seatPresentation";
import {
  publishUsageRoster,
  resetUsageRosterStoreForTesting,
} from "./UsageStrip";
import { section3Fixture } from "./usageRoster.fixture";

const callMock = vi.fn();

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...args: unknown[]) => callMock(...args),
  }),
}));

vi.mock("../transport/profiles", () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("./WorkerRosterDialog", async (original) => ({
  ...await original<typeof import("./WorkerRosterDialog")>(),
  WorkerRosterDialog: ({ project }: WorkerRosterDialogProps) => <div role="dialog">Workers · {project.name}</div>,
}));

// ProjectsRail needs real React state and event handling, but cockpit deliberately
// has no jsdom/testing-library dependency. This is the smallest DOM surface
// react-dom needs for these render-level interactions.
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
  value = "";
  // Mirrored from the attribute: React's change plugin reads `node.type` as a
  // property to recognise a text input, so an unmirrored `type` silently
  // swallows every keystroke React would have delivered to onChange.
  type = "";
  title = "";
  draggable = false;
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

  get options() {
    return this.children;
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
    if (key === "type") this.type = String(value);
    if (key === "title") this.title = String(value);
    if (key === "value") this.value = String(value);
    if (key === "draggable") this.draggable = value === true || value === "true";
  }

  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }

  removeAttribute(key: string) {
    delete this.attrs[key];
  }

  hasAttribute(key: string) {
    return key in this.attrs;
  }

  // Vitest serializes elements when an assertion about them fails; without
  // this a real regression reports "getAttributeNames is not a function"
  // instead of the count that went wrong.
  getAttributeNames() {
    return Object.keys(this.attrs);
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

  // Real focus bookkeeping: the overflow menu moves focus with the arrow keys
  // and hands it back on Escape, and none of that is assertable against a
  // no-op focus().
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  // With no `oninput` on this synthetic document, React 19 takes its legacy
  // change-event polyfill, which watches the focused element through
  // attachEvent/detachEvent. Typing into a controlled input is unobservable
  // without them.
  attachEvent() {}

  detachEvent() {}

  remove() {
    this.parentNode?.removeChild(this);
  }
}

class FakeHTMLElement extends FakeElement {}
class FakeHTMLIFrameElement extends FakeHTMLElement {}

function installDom() {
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
      const element = new FakeHTMLElement("fragment");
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
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    // React's select plugin reads a selection off the focused element on the
    // same key events its change polyfill uses.
    getSelection: () => ({
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  doc.defaultView = win;
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  (globalThis as any).HTMLElement = FakeHTMLElement;
  (globalThis as any).HTMLIFrameElement = FakeHTMLIFrameElement;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).Node = FakeNode;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function byClass(root: FakeNode, className: string) {
  return findAll(root, (element) => element.className.split(/\s+/).includes(className));
}

function projectNames(root: FakeNode) {
  return byClass(root, "mc-project-name").map((element) => element.textContent);
}

function settingsProjectNames(root: FakeNode) {
  return byClass(root, "settings-project-pick").map((row) => (row.children[0] as FakeElement).textContent);
}

function pinButtons(root: FakeNode) {
  return byClass(root, "mc-project-pin-btn");
}

function makeDataTransfer(payload = "") {
  return {
    effectAllowed: "",
    dropEffect: "",
    setData: vi.fn(),
    getData: vi.fn((type: string) => (type === "text/plain" ? payload : "")),
  };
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
  return event;
}

function byTestId(root: FakeNode, id: string): FakeElement | undefined {
  return findAll(root, (element) => element.getAttribute("data-testid") === id)[0];
}

function menuItemLabels(root: FakeNode) {
  return byClass(root, "mc-overflow-item-label").map((element) => element.textContent);
}

const baseProjects: Project[] = [
  {
    name: "Alpha",
    folder: "C:\\dev\\Alpha",
    createdAt: "2026-07-01",
    lastActiveAt: "2026-07-01",
    order: 0,
  },
  {
    name: "Beta",
    folder: "C:\\dev\\Beta",
    createdAt: "2026-07-02",
    lastActiveAt: "2026-07-02",
    order: 1,
  },
  {
    name: "Gamma",
    folder: "C:\\dev\\Gamma",
    createdAt: "2026-07-03",
    lastActiveAt: "2026-07-03",
    order: 2,
  },
];

const workspaceState: WorkspaceState = {
  activeFolder: "C:\\dev\\Alpha",
  openFolders: baseProjects.map((project) => project.folder),
};

function withOrders(order: string[]): Project[] {
  return order.map((folder, index) => {
    const base = baseProjects.find((project) => project.folder === folder)!;
    return { ...base, order: index, pinned: false };
  });
}

function mountRail(initialProjects = baseProjects, withSettings = false) {
  installDom();
  const container = document.createElement("div") as unknown as FakeElement;
  const root: Root = createRoot(container as any);
  const callbacks = {
    onSwitch: vi.fn(),
    onFocusSession: vi.fn(),
    onCloseSession: vi.fn(),
    onCloseProject: vi.fn(),
    onDeleteProject: vi.fn(),
    onRefreshProjects: vi.fn(),
    onResumeConversation: vi.fn(),
  };

  const render = async (projects: Project[]) => {
    await act(async () => {
      root.render(
        <>
          <ProjectsRail
            projects={projects}
            sessionsByWorkspace={new Map()}
            workspaceState={workspaceState}
            {...callbacks}
          />
          {withSettings && <ProjectsSettings
            projects={projects}
            activeFolder={workspaceState.activeFolder}
            sessionsByWorkspace={new Map()}
            onRefreshProjects={callbacks.onRefreshProjects}
            onCloseProject={callbacks.onCloseProject}
            onDeleteProject={callbacks.onDeleteProject}
            onSaveEligibility={async () => {}}
            onOpenWorker={() => {}}
            onWorkerRemoved={() => {}}
            onSeatAccountChange={() => {}}
          />}
        </>,
      );
    });
  };

  return {
    container,
    root,
    callbacks,
    render,
    async ready() {
      await render(initialProjects);
    },
    async unmount() {
      await act(async () => root.unmount());
    },
  };
}

async function dragDrop(container: FakeNode, fromIndex: number, toIndex: number, sourceFolder?: string) {
  const rows = byClass(container, "mc-project-row");
  const source = sourceFolder ?? baseProjects[fromIndex]?.folder ?? "";
  const dataTransfer = makeDataTransfer(source);
  await fire(rows[fromIndex], "dragstart", { dataTransfer });
  await fire(rows[toIndex], "dragover", { dataTransfer });
  await fire(rows[toIndex], "drop", { dataTransfer });
}

beforeEach(() => {
  callMock.mockReset();
});

describe("ProjectsRail production interactions", () => {
  it("shares pending rail order and Settings pins through both writes and registry refreshes", async () => {
    const orderSave = deferred();
    const pinSave = deferred();
    callMock.mockReturnValueOnce(orderSave.promise).mockReturnValueOnce(pinSave.promise);
    const delta = { ...baseProjects[2]!, name: "Delta", folder: "C:\\dev\\Delta", order: 3 };
    const live = mountRail([...baseProjects, delta], true);
    const lanes = () => [
      projectNames(live.container),
      settingsProjectNames(live.container),
    ];
    const both = (names: string[]) => expect(lanes()).toEqual([names, names]);
    const [alpha, beta, gamma] = baseProjects;
    const reordered = withOrders([beta!.folder, alpha!.folder, gamma!.folder]);
    const epsilon = { ...delta, name: "Epsilon", folder: "C:\\dev\\Epsilon" };
    try {
      await live.ready();
      await dragDrop(live.container, 0, 1, alpha!.folder);
      both(["Beta", "Alpha", "Gamma", "Delta"]);
      await live.render([...baseProjects, epsilon]);
      both(["Beta", "Alpha", "Gamma", "Epsilon"]);

      const settingsPin = findAll(live.container, (el) => el.getAttribute("aria-label") === "Pin Gamma")[0]!;
      await fire(settingsPin, "click");
      both(["Gamma", "Beta", "Alpha", "Epsilon"]);
      expect(callMock.mock.calls.map(([command]) => command)).toEqual(["projects_set_order"]);

      await act(async () => orderSave.resolve());
      await live.render([...reordered, epsilon]);
      both(["Gamma", "Beta", "Alpha", "Epsilon"]);
      expect(callMock).toHaveBeenLastCalledWith("projects_set_pinned", { folder: gamma!.folder, pinned: true });

      await act(async () => pinSave.resolve());
      await live.render([...reordered.map((project) => ({ ...project, pinned: project.folder === gamma!.folder })), epsilon]);
      both(["Gamma", "Beta", "Alpha", "Epsilon"]);
      expect(pinButtons(live.container)[0]!.className).toContain("pinned");
      expect(findAll(live.container, (el) => el.getAttribute("aria-label") === "Unpin Gamma")).toHaveLength(1);

      // A later registry change is visible after reconciliation clears the edits.
      await live.render([...baseProjects, epsilon]);
      both(["Alpha", "Beta", "Gamma", "Epsilon"]);
    } finally {
      await live.unmount();
    }
  });

  it("clears the shared order on settlement when the registry agreed before the response", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const live = mountRail(baseProjects, true);
    const both = (names: string[]) => {
      expect(projectNames(live.container)).toEqual(names);
      expect(settingsProjectNames(live.container)).toEqual(names);
    };
    const [alpha, beta, gamma] = baseProjects;
    const order = [beta!.folder, alpha!.folder, gamma!.folder];
    try {
      await live.ready();
      await dragDrop(live.container, 0, 1, alpha!.folder);
      expect(callMock).toHaveBeenCalledExactlyOnceWith("projects_set_order", { order });

      await live.render(withOrders(order));
      both(["Beta", "Alpha", "Gamma"]);
      expect(live.callbacks.onRefreshProjects).not.toHaveBeenCalled();

      await act(async () => save.resolve());
      expect(live.callbacks.onRefreshProjects).toHaveBeenCalledOnce();
      both(["Beta", "Alpha", "Gamma"]);

      await live.render(baseProjects);
      both(["Alpha", "Beta", "Gamma"]);
    } finally {
      await live.unmount();
    }
  });

  it("keeps the worker roster on its opening project and closes it when that project disappears", async () => {
    const live = mountRail(baseProjects, true);
    const dialog = () => findAll(document.body as unknown as FakeElement, (el) => el.getAttribute("role") === "dialog")[0];
    try {
      await live.ready();
      const manage = findAll(live.container, (el) => el.tagName === "BUTTON" && el.textContent === "Add or remove workers")[0]!;
      await fire(manage, "click");
      expect(dialog()?.textContent).toBe("Workers · Alpha");

      await fire(byClass(live.container, "settings-project-pick")[1]!, "click");
      expect(byClass(live.container, "settings-project-page-top")[0]?.textContent).toBe("Beta");
      expect(dialog()?.textContent).toBe("Workers · Alpha");

      await live.render(baseProjects.slice(1));
      expect(dialog()).toBeUndefined();
      await live.render(baseProjects);
      expect(dialog()).toBeUndefined();
    } finally {
      await live.unmount();
    }
  });

  it("reorders rows in the drop handler before projects_set_order resolves", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const rail = mountRail();
    await rail.ready();
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);

    await dragDrop(rail.container, 0, 2, "C:\\dev\\Alpha");

    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);
    expect(callMock).toHaveBeenCalledWith("projects_set_order", {
      order: ["C:\\dev\\Beta", "C:\\dev\\Gamma", "C:\\dev\\Alpha"],
    });
    expect(rail.callbacks.onRefreshProjects).not.toHaveBeenCalled();

    // Stale authoritative props while the write is pending must not snap back.
    await rail.render(baseProjects);
    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);

    await act(async () => save.resolve());
    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);
    expect(rail.callbacks.onRefreshProjects).toHaveBeenCalledTimes(1);

    await rail.render(withOrders(["C:\\dev\\Beta", "C:\\dev\\Gamma", "C:\\dev\\Alpha"]));
    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);
    await rail.unmount();
  });

  it("reorders from the dataTransfer payload even when React drag state is not committed", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const rail = mountRail();
    await rail.ready();

    // No dragstart — production drop must still read the DnD payload (and/or
    // a sync ref set outside React commit timing). This is the McRail lesson.
    const rows = byClass(rail.container, "mc-project-row");
    const dataTransfer = makeDataTransfer("C:\\dev\\Alpha");
    await fire(rows[2], "dragover", { dataTransfer });
    await fire(rows[2], "drop", { dataTransfer });

    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);
    expect(callMock).toHaveBeenCalledWith("projects_set_order", {
      order: ["C:\\dev\\Beta", "C:\\dev\\Gamma", "C:\\dev\\Alpha"],
    });
    await rail.unmount();
  });

  it("renders intact pin icons with matching accessible names", async () => {
    const rail = mountRail();
    await rail.ready();
    for (const button of pinButtons(rail.container)) {
      expect(button.textContent.trim()).toBe("\u{1f4cc}");
      expect(button.getAttribute("aria-label")).toBe("Pin project");
    }
    await rail.unmount();
  });

  it("renders pin grouping before projects_set_pinned resolves and keeps it under stale props", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const rail = mountRail();
    await rail.ready();

    await fire(pinButtons(rail.container)[1], "click");

    expect(projectNames(rail.container)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(pinButtons(rail.container)[0].className).toContain("pinned");
    expect(callMock).toHaveBeenCalledWith("projects_set_pinned", {
      folder: "C:\\dev\\Beta",
      pinned: true,
    });

    await rail.render(baseProjects);
    expect(projectNames(rail.container)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(pinButtons(rail.container)[0].className).toContain("pinned");
    await rail.unmount();
  });

  it("lets a later rapid reorder win when an earlier save settles out of order", async () => {
    const first = deferred();
    const second = deferred();
    callMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const rail = mountRail();
    await rail.ready();

    // Alpha → bottom, then immediately Gamma → top of the new list.
    await dragDrop(rail.container, 0, 2, "C:\\dev\\Alpha");
    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);

    await dragDrop(rail.container, 1, 0, "C:\\dev\\Gamma");
    expect(projectNames(rail.container)).toEqual(["Gamma", "Beta", "Alpha"]);

    // First save finishes after the second interaction — must not revive the
    // intermediate order once the later intent is the live overlay.
    await act(async () => first.resolve());
    await rail.render(withOrders(["C:\\dev\\Beta", "C:\\dev\\Gamma", "C:\\dev\\Alpha"]));
    expect(projectNames(rail.container)).toEqual(["Gamma", "Beta", "Alpha"]);

    await act(async () => second.resolve());
    await rail.render(withOrders(["C:\\dev\\Gamma", "C:\\dev\\Beta", "C:\\dev\\Alpha"]));
    expect(projectNames(rail.container)).toEqual(["Gamma", "Beta", "Alpha"]);

    expect(callMock.mock.calls.map((call) => call[0])).toEqual([
      "projects_set_order",
      "projects_set_order",
    ]);
    await rail.unmount();
  });

  it("lets a later pin/unpin win and does not revive the superseded pin after props catch up", async () => {
    const first = deferred();
    const second = deferred();
    callMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const rail = mountRail();
    await rail.ready();

    await fire(pinButtons(rail.container)[0], "click"); // pin Alpha
    expect(pinButtons(rail.container)[0].className).toContain("pinned");

    await fire(pinButtons(rail.container)[0], "click"); // unpin Alpha
    expect(pinButtons(rail.container)[0].className).not.toContain("pinned");
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);

    await act(async () => first.resolve());
    await rail.render([
      { ...baseProjects[0], pinned: true, order: 0 },
      baseProjects[1],
      baseProjects[2],
    ]);
    // Later intent was unpin — must not re-apply the older pin once props
    // briefly reflect the superseded write.
    expect(pinButtons(rail.container)[0].className).not.toContain("pinned");
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);

    await act(async () => second.resolve());
    await rail.render(baseProjects);
    expect(pinButtons(rail.container)[0].className).not.toContain("pinned");
    await rail.unmount();
  });

  it("restores authoritative state and surfaces the transport error on failure", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const rail = mountRail();
    await rail.ready();

    await fire(pinButtons(rail.container)[0], "click");
    expect(pinButtons(rail.container)[0].className).toContain("pinned");

    await act(async () => save.reject(new Error("registry locked")));

    expect(pinButtons(rail.container)[0].className).not.toContain("pinned");
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(byClass(rail.container, "mc-projects-error")[0].textContent).toContain("registry locked");
    expect(consoleError).toHaveBeenCalled();
    expect(rail.callbacks.onRefreshProjects).not.toHaveBeenCalled();
    consoleError.mockRestore();
    await rail.unmount();
  });

  it("rolls order back to authoritative props when the save fails", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const rail = mountRail();
    await rail.ready();

    await dragDrop(rail.container, 0, 2, "C:\\dev\\Alpha");
    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);

    await act(async () => save.reject(new Error("order write failed")));

    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(byClass(rail.container, "mc-projects-error")[0].textContent).toContain("order write failed");
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
    await rail.unmount();
  });

  it("keeps expand/click behavior after an optimistic reorder", async () => {
    vi.useFakeTimers();
    const save = deferred();
    callMock.mockImplementation((command: string) => {
      if (command === "projects_set_order") return save.promise;
      if (command === "claude_recent_sessions") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    const rail = mountRail();
    await rail.ready();

    const rowsBefore = byClass(rail.container, "mc-project-row");
    const dataTransfer = makeDataTransfer("C:\\dev\\Alpha");
    await fire(rowsBefore[0], "dragstart", { dataTransfer });
    await fire(rowsBefore[2], "drop", { dataTransfer });
    await fire(rowsBefore[0], "dragend", { dataTransfer });
    expect(projectNames(rail.container)).toEqual(["Beta", "Gamma", "Alpha"]);

    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    const rows = byClass(rail.container, "mc-project-row");
    await fire(rows[0], "click");
    expect(rail.callbacks.onSwitch).toHaveBeenCalledWith("C:\\dev\\Beta");

    const expand = byClass(rail.container, "mc-project-expand-btn")[0];
    await fire(expand, "click");
    expect(expand.textContent).toBe("▾");
    vi.useRealTimers();
    await rail.unmount();
  });
});

describe("project rows put close and delete in a labeled overflow menu", () => {
  const ALPHA_MENU = "mc-project-actions-c-dev-alpha";

  function alphaTrigger(container: FakeNode) {
    return byTestId(container, `${ALPHA_MENU}-trigger`)!;
  }

  /**
   * Open menus portal to the owning document's body — never the rail that
   * holds the trigger — so menu lookups start at the body, not the container.
   */
  function menuScope(container: FakeNode): FakeNode {
    return (container as FakeElement).ownerDocument?.body ?? container;
  }

  async function openAlphaMenu(container: FakeNode) {
    await fire(alphaTrigger(container), "click");
    return byTestId(menuScope(container), `${ALPHA_MENU}-menu`)!;
  }

  it("keeps the destructive icons off the row and names the menu that holds them", async () => {
    const rail = mountRail();
    await rail.ready();

    // The old inline icons are gone — neither close nor delete sits on the row.
    expect(byClass(rail.container, "mc-project-delete-btn")).toHaveLength(0);
    expect(byClass(rail.container, "mc-project-close-btn")).toHaveLength(0);
    // Pin is not destructive and stays inline.
    expect(pinButtons(rail.container)).toHaveLength(3);

    const trigger = alphaTrigger(rail.container);
    expect(trigger.textContent).toBe("More actions ▾");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-label")).toBe("More actions for Alpha");
    // Closed: no destructive control is rendered at all.
    expect(byTestId(rail.container, `${ALPHA_MENU}-delete-project`)).toBeUndefined();

    const menu = await openAlphaMenu(rail.container);
    expect(menu.getAttribute("role")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(menuItemLabels(menuScope(rail.container))).toEqual([
      "Close project — keeps its files",
      "Delete project — erases its files",
    ]);
    // Only the row whose trigger was clicked opens a menu.
    expect(findAll(menuScope(rail.container), (el) => el.getAttribute("role") === "menu")).toHaveLength(1);

    expect(rail.callbacks.onCloseProject).not.toHaveBeenCalled();
    expect(rail.callbacks.onDeleteProject).not.toHaveBeenCalled();
    await rail.unmount();
  });

  it("Close project takes the project off the rail and deletes nothing", async () => {
    const rail = mountRail();
    await rail.ready();
    await openAlphaMenu(rail.container);

    await fire(byTestId(menuScope(rail.container), `${ALPHA_MENU}-close-project`)!, "click");

    expect(rail.callbacks.onCloseProject).toHaveBeenCalledWith("C:\\dev\\Alpha");
    expect(rail.callbacks.onDeleteProject).not.toHaveBeenCalled();
    expect(callMock).not.toHaveBeenCalledWith("projects_delete", expect.anything());
    // No confirmation, because nothing irreversible happened.
    expect(byTestId(rail.container, "delete-project-confirm")).toBeUndefined();
    // The menu closes behind the choice.
    expect(findAll(menuScope(rail.container), (el) => el.getAttribute("role") === "menu")).toHaveLength(0);
    await rail.unmount();
  });

  it("Delete project still arms a confirmation and still needs an explicit yes", async () => {
    const rail = mountRail();
    await rail.ready();
    await openAlphaMenu(rail.container);

    await fire(byTestId(menuScope(rail.container), `${ALPHA_MENU}-delete-project`)!, "click");

    // Picking the item only arms the confirm — nothing is deleted yet.
    expect(rail.callbacks.onDeleteProject).not.toHaveBeenCalled();
    const confirm = byTestId(rail.container, "delete-project-confirm")!;
    expect(confirm).toBeTruthy();
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(confirm.textContent).toContain("Permanently delete");
    expect(confirm.textContent).toContain("deletes its folders on disk");
    expect(confirm.textContent).toContain("cannot be undone");

    // Cancel leaves the project alone.
    await fire(byClass(rail.container, "mc-project-delete-cancel")[0], "click");
    expect(byTestId(rail.container, "delete-project-confirm")).toBeUndefined();
    expect(rail.callbacks.onDeleteProject).not.toHaveBeenCalled();

    // Only the confirm button fires the irreversible delete.
    await openAlphaMenu(rail.container);
    await fire(byTestId(menuScope(rail.container), `${ALPHA_MENU}-delete-project`)!, "click");
    await fire(byClass(rail.container, "mc-project-delete-go")[0], "click");
    expect(rail.callbacks.onDeleteProject).toHaveBeenCalledTimes(1);
    expect(rail.callbacks.onDeleteProject).toHaveBeenCalledWith("C:\\dev\\Alpha");
    await rail.unmount();
  });

  it("opens, navigates and releases focus from the keyboard", async () => {
    const rail = mountRail();
    await rail.ready();
    const trigger = alphaTrigger(rail.container);

    // Arrow-down opens the menu and lands on the first item.
    await fire(trigger, "keydown", { key: "ArrowDown" });
    let menu = byTestId(menuScope(rail.container), `${ALPHA_MENU}-menu`)!;
    expect(menu).toBeTruthy();
    const close = byTestId(menuScope(rail.container), `${ALPHA_MENU}-close-project`)!;
    const remove = byTestId(menuScope(rail.container), `${ALPHA_MENU}-delete-project`)!;
    expect(document.activeElement).toBe(close);

    await fire(close, "keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(remove);

    // Wraps rather than dead-ending.
    await fire(remove, "keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(close);
    await fire(close, "keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(remove);
    await fire(remove, "keydown", { key: "Home" });
    expect(document.activeElement).toBe(close);
    await fire(close, "keydown", { key: "End" });
    expect(document.activeElement).toBe(remove);

    // Escape closes and hands focus back to the trigger.
    await fire(remove, "keydown", { key: "Escape" });
    expect(byTestId(menuScope(rail.container), `${ALPHA_MENU}-menu`)).toBeUndefined();
    expect(document.activeElement).toBe(trigger);
    expect(rail.callbacks.onDeleteProject).not.toHaveBeenCalled();

    // Tab is NOT swallowed: the menu closes and focus continues past it.
    await fire(trigger, "keydown", { key: "ArrowDown" });
    menu = byTestId(menuScope(rail.container), `${ALPHA_MENU}-menu`)!;
    expect(menu).toBeTruthy();
    const tab = await fire(
      byTestId(menuScope(rail.container), `${ALPHA_MENU}-close-project`)!,
      "keydown",
      { key: "Tab" },
    );
    expect(tab.defaultPrevented).toBe(false);
    expect(byTestId(menuScope(rail.container), `${ALPHA_MENU}-menu`)).toBeUndefined();

    // Keyboard selection runs the action, and it is still the non-destructive one.
    await fire(trigger, "keydown", { key: "ArrowDown" });
    await fire(byTestId(menuScope(rail.container), `${ALPHA_MENU}-close-project`)!, "keydown", {
      key: "Enter",
    });
    expect(rail.callbacks.onCloseProject).toHaveBeenCalledWith("C:\\dev\\Alpha");
    expect(rail.callbacks.onDeleteProject).not.toHaveBeenCalled();
    await rail.unmount();
  });

  it("withholds Delete project from explicitly permanent entries", async () => {
    const rail = mountRail([
      ...baseProjects,
      {
        key: "atlas",
        permanent: true,
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "2026-07-01",
        lastActiveAt: "2026-07-01",
        order: 3,
      },
    ]);
    await rail.ready();

    expect(byTestId(rail.container, "mc-project-actions-c-dev-atlas-trigger")).toBeUndefined();
    await openAlphaMenu(rail.container);
    expect(menuItemLabels(menuScope(rail.container))).toEqual([
      "Close project — keeps its files",
      "Delete project — erases its files",
    ]);
    await rail.unmount();
  });

  it("preserves explicit protection when a folder moves", async () => {
    const rail = mountRail([
      ...baseProjects,
      {
        key: "atlas",
        permanent: true,
        name: "Atlas",
        folder: "D:\\work\\Atlas",
        createdAt: "2026-07-01",
        lastActiveAt: "2026-07-01",
        order: 3,
      },
    ]);
    await rail.ready();

    expect(byTestId(rail.container, "mc-project-actions-d-work-atlas-trigger")).toBeUndefined();
    await rail.unmount();
  });
});

const MUSE_MODEL = "opencode/muse-spark-1.3-contributor-free";
const QWEN_MODEL = "llama.cpp/qwen3.8-27b";
const CLAUDE_MODEL = "opus[1m]";

const identityProfiles = [
  {
    id: "muse",
    label: "Muse Spark",
    harness: "opencode",
    model: MUSE_MODEL,
  },
  {
    id: "opencode",
    label: "Local Qwen 3.8",
    harness: "opencode",
    model: QWEN_MODEL,
  },
  {
    id: "claude",
    label: "Claude",
    harness: "claude",
    model: CLAUDE_MODEL,
  },
];

const identityProject: Project = {
  name: "Atlas",
  folder: "C:\\dev\\Atlas",
  createdAt: "2026-07-01",
  lastActiveAt: "2026-07-01",
  workers: [
    {
      id: "atlas-w5",
      number: 5,
      folder: "C:\\dev\\Atlas-w5",
      label: "Worker 5",
      lastProfileId: "muse",
      harness: "opencode",
      model: MUSE_MODEL,
    },
    {
      id: "atlas-w6",
      number: 6,
      folder: "C:\\dev\\Atlas-w6",
      label: "Worker 6",
      lastProfileId: "opencode",
      harness: "opencode",
      model: QWEN_MODEL,
    },
    {
      id: "atlas-w2",
      number: 2,
      folder: "C:\\dev\\Atlas-w2",
      label: "Worker 2",
      lastProfileId: "claude",
      harness: "claude",
      model: CLAUDE_MODEL,
    },
  ],
};

describe("showProjects primary rail identity", () => {
  afterEach(() => {
    resetSeatRosterForTesting();
    resetUsageRosterStoreForTesting();
  });

  it("renders the shared identity live through McRail showProjects → ProjectsRail, ignoring a frozen harness-first label", async () => {
    // Stale strings MissionControl currently freezes without context
    // (`railLabel(s, combinedRaw)` → `${harness} · ${folder leaf}`).
    const staleSessions = [
      {
        id: "chat:w5",
        label: "opencode · Atlas-w5",
        status: "live",
        folder: "C:\\dev\\Atlas-w5",
        harness: "opencode",
        model: MUSE_MODEL,
      },
      {
        id: "chat:w6",
        label: "opencode · Atlas-w6",
        status: "live",
        folder: "C:\\dev\\Atlas-w6",
        harness: "opencode",
        model: QWEN_MODEL,
      },
      {
        id: "chat:w2",
        label: "claude · Atlas-w2",
        status: "live",
        folder: "C:\\dev\\Atlas-w2",
        harness: "claude",
        model: CLAUDE_MODEL,
      },
    ];
    const sessionsByWorkspace = new Map([["C:\\dev\\Atlas", staleSessions]]);
    const profiles = identityProfiles;
    // Configured seats: the registry row (harness + model) names the row.
    publishSeatRoster({
      workers: identityProject.workers!.map((worker) => ({
        id: worker.id as string,
        folder: worker.folder,
        number: worker.number,
        label: worker.label,
        lastProfileId: worker.lastProfileId,
        harness: worker.harness,
        model: worker.model,
      })),
      profiles,
    });
    publishUsageRoster(section3Fixture());
    callMock.mockResolvedValue([]);

    installDom();
    const container = document.createElement("div") as unknown as FakeElement;
    const root: Root = createRoot(container as any);
    await act(async () => {
      root.render(
        <McRail
          rows={[]}
          activeId={null}
          onFocus={vi.fn()}
          onClose={vi.fn()}
          onTidy={vi.fn()}
          onSpawnAll={vi.fn()}
          projects={[identityProject]}
          sessionsByWorkspace={sessionsByWorkspace}
          workspaceState={{
            activeFolder: identityProject.folder,
            openFolders: [identityProject.folder],
          }}
          onSwitchWorkspace={vi.fn()}
          onCloseProject={vi.fn()}
          onDeleteProject={vi.fn()}
          onRefreshProjects={vi.fn()}
          onResumeConversation={vi.fn()}
          fleetProject={identityProject}
          profiles={profiles}
        />,
      );
    });

    expect(byClass(container, "mc-projects-section").length).toBe(1);
    expect(byClass(container, "mc-rail-list").length).toBe(0);

    await fire(byClass(container, "mc-project-expand-btn")[0], "click");
    const primaries = byClass(container, "mc-project-subprimary").map(
      (element) => element.textContent,
    );
    const secondaries = byClass(container, "mc-project-subsecondary").map(
      (element) => element.textContent,
    );
    expect(primaries).toEqual([
      "Worker 5 · Muse Spark",
      "Worker 6 · Local Qwen 3.8",
      "Worker 2 · Claude · Opus",
    ]);
    expect(secondaries).toEqual([
      "Muse Spark 1.3 · Idle",
      "Qwen3.8 27B · Idle",
      "Claude · Idle",
    ]);
    const labels = primaries.join("\n");
    expect(labels).not.toContain("opencode · Atlas-w5");
    expect(labels).not.toContain("opencode · Atlas-w6");
    expect(labels).not.toContain("claude · Atlas-w2");
    expect(labels).not.toContain("Codex · Codex");

    const details = byClass(container, "mc-project-sublabel").map(
      (element) =>
        `${element.title} ${element.getAttribute("aria-label") ?? ""}`,
    );
    expect(details[0]).toContain(MUSE_MODEL);
    expect(details[1]).toContain(QWEN_MODEL);
    expect(details[2]).toContain(CLAUDE_MODEL);
    expect(details[2]).toContain("Claude Personal");
    expect(details[0]).not.toMatch(/muse spark 1\.3 contributor/i);
    expect(details[1]).not.toMatch(/Claude|Personal|\bWork\b/i);

    await act(async () => {
      publishSeatRoster({
        workers: identityProject.workers!.map((worker) => ({
          id: worker.id as string,
          folder: worker.folder,
          number: worker.number,
          label: worker.label,
          lastProfileId: worker.lastProfileId,
          harness: worker.harness,
          model: worker.model,
        })),
        profiles: profiles.map((profile) =>
          profile.id === "muse"
            ? { ...profile, label: "Muse Spark Hosted" }
            : profile,
        ),
      });
    });
    expect(byClass(container, "mc-project-subprimary")[0].textContent).toBe(
      "Worker 5 · Muse Spark Hosted",
    );

    await act(async () => root.unmount());
  });

  it("keeps Worker N and the model visible on all six Zen primaries, with raw ids in details", async () => {
    const zenProfiles = [
      { id: "antigravity", label: "Antigravity", harness: "antigravity", model: "gemini-3.8-flash-high" },
      { id: "claude", label: "Claude", harness: "claude", model: "opus[1m]" },
      { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
      { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" },
      { id: "opencode", label: "Opencode", harness: "opencode", model: QWEN_MODEL },
      {
        id: "muse-spark-1-3-contributor-free",
        label: "opencode/muse-spark-1.3-contributor-free",
        harness: "opencode",
        model: MUSE_MODEL,
      },
    ];
    const seats = [
      { id: "atlas-w4", number: 4, folder: "C:\\dev\\Atlas-w4", label: "Worker 4", lastProfileId: "antigravity", harness: "antigravity", model: "gemini-3.8-flash-high" },
      { id: "atlas-w1", number: 1, folder: "C:\\dev\\Atlas-w1", label: "Worker 1", lastProfileId: "claude", harness: "claude", model: "opus[1m]" },
      { id: "atlas-w2", number: 2, folder: "C:\\dev\\Atlas-w2", label: "Worker 2", lastProfileId: "grok", harness: "grok", model: "grok-4.7" },
      { id: "atlas-w3", number: 3, folder: "C:\\dev\\Atlas-w3", label: "Worker 3", lastProfileId: "codex", harness: "codex", model: "gpt-5.3-codex-spark" },
      { id: "atlas-w6", number: 6, folder: "C:\\dev\\Atlas-w6", label: "Worker 6", lastProfileId: "opencode", harness: "opencode", model: QWEN_MODEL },
      { id: "atlas-w5", number: 5, folder: "C:\\dev\\Atlas-w5", label: "Worker 5", lastProfileId: "muse-spark-1-3-contributor-free", harness: "opencode", model: MUSE_MODEL },
    ];
    const expected = [
      { primary: "Worker 4 · Antigravity 3.8 Flash", model: "gemini-3.8-flash-high" },
      { primary: "Worker 1 · Claude · Opus", model: "opus[1m]" },
      { primary: "Worker 2 · Grok 4.7", model: "grok-4.7" },
      { primary: "Worker 3 · Codex Spark", model: "gpt-5.3-codex-spark" },
      { primary: "Worker 6 · Qwen3.8 27B", model: QWEN_MODEL },
      { primary: "Worker 5 · Muse Spark 1.3", model: MUSE_MODEL },
    ];
    const project: Project = {
      name: "Atlas",
      folder: "C:\\dev\\Atlas",
      createdAt: "2026-07-01",
      lastActiveAt: "2026-07-01",
      workers: seats,
    };
    const sessions = seats.map((seat, index) => ({
      id: `chat:w${seat.number}`,
      label: `${zenProfiles[index].harness} · Atlas-w${seat.number}`,
      status: "live",
      folder: seat.folder,
      harness: zenProfiles[index].harness,
      model: zenProfiles[index].model,
    }));
    publishSeatRoster({
      workers: seats,
      profiles: zenProfiles,
    });
    publishUsageRoster(section3Fixture());
    callMock.mockResolvedValue([]);

    installDom();
    const container = document.createElement("div") as unknown as FakeElement;
    const root: Root = createRoot(container as any);
    await act(async () => {
      root.render(
        <ProjectsRail
          projects={[project]}
          sessionsByWorkspace={new Map([[project.folder, sessions]])}
          workspaceState={{
            activeFolder: project.folder,
            openFolders: [project.folder],
          }}
          onSwitch={vi.fn()}
          onFocusSession={vi.fn()}
          onCloseSession={vi.fn()}
          onCloseProject={vi.fn()}
          onDeleteProject={vi.fn()}
          onRefreshProjects={vi.fn()}
          onResumeConversation={vi.fn()}
        />,
      );
    });

    await fire(byClass(container, "mc-project-expand-btn")[0], "click");
    const closeButton = byClass(container, "mc-project-subclose")[0];
    expect(closeButton.title).toMatch(/ends this terminal/i);
    expect(closeButton.title).not.toMatch(/keeps running/i);
    expect(closeButton.getAttribute("aria-label")).toMatch(/ends this terminal/i);
    const primaries = byClass(container, "mc-project-subprimary").map(
      (element) => element.textContent,
    );
    const details = byClass(container, "mc-project-sublabel").map(
      (element) =>
        `${element.title} ${element.getAttribute("aria-label") ?? ""}`,
    );
    expect(primaries).toEqual(expected.map((row) => row.primary));
    for (let index = 0; index < expected.length; index += 1) {
      expect(primaries[index]).toMatch(/^Worker \d+/);
      expect(primaries[index]).toContain("·");
      expect(details[index]).toContain(expected[index].model);
    }
    expect(primaries[2]).toBe("Worker 2 · Grok 4.7");
    expect(primaries.join("\n")).not.toMatch(/Worker 2 · Grok$/m);
    expect(details[5]).toContain("opencode/muse-spark-1.3-contributor-free");
    expect(details[4]).toContain("llama.cpp/qwen3.8-27b");

    await act(async () => root.unmount());
  });

  it("names the selected project and tells the next step when the list is empty", async () => {
    const filled = mountRail();
    await filled.ready();
    expect(byClass(filled.container, "mc-projects-current")[0].textContent).toContain(
      "Current: Alpha",
    );
    await filled.unmount();

    const empty = mountRail([]);
    await empty.ready();
    expect(byClass(empty.container, "mc-projects-empty")[0].textContent).toMatch(
      /Use \+ to create a new project or open an existing folder/,
    );
    expect(byClass(empty.container, "mc-projects-current")[0].textContent).toMatch(
      /No project selected/,
    );
    await empty.unmount();
  });

  it("error copy says to dismiss and try again", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const rail = mountRail();
    await rail.ready();
    await fire(pinButtons(rail.container)[0], "click");
    await act(async () => save.reject(new Error("registry locked")));
    const error = byClass(rail.container, "mc-projects-error")[0];
    expect(error.textContent).toContain("registry locked");
    expect(error.textContent).toMatch(/Click to dismiss, then try again/);
    consoleError.mockRestore();
    await rail.unmount();
  });
});

describe("projects rail load error — the fail-closed answer", () => {
  const REGISTRY_PATH = "C:\\Users\\dev\\.meridian\\projects.json";
  const MISSING_MESSAGE = `Project registry not found at ${REGISTRY_PATH}.`;
  const loadError = {
    message: MISSING_MESSAGE,
    failure: "missing",
    registryPath: REGISTRY_PATH,
  };

  function mountWithLoadError(
    projects: Project[],
    projectsLoadError: typeof loadError | null,
  ) {
    installDom();
    const container = document.createElement("div") as unknown as FakeElement;
    const root: Root = createRoot(container as any);
    const onRefreshProjects = vi.fn();
    const callbacks = {
      onSwitch: vi.fn(),
      onFocusSession: vi.fn(),
      onCloseSession: vi.fn(),
      onCloseProject: vi.fn(),
      onDeleteProject: vi.fn(),
      onRefreshProjects,
      onResumeConversation: vi.fn(),
    };
    return {
      container,
      onRefreshProjects,
      async render(next: { projects?: Project[]; projectsLoadError?: typeof loadError | null } = {}) {
        await act(async () => {
          root.render(
            <ProjectsRail
              projects={next.projects ?? projects}
              projectsLoadError={
                "projectsLoadError" in next ? next.projectsLoadError! : projectsLoadError
              }
              sessionsByWorkspace={new Map()}
              workspaceState={workspaceState}
              {...callbacks}
            />,
          );
        });
      },
      async unmount() {
        await act(async () => root.unmount());
      },
    };
  }

  it("shows the fail-closed error naming the consulted path — not a list, not the empty state", async () => {
    const rail = mountWithLoadError([], loadError);
    await rail.render();

    const block = byTestId(rail.container, "mc-projects-load-error")!;
    expect(block).toBeTruthy();
    expect(block.textContent).toContain("Project list unavailable");
    expect(block.textContent).toContain(MISSING_MESSAGE);
    expect(block.textContent).toContain(REGISTRY_PATH);
    // An error, not a project list and not the empty answer:
    expect(byClass(rail.container, "mc-project-row")).toHaveLength(0);
    expect(byTestId(rail.container, "mc-projects-empty")).toBeUndefined();

    // Recovery: a re-read is the whole recovery — no reload.
    await fire(byClass(rail.container, "mc-projects-load-error-retry")[0], "click");
    expect(rail.onRefreshProjects).toHaveBeenCalledTimes(1);

    await rail.render({ projects: baseProjects, projectsLoadError: null });
    expect(byTestId(rail.container, "mc-projects-load-error")).toBeUndefined();
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);
    await rail.unmount();
  });

  it("keeps a genuinely empty registry visibly distinct from the load error", async () => {
    const rail = mountWithLoadError([], null);
    await rail.render();

    expect(byTestId(rail.container, "mc-projects-empty")).toBeTruthy();
    expect(byTestId(rail.container, "mc-projects-load-error")).toBeUndefined();
    expect(byClass(rail.container, "mc-project-row")).toHaveLength(0);
    await rail.unmount();
  });

  // The requirement breach that reopened this card. A registry write can
  // SUCCEED — leaving an optimistic overlay that nothing rolls back — while
  // the fresh read it requires FAILS. The rail then held real-looking rows
  // beside a fail-closed error: exactly the "list I cannot stand behind" this
  // card exists to forbid, and those names may belong to projects that no
  // longer exist. Restore `visibleProjects` to `optimistic?.projects ??
  // projects` and this test fails with 3 rows.
  it("renders ZERO project rows when an optimistic write succeeded and its refresh failed", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const rail = mountWithLoadError(baseProjects, null);

    // 1. A healthy list.
    await rail.render();
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);

    // 2. A pin creates the optimistic overlay.
    await fire(pinButtons(rail.container)[1], "click");
    expect(projectNames(rail.container)).toEqual(["Beta", "Alpha", "Gamma"]);

    // 3. The write SUCCEEDS — nothing rolls the overlay back — and asks for
    //    the fresh read that must back it.
    await act(async () => save.resolve());
    expect(rail.onRefreshProjects).toHaveBeenCalledTimes(1);

    // 4. That read FAILS: fail-closed props — no rows, plus the diagnostic.
    await rail.render({ projects: [], projectsLoadError: loadError });

    // 5. An error naming the consulted path, and NOT a project list.
    expect(byClass(rail.container, "mc-project-row").length).toBe(0);
    expect(projectNames(rail.container)).toEqual([]);
    expect(byTestId(rail.container, "mc-projects-load-error")).toBeTruthy();
    expect(byTestId(rail.container, "mc-projects-empty")).toBeUndefined();
    // No survivor anywhere in the rail's text — not a row, not a label.
    expect(rail.container.textContent).not.toContain("Beta");
    await rail.unmount();
  });

  it("restores the real rows after that failure when a later read succeeds", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const rail = mountWithLoadError(baseProjects, null);
    await rail.render();

    await fire(pinButtons(rail.container)[1], "click");
    await act(async () => save.resolve());
    await rail.render({ projects: [], projectsLoadError: loadError });
    expect(byClass(rail.container, "mc-project-row").length).toBe(0);

    // The retry lands: the registry answers, carrying the pin the write made.
    const pinnedBeta = baseProjects.map((project) =>
      project.folder === "C:\\dev\\Beta" ? { ...project, pinned: true } : project,
    );
    await rail.render({ projects: pinnedBeta, projectsLoadError: null });

    expect(byTestId(rail.container, "mc-projects-load-error")).toBeUndefined();
    expect(projectNames(rail.container)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(pinButtons(rail.container)[0].className).toContain("pinned");

    // Nothing pins in the other direction either: a plain healthy read after
    // the recovery still paints exactly what the registry said.
    await rail.render({ projects: baseProjects, projectsLoadError: null });
    expect(projectNames(rail.container)).toEqual(["Alpha", "Beta", "Gamma"]);
    await rail.unmount();
  });

  it("renders the consulted path and reads `failure` into a materially different remedy", async () => {
    const rail = mountWithLoadError([], loadError);
    await rail.render();

    // registryPath is the diagnostic the blackout lacked: it is RENDERED, in
    // its own element, not merely carried in state.
    const path = byTestId(rail.container, "mc-projects-load-error-path")!;
    expect(path).toBeTruthy();
    expect(path.textContent).toContain(REGISTRY_PATH);

    const missingRemedy = byTestId(rail.container, "mc-projects-load-error-remedy")!;
    expect(missingRemedy).toBeTruthy();
    const missingText = missingRemedy.textContent;
    expect(missingText).toMatch(/not there/i);

    // `missing` and `unparseable` call for opposite recoveries, and the rail
    // says which one this is.
    await rail.render({
      projectsLoadError: {
        message: `Project registry at ${REGISTRY_PATH} is not valid JSON.`,
        failure: "unparseable",
        registryPath: REGISTRY_PATH,
      },
    });
    const unparseableRemedy = byTestId(rail.container, "mc-projects-load-error-remedy")!;
    expect(unparseableRemedy.textContent).toMatch(/not valid JSON/i);
    expect(unparseableRemedy.textContent).not.toBe(missingText);

    // An unknown discriminator says nothing rather than something wrong.
    await rail.render({
      projectsLoadError: {
        message: "Registry unavailable.",
        failure: "brand-new-case",
        registryPath: REGISTRY_PATH,
      },
    });
    expect(byTestId(rail.container, "mc-projects-load-error-remedy")).toBeUndefined();
    expect(byTestId(rail.container, "mc-projects-load-error")).toBeTruthy();
    await rail.unmount();
  });

  it("does not offer a current project or a list to choose from while the read is failing", async () => {
    const rail = mountWithLoadError([], loadError);
    await rail.render();
    expect(byTestId(rail.container, "mc-projects-current")).toBeUndefined();

    await rail.render({ projects: baseProjects, projectsLoadError: null });
    expect(byTestId(rail.container, "mc-projects-current")!.textContent).toContain(
      "Current: Alpha",
    );
    await rail.unmount();
  });
});

describe("what a failed project action puts in front of the user", () => {
  // `String(err)` prints "<constructor name>: <message>", so a typed
  // HttpTransportError (deliberate — it carries registryPath) would show the
  // user a TypeScript class name. Every setError in the rail settles on ONE
  // shape: a plain, human-readable string.
  const denied = () =>
    new HttpTransportError("C:\\dev\\Delta is not writable.", 500, {
      error: "C:\\dev\\Delta is not writable.",
    });

  it("shows the daemon's sentence, not the error class, when Create new fails", async () => {
    const rail = mountRail();
    await rail.ready();

    await fire(byClass(rail.container, "mc-projects-add-btn")[0], "click");
    await fire(byClass(rail.container, "mc-projects-dropdown-item")[0], "click");
    // Type a name the way React 19's change polyfill observes it: focus the
    // input, change its value, then a key event it inspects the value on.
    const input = byClass(rail.container, "mc-projects-input")[0];
    await fire(input, "focusin");
    input.value = "Delta";
    await fire(input, "keyup", { key: "a" });

    callMock.mockRejectedValueOnce(denied());
    await fire(byClass(rail.container, "mc-projects-confirm")[0], "click");

    expect(callMock).toHaveBeenCalledWith("project_scaffold", {
      name: "Delta",
      folder: "C:\\Projects\\Delta",
      createFolder: true,
    });
    const shown = byClass(rail.container, "mc-projects-error")[0].textContent;
    expect(shown).toContain("is not writable");
    expect(shown).not.toContain("HttpTransportError");
    expect(shown).not.toContain("Error:");
    await fire(input, "focusout");
    await rail.unmount();
  });

  it("shows the daemon's sentence, not the error class, when Open existing fails", async () => {
    const rail = mountRail();
    await rail.ready();

    callMock.mockImplementation(async (command: string) => {
      if (command === "pick_folder") return { folder: "C:\\dev\\Delta" };
      if (command === "project_scaffold") throw denied();
      return undefined;
    });

    await fire(byClass(rail.container, "mc-projects-add-btn")[0], "click");
    await fire(byClass(rail.container, "mc-projects-dropdown-item")[1], "click");

    const shown = byClass(rail.container, "mc-projects-error")[0].textContent;
    expect(shown).toContain("is not writable");
    expect(shown).not.toContain("HttpTransportError");
    callMock.mockReset();
    await rail.unmount();
  });

  it("shows the daemon's sentence when an optimistic write fails", async () => {
    const save = deferred();
    callMock.mockReturnValueOnce(save.promise);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const rail = mountRail();
    await rail.ready();

    await fire(pinButtons(rail.container)[0], "click");
    await act(async () => save.reject(denied()));

    const shown = byClass(rail.container, "mc-projects-error")[0].textContent;
    expect(shown).toContain("is not writable");
    expect(shown).not.toContain("HttpTransportError");
    consoleError.mockRestore();
    await rail.unmount();
  });
});
