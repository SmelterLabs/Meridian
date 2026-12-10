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
    expect(text).toContain("unknown — no last-error input supplied");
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

  it("flags a mismatched UI/Bridge build pair, and stays silent when matched or unknown", () => {
    const data = fixtureResponse();
    const mismatched = fixtureResponse({
      build: { ...data.build, bridge: { ...data.build.bridge, sha: "b".repeat(40) } },
    });
    const banner = textContent(renderView({ data: mismatched }));
    expect(banner).toContain("Mismatched build set: UI aaaaaaa != Bridge bbbbbbb");
    expect(banner).toContain("nothing restarts or repairs automatically");

    expect(textContent(renderView({ data }))).not.toContain("Mismatched build set");
    const unknownSha = fixtureResponse({
      build: { ...data.build, bridge: { ...data.build.bridge, sha: null } },
    });
    expect(textContent(renderView({ data: unknownSha }))).not.toContain("Mismatched build set");
  });

  it("lists unsupported sources with reasons, or reports none", () => {
    const text = textContent(renderView({ data: fixtureResponse() }));
    expect(text).toContain("build.runtime");
    expect(text).toContain("missing version");
    const clean = textContent(renderView({ data: fixtureResponse({ unsupported: [] }) }));
    expect(clean).toContain("None — every source reported.");
  });

  it("flags stale data with its generation time", () => {
    const text = textContent(renderView({ data: fixtureResponse(), stale: true }));
    expect(text).toContain("Showing cached data from 2026-10-03T12:00:01.000Z.");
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
    expect(textContent(button)).toContain("Copy sanitized export");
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
