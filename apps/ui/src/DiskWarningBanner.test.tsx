import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiskWarningBanner } from "./DiskWarningBanner";
import { formatDiskBytes, notifyTaskDiskChanged, type TaskDiskResponse } from "./transport/diagnostics";

class TestNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = {};
  readonly attributes = new Map<string, string>();
  readonly children: TestNode[] = [];
  nodeValue = "";
  disabled = false;
  constructor(readonly ownerDocument: object, readonly nodeName: string, readonly nodeType = 1) {}
  get tagName() { return this.nodeName; }
  get textContent(): string {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this.nodeValue;
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.nodeValue = value;
  }
  appendChild(child: TestNode) { this.children.push(child); }
  insertBefore(child: TestNode, before: TestNode) {
    const idx = this.children.indexOf(before);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
  }
  removeChild(child: TestNode) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  find(predicate: (node: TestNode) => boolean): TestNode | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
    return undefined;
  }
}

let root: Root;
let doc: EventTarget & { body: TestNode; visibilityState: string; hidden: boolean };
let container: TestNode;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeDisk(overrides: Partial<TaskDiskResponse> = {}): TaskDiskResponse {
  return {
    taskHome: "C:\\Dev\\.meridian-tasks",
    projects: [{ projectKey: "meridian", copyCount: 3, bytes: 18 * 1024 * 1024 * 1024 }],
    totalTaskBytes: 18 * 1024 * 1024 * 1024,
    totalCopies: 3,
    drive: {
      path: "C:\\Dev\\.meridian-tasks",
      totalBytes: 500 * 1024 * 1024 * 1024,
      freeBytes: 75 * 1024 * 1024 * 1024,
      usedBytes: 425 * 1024 * 1024 * 1024,
      usedPercent: 85,
    },
    warning: true,
    warningThresholdPercent: 80,
    measuredAt: "2026-12-09T12:00:00.000Z",
    projectsMeasuredAt: "2026-12-09T12:00:00.000Z",
    refreshing: false,
    ...overrides,
  };
}

function byTestId(id: string) {
  return (node: TestNode) => node.attributes.get("data-testid") === id;
}

async function click(node: TestNode) {
  await act(async () => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
    (node as unknown as Record<string, { onClick: (event: object) => void }>)[key]!.onClick({
      target: node,
      currentTarget: node,
      preventDefault() {},
      stopPropagation() {},
    });
    await Promise.resolve();
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  doc = Object.assign(new EventTarget(), {
    nodeType: 9,
    visibilityState: "visible",
    hidden: false,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(doc, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(doc, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(doc, "#text", 3), { nodeValue: text }),
  });
  doc.body = new TestNode(doc, "BODY");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: doc,
      HTMLIFrameElement: class {},
      location: {
        pathname: "/",
        origin: "http://127.0.0.1:8740",
        href: "http://127.0.0.1:8740/",
        hostname: "127.0.0.1",
        port: "8740",
      },
    }),
  );
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = new TestNode(doc, "DIV");
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("formatDiskBytes", () => {
  it("formats byte counts into readable units", () => {
    expect(formatDiskBytes(0)).toBe("0 B");
    expect(formatDiskBytes(512)).toBe("512 B");
    expect(formatDiskBytes(1536)).toBe("1.5 KB");
    expect(formatDiskBytes(12 * 1024 * 1024)).toBe("12.0 MB");
    expect(formatDiskBytes(18.4 * 1024 * 1024 * 1024)).toBe("18.4 GB");
  });
});

describe("DiskWarningBanner", () => {
  it("stays hidden when drive usage is below the 80% warning threshold", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(makeDisk({ warning: false, drive: { path: "C:\\Dev", totalBytes: 500e9, freeBytes: 200e9, usedBytes: 300e9, usedPercent: 60 } })),
    );
    await act(async () => {
      root.render(
        <DiskWarningBanner
          pollMs={60_000}
          clientOptions={{ fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://127.0.0.1:8740" }}
        />,
      );
    });
    await flushMicrotasks();
    expect(container.find(byTestId("disk-warning-banner"))).toBeUndefined();
  });

  it("shows a dismissible warning banner at >= 80% used and supports Sweep now and Diagnostics", async () => {
    const calls: string[] = [];
    const onOpenDiagnostics = vi.fn();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/diagnostics/sweep-tasks")) {
        return jsonResponse({
          ok: true,
          sweptTasks: 1,
          prunedDirs: 2,
          reclaimedBytes: 2 * 1024 * 1024 * 1024,
          skippedInUse: 0,
          skippedActive: 0,
          errors: [],
        });
      }
      return jsonResponse(makeDisk());
    });

    await act(async () => {
      root.render(
        <DiskWarningBanner
          pollMs={60_000}
          onOpenDiagnostics={onOpenDiagnostics}
          clientOptions={{ fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://127.0.0.1:8740" }}
        />,
      );
    });
    await flushMicrotasks();

    const banner = container.find(byTestId("disk-warning-banner"));
    expect(banner).toBeDefined();
    expect(banner!.textContent).toContain("85% full");
    expect(banner!.textContent).toContain("18.0 GB");

    await click(container.find(byTestId("disk-warning-diagnostics"))!);
    expect(onOpenDiagnostics).toHaveBeenCalledTimes(1);

    await click(container.find(byTestId("disk-warning-sweep"))!);
    await flushMicrotasks();
    expect(calls.some((c) => c.startsWith("GET ") && c.includes("/diagnostics/task-disk?driveOnly=1"))).toBe(true);
    expect(calls.some((c) => c.startsWith("POST ") && c.endsWith("/diagnostics/sweep-tasks"))).toBe(true);

    // External sweep notification immediately triggers a driveOnly refresh.
    const beforeNotify = calls.length;
    await act(async () => {
      notifyTaskDiskChanged();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(calls.length).toBeGreaterThan(beforeNotify);

    await click(container.find(byTestId("disk-warning-dismiss"))!);
    expect(container.find(byTestId("disk-warning-banner"))).toBeUndefined();
  });
});
