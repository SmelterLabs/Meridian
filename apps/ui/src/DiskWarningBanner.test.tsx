import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiskWarningBanner } from "./DiskWarningBanner";
import {
  DISK_WARNING_DISMISSED_KEY,
  isDismissalActive,
  readDismissedFreeBytes,
  writeDismissedFreeBytes,
} from "./diskWarningDismissal";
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
let stored: Map<string, string>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const GIB = 1024 * 1024 * 1024;

/** A 500 GiB task drive with `freeGib` free; low (warning) under the 50 GiB threshold. */
function driveWithFree(freeGib: number): Pick<TaskDiskResponse, "drive" | "warning"> {
  return {
    drive: {
      path: "C:\\Dev\\.meridian-tasks",
      totalBytes: 500 * GIB,
      freeBytes: freeGib * GIB,
      usedBytes: (500 - freeGib) * GIB,
      usedPercent: Math.round(((500 - freeGib) / 500) * 1000) / 10,
    },
    warning: freeGib < 50,
  };
}

function sweepResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    removedCount: 0,
    prunedCount: 0,
    freedBytes: 0,
    skipped: [],
    sweptTasks: 0,
    prunedDirs: 0,
    reclaimedBytes: 0,
    skippedInUse: 0,
    skippedActive: 0,
    errors: [],
    ...overrides,
  };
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
      freeBytes: 40 * GIB,
      usedBytes: 460 * GIB,
      usedPercent: 92,
    },
    warning: true,
    warningThresholdBytes: 50 * GIB,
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
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  });
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = new TestNode(doc, "DIV");
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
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

describe("disk warning dismissal", () => {
  it("round-trips the dismissed reading and ignores a corrupt value", () => {
    expect(readDismissedFreeBytes()).toBeNull();
    writeDismissedFreeBytes(40 * GIB);
    expect(readDismissedFreeBytes()).toBe(40 * GIB);
    stored.set(DISK_WARNING_DISMISSED_KEY, "not-a-number");
    expect(readDismissedFreeBytes()).toBeNull();
  });

  it("stays active until free space has dropped a further 10 GiB below the dismissed reading", () => {
    expect(isDismissalActive(null, 40 * GIB)).toBe(false);
    expect(isDismissalActive(40 * GIB, 40 * GIB)).toBe(true);
    expect(isDismissalActive(40 * GIB, 45 * GIB)).toBe(true);
    expect(isDismissalActive(40 * GIB, 30.5 * GIB)).toBe(true);
    expect(isDismissalActive(40 * GIB, 30 * GIB)).toBe(false);
  });

  it("uses half the dismissed reading on a drive too small to lose another 10 GiB", () => {
    expect(isDismissalActive(6 * GIB, 3.5 * GIB)).toBe(true);
    expect(isDismissalActive(6 * GIB, 3 * GIB)).toBe(false);
  });
});

