import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { DiagnosticsView, type DiagnosticsViewProps } from "./DiagnosticsView";
import type { DiagnosticsResponse } from "../transport/diagnostics";

/**
 * The view is hook-free, so tests can fully resolve function components
 * into host nodes before asserting. No react mock needed.
 */
type AnyElement = {
  readonly type?: unknown;
  readonly props?: { readonly children?: ReactNode } & Record<string, unknown>;
};

function resolveTree(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(resolveTree);
  if (node === null || node === undefined || typeof node !== "object") return node;
  const element = node as AnyElement;
  if (typeof element.type === "function") {
    const rendered = (element.type as (props: Record<string, unknown>) => ReactNode)({
      ...(element.props ?? {}),
    });
    return resolveTree(rendered);
  }
  const children = element.props?.children;
  if (children === undefined) return node;
  return {
    ...element,
    props: { ...element.props, children: resolveTree(children) },
  } as unknown as ReactNode;
}

function renderView(overrides: Partial<DiagnosticsViewProps> = {}) {
  return resolveTree(
    DiagnosticsView({
      data: null,
      loading: false,
      error: null,
      stale: false,
      sanitizedExport: null,
      onCopyExport: () => {},
      ...overrides,
    }),
  );
}

function walk(node: ReactNode, visit: (node: any) => void) {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  walk((node as any).props?.children, visit);
}

function textContent(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  const children = (node as any).props?.children;
  if (Array.isArray(children)) return children.map(textContent).join("");
  return textContent(children);
}

function findNode(tree: ReactNode, predicate: (node: any) => boolean) {
  let match: any;
  walk(tree, (node) => {
    if (!match && predicate(node)) match = node;
  });
  return match;
}

function findNodes(tree: ReactNode, predicate: (node: any) => boolean) {
  const matches: any[] = [];
  walk(tree, (node) => {
    if (predicate(node)) matches.push(node);
  });
  return matches;
}

function fixtureResponse(overrides: Partial<DiagnosticsResponse> = {}): DiagnosticsResponse {
  return {
    schema: "meridian-diagnostics/v1",
    build: {
      ui: { version: "0.2.7", sha: "a".repeat(40), date: "2026-10-03T10:00:00.000Z", dirty: false, source: "stamped" },
      bridge: { version: "0.2.7", sha: "a".repeat(40), date: "2026-10-03T10:00:00.000Z", dirty: false, source: "stamped" },
      runtime: { version: null, sha: null, date: null, dirty: null, source: "unstamped" },
    },
    health: {
      bridgeHttp: { state: "ok", checkedAt: "2026-10-03T12:00:00.000Z", detail: "200 in 3ms" },
      runtimeHttp: { state: "unknown", checkedAt: null, detail: null },
      runtimeWs: { state: "mismatch", checkedAt: "2026-10-03T12:00:00.000Z", detail: "peer reports 0.2.6" },
    },
    freshness: { lastActivityRefreshAt: "2026-10-03T11:59:00.000Z", state: "ok" },
    lifecycle: {
      replayResyncCount: 2,
      lastResyncAt: "2026-10-03T11:00:00.000Z",
      lastError: { at: "2026-10-03T09:00:00.000Z", kind: "ws_drop", message: "socket closed" },
    },
    unsupported: [{ source: "build.runtime", reason: "missing version" }],
    generatedAt: "2026-10-03T12:00:01.000Z",
    ...overrides,
  };
}

