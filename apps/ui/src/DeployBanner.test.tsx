import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_RESTART_OVERDUE_MESSAGE, BRIDGE_RESTART_RESUME_NOTE, BRIDGE_RESTART_WAITING_TITLE, DeployBanner,
  describeRestartBlockers, type DeployStatus,
} from "./DeployBanner";
import { resetModalFocusState } from "./components/useModalFocus";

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

function makeStatus(overrides: Partial<DeployStatus> = {}): DeployStatus {
  return {
    building: { ui: false, bridge: false, runtime: false, ...(overrides.building ?? {}) },
    pending: { ui: 0, bridge: 0, runtime: 0, ...(overrides.pending ?? {}) },
    bridgeStale: overrides.bridgeStale ?? false,
    bridgeRestartPending: overrides.bridgeRestartPending ?? false,
    uiSha: overrides.uiSha ?? null,
    lastError: overrides.lastError ?? null,
    lastErrorKind: overrides.lastErrorKind ?? null,
    chatTurns: overrides.chatTurns ?? 0,
    // Null is what a Bridge built before the breakdown answers: only the bare number.
    restartBlockers: overrides.restartBlockers ?? null,
  };
}

function byTestId(id: string) {
  return (node: TestNode) => node.attributes.get("data-testid") === id;
}

