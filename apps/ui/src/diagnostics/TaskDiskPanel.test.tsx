import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeSweep, TaskDiskPanel } from "./TaskDiskPanel";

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
let doc: EventTarget & { body: TestNode };
let container: TestNode;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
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

describe("TaskDiskPanel", () => {
  it("renders per-project task disk usage, warning pill, and Sweep now action", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/diagnostics/sweep-tasks")) {
        return jsonResponse({
          ok: true,
          sweptTasks: 2,
          prunedDirs: 3,
          reclaimedBytes: 512 * 1024 * 1024,
          skippedInUse: 1,
          skippedActive: 2,
          errors: ["atlas/t1: could not fully remove target"],
        });
      }
      return jsonResponse({
        taskHome: "C:\\Dev\\.meridian-tasks",
        projects: [
          { projectKey: "atlas", copyCount: 2, bytes: 4 * 1024 * 1024 * 1024 },
          { projectKey: "meridian", copyCount: 1, bytes: 512 * 1024 * 1024 },
        ],
        totalTaskBytes: 4.5 * 1024 * 1024 * 1024,
        totalCopies: 3,
        drive: {
          path: "C:\\Dev\\.meridian-tasks",
          totalBytes: 500 * 1024 * 1024 * 1024,
          freeBytes: 40 * 1024 * 1024 * 1024,
          usedBytes: 460 * 1024 * 1024 * 1024,
          usedPercent: 92,
        },
        warning: true,
        warningThresholdBytes: 50 * 1024 * 1024 * 1024,
        measuredAt: "2026-12-09T12:00:00.000Z",
        projectsMeasuredAt: "2026-12-09T12:00:00.000Z",
        refreshing: false,
      });
    });

    await act(async () => {
      root.render(
        <TaskDiskPanel
          clientOptions={{ fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://127.0.0.1:8740" }}
        />,
      );
    });
    await flushMicrotasks();

    expect(container.find(byTestId("task-disk-warning-pill"))?.textContent).toBe("Low: under 50.0 GB free");
    expect(container.find(byTestId("task-disk-drive"))?.textContent).toContain("Drive (C:)");
    const projects = container.find(byTestId("task-disk-projects"));
    expect(projects?.textContent).toContain("atlas");
    expect(projects?.textContent).toContain("4.0 GB");
    expect(projects?.textContent).toContain("meridian");
    expect(projects?.textContent).toContain("512 MB");

    await click(container.find(byTestId("task-disk-sweep"))!);
    await flushMicrotasks();

    const status = container.find(byTestId("task-disk-sweep-status"));
    expect(status?.textContent).toContain("Pruned 3 build caches across 2 tasks (freed 512 MB).");
    expect(status?.textContent).toContain("2 active skipped.");
    expect(status?.textContent).toContain("1 in use skipped.");
    expect(status?.textContent).toContain("atlas/t1: could not fully remove target");
  });

  it("scopes remaining active bytes to the target project for project-scoped sweeps and preserves active-skipped counts", () => {
    const disk = {
      taskHome: "C:\\Dev\\.meridian-tasks",
      projects: [
        { projectKey: "atlas", copyCount: 3, bytes: 6 * 1024 * 1024 * 1024 },
        { projectKey: "small", copyCount: 1, bytes: 200 * 1024 * 1024 },
      ],
      totalTaskBytes: 6.2 * 1024 * 1024 * 1024,
      totalCopies: 4,
      drive: null,
      warning: false,
      warningThresholdBytes: 0,
      measuredAt: "2026-12-09T12:00:00.000Z",
      projectsMeasuredAt: "2026-12-09T12:00:00.000Z",
      refreshing: false,
    };
    const sweepResult = {
      ok: true as const,
      removedCount: 0,
      prunedCount: 0,
      freedBytes: 0,
      skipped: [],
      disk,
      sweptTasks: 0,
      prunedDirs: 0,
      reclaimedBytes: 0,
      skippedInUse: 0,
      skippedActive: 1,
      errors: [],
    };
    const scoped = describeSweep(sweepResult, disk, { projectKey: "small" });
    expect(scoped).toContain("Nothing to sweep: the remaining 200 MB is in active tasks.");
    expect(scoped).not.toContain("6.2 GB");
    expect(scoped).toContain("1 active skipped.");
  });
});