describe("DiagnosticsView states", () => {
  it("shows loading, error with retry, and unavailable states explicitly", () => {
    expect(textContent(renderView({ loading: true }))).toContain("Loading diagnostics");

    const onRetry = vi.fn();
    const errorTree = renderView({ error: "probe timed out", onRetry });
    expect(textContent(errorTree)).toContain("probe timed out");
    const retry = findNode(errorTree, (node) => node.props?.["data-testid"] === "diagnostics-retry");
    expect(retry).toBeTruthy();
    retry.props.onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);

    expect(textContent(renderView({}))).toContain("Diagnostics unavailable.");
  });

  it("renders build identities with stamped, dirty, and unknown markers", () => {
    const text = textContent(renderView({ data: fixtureResponse() }));
    expect(text).toContain("0.2.7 @ aaaaaaa");
    expect(text).toContain("stamped");
    expect(text).toContain("unstamped");
    expect(text).toContain("clean");
    expect(text).toContain("dirty unknown");
    expect(text).toContain("generated 2026-10-03T12:00:01.000Z");
  });

  it("renders every health state explicitly, never upgraded", () => {
    const text = textContent(renderView({ data: fixtureResponse() }));
    expect(text).toContain("Bridge HTTP");
    expect(text).toContain("ok");
    expect(text).toContain("unknown");
    expect(text).toContain("mismatch");
    expect(text).toContain("peer reports 0.2.6");
    expect(text).toContain("never checked");
  });

  it("renders freshness, lifecycle counts, and the last error", () => {
    const text = textContent(renderView({ data: fixtureResponse() }));
    expect(text).toContain("last activity refresh 2026-10-03T11:59:00.000Z");
    expect(text).toContain("replay resyncs");
    expect(text).toContain("ws_drop — socket closed");
  });

  it("renders an unknown last error distinctly from none recorded", () => {
    const text = textContent(
      renderView({
        data: fixtureResponse({
          lifecycle: {
            replayResyncCount: 1,
            lastResyncAt: null,
            lastError: { state: "unknown", reason: "no last-error input supplied" },
          },
        }),
      }),
    );
    expect(text).toContain("unavailable in this report");
    expect(text).not.toContain("none recorded");
  });

  it("says unknown instead of zero-filling a missing resync count, and names no error", () => {
    const text = textContent(
      renderView({
        data: fixtureResponse({
          lifecycle: { replayResyncCount: null, lastResyncAt: null, lastError: null },
        }),
      }),
    );
    expect(text).toContain("replay resyncs");
    expect(text).not.toMatch(/replay resyncs\s*0\b/);
    expect(text).toContain("unknown");
    expect(text).toContain("none recorded");
  });

  function healthy() {
    const { build, health } = fixtureResponse();
    return fixtureResponse({
      build: { ...build, runtime: build.bridge },
      health: { ...health, runtimeHttp: health.bridgeHttp, runtimeWs: health.bridgeHttp },
      unsupported: [],
      operations: { terminals: [], previews: [], recentErrors: [], bridgeSource: null },
    });
  }

  it("leads with health and keeps technical details and copy inside a closed disclosure", () => {
    const tree = renderView({ data: healthy(), diskPanel: "Task Disk Usage" });
    const text = textContent(tree);
    expect(text).toMatch(/System Health.*All systems healthy.*Task Disk Usage.*Active Processes & Ports.*Recent Errors.*Support Details/);
    expect(text).toContain("No open terminals.");
    expect(text).toContain("No previews running.");
    expect(text).toContain("No errors recorded since the Bridge started.");
    expect(text).not.toMatch(/Unsupported|Unavailable checks|Support snapshot/);
    const details = findNode(tree, (node) => node.type === "details");
    expect(details.props.open).toBeFalsy();
    expect(textContent(details)).toMatch(/Support Details.*Copy support bundle.*Build.*Health.*Freshness.*Lifecycle/);
  });

  it.each(["bridgeHttp", "runtimeHttp", "runtimeWs"] as const)("explains a failed %s check", (key) => {
    const data = healthy();
    const health = { ...data.health, [key]: { ...data.health[key], state: "unreachable" } };
    const text = textContent(renderView({ data: { ...data, health } }));
    expect(text).toContain("did not respond");
    expect(text).not.toContain("All systems healthy");
  });

  it.each(["ui", "bridge", "runtime"] as const)("names all versions when %s differs", (key) => {
    const data = healthy();
    const build = { ...data.build, [key]: { ...data.build[key], version: "0.2.6" } };
    const text = textContent(renderView({ data: { ...data, build } }));
    expect(text).toMatch(/Versions differ .*UI v.*Bridge v.*Runtime v.*Updates/);
    expect(text).not.toContain("All systems healthy");
  });

  it("does not mistake independent build commits for version drift or unsupported probes", () => {
    const data = healthy();
    const build = { ...data.build, bridge: { ...data.build.bridge, sha: "b".repeat(40) } };
    const unsupported = [{ source: "build", reason: "mismatched build set" }];
    expect(textContent(renderView({ data: { ...data, build, unsupported } }))).not.toMatch(/Versions differ|Unavailable checks/);
  });

  it("uses the same package source comparison as the title bar when versions match", () => {
    vi.stubGlobal("__MERIDIAN_UI_SOURCE_SHA__", "1111111");
    vi.stubGlobal("__MERIDIAN_BRIDGE_SOURCE_SHA__", "2222222");
    try {
      const data = healthy();
      const operations = { ...data.operations!, bridgeSource: { ui: "3333333", bridge: "4444444" } };
      expect(textContent(renderView({ data: { ...data, operations } }))).toContain("UI and Bridge were built from different code");
      operations.bridgeSource.ui = "1111111";
      expect(textContent(renderView({ data: { ...data, operations } }))).toContain("All systems healthy");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("flags a failed terminal inventory without losing working previews", () => {
    const operations = {
      terminals: null, bridgeSource: null, recentErrors: [],
      previews: [{ project: "demo", session: "t1", port: 41000, pid: null }],
    };
    const text = textContent(renderView({ data: { ...healthy(), operations } }));
    expect(text).toContain("list of open terminals is unavailable");
    expect(text).toContain(":41000");
    expect(text).not.toMatch(/All systems healthy|No open terminals/);
  });

  it("explains missing probes once in plain English and distinguishes unavailable lists from empty ones", () => {
    const text = textContent(renderView({ data: fixtureResponse() }));
    expect(text).toContain("The Runtime could not be checked.");
    expect(text).toContain("terminal connection port returned an unexpected response");
    expect(text).toContain("The Runtime build information is incomplete.");
    expect(text).toContain("The terminal list is unavailable.");
    expect(text).toContain("Error history is unavailable.");
    expect(text).not.toMatch(/build.runtime|missing version|All systems healthy/);
  });

  it("shows live terminals, preview ports and the ten newest timestamped errors", () => {
    const recentErrors = Array.from({ length: 11 }, (_, i) => ({
      kind: "CLI", at: new Date(Date.UTC(2026, 1, 20 - i)).toISOString(), message: `Failure #${i}.`,
    }));
    const operations = {
      terminals: [{ id: "shell-1", harness: "cmd" }],
      previews: [{ project: "demo", session: "task-1", port: 5173, pid: 42 }],
      bridgeSource: null, recentErrors,
    };
    const tree = renderView({ data: { ...healthy(), operations } });
    expect(textContent(tree)).toMatch(/cmdshell-1.*:5173demo.*PID 42.*Failure #0.*Failure #9/);
    expect(textContent(tree)).not.toContain("Failure #10.");
    expect(findNodes(tree, (node) => node.type === "time" && node.props.title).map((el) => el.props.dateTime))
      .toEqual(recentErrors.slice(0, 10).map((row) => row.at));
  });

  it("does not report cached data as healthy", () => {
    const text = textContent(renderView({ data: healthy(), stale: true }));
    expect(text).toContain("Showing cached data from");
    expect(text).not.toContain("All systems healthy");
  });
});

describe("DiagnosticsView export action", () => {
  it("hands the caller-provided sanitized object to the copy callback untouched", () => {
    const sanitizedExport = fixtureResponse();
    const onCopyExport = vi.fn();
    const tree = renderView({ data: fixtureResponse(), sanitizedExport, onCopyExport });
    const button = findNode(
      tree,
      (node) => node.props?.["data-testid"] === "diagnostics-copy-export",
    );
    expect(button.type).toBe("button");
    expect(button.props.disabled).toBe(false);
    expect(textContent(button)).toContain("Copy support bundle");
    button.props.onClick();
    expect(onCopyExport).toHaveBeenCalledTimes(1);
    expect(onCopyExport).toHaveBeenCalledWith(sanitizedExport);
    expect(textContent(tree)).toContain("Metadata only");
  });

  it("delivers the sanitized object to the callback, never the raw report", () => {
    const raw = fixtureResponse({
      health: {
        ...fixtureResponse().health,
        bridgeHttp: { state: "ok", checkedAt: "t", detail: "token=shh-admin" },
      },
    });
    const sanitized = fixtureResponse({
      health: {
        ...fixtureResponse().health,
        bridgeHttp: { state: "ok", checkedAt: "t", detail: "token=<redacted>" },
      },
    });
    const onCopyExport = vi.fn();
    const tree = renderView({ data: raw, sanitizedExport: sanitized, onCopyExport });
    const button = findNode(
      tree,
      (node) => node.props?.["data-testid"] === "diagnostics-copy-export",
    );
    button.props.onClick();
    expect(onCopyExport).toHaveBeenCalledTimes(1);
    expect(onCopyExport).toHaveBeenCalledWith(sanitized);
    expect(onCopyExport.mock.calls[0][0]).not.toEqual(raw);
    expect(
      (onCopyExport.mock.calls[0][0] as DiagnosticsResponse).health.bridgeHttp.detail,
    ).toBe("token=<redacted>");
  });

  it("disables the copy action and says so when no export was provided", () => {
    const onCopyExport = vi.fn();
    const tree = renderView({ data: fixtureResponse(), sanitizedExport: null, onCopyExport });
    const button = findNode(
      tree,
      (node) => node.props?.["data-testid"] === "diagnostics-copy-export",
    );
    expect(button.props.disabled).toBe(true);
    expect(textContent(tree)).toContain("Sanitized export unavailable.");
    expect(onCopyExport).not.toHaveBeenCalled();
  });
});

describe("DiagnosticsView keyboard access", () => {
  it("exposes every interactive control as a native button with no tabindex tricks", () => {
    const tree = renderView({ data: fixtureResponse(), sanitizedExport: fixtureResponse() });
    const interactive = findNodes(
      tree,
      (node) => node.props?.onClick !== undefined || node.props?.onKeyDown !== undefined,
    );
    expect(interactive.length).toBeGreaterThan(0);
    for (const node of interactive) {
      expect(node.type).toBe("button");
      expect(node.props.tabIndex ?? 0).toBeGreaterThanOrEqual(0);
    }
  });
});
