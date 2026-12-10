import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  effects: [] as Array<() => unknown>,
  transportCall: vi.fn().mockResolvedValue({}),
}));

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useRef: (initialValue: unknown) => ({ current: initialValue }),
    useState: (initialValue: unknown) => [initialValue, vi.fn()],
    useEffect: (effect: () => unknown) => {
      mocks.effects.push(effect);
    },
    useImperativeHandle: (
      ref: { current: unknown } | undefined,
      create: () => unknown,
    ) => {
      if (ref) ref.current = create();
    },
  };
});

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: mocks.transportCall,
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(),
  readImage: vi.fn(),
}));

import { TerminalStage, type TerminalStageHandle } from "./TerminalStage";
import { terminateTerminal } from "./terminalClose";

type Panel = any;

type Listener = (event: Event) => unknown;

function fakeApi() {
  const panels: Panel[] = [];
  const addCbs: Array<(panel: Panel) => void> = [];
  const removeCbs: Array<(panel: Panel) => void> = [];
  const activeCbs: Array<(event: unknown) => void> = [];
  const api: any = {
    panels,
    activePanel: undefined,
    onDidAddPanel: vi.fn((cb: (panel: Panel) => void) => {
      addCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    onDidRemovePanel: vi.fn((cb: (panel: Panel) => void) => {
      removeCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    onDidActivePanelChange: vi.fn((cb: (event: unknown) => void) => {
      activeCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    getPanel: vi.fn((id: string) => panels.find((panel) => panel.id === id) ?? null),
    addFloatingGroup: vi.fn(),
    addPanel: vi.fn((options: Record<string, unknown>) => {
      const parameterCbs: Array<() => void> = [];
      const panel: Panel = {
        id: options.id,
        component: options.component,
        params: { ...(options.params as Record<string, unknown>) },
        group: {
          id: `group:${String(options.id)}`,
          api: {
            location: { type: "grid" },
            boundingBox: { left: 0, top: 0, width: 480, height: 800 },
            setHeaderPosition: vi.fn(),
            setSize: vi.fn(),
            moveTo: vi.fn(),
          },
          element: { closest: vi.fn(() => null), querySelector: vi.fn(() => null) },
        },
        api: {
          width: 480,
          height: 800,
          isVisible: true,
          setActive: vi.fn(),
          onDidDimensionsChange: vi.fn(() => ({ dispose: vi.fn() })),
          onDidParametersChange: vi.fn((cb: () => void) => {
            parameterCbs.push(cb);
            return { dispose: vi.fn() };
          }),
          updateParameters: (next: Record<string, unknown>) => {
            panel.params = { ...panel.params, ...next };
            parameterCbs.forEach((cb) => cb());
          },
        },
      };
      panels.push(panel);
      addCbs.forEach((cb) => cb(panel));
      return panel;
    }),
    removePanel: vi.fn((panel: Panel) => {
      const index = panels.indexOf(panel);
      if (index >= 0) panels.splice(index, 1);
      removeCbs.forEach((cb) => cb(panel));
    }),
  };
  return api;
}

function mountedStage(onStageError?: (message: string) => void) {
  mocks.effects.length = 0;
  const stageRef: { current: TerminalStageHandle | null } = { current: null };
  const element = TerminalStage({ stageRef, onStageError });
  let dockviewProps: Record<string, unknown> | undefined;
  const visit = (node: any) => {
    if (!node || dockviewProps) return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node.props?.onReady === "function") {
      dockviewProps = node.props;
      return;
    }
    visit(node.props?.children);
  };
  visit(element);
  if (!dockviewProps || !stageRef.current) throw new Error("stage did not render");

  const api = fakeApi();
  (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
  const restartEffect = mocks.effects.find((effect) =>
    effect.toString().includes("meridian:restart-terminal"),
  );
  if (!restartEffect) throw new Error("restart effect was not registered");
  restartEffect();
  return { api, stage: stageRef.current };
}

describe("TerminalStage mounted restart identity", () => {
  let listeners: Map<string, Listener>;

  beforeEach(() => {
    vi.useFakeTimers();
    listeners = new Map();
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal("window", {
      addEventListener: vi.fn((name: string, listener: Listener) => {
        listeners.set(name, listener);
      }),
      removeEventListener: vi.fn((name: string) => {
        listeners.delete(name);
      }),
      get setTimeout() {
        return globalThis.setTimeout.bind(globalThis);
      },
      get clearTimeout() {
        return globalThis.clearTimeout.bind(globalThis);
      },
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
    });
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    mocks.transportCall.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("auto-close reuses an already-settled exit cleanup (rejected=%s)", async (rejected) => {
    const onStageError = vi.fn();
    const { api, stage } = mountedStage(onStageError);
    stage.addTerminal("codex", "C:/test", undefined, { sessionId: "exit-cleanup", attach: true, autoClose: true });
    const panel = api.panels[0];
    panel.api.close = vi.fn();
    mocks.transportCall.mockImplementation((name: string) => name === "pty_close" && rejected
      ? Promise.reject(new Error("cleanup offline")) : Promise.resolve({}));
    const termination = terminateTerminal("exit-cleanup");
    await termination.catch(() => {});
    panel.params.onAutoClose(termination);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.transportCall.mock.calls.filter(([name]) => name === "pty_close")).toHaveLength(1);
    if (rejected) {
      expect(panel.api.close).not.toHaveBeenCalled();
      expect(onStageError).toHaveBeenCalledWith(expect.stringContaining("cleanup offline"));
    } else {
      expect(panel.api.close).toHaveBeenCalledTimes(1);
      expect(onStageError).not.toHaveBeenCalled();
    }
  });

  it("keeps the exact duplicate Grok B profile id on the replacement panel", async () => {
    const { api, stage } = mountedStage();
    const dead = api.addPanel({
      id: "term-dead-grok-b",
      component: "terminal",
      params: {
        sessionId: "grok-session-b",
        harness: "grok",
        folder: "C:\\dev\\Atlas-grok",
        model: "grok-old",
        profileId: "grok-account-b",
        effort: "low",
        permissionMode: "bypassPermissions",
        resume: "latest",
      },
    });

    const restart = listeners.get("meridian:restart-terminal");
    expect(restart).toBeDefined();
    await restart!({ detail: { sessionId: "grok-session-b" } } as unknown as Event);

    expect(mocks.transportCall).toHaveBeenCalledWith("pty_close", { id: "grok-session-b" });
    expect(stage.getApi()?.panels).toHaveLength(1);
    expect(dead.params.profileId).toBe("grok-account-b");
    const replacementParams = stage.getApi()?.panels[0]?.params as
      | { profileId?: string }
      | undefined;
    expect(replacementParams?.profileId).toBe("grok-account-b");
  });
});
