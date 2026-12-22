import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  effects: [] as Array<() => unknown>,
  refs: [] as Array<{ current: unknown }>,
  refresh: vi.fn(),
  transportCall: vi.fn().mockResolvedValue({}),
}));

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useRef: (initialValue: unknown) => {
      const ref = { current: initialValue };
      hooks.refs.push(ref);
      return ref;
    },
    useState: (initialValue: unknown) => [initialValue, vi.fn()],
    useEffect: (effect: () => unknown) => {
      hooks.effects.push(effect);
    },
    useImperativeHandle: (ref: { current: unknown } | undefined, create: () => unknown) => {
      if (ref) ref.current = create();
    },
  };
});

vi.mock("./refreshSeam", () => ({
  refreshStageTiles: (...args: unknown[]) => hooks.refresh(...args),
}));

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: hooks.transportCall,
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));

import {
  shouldReconcileOverlay,
  shouldRefreshOnBuilderShown,
  shouldSuppressOverlayMutation,
  TerminalStage,
  type TerminalStageHandle,
} from "./TerminalStage";

type Listener = (event: Event) => void;

function fakeApi() {
  const panels: Array<Record<string, unknown>> = [];
  const removeCbs: Array<(panel: unknown) => void> = [];
  const addCbs: Array<(panel: unknown) => void> = [];
  const api = {
    panels,
    onDidAddPanel: vi.fn((cb: (panel: unknown) => void) => {
      addCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    onDidRemovePanel: vi.fn((cb: (panel: unknown) => void) => {
      removeCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    onDidActivePanelChange: vi.fn(() => ({ dispose: vi.fn() })),
    getPanel: vi.fn((id: string) => panels.find((panel) => panel.id === id) ?? null),
    addFloatingGroup: vi.fn(),
    addPanel: vi.fn((options: { id: string; renderer?: string; params: Record<string, unknown> }) => {
      const panel = {
        id: options.id,
        params: { ...options.params },
        api: {
          updateParameters: (next: Record<string, unknown>) => {
            panel.params = { ...panel.params, ...next };
          },
          onDidDimensionsChange: vi.fn(() => ({ dispose: vi.fn() })),
          onDidParametersChange: vi.fn(() => ({ dispose: vi.fn() })),
        },
        group: { element: { closest: () => null } },
      };
      panels.push(panel);
      addCbs.forEach((cb) => cb(panel));
      return panel;
    }),
    removePanel: vi.fn((panel: { id: string }) => {
      const index = panels.findIndex((item) => item.id === panel.id);
      if (index >= 0) panels.splice(index, 1);
      removeCbs.forEach((cb) => cb(panel));
    }),
  };
  return api;
}

function textOf(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const element = node as { props?: { children?: unknown } };
  const children = element.props?.children;
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(textOf).join("");
  return textOf(children);
}

function mount(active: boolean) {
  hooks.effects.length = 0;
  hooks.refs.length = 0;
  hooks.refresh.mockClear();
  const listeners = new Map<string, Listener>();
  vi.stubGlobal("window", {
    addEventListener: (name: string, listener: Listener) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });
  const stageRef: { current: TerminalStageHandle | null } = { current: null };
  const element = TerminalStage({ stageRef, active });
  let onReady: ((event: { api: ReturnType<typeof fakeApi> }) => void) | undefined;
  const visit = (node: unknown) => {
    if (!node || onReady) return;
    if (Array.isArray(node)) return node.forEach(visit);
    const props = (node as { props?: { onReady?: typeof onReady; children?: unknown } }).props;
    if (typeof props?.onReady === "function") onReady = props.onReady;
    else visit(props?.children);
  };
  visit(element);
  if (!onReady || !stageRef.current) throw new Error("stage did not render");
  const api = fakeApi();
  onReady({ api });
  return { api, stage: stageRef.current, listeners, element };
}

describe("stage dormancy gates", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hidden stage ignores meridian:builder-shown", () => {
    expect(shouldRefreshOnBuilderShown(false)).toBe(false);
  });

  it("active stage handles meridian:builder-shown", () => {
    expect(shouldRefreshOnBuilderShown(true)).toBe(true);
  });

  it("hidden stage skips overlay reconcile", () => {
    expect(shouldReconcileOverlay(false)).toBe(false);
    expect(shouldReconcileOverlay(true)).toBe(true);
  });

  it("self-mutation suppress flag blocks MutationObserver re-entry", () => {
    expect(shouldSuppressOverlayMutation(true)).toBe(true);
    expect(shouldSuppressOverlayMutation(false)).toBe(false);
  });

  it("shows the empty-stage guidance, keeps tiles mounted, and forgets a removed panel", () => {
    const { api, stage, element } = mount(true);
    expect(textOf(element)).toContain("+ New terminal");
    stage.addTerminal("codex", "C:\\dev\\Arbor", "gpt", { sessionId: "pty-1" });
    const added = api.addPanel.mock.calls[0][0] as { renderer?: string; params: { stageActive?: boolean } };
    expect(added.renderer).toBe("always");
    expect(added.params.stageActive).toBe(true);

    // Only the stage element starts as null. Callback refs are undefined and
    // must stay callable-or-empty; filling those makes syncSessions throw.
    for (const ref of hooks.refs) {
      if (ref.current === null) ref.current = { clientWidth: 800, clientHeight: 600 };
    }
    const interval = vi.spyOn(globalThis, "setInterval");
    stage.tidy();
    expect(api.removePanel).not.toHaveBeenCalled();
    expect(api.panels).toHaveLength(1);
    expect(interval).not.toHaveBeenCalled();
    interval.mockRestore();

    const deleted: unknown[] = [];
    const original = Map.prototype.delete;
    Map.prototype.delete = function (key: unknown) {
      deleted.push(key);
      return original.call(this, key);
    };
    try {
      api.removePanel(api.panels[0] as { id: string });
    } finally {
      Map.prototype.delete = original;
    }
    expect(deleted).toContain("pty-1");
    expect(api.panels).toHaveLength(0);
  });

  it.each([true, false])("refreshes only while the stage is active (active=%s)", (active) => {
    const { api, stage, listeners } = mount(active);
    stage.addTerminal("codex", "C:\\dev\\Arbor", "gpt", { sessionId: "pty-2" });
    const failures: unknown[] = [];
    for (const effect of hooks.effects) {
      try {
        effect();
      } catch (error) {
        failures.push(error);
      }
    }
    const shown = listeners.get("meridian:builder-shown");
    expect(shown, failures.map(String).join("\n")).toEqual(expect.any(Function));
    if (active) expect(hooks.refresh).toHaveBeenCalled();
    else expect(hooks.refresh).not.toHaveBeenCalled();
    expect((api.panels[0] as { params: { stageActive?: boolean } }).params.stageActive).toBe(active);

    hooks.refresh.mockClear();
    shown?.(new Event("meridian:builder-shown"));
    if (active) expect(hooks.refresh).toHaveBeenCalledTimes(1);
    else expect(hooks.refresh).not.toHaveBeenCalled();
  });
});
