import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tileHarness = vi.hoisted(() => ({ props: null as any }));

vi.mock("./TerminalTile", () => ({
  TerminalTile: (props: any) => {
    tileHarness.props = props;
    return <div data-testid="tile" />;
  },
}));

import { TerminalPanel, transcriptFilename, type TermParams } from "./TerminalPanel";
import { _resetWorkerActivityForTests } from "./workerActivity";

class FakeNode {
  nodeType = 0;
  parentNode: FakeNode | null = null;
  ownerDocument: any = null;
  childNodes: FakeNode[] = [];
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
  href = "";
  download = "";
  clicked = 0;
  private ownText = "";
  private attrs: Record<string, unknown> = {};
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
  addEventListener() {}
  removeEventListener() {}
  click() {
    this.clicked += 1;
  }
  getBoundingClientRect() {
    return { width: 800, height: 600 };
  }
}

class FakeHTMLIFrameElement extends FakeElement {}

const createdAnchors: FakeElement[] = [];

function installDom(): void {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const doc: any = {
    nodeType: 9,
    createElement: (tag: string) => {
      const element = new FakeElement(tag);
      element.ownerDocument = doc;
      if (tag === "a") createdAnchors.push(element);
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
    body: null,
    documentElement: null,
    activeElement: null,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  const win: any = {
    document: doc,
    navigator: { userAgent: "node" },
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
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

const EXPORT_PAYLOAD = {
  text: "Error one\nok line\nERROR two",
  lines: { from: 0, to: 2 },
  truncated: false,
  capped: false,
  label: "lines 0–2 of 3",
  note: null,
};

describe("TerminalPanel export download", () => {
  let container: FakeElement;
  let root: Root | null = null;

  const renderPanel = async (sessionId = "w3") => {
    await act(async () => {
      root?.render(
        <TerminalPanel
          {...({
            params: {
              harness: "muse",
              folder: "C:/fixture",
              sessionId,
            } as TermParams,
            api: { updateParameters() {} },
            containerApi: {},
          } as unknown as Parameters<typeof TerminalPanel>[0])}
        />,
      );
    });
  };

  beforeEach(() => {
    installDom();
    createdAnchors.length = 0;
    tileHarness.props = null;
    container = document.createElement("div") as unknown as FakeElement;
    document.body?.appendChild(container as any);
    root = createRoot(container as any);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.parentNode?.removeChild(container);
    _resetWorkerActivityForTests();
    vi.restoreAllMocks();
  });

  it("wires onExport through to the tile and downloads the transcript locally", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const createSpy = vi.spyOn(URL, "createObjectURL");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
    await renderPanel("w3");
    expect(tileHarness.props.onExport).toEqual(expect.any(Function));
    await act(async () => {
      tileHarness.props.onExport(EXPORT_PAYLOAD);
    });
    expect(createdAnchors).toHaveLength(1);
    const anchor = createdAnchors[0];
    expect(anchor.download).toBe("terminal-w3-L0-2.txt");
    expect(anchor.href.startsWith("blob:")).toBe(true);
    expect(anchor.clicked).toBe(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const blob = createSpy.mock.calls[0][0] as Blob;
    expect(blob.type).toBe("text/plain;charset=utf-8");
    await expect(blob.text()).resolves.toBe(EXPORT_PAYLOAD.text);
    // No upload: nothing leaves the machine.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      findAll(container, (element) => element.getAttribute("role") === "alert"),
    ).toHaveLength(0);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    expect(revokeSpy).toHaveBeenCalledWith(anchor.href);
  });

  it("bounds and sanitizes the download filename", () => {
    expect(transcriptFilename("w3", 0, 1999)).toBe("terminal-w3-L0-1999.txt");
    expect(transcriptFilename("../../etc/passwd", 1, 2)).toBe("terminal-etc_passwd-L1-2.txt");
    expect(transcriptFilename("", 0, 0)).toBe("terminal-seat-L0-0.txt");
    const long = transcriptFilename("w".repeat(100), 0, 1);
    expect(long).toBe(`terminal-${"w".repeat(32)}-L0-1.txt`);
  });

  it("shows a visible error when the download fails", async () => {
    await renderPanel("w3");
    const realCreate = document.createElement.bind(document);
    (document as any).createElement = (tag: string) => {
      if (tag === "a") throw new Error("denied");
      return realCreate(tag);
    };
    try {
      await act(async () => {
        tileHarness.props.onExport(EXPORT_PAYLOAD);
      });
    } finally {
      (document as any).createElement = realCreate;
    }
    const alerts = findAll(container, (element) => element.getAttribute("role") === "alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toMatch(/Export failed/);
  });
});