function byClass(name: string) {
  return (node: TestNode) => node.attributes.get("class") === name;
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
        reload: vi.fn(),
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
  resetModalFocusState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DeployBanner", () => {
  it("stays hidden when nothing is building, pending, or errored", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(makeStatus());
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    expect(container.find(byTestId("deploy-banner"))).toBeUndefined();
  });

  it("shows UI updated (2), Bridge restart (3), Runtime restart (1) with count badges and active chatTurns note", async () => {
    const status = makeStatus({
      pending: { ui: 2, bridge: 3, runtime: 1 },
      chatTurns: 2,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(status);
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    const banner = container.find(byTestId("deploy-banner"));
    expect(banner).toBeDefined();
    expect(banner!.find(byTestId("deploy-ui-pending"))?.textContent).toContain("UI updated (2)");
    expect(banner!.find(byTestId("deploy-ui-count"))?.textContent).toBe("(2)");
    expect(banner!.find(byTestId("deploy-bridge-pending"))?.textContent).toContain("Bridge restart (3)");
    expect(banner!.find(byTestId("deploy-bridge-count"))?.textContent).toBe("(3)");
    expect(banner!.find(byTestId("deploy-chat-turns"))?.textContent).toBe("2 chats running");
    expect(banner!.find(byTestId("deploy-runtime-pending"))?.textContent).toContain("Runtime restart (1)");
    expect(banner!.find(byTestId("deploy-runtime-count"))?.textContent).toBe("(1)");
  });

  it("calls POST /deploy/ui-loaded on mount with the loaded build SHA", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(makeStatus());
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: true });
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="deadbeef"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    const uiLoadedCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/ui-loaded"));
    expect(uiLoadedCalls).toHaveLength(1);
    const [, init] = uiLoadedCalls[0]!;
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ sha: "deadbeef" });
  });

  it("calls POST /deploy/restart-bridge when Restart Bridge is clicked", async () => {
    const status = makeStatus({ pending: { ui: 0, bridge: 2, runtime: 0 } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(status);
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      if (url.endsWith("/deploy/restart-bridge")) return jsonResponse({ ok: true, chatTurns: 0 });
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    const restartBtn = container.find(byTestId("deploy-bridge-restart"))!;
    expect(restartBtn).toBeDefined();
    await click(restartBtn);
    await flushMicrotasks();

    const restartCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-bridge"));
    expect(restartCalls).toHaveLength(1);
    expect(restartCalls[0]?.[1]?.method).toBe("POST");
  });

  it("opens ConfirmDialog on Restart Runtime and only calls POST /deploy/restart-runtime on confirm", async () => {
    const status = makeStatus({ pending: { ui: 0, bridge: 0, runtime: 1 } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(status);
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      if (url.endsWith("/deploy/restart-runtime")) return jsonResponse({ ok: true, started: true }, 202);
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    const runtimeBtn = container.find(byTestId("deploy-runtime-restart"))!;
    expect(runtimeBtn).toBeDefined();

    // First click: opens danger ConfirmDialog, does NOT call POST yet.
    await click(runtimeBtn);
    const dialog = doc.body.find((node) => node.attributes.get("role") === "alertdialog");
    expect(dialog).toBeDefined();
    expect(dialog!.attributes.get("class")).toContain("is-danger");
    expect(dialog!.textContent).toContain("closes all open terminal tiles");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-runtime"))).toHaveLength(0);

    // Cancel: closes dialog without calling POST.
    const cancelBtn = dialog!.find(byClass("meridian-confirm-cancel"))!;
    await click(cancelBtn);
    await flushMicrotasks();
    expect(doc.body.find((node) => node.attributes.get("role") === "alertdialog")).toBeUndefined();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-runtime"))).toHaveLength(0);

    // Re-open and Confirm: calls POST /deploy/restart-runtime.
    await click(container.find(byTestId("deploy-runtime-restart"))!);
    const dialog2 = doc.body.find((node) => node.attributes.get("role") === "alertdialog")!;
    const confirmBtn = dialog2.find(byClass("meridian-confirm-ok"))!;
    await click(confirmBtn);
    await flushMicrotasks();

    const runtimeCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-runtime"));
    expect(runtimeCalls).toHaveLength(1);
    expect(runtimeCalls[0]?.[1]?.method).toBe("POST");
  });

  it("shows building indicators and dismissible lastError", async () => {
    const status = makeStatus({
      building: { ui: true, bridge: true, runtime: true },
      lastError: "UI build failed with exit code 1",
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(status);
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    const banner = container.find(byTestId("deploy-banner"))!;
    expect(banner.find(byTestId("deploy-ui-building"))?.textContent).toContain("Building UI…");
    expect(banner.find(byTestId("deploy-bridge-building"))?.textContent).toContain("Building Bridge…");
    expect(banner.find(byTestId("deploy-runtime-building"))?.textContent).toContain("Rebuilding Runtime…");
    expect(banner.find(byTestId("deploy-error"))?.textContent).toContain("UI build failed with exit code 1");

    await click(banner.find(byTestId("deploy-error-dismiss"))!);
    expect(container.find(byTestId("deploy-error"))).toBeUndefined();
  });

  it("Retry on a failed build triggers a rebuild, keeps the error until the build succeeds, and notifies onBuildSettled", async () => {
    vi.useFakeTimers();
    try {
      let currentStatus = makeStatus({
        lastError: "UI build failed at abc12345: src/a.ts(1,1): error TS2322: broken",
        lastErrorKind: "build",
      });
      const onBuildSettled = vi.fn();
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        if (url.endsWith("/deploy/retry")) {
          currentStatus = makeStatus({
            building: { ui: true, bridge: false, runtime: false },
            lastError: "UI build failed at abc12345: src/a.ts(1,1): error TS2322: broken",
            lastErrorKind: "build",
          });
          return jsonResponse({ ok: true, started: true }, 202);
        }
        return jsonResponse({ error: "not found" }, 404);
      });

      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={60_000}
            onBuildSettled={onBuildSettled}
          />,
        );
      });
      await flushMicrotasks();

      const retryBtn = container.find(byTestId("deploy-error-retry"))!;
      expect(retryBtn.textContent).toBe("Retry");
      await click(retryBtn);
      await flushMicrotasks();

      const retryCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/retry"));
      expect(retryCalls).toHaveLength(1);
      // Error stays visible while building, and Retry is disabled during the build.
      expect(container.find(byTestId("deploy-ui-building"))).toBeDefined();
      expect(container.find(byTestId("deploy-error"))?.textContent).toContain("UI build failed");
      expect(container.find(byTestId("deploy-error-retry"))?.attributes.has("disabled")).toBe(true);
      expect(onBuildSettled).not.toHaveBeenCalled();

      // Build succeeds: error clears, pending UI appears, and onBuildSettled fires once.
      currentStatus = makeStatus({ pending: { ui: 1, bridge: 0, runtime: 0 }, lastError: null, lastErrorKind: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-error"))).toBeUndefined();
      expect(container.find(byTestId("deploy-ui-pending"))).toBeDefined();
      expect(onBuildSettled).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches the error button label and action for non-build errors (bridge restart, runtime, notice, older Bridge)", async () => {
    let currentStatus = makeStatus({
      lastError: "Bridge restart failed: Win32_Process.Create returned 2.",
      lastErrorKind: "bridge-restart",
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      if (url.endsWith("/deploy/restart-bridge")) return jsonResponse({ ok: true, chatTurns: 0 });
      if (url.endsWith("/deploy/restart-runtime")) return jsonResponse({ ok: true, started: true }, 202);
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    // Bridge restart error: Retry triggers POST /deploy/restart-bridge.
    const bridgeRetry = container.find(byTestId("deploy-error-retry"))!;
    expect(bridgeRetry.textContent).toBe("Retry");
    await click(bridgeRetry);
    await flushMicrotasks();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-bridge"))).toHaveLength(1);

    // Notice error (e.g. earlier restart failed before new build started): button says Check status and re-reads status.
    currentStatus = makeStatus({
      lastError: "Bridge restart failed once before the new build started.",
      lastErrorKind: "notice",
    });
    const statusBefore = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/status")).length;
    await click(container.find(byTestId("deploy-error-retry"))!);
    await flushMicrotasks();
    const noticeBtn = container.find(byTestId("deploy-error-retry"))!;
    expect(noticeBtn.textContent).toBe("Check status");
    await click(noticeBtn);
    await flushMicrotasks();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/status")).length).toBeGreaterThan(statusBefore);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/retry"))).toHaveLength(0);

    // Runtime error: Retry opens confirm dialog and posts /deploy/restart-runtime on confirm.
    currentStatus = makeStatus({
      lastError: "Runtime build failed: exit 101",
      lastErrorKind: "runtime",
    });
    await click(noticeBtn);
    await flushMicrotasks();
    const runtimeRetry = container.find(byTestId("deploy-error-retry"))!;
    expect(runtimeRetry.textContent).toBe("Retry");
    await click(runtimeRetry);
    const dialog = doc.body.find((node) => node.attributes.get("role") === "alertdialog")!;
    expect(dialog).toBeDefined();
    await click(dialog.find(byClass("meridian-confirm-ok"))!);
    await flushMicrotasks();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-runtime"))).toHaveLength(1);
  });

  it("shows Check status for an older Bridge without lastErrorKind and retries failed client actions", async () => {
    let restartBridgeOk = false;
    const statusWithoutKind = {
      building: { ui: false, bridge: false, runtime: false },
      pending: { ui: 0, bridge: 1, runtime: 0 },
      bridgeStale: false,
      bridgeRestartPending: false,
      uiSha: null,
      lastError: "Older Bridge error",
      chatTurns: 0,
      restartBlockers: null,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) return jsonResponse(statusWithoutKind);
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      if (url.endsWith("/deploy/restart-bridge")) {
        return restartBridgeOk
          ? jsonResponse({ ok: true, chatTurns: 0 })
          : jsonResponse({ ok: false, error: "Temporary restart error" }, 500);
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();

    // Older Bridge omits lastErrorKind: button reads Check status and re-reads /deploy/status.
    const oldBtn = container.find(byTestId("deploy-error-retry"))!;
    expect(oldBtn.textContent).toBe("Check status");
    const pollsBefore = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/status")).length;
    await click(oldBtn);
    await flushMicrotasks();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/status")).length).toBeGreaterThan(pollsBefore);

    // Failed Restart Bridge click sets a client actionError whose Retry button retries POST /deploy/restart-bridge.
    await click(container.find(byTestId("deploy-bridge-restart"))!);
    await flushMicrotasks();
    expect(container.find(byTestId("deploy-error"))?.textContent).toContain("Temporary restart error");
    const actionRetry = container.find(byTestId("deploy-error-retry"))!;
    expect(actionRetry.textContent).toBe("Retry");
    restartBridgeOk = true;
    await click(actionRetry);
    await flushMicrotasks();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/deploy/restart-bridge"))).toHaveLength(2);
  });

  it("shows Bridge restart fallback when bridgeStale is true with pending.bridge === 0 and clears once Bridge restarts", async () => {
    vi.useFakeTimers();
    try {
      let currentStatus = makeStatus({ bridgeStale: true, chatTurns: 1 });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        if (url.endsWith("/deploy/restart-bridge")) return jsonResponse({ ok: true, chatTurns: 1 });
        return jsonResponse({ error: "not found" }, 404);
      });

      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={60_000}
          />,
        );
      });
      await flushMicrotasks();

      const staleItem = container.find(byTestId("deploy-bridge-stale"));
      expect(staleItem).toBeDefined();
      expect(staleItem!.textContent).toContain("Bridge restart");
      expect(staleItem!.find(byTestId("deploy-bridge-count"))).toBeUndefined();
      expect(staleItem!.find(byTestId("deploy-chat-turns"))?.textContent).toBe("1 chat running");

      const restartBtn = staleItem!.find(byTestId("deploy-bridge-restart"))!;
      expect(restartBtn.textContent).toBe("Restart Bridge");

      // Click Restart Bridge while 1 chat is active: shows Waiting for 1 chat (not Restarting…) and does not duplicate "1 chat running".
      await click(restartBtn);
      await flushMicrotasks();
      const waitingItem = container.find(byTestId("deploy-bridge-waiting"));
      expect(waitingItem).toBeDefined();
      expect(waitingItem!.find(byTestId("deploy-bridge-waiting-label"))?.textContent).toBe("Waiting for 1 chat");
      expect(waitingItem!.attributes.get("title")).toBe(BRIDGE_RESTART_WAITING_TITLE);
      expect(waitingItem!.textContent).not.toContain("Restarting…");
      expect(waitingItem!.find(byTestId("deploy-chat-turns"))).toBeUndefined();

      // New Bridge boots and matches disk: bridgeStale returns to false and banner clears.
      currentStatus = makeStatus({ bridgeStale: false, bridgeRestartPending: false, chatTurns: 0 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushMicrotasks();

      expect(container.find(byTestId("deploy-banner"))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears Restarting… and shows the error when lastError arrives after clicking Restart Bridge", async () => {
    vi.useFakeTimers();
    try {
      let currentStatus = makeStatus({ pending: { ui: 0, bridge: 1, runtime: 0 } });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        if (url.endsWith("/deploy/restart-bridge")) return jsonResponse({ ok: true, chatTurns: 0 });
        return jsonResponse({ error: "not found" }, 404);
      });

      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={60_000}
          />,
        );
      });
      await flushMicrotasks();

      const restartBtn = container.find(byTestId("deploy-bridge-restart"))!;
      expect(restartBtn.textContent).toBe("Restart Bridge");

      // Click Restart Bridge when chatTurns === 0: shows Restarting Bridge… with pulsing dot.
      await click(restartBtn);
      await flushMicrotasks();
      const restartingItem = container.find(byTestId("deploy-bridge-restarting"));
      expect(restartingItem).toBeDefined();
      expect(restartingItem!.textContent).toContain("Restarting Bridge…");
      expect(restartingItem!.find(byClass("deploy-banner-dot"))).toBeDefined();

      // Next poll reports a restart failure via lastError: restarting state clears and error is shown so user can retry.
      currentStatus = makeStatus({
        pending: { ui: 0, bridge: 1, runtime: 0 },
        bridgeRestartPending: false,
        lastError: "Bridge restart failed: Win32_Process.Create returned 2.",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushMicrotasks();

      const retryBtn = container.find(byTestId("deploy-bridge-restart"))!;
      expect(retryBtn.textContent).toBe("Restart Bridge");
      expect(retryBtn.attributes.has("disabled")).toBe(false);
      expect(container.find(byTestId("deploy-error"))?.textContent).toContain(
        "Bridge restart failed: Win32_Process.Create returned 2.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the Bridge has not come back when it stays unreachable after a restart, and clears when it answers again", async () => {
    vi.useFakeTimers();
    try {
      let bridgeUp = true;
      let currentStatus = makeStatus({ pending: { ui: 0, bridge: 1, runtime: 0 } });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        if (!bridgeUp) throw new TypeError("Failed to fetch");
        if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
        if (url.endsWith("/deploy/restart-bridge")) return jsonResponse({ ok: true, chatTurns: 0 });
        return jsonResponse({ error: "not found" }, 404);
      });
      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={600_000}
            restartOverdueMs={12_000}
          />,
        );
      });
      await flushMicrotasks();

      await click(container.find(byTestId("deploy-bridge-restart"))!);
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-restarting"))).toBeDefined();

      // The Bridge goes away for its restart. A short absence is the restart itself: nothing is said.
      bridgeUp = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await flushMicrotasks();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-overdue"))).toBeUndefined();
      expect(container.find(byTestId("deploy-bridge-restarting"))).toBeDefined();

      // Still away past the limit: the banner says so in place of "Restarting Bridge…".
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-overdue"))?.textContent).toBe(BRIDGE_RESTART_OVERDUE_MESSAGE);
      expect(container.find(byTestId("deploy-bridge-restarting"))).toBeUndefined();

      // The new build starts after all and reports the starts that failed: the notice gives way to its error.
      bridgeUp = true;
      currentStatus = makeStatus({ lastError: "Bridge restart failed once before the new build started." });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-overdue"))).toBeUndefined();
      expect(container.find(byTestId("deploy-error"))?.textContent).toContain("Bridge restart failed once");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so too when the Bridge goes away straight after a Bridge build, before any poll saw the restart pending", async () => {
    vi.useFakeTimers();
    try {
      let bridgeUp = true;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        if (!bridgeUp) throw new TypeError("Failed to fetch");
        if (url.endsWith("/deploy/status")) return jsonResponse(makeStatus({ building: { ui: false, bridge: true, runtime: false } }));
        return jsonResponse({ error: "not found" }, 404);
      });
      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={600_000}
            restartOverdueMs={12_000}
          />,
        );
      });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-building"))).toBeDefined();
      bridgeUp = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-overdue"))?.textContent).toBe(BRIDGE_RESTART_OVERDUE_MESSAGE);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { pending: { ui: 1, bridge: 0, runtime: 0 } },
    { pending: { ui: 1, bridge: 1, runtime: 0 } },
    { pending: { ui: 1, bridge: 0, runtime: 0 }, bridgeStale: true },
  ])("stays silent when no restart was asked for (%j)", async (status) => {
    vi.useFakeTimers();
    try {
      let bridgeUp = true;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        if (!bridgeUp) throw new TypeError("Failed to fetch");
        if (url.endsWith("/deploy/status")) return jsonResponse(makeStatus(status));
        return jsonResponse({ error: "not found" }, 404);
      });
      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={600_000}
            restartOverdueMs={12_000}
          />,
        );
      });
      await flushMicrotasks();
      bridgeUp = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-overdue"))).toBeUndefined();
      expect(container.find(byTestId("deploy-ui-pending"))).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says in words what a queued restart waits for, leaving out kinds with nothing running", () => {
    const blockers = (over: Partial<NonNullable<DeployStatus["restartBlockers"]>>) =>
      describeRestartBlockers({ chatTurns: 9, restartBlockers: { projectChats: 0, reviews: 0, shipping: 0, tasks: 0, ...over } });
    expect(blockers({ projectChats: 1, reviews: 1 })).toBe("1 Project Chat, 1 review");
    expect(blockers({ projectChats: 2, reviews: 3 })).toBe("2 Project Chats, 3 reviews");
    expect(blockers({ shipping: 1 })).toBe("1 pull request step");
    expect(blockers({ reviews: 1, shipping: 2 })).toBe("1 review, 2 pull request steps");
    expect(blockers({ tasks: 1 })).toBe("1 task that will not resume");
    expect(blockers({ projectChats: 1, tasks: 2 })).toBe("1 Project Chat, 2 tasks that will not resume");
    // Nine turns in flight, none of them holding the restart: tasks and plan steps that resume.
    expect(blockers({})).toBeNull();
    // A Bridge that reports only the number.
    expect(describeRestartBlockers({ chatTurns: 2, restartBlockers: null })).toBe("2 chats");
    expect(describeRestartBlockers({ chatTurns: 0, restartBlockers: null })).toBeNull();
  });

  it("shows what a queued restart waits for by kind, says tasks resume, and restarts once only tasks are left", async () => {
    vi.useFakeTimers();
    try {
      let currentStatus = makeStatus({
        pending: { ui: 0, bridge: 2, runtime: 0 },
        bridgeRestartPending: true,
        chatTurns: 5,
        restartBlockers: { projectChats: 1, reviews: 1, shipping: 0, tasks: 0 },
      });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        return jsonResponse({ error: "not found" }, 404);
      });

      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={60_000}
          />,
        );
      });
      await flushMicrotasks();

      const waiting = container.find(byTestId("deploy-bridge-waiting"));
      expect(waiting).toBeDefined();
      expect(waiting!.find(byTestId("deploy-bridge-waiting-label"))?.textContent).toBe("Waiting for 1 Project Chat, 1 review");
      expect(waiting!.find(byTestId("deploy-bridge-count"))?.textContent).toBe("(2)");
      expect(waiting!.attributes.get("title")).toBe(BRIDGE_RESTART_WAITING_TITLE);
      expect(BRIDGE_RESTART_WAITING_TITLE).toContain("Running tasks and plan steps");
      expect(BRIDGE_RESTART_WAITING_TITLE).toContain("resume by themselves after it");

      // The Project Chat turn and the review end; three task turns still run. Nothing holds the restart now.
      currentStatus = makeStatus({
        pending: { ui: 0, bridge: 2, runtime: 0 },
        bridgeRestartPending: true,
        chatTurns: 3,
        restartBlockers: { projectChats: 0, reviews: 0, shipping: 0, tasks: 0 },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-waiting"))).toBeUndefined();
      expect(container.find(byTestId("deploy-bridge-restarting"))?.textContent).toContain("Restarting Bridge…");
    } finally {
      vi.useRealTimers();
    }
  });

  it("before a restart is asked for, names only the work that would hold it and says tasks resume", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/deploy/status")) {
        return jsonResponse(makeStatus({
          pending: { ui: 0, bridge: 1, runtime: 0 },
          chatTurns: 4,
          restartBlockers: { projectChats: 0, reviews: 2, shipping: 0, tasks: 0 },
        }));
      }
      if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
      return jsonResponse({ error: "not found" }, 404);
    });
    await act(async () => {
      root.render(
        <DeployBanner
          fetchImpl={fetchMock as unknown as typeof fetch}
          buildSha="abc1234"
          checkStale={async () => false}
          pollMs={60_000}
          stalePollMs={60_000}
        />,
      );
    });
    await flushMicrotasks();
    const pending = container.find(byTestId("deploy-bridge-pending"));
    expect(pending!.find(byTestId("deploy-chat-turns"))?.textContent).toBe("2 reviews running");
    expect(pending!.find(byTestId("deploy-bridge-restart"))?.attributes.get("title")).toBe(BRIDGE_RESTART_RESUME_NOTE);
  });

  it("shows Waiting for N chats when an older Bridge reports bridgeRestartPending on mount/refresh and switches to Restarting Bridge… once idle", async () => {
    vi.useFakeTimers();
    try {
      let currentStatus = makeStatus({
        pending: { ui: 0, bridge: 2, runtime: 0 },
        bridgeRestartPending: true,
        chatTurns: 2,
      });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/deploy/status")) return jsonResponse(currentStatus);
        if (url.endsWith("/deploy/ui-loaded")) return jsonResponse({ ok: true, cleared: false });
        return jsonResponse({ error: "not found" }, 404);
      });

      await act(async () => {
        root.render(
          <DeployBanner
            fetchImpl={fetchMock as unknown as typeof fetch}
            buildSha="abc1234"
            checkStale={async () => false}
            pollMs={5_000}
            stalePollMs={60_000}
          />,
        );
      });
      await flushMicrotasks();

      // Immediately after mount/refresh (without clicking): shows Waiting for 2 chats with no duplicate chat-turns note.
      const waiting2 = container.find(byTestId("deploy-bridge-waiting"));
      expect(waiting2).toBeDefined();
      expect(waiting2!.find(byTestId("deploy-bridge-waiting-label"))?.textContent).toBe("Waiting for 2 chats");
      expect(waiting2!.find(byTestId("deploy-bridge-count"))?.textContent).toBe("(2)");
      expect(waiting2!.attributes.get("title")).toBe(BRIDGE_RESTART_WAITING_TITLE);
      expect(waiting2!.textContent).not.toContain("Restarting…");
      expect(waiting2!.find(byTestId("deploy-chat-turns"))).toBeUndefined();

      // Active chats drop to 1: singular wording.
      currentStatus = makeStatus({
        pending: { ui: 0, bridge: 2, runtime: 0 },
        bridgeRestartPending: true,
        chatTurns: 1,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushMicrotasks();
      expect(container.find(byTestId("deploy-bridge-waiting-label"))?.textContent).toBe("Waiting for 1 chat");

      // Active chats drop to 0 while restart is still pending: shows Restarting Bridge… with pulsing dot.
      currentStatus = makeStatus({
        pending: { ui: 0, bridge: 0, runtime: 0 },
        bridgeRestartPending: true,
        chatTurns: 0,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushMicrotasks();
      const restarting = container.find(byTestId("deploy-bridge-restarting"));
      expect(restarting).toBeDefined();
      expect(restarting!.textContent).toContain("Restarting Bridge…");
      expect(restarting!.find(byClass("deploy-banner-dot"))).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
