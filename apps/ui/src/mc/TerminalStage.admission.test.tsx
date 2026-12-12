import { beforeEach, describe, expect, it, vi } from "vitest";

const stageHooks = vi.hoisted(() => ({
  cursor: 0,
  refs: [] as { current: unknown }[],
  transportCall: vi.fn().mockResolvedValue({}),
}));

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: stageHooks.transportCall,
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useRef: (initialValue: unknown) => {
      const index = stageHooks.cursor++;
      if (!stageHooks.refs[index]) stageHooks.refs[index] = { current: initialValue };
      return stageHooks.refs[index];
    },
    useState: (initialValue: unknown) => [initialValue, vi.fn()],
    useEffect: () => {},
    useImperativeHandle: (
      ref: { current: unknown } | undefined,
      create: () => unknown,
    ) => {
      if (ref) ref.current = create();
    },
  };
});

import { TerminalStage, type TerminalStageHandle } from "./TerminalStage";
import type { McSession } from "./railLabel";

function fakeApi() {
  const panels: any[] = [];
  const addCbs: Array<(panel: unknown) => void> = [];
  const removeCbs: Array<(panel: unknown) => void> = [];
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
    getPanel: vi.fn((id: string) => panels.find((p) => p.id === id) ?? null),
    removePanel: vi.fn((panel: { id: string }) => {
      const index = panels.findIndex((item) => item.id === panel.id);
      if (index >= 0) panels.splice(index, 1);
      for (const cb of removeCbs) cb(panel);
    }),
    addFloatingGroup: vi.fn(),
    addPanel: vi.fn((options: any) => {
      const paramCbs: Array<() => void> = [];
      const panel: any = {
        id: options.id,
        component: options.component,
        title: options.title,
        params: { ...options.params },
        group: {
          id: `group:${options.id}`,
          api: {
            location: { type: "floating" },
            boundingBox: { left: 0, top: 0, width: 480, height: 800 },
          },
          element: { closest: vi.fn(() => null), querySelector: vi.fn(() => null) },
        },
        api: {
          width: 480,
          height: 800,
          isVisible: true,
          setActive: vi.fn(),
          setTitle: vi.fn((t: string) => {
            panel.title = t;
          }),
          close: vi.fn(() => api.removePanel(panel)),
          onDidDimensionsChange: vi.fn(() => ({ dispose: vi.fn() })),
          onDidParametersChange: vi.fn((cb: () => void) => {
            paramCbs.push(cb);
            return { dispose: vi.fn() };
          }),
          updateParameters: (next: Record<string, unknown>) => {
            panel.params = { ...panel.params, ...next };
            for (const cb of paramCbs) cb();
          },
          getParameters: () => ({ ...panel.params }),
        },
      };
      panels.push(panel);
      for (const cb of addCbs) cb(panel);
      return panel;
    }),
  };
  return api;
}

function renderStage(
  onSessionsChange?: (s: McSession[]) => void,
  onStageError?: (message: string) => void,
) {
  const stageRef: { current: TerminalStageHandle | null } = { current: null };
  const element = TerminalStage({ stageRef, onSessionsChange, onStageError });
  let dockviewProps: Record<string, unknown> | undefined;
  const visit = (node: any) => {
    if (!node || dockviewProps) return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node?.props?.onReady === "function") {
      dockviewProps = node.props;
    } else {
      visit(node?.props?.children);
    }
  };
  visit(element);
  if (!dockviewProps || !stageRef.current) throw new Error("stage did not render");
  return { dockviewProps, stage: stageRef.current };
}

describe("TerminalStage launch intent", () => {
  beforeEach(() => {
    stageHooks.cursor = 0;
    stageHooks.refs = [];
    stageHooks.transportCall.mockReset();
    stageHooks.transportCall.mockResolvedValue({});
    vi.stubGlobal("window", {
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
  });

  it("assigns explicit freeform intent to ordinary fresh terminals while preserving desk/router untagged behavior", () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    // 1. Fresh ordinary terminal (launched without a terminalRole)
    stage.addTerminal("claude", "C:/Projects/Meridian", "claude-3-7-sonnet");
    const freshPanel = api.panels.find((p) => p.params.harness === "claude");
    expect(freshPanel).toBeDefined();
    expect(freshPanel!.params.terminalKind).toBe("freeform");

    // 2. Desk terminal (has terminalRole: "desk")
    stage.addTerminal("claude", "C:\\Users\\dev/Home Base", "opus", { terminalRole: "desk" });
    const deskPanel = api.panels.find((p) => p.params.terminalRole === "desk");
    expect(deskPanel).toBeDefined();
    expect(deskPanel!.params.terminalKind).toBeUndefined();
  });
});
