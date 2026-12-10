import { vi, describe, it, expect, beforeEach } from "vitest";

// Mock the transport seam to prevent node errors.
vi.mock("../transport", () => ({
  getTransport: () => ({
    call: vi.fn().mockResolvedValue({}),
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(),
  readImage: vi.fn(),
}));

if (typeof window === "undefined") {
  const mockWindow = {
    clearTimeout: (idValue: any) => clearTimeout(idValue),
    setTimeout: (cb: any, ms: any) => setTimeout(cb, ms),
  };
  (globalThis as any).window = mockWindow;
}

// Mock react hooks minimally
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useRef: (initialValue: any) => ({ current: initialValue }),
    useState: (initialValue: any) => [initialValue, vi.fn()],
    useEffect: () => {},
    useImperativeHandle: () => {},
  };
});

import { TerminalStage } from "./TerminalStage";
import { registerTerminal, _clearRegistry } from "./terminalRegistry";

describe("TerminalStage registration replay", () => {
  beforeEach(() => {
    _clearRegistry();
  });

  it("replays recorded panel dimensions upon terminal registration", () => {
    // 1. Render/execute TerminalStage component to obtain the elements and capture onReady
    const element = TerminalStage({});
    
    let onReady: any = null;
    const findDockview = (node: any) => {
      if (!node) return;
      if (node.props && node.props.onReady) {
        onReady = node.props.onReady;
        return;
      }
      if (Array.isArray(node)) {
        node.forEach(findDockview);
      } else if (node.props && node.props.children) {
        findDockview(node.props.children);
      }
    };
    findDockview(element);

    expect(onReady).toBeTypeOf("function");

    // 2. Set up mock panels and ready event
    let dimensionsCallback: (e: any) => void = () => {};
    const mockPanelDimensionsChange = vi.fn().mockImplementation((cb) => {
      dimensionsCallback = cb;
      return { dispose: () => {} };
    });

    const mockPanel = {
      id: "panel-1",
      params: { sessionId: "session-abc" },
      api: {
        width: 800,
        height: 600,
        onDidDimensionsChange: mockPanelDimensionsChange,
      },
    };

    const mockApi = {
      panels: [mockPanel],
      onDidAddPanel: () => ({ dispose: () => {} }),
      onDidRemovePanel: () => ({ dispose: () => {} }),
      onDidActivePanelChange: () => ({ dispose: () => {} }),
    };

    // 3. Trigger onReady - this seeds the lastPanelDims
    onReady({ api: mockApi });

    // 4. Register a terminal handle with a spy layoutTile
    const layoutTileSpy = vi.fn();
    const mockHandle = {
      serialize: () => "BUF",
      layoutTile: layoutTileSpy,
      flushLayout: () => {},
    };

    registerTerminal("session-abc", mockHandle);

    // 5. Assert it is called with seeded dims
    expect(layoutTileSpy).toHaveBeenCalledTimes(1);
    expect(layoutTileSpy).toHaveBeenCalledWith(800, 600);

    // 6. Test updates after registration
    layoutTileSpy.mockClear();
    dimensionsCallback({ width: 1024, height: 768 });
    expect(layoutTileSpy).toHaveBeenCalledTimes(1);
    expect(layoutTileSpy).toHaveBeenCalledWith(1024, 768);

    // 7. Register a terminal for a session that has never been seen
    const layoutTileSpyUnknown = vi.fn();
    const mockHandleUnknown = {
      serialize: () => "BUF",
      layoutTile: layoutTileSpyUnknown,
      flushLayout: () => {},
    };
    expect(() => {
      registerTerminal("session-unknown", mockHandleUnknown);
    }).not.toThrow();
    expect(layoutTileSpyUnknown).not.toHaveBeenCalled();
  });

  it("replays updated dimensions if dimensions change before registration", () => {
    const element = TerminalStage({});
    
    let onReady: any = null;
    const findDockview = (node: any) => {
      if (!node) return;
      if (node.props && node.props.onReady) {
        onReady = node.props.onReady;
        return;
      }
      if (Array.isArray(node)) {
        node.forEach(findDockview);
      } else if (node.props && node.props.children) {
        findDockview(node.props.children);
      }
    };
    findDockview(element);

    let dimensionsCallback: (e: any) => void = () => {};
    const mockPanelDimensionsChange = vi.fn().mockImplementation((cb) => {
      dimensionsCallback = cb;
      return { dispose: () => {} };
    });

    const mockPanel = {
      id: "panel-1",
      params: { sessionId: "session-abc" },
      api: {
        width: 800,
        height: 600,
        onDidDimensionsChange: mockPanelDimensionsChange,
      },
    };

    const mockApi = {
      panels: [mockPanel],
      onDidAddPanel: () => ({ dispose: () => {} }),
      onDidRemovePanel: () => ({ dispose: () => {} }),
      onDidActivePanelChange: () => ({ dispose: () => {} }),
    };

    onReady({ api: mockApi });

    // Simulate dimension update before the terminal is registered
    dimensionsCallback({ width: 1280, height: 1024 });

    const layoutTileSpy = vi.fn();
    const mockHandle = {
      serialize: () => "BUF",
      layoutTile: layoutTileSpy,
      flushLayout: () => {},
    };

    registerTerminal("session-abc", mockHandle);

    // Should call layoutTile with the updated dimensions
    expect(layoutTileSpy).toHaveBeenCalledTimes(1);
    expect(layoutTileSpy).toHaveBeenCalledWith(1280, 1024);
  });

  it("flushes terminal layout from the existing settle timer when the panel is visible", () => {
    vi.useFakeTimers();
    try {
      const element = TerminalStage({});

      let onReady: any = null;
      const findDockview = (node: any) => {
        if (!node) return;
        if (node.props && node.props.onReady) {
          onReady = node.props.onReady;
          return;
        }
        if (Array.isArray(node)) {
          node.forEach(findDockview);
        } else if (node.props && node.props.children) {
          findDockview(node.props.children);
        }
      };
      findDockview(element);

      let dimensionsCallback: (e: any) => void = () => {};
      const mockPanel = {
        id: "panel-1",
        params: { sessionId: "session-visible" },
        api: {
          isVisible: true,
          width: 800,
          height: 600,
          onDidDimensionsChange: (cb: (e: any) => void) => {
            dimensionsCallback = cb;
            return { dispose: () => {} };
          },
        },
      };
      const mockApi = {
        panels: [mockPanel],
        onDidAddPanel: () => ({ dispose: () => {} }),
        onDidRemovePanel: () => ({ dispose: () => {} }),
        onDidActivePanelChange: () => ({ dispose: () => {} }),
      };
      const flushLayout = vi.fn();

      onReady({ api: mockApi });
      registerTerminal("session-visible", {
        serialize: () => "BUF",
        layoutTile: () => {},
        flushLayout,
      });

      dimensionsCallback({ width: 900, height: 700 });
      expect(flushLayout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(149);
      expect(flushLayout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(flushLayout).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flush terminal layout from the settle timer when the panel is hidden", () => {
    vi.useFakeTimers();
    try {
      const element = TerminalStage({});

      let onReady: any = null;
      const findDockview = (node: any) => {
        if (!node) return;
        if (node.props && node.props.onReady) {
          onReady = node.props.onReady;
          return;
        }
        if (Array.isArray(node)) {
          node.forEach(findDockview);
        } else if (node.props && node.props.children) {
          findDockview(node.props.children);
        }
      };
      findDockview(element);

      let dimensionsCallback: (e: any) => void = () => {};
      const mockPanel = {
        id: "panel-1",
        params: { sessionId: "session-hidden" },
        api: {
          isVisible: false,
          width: 800,
          height: 600,
          onDidDimensionsChange: (cb: (e: any) => void) => {
            dimensionsCallback = cb;
            return { dispose: () => {} };
          },
        },
      };
      const mockApi = {
        panels: [mockPanel],
        onDidAddPanel: () => ({ dispose: () => {} }),
        onDidRemovePanel: () => ({ dispose: () => {} }),
        onDidActivePanelChange: () => ({ dispose: () => {} }),
      };
      const flushLayout = vi.fn();

      onReady({ api: mockApi });
      registerTerminal("session-hidden", {
        serialize: () => "BUF",
        layoutTile: () => {},
        flushLayout,
      });

      dimensionsCallback({ width: 900, height: 700 });
      vi.advanceTimersByTime(150);

      expect(flushLayout).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