describe("DiskWarningBanner", () => {
  type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;
  let calls: string[];

  /** Mounts the banner against a fake Bridge; `handler` answers every request. */
  async function mount(handler: FetchHandler, onOpenDiagnostics?: () => void) {
    calls = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return handler(url, init);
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
  }

  /** A sweep finished elsewhere: the banner re-reads the drive. */
  async function refresh() {
    await act(async () => {
      notifyTaskDiskChanged();
      await Promise.resolve();
    });
    await flushMicrotasks();
  }

  const isSweep = (url: string) => url.endsWith("/diagnostics/sweep-tasks");
  const banner = () => container.find(byTestId("disk-warning-banner"));
  const sweepButton = () => container.find(byTestId("disk-warning-sweep"));
  const sweepStatus = () => container.find(byTestId("disk-warning-sweep-status"));

  it("stays hidden while free space is above the threshold, however full the drive is", async () => {
    await mount(() =>
      jsonResponse(makeDisk({
        warning: false,
        drive: { path: "D:\\tasks", totalBytes: 2000 * GIB, freeBytes: 300 * GIB, usedBytes: 1700 * GIB, usedPercent: 85 },
      })),
    );
    expect(banner()).toBeUndefined();
  });

  it("names the free space, shows Sweeping… during a sweep, and keeps the result through a later refresh", async () => {
    const onOpenDiagnostics = vi.fn();
    let resolveSweep!: (res: Response) => void;
    const updatedDisk = makeDisk({ totalTaskBytes: 6.4 * GIB, totalCopies: 1, ...driveWithFree(45) });
    await mount(
      (url) => (isSweep(url) ? new Promise<Response>((resolve) => { resolveSweep = resolve; }) : jsonResponse(makeDisk())),
      onOpenDiagnostics,
    );

    expect(banner()!.textContent).toContain("Task drive low: 40.0 GB free · 18.0 GB in Meridian tasks");
    expect(banner()!.textContent).not.toContain("% full");

    await click(container.find(byTestId("disk-warning-diagnostics"))!);
    expect(onOpenDiagnostics).toHaveBeenCalledTimes(1);

    await click(sweepButton()!);
    expect(sweepButton()!.disabled || sweepButton()!.attributes.has("disabled")).toBe(true);
    expect(sweepButton()!.attributes.get("aria-busy")).toBe("true");
    expect(sweepButton()!.textContent).toContain("Sweeping…");

    await act(async () => {
      resolveSweep(jsonResponse(sweepResult({
        removedCount: 2,
        freedBytes: 11.6 * GIB,
        reclaimedBytes: 11.6 * GIB,
        disk: updatedDisk,
      })));
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(calls.some((c) => c.startsWith("GET ") && c.includes("/diagnostics/task-disk?driveOnly=1"))).toBe(true);
    expect(calls.some((c) => c.startsWith("POST ") && c.endsWith("/diagnostics/sweep-tasks"))).toBe(true);
    expect(sweepButton()!.attributes.get("aria-busy")).toBeUndefined();
    expect(sweepButton()!.textContent).toBe("Sweep now");
    expect(banner()!.textContent).toContain("Task drive low: 45.0 GB free · 6.4 GB in Meridian tasks");
    expect(sweepStatus()!.textContent).toContain("Cleaned 2 finished task folders (freed 11.6 GB).");

    const beforeNotify = calls.length;
    await refresh();
    expect(calls.length).toBeGreaterThan(beforeNotify);
    expect(sweepStatus()?.textContent).toContain("Cleaned 2 finished task folders");

    await click(container.find(byTestId("disk-warning-dismiss"))!);
    expect(banner()).toBeUndefined();
  });

  it("does not let a refresh that lands right after a sweep clear the result, and keeps it past 10 seconds while the warning stands", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // No `disk` in the sweep response: the banner re-reads the drive itself, and the
    // sweep's own change notification queues another read behind it.
    await mount((url) => (isSweep(url) ? jsonResponse(sweepResult({ prunedCount: 1, prunedDirs: 1, sweptTasks: 1 })) : jsonResponse(makeDisk())));

    await click(sweepButton()!);
    await flushMicrotasks();
    expect(sweepStatus()!.textContent).toContain("Pruned 1 build cache across 1 task.");

    const readsBefore = calls.filter((c) => c.startsWith("GET ")).length;
    await refresh();
    await refresh();
    expect(calls.filter((c) => c.startsWith("GET ")).length).toBeGreaterThan(readsBefore);
    expect(sweepStatus()!.textContent).toContain("Pruned 1 build cache across 1 task.");

    await act(async () => { vi.advanceTimersByTime(60_000); });
    await refresh();
    expect(sweepStatus()!.textContent).toContain("Pruned 1 build cache across 1 task.");
  });

  it("says Nothing to sweep, with what was skipped, when nothing was eligible", async () => {
    const disk = makeDisk({ totalTaskBytes: 6.4 * GIB });
    await mount((url) =>
      isSweep(url)
        ? jsonResponse(sweepResult({
            skipped: [
              { folder: "C:\\Dev\\.meridian-tasks\\demo\\a", reason: "uncommitted changes (index.ts)" },
              { folder: "C:\\Dev\\.meridian-tasks\\demo\\b", reason: "node.exe (PID 9012)" },
            ],
            disk,
            skippedActive: 2,
          }))
        : jsonResponse(disk),
    );

    await click(sweepButton()!);
    await flushMicrotasks();

    expect(sweepStatus()!.textContent).toContain("Nothing to sweep: the remaining 6.4 GB is in active tasks.");
    expect(sweepStatus()!.textContent).toContain("Skipped 2 (1 with uncommitted work, 1 with running processes).");
  });

  it("shows the error text clearly when POST /diagnostics/sweep-tasks fails", async () => {
    await mount((url) =>
      isSweep(url) ? jsonResponse({ error: "A task sweep is already running." }, 429) : jsonResponse(makeDisk()),
    );

    await click(sweepButton()!);
    await flushMicrotasks();

    expect(sweepStatus()!.attributes.get("role")).toBe("alert");
    expect(sweepStatus()!.textContent).toContain("A task sweep is already running.");
    expect(banner()?.textContent).toContain("18.0 GB in Meridian tasks");
  });

  it("holds the result for 10 seconds when the sweep clears the warning, then hides the banner", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const afterDisk = makeDisk({ totalTaskBytes: 2 * GIB, totalCopies: 1, ...driveWithFree(60) });
    let swept = false;
    await mount((url) => {
      if (isSweep(url)) {
        swept = true;
        return jsonResponse(sweepResult({ removedCount: 3, freedBytes: 20 * GIB, reclaimedBytes: 20 * GIB, disk: afterDisk }));
      }
      return jsonResponse(swept ? afterDisk : makeDisk());
    });

    await click(sweepButton()!);
    await flushMicrotasks();

    // The warning is gone, but the banner stays so the result can be read.
    expect(banner()!.textContent).toContain("Task drive: 60.0 GB free · 2.0 GB in Meridian tasks");
    expect(banner()!.textContent).not.toContain("low");
    expect(sweepStatus()!.textContent).toContain("Cleaned 3 finished task folders (freed 20.0 GB).");

    // A background refresh inside the 10 seconds does not take it away.
    await refresh();
    await act(async () => { vi.advanceTimersByTime(9_999); });
    expect(sweepStatus()!.textContent).toContain("Cleaned 3 finished task folders");

    await act(async () => { vi.advanceTimersByTime(1); });
    expect(banner()).toBeUndefined();
  });

  it("remembers a dismissal across a reload and shows again only after a further 10 GB drop", async () => {
    let disk = makeDisk();
    const handler: FetchHandler = () => jsonResponse(disk);
    await mount(handler);

    await click(container.find(byTestId("disk-warning-dismiss"))!);
    expect(banner()).toBeUndefined();
    expect(stored.get(DISK_WARNING_DISMISSED_KEY)).toBe(String(40 * GIB));

    // Reload: a fresh mount reads the remembered dismissal.
    act(() => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await mount(handler);
    expect(banner()).toBeUndefined();

    disk = makeDisk(driveWithFree(31));
    await refresh();
    expect(banner()).toBeUndefined();

    disk = makeDisk(driveWithFree(30));
    await refresh();
    expect(banner()!.textContent).toContain("Task drive low: 30.0 GB free");
  });

  it("shows a dismissed warning again after it cleared and came back", async () => {
    let disk = makeDisk();
    await mount(() => jsonResponse(disk));
    await click(container.find(byTestId("disk-warning-dismiss"))!);
    expect(banner()).toBeUndefined();

    disk = makeDisk(driveWithFree(60));
    await refresh();
    expect(banner()).toBeUndefined();
    expect(stored.has(DISK_WARNING_DISMISSED_KEY)).toBe(false);

    // Back under the threshold, with more free than when it was dismissed.
    disk = makeDisk(driveWithFree(45));
    await refresh();
    expect(banner()!.textContent).toContain("Task drive low: 45.0 GB free");
  });

  it("offers Sweep now only when the cached scan shows at least 1 GB of task copies, and never starts a scan", async () => {
    let disk = makeDisk({ projects: [], totalTaskBytes: 0, totalCopies: 0, projectsMeasuredAt: null });
    await mount(() => jsonResponse(disk));

    // Not measured yet: no sweep button, no size, Diagnostics still offered.
    expect(banner()!.textContent).toContain("Task drive low: 40.0 GB free");
    expect(banner()!.textContent).not.toContain("in Meridian tasks");
    expect(sweepButton()).toBeUndefined();
    expect(container.find(byTestId("disk-warning-diagnostics"))).toBeDefined();

    disk = makeDisk({ totalTaskBytes: GIB - 1 });
    await refresh();
    expect(sweepButton()).toBeUndefined();
    expect(container.find(byTestId("disk-warning-diagnostics"))).toBeDefined();

    disk = makeDisk({ totalTaskBytes: GIB });
    await refresh();
    expect(sweepButton()).toBeDefined();

    // Every read asked for the drive only, which never walks task directories.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.startsWith("GET ") && c.endsWith("/diagnostics/task-disk?driveOnly=1"))).toBe(true);
  });
});
