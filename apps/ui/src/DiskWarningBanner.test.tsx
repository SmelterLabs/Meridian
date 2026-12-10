import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiskWarningBanner } from "./DiskWarningBanner";
import {
  formatDiskBytes,
  formatDriveLabel,
  notifyTaskDiskChanged,
  type TaskDiskResponse,
} from "./transport/diagnostics";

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

describe("formatDriveLabel", () => {
  it("extracts concise drive labels from Windows, UNC, and POSIX paths", () => {
    expect(formatDriveLabel("C:\\Dev\\.meridian-tasks")).toBe("C:");
    expect(formatDriveLabel("d:/tasks")).toBe("D:");
    expect(formatDriveLabel("\\\\nas\\share\\tasks")).toBe("\\\\nas\\share");
    expect(formatDriveLabel("/var/lib/meridian/tasks")).toBe("/");
    expect(formatDriveLabel("")).toBeNull();
    expect(formatDriveLabel(null)).toBeNull();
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

  it("shows drive label in the warning banner, transitions Sweep now to Sweeping…, refreshes disk stats without hiding size, and reports cleaned folders", async () => {
    const calls: string[] = [];
    const onOpenDiagnostics = vi.fn();
    let resolveSweep!: (res: Response) => void;
    const updatedDisk = makeDisk({
      totalTaskBytes: 6.4 * 1024 * 1024 * 1024,
      totalCopies: 1,
      drive: {
        path: "C:\\Dev\\.meridian-tasks",
        totalBytes: 500 * 1024 * 1024 * 1024,
        freeBytes: 85 * 1024 * 1024 * 1024,
        usedBytes: 415 * 1024 * 1024 * 1024,
        usedPercent: 83,
      },
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/diagnostics/sweep-tasks")) {
        return new Promise<Response>((resolve) => {
          resolveSweep = resolve;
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
    expect(banner!.textContent).toContain("C: drive is 85% full");
    expect(banner!.textContent).toContain("18.0 GB in Meridian tasks");

    await click(container.find(byTestId("disk-warning-diagnostics"))!);
    expect(onOpenDiagnostics).toHaveBeenCalledTimes(1);

    // Clicking Sweep now immediately disables the button and shows Sweeping…
    await click(container.find(byTestId("disk-warning-sweep"))!);
    const sweepBtnDuring = container.find(byTestId("disk-warning-sweep"))!;
    expect(sweepBtnDuring.disabled || sweepBtnDuring.attributes.has("disabled")).toBe(true);
    expect(sweepBtnDuring.attributes.get("aria-busy")).toBe("true");
    expect(sweepBtnDuring.textContent).toContain("Sweeping…");

    // Resolve sweep with refreshed disk stats and freed space.
    await act(async () => {
      resolveSweep(jsonResponse({
        ok: true,
        removedCount: 2,
        prunedCount: 0,
        freedBytes: 11.6 * 1024 * 1024 * 1024,
        skipped: [],
        disk: updatedDisk,
        sweptTasks: 0,
        prunedDirs: 0,
        reclaimedBytes: 11.6 * 1024 * 1024 * 1024,
        skippedInUse: 0,
        skippedActive: 0,
        errors: [],
      }));
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(calls.some((c) => c.startsWith("GET ") && c.includes("/diagnostics/task-disk?driveOnly=1"))).toBe(true);
    expect(calls.some((c) => c.startsWith("POST ") && c.endsWith("/diagnostics/sweep-tasks"))).toBe(true);

    const sweepBtnAfter = container.find(byTestId("disk-warning-sweep"))!;
    expect(sweepBtnAfter.disabled || sweepBtnAfter.attributes.has("disabled")).toBe(false);
    expect(sweepBtnAfter.attributes.get("aria-busy")).toBeUndefined();
    expect(sweepBtnAfter.textContent).toBe("Sweep now");

    // Updated task-home size stays visible alongside the inline sweep result.
    const bannerAfter = container.find(byTestId("disk-warning-banner"))!;
    expect(bannerAfter.textContent).toContain("C: drive is 83% full · 6.4 GB in Meridian tasks");
    const status = container.find(byTestId("disk-warning-sweep-status"))!;
    expect(status.textContent).toContain("Cleaned 2 finished task folders (freed 11.6 GB).");

    // External sweep notification without inline disk triggers a driveOnly refresh without wiping status.
    const beforeNotify = calls.length;
    await act(async () => {
      notifyTaskDiskChanged();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(calls.length).toBeGreaterThan(beforeNotify);
    expect(container.find(byTestId("disk-warning-sweep-status"))?.textContent).toContain("Cleaned 2 finished task folders");

    await click(container.find(byTestId("disk-warning-dismiss"))!);
    expect(container.find(byTestId("disk-warning-banner"))).toBeUndefined();
  });

  it("reports nothing-to-clean with remaining size and skipped reasons when nothing is eligible", async () => {
    const disk = makeDisk({
      totalTaskBytes: 6.4 * 1024 * 1024 * 1024,
      drive: {
        path: "C:\\Dev\\.meridian-tasks",
        totalBytes: 500 * 1024 * 1024 * 1024,
        freeBytes: 70 * 1024 * 1024 * 1024,
        usedBytes: 430 * 1024 * 1024 * 1024,
        usedPercent: 86,
      },
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/diagnostics/sweep-tasks")) {
        return jsonResponse({
          ok: true,
          removedCount: 0,
          prunedCount: 0,
          freedBytes: 0,
          skipped: [
            { folder: "C:\\Dev\\.meridian-tasks\\demo\\a", reason: "uncommitted changes (index.ts)" },
            { folder: "C:\\Dev\\.meridian-tasks\\demo\\b", reason: "node.exe (PID 9012)" },
          ],
          disk,
          sweptTasks: 0,
          prunedDirs: 0,
          reclaimedBytes: 0,
          skippedInUse: 0,
          skippedActive: 2,
          errors: [],
        });
      }
      return jsonResponse(disk);
    });

    await act(async () => {
      root.render(
        <DiskWarningBanner
          pollMs={60_000}
          clientOptions={{ fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://127.0.0.1:8740" }}
        />,
      );
    });
    await flushMicrotasks();

    await click(container.find(byTestId("disk-warning-sweep"))!);
    await flushMicrotasks();

    const banner = container.find(byTestId("disk-warning-banner"))!;
    expect(banner.textContent).toContain("C: drive is 86% full · 6.4 GB in Meridian tasks");
    const status = container.find(byTestId("disk-warning-sweep-status"))!;
    expect(status.textContent).toContain("Nothing to clean — remaining 6.4 GB is in active tasks.");
    expect(status.textContent).toContain("Skipped 2 (1 with uncommitted work, 1 with running processes).");
  });

  it("shows the error text clearly when POST /diagnostics/sweep-tasks fails", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/diagnostics/sweep-tasks")) {
        return jsonResponse({ error: "A task sweep is already running." }, 429);
      }
      return jsonResponse(makeDisk());
    });

    await act(async () => {
      root.render(
        <DiskWarningBanner
          pollMs={60_000}
          clientOptions={{ fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://127.0.0.1:8740" }}
        />,
      );
    });
    await flushMicrotasks();

    await click(container.find(byTestId("disk-warning-sweep"))!);
    await flushMicrotasks();

    const status = container.find(byTestId("disk-warning-sweep-status"))!;
    expect(status.attributes.get("role")).toBe("alert");
    expect(status.textContent).toContain("A task sweep is already running.");
    // Disk size remains visible on error.
    expect(container.find(byTestId("disk-warning-banner"))?.textContent).toContain("18.0 GB in Meridian tasks");
  });

  it("keeps the banner visible with the sweep result when the sweep drops drive usage below 80%", async () => {
    const beforeDisk = makeDisk({
      totalTaskBytes: 12 * 1024 * 1024 * 1024,
      drive: {
        path: "C:\\Dev\\.meridian-tasks",
        totalBytes: 500 * 1024 * 1024 * 1024,
        freeBytes: 95 * 1024 * 1024 * 1024,
        usedBytes: 405 * 1024 * 1024 * 1024,
        usedPercent: 81,
      },
      warning: true,
    });
    const afterDisk = makeDisk({
      totalTaskBytes: 2 * 1024 * 1024 * 1024,
      totalCopies: 1,
      drive: {
        path: "C:\\Dev\\.meridian-tasks",
        totalBytes: 500 * 1024 * 1024 * 1024,
        freeBytes: 110 * 1024 * 1024 * 1024,
        usedBytes: 390 * 1024 * 1024 * 1024,
        usedPercent: 78,
      },
      warning: false,
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/diagnostics/sweep-tasks")) {
        return jsonResponse({
          ok: true,
          removedCount: 3,
          prunedCount: 0,
          freedBytes: 10 * 1024 * 1024 * 1024,
          skipped: [],
          disk: afterDisk,
          sweptTasks: 0,
          prunedDirs: 0,
          reclaimedBytes: 10 * 1024 * 1024 * 1024,
          skippedInUse: 0,
          skippedActive: 0,
          errors: [],
        });
      }
      return jsonResponse(beforeDisk);
    });

    await act(async () => {
      root.render(
        <DiskWarningBanner
          pollMs={60_000}
          clientOptions={{ fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://127.0.0.1:8740" }}
        />,
      );
    });
    await flushMicrotasks();

    expect(container.find(byTestId("disk-warning-banner"))?.textContent).toContain("C: drive is 81% full");

    await click(container.find(byTestId("disk-warning-sweep"))!);
    await flushMicrotasks();

    // Even though warning is now false, the banner stays visible so the user sees what was cleaned.
    const bannerAfter = container.find(byTestId("disk-warning-banner"));
    expect(bannerAfter).toBeDefined();
    expect(bannerAfter!.textContent).toContain("C: drive is 78% full · 2.0 GB in Meridian tasks");
    expect(container.find(byTestId("disk-warning-sweep-status"))?.textContent).toContain(
      "Cleaned 3 finished task folders (freed 10.0 GB).",
    );

    await click(container.find(byTestId("disk-warning-dismiss"))!);
    expect(container.find(byTestId("disk-warning-banner"))).toBeUndefined();
  });
});
