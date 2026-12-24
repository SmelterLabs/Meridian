import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";

// Simple window/event/document emitter mock for the vitest node environment
if (typeof window === "undefined") {
  const listeners: Record<string, Function[]> = {};
  const mockWindow = {
    devicePixelRatio: 1,
    addEventListener(event: string, cb: Function) {
      listeners[event] = listeners[event] || [];
      listeners[event].push(cb);
    },
    removeEventListener(event: string, cb: Function) {
      if (listeners[event]) {
        listeners[event] = listeners[event].filter((l) => l !== cb);
      }
    },
    dispatchEvent(event: any) {
      const type = event.type;
      if (listeners[type]) {
        listeners[type].forEach((cb) => cb(event));
      }
      return true;
    },
    getComputedStyle() {
      return { visibility: "visible" };
    },
    setTimeout(fn: () => void, ms?: number) {
      return setTimeout(fn, ms);
    },
    clearTimeout(id: any) {
      clearTimeout(id);
    },
  };
  (globalThis as any).window = mockWindow;
  (globalThis as any).CustomEvent = class CustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
}

const invokeMock = vi.fn().mockResolvedValue({});
// The tile confirms ownership asynchronously on mount and stays read-only
// until the claim lands, so the mock confirms every claim as its own viewer
// and every layout test flushes the claim before driving layout.
const serveOwnerConfirmingClaims = () => {
  invokeMock.mockReset();
  invokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
    name === "pty_claim"
      ? Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 })
      : Promise.resolve({}),
  );
};
const flushOwnership = async () => {
  // Microtasks only: these tests run under fake timers.
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
let mockEnvironment: "tauri" | "browser" = "tauri";
vi.mock("../transport", () => ({
  detectEnvironment: () => mockEnvironment,
  getTransport: () => ({
    call: (...a: unknown[]) => invokeMock(...a),
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));

const clipboardWriteTextMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: vi.fn(),
  readImage: vi.fn(),
  writeText: vi.fn(),
}));

const terminalResizeSpy = vi.fn();
/** Everything written into the mock terminal, in order (the tile's own messages). */
const terminalWrites: string[] = [];
/** Captures the latest MockTerminal so tests can fire xterm events. */
type MockTermHandle = {
  selectionChangeCb: (() => void) | null;
  selectionText: string;
  getSelection: () => string;
  fireSelectionChange: () => void;
};
let lastMockTerminal: MockTermHandle | null = null;

vi.mock("@xterm/xterm", () => {
  return {
    Terminal: class MockTerminal {
      cols = 80;
      rows = 24;
      /** Live selection text — set in tests before firing onSelectionChange. */
      selectionText = "";
      selectionChangeCb: (() => void) | null = null;
      loadAddon() {}
      open() {}
      resize(c: number, r: number) {
        this.cols = c;
        this.rows = r;
        terminalResizeSpy(c, r);
      }
      onData() {}
      /** xterm API: subscribe to selection changes; returns a disposable. */
      onSelectionChange(cb: () => void) {
        this.selectionChangeCb = cb;
        return { dispose: () => { this.selectionChangeCb = null; } };
      }
      getSelection() {
        return this.selectionText;
      }
      fireSelectionChange() {
        this.selectionChangeCb?.();
      }
      attachCustomKeyEventHandler() {}
      dispose() {}
      write(data: unknown) {
        terminalWrites.push(typeof data === "string" ? data : "");
      }
      constructor(public options: Record<string, unknown>) {
        lastMockTerminal = this as any;
      }
    }
  };
});

vi.mock("@xterm/addon-serialize", () => {
  return {
    SerializeAddon: class MockSerializeAddon {
      serialize() { return "BUF"; }
    }
  };
});

let mockCellMetricsValue: { width: number; height: number } | null = { width: 10, height: 20 };
vi.mock("./cellMetrics", () => ({
  getCellMetrics: () => mockCellMetricsValue,
  _clearCellCacheForTest: () => {},
}));

// State variables for hooks mock
let useStateCallCount = 0;
let useRefCallCount = 0;
let mockHostRef = { current: null as any };
let mockDead = false;
let mockDeadLabel = "Process exited";
let mockAttention = false;
let mockOrientation: unknown = null;
const mockOwnership = { role: "unknown", holder: null, epoch: 0 };
const setDeadSpy = vi.fn();
const setDeadLabelSpy = vi.fn();
const setAttentionSpy = vi.fn();
const setOrientationSpy = vi.fn();
const setOwnershipSpy = vi.fn();
let effectCallback: any = null;

vi.mock("../components/ConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm: async () => true, dialog: null }) }));
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    // First ref is the tile host element; every later ref (terminal handle,
    // ownership mirror, …) gets its own cell so writers never clobber the host.
    // Preserve each actual initializer; adding a lifecycle ref must not move
    // a hard-coded ownership object into an unrelated ref slot.
    useRef: (initial: unknown) => {
      const call = useRefCallCount++;
      if (call === 0) return mockHostRef;
      return { current: initial };
    },
    useState: () => {
      const call = useStateCallCount++;
      if (call === 0) return [mockDead, setDeadSpy];
      if (call === 1) return [mockDeadLabel, setDeadLabelSpy];
      if (call === 2) return [mockAttention, setAttentionSpy];
      if (call === 3) return [mockOrientation, setOrientationSpy];
      // Fifth state is the F-E viewer-ownership snapshot; later states (none
      // today) share its shape so the render never sees a null role.
      return [mockOwnership, setOwnershipSpy];
    },
    useEffect: (cb: any) => {
      effectCallback = cb;
    },
  };
});

import { refreshStageTiles } from "./refreshSeam";
import { registerTerminal, getTerminal, _clearRegistry } from "./terminalRegistry";
import { TerminalTile } from "./TerminalTile";

describe("refreshStageTiles", () => {
  beforeEach(() => {
    _clearRegistry();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({});
  });

  it("triggers flushLayout on registered terminals in the stage", () => {
    const flushLayout1 = vi.fn();
    const flushLayout2 = vi.fn();

    registerTerminal("session-1", {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: flushLayout1,
    });
    registerTerminal("session-2", {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: flushLayout2,
    });

    const panels = [
      { params: { sessionId: "session-1" } },
      { params: { sessionId: "session-2" } },
    ];

    refreshStageTiles(panels);

    expect(flushLayout1).toHaveBeenCalledTimes(1);
    expect(flushLayout2).toHaveBeenCalledTimes(1);
  });

  it("does not crash if panel has no sessionId or is not registered", () => {
    const panels = [
      { params: { sessionId: "unknown" } },
      { params: {} },
    ];

    expect(() => refreshStageTiles(panels)).not.toThrow();
  });
});

describe("refresh seam state transitions", () => {
  beforeEach(() => {
    _clearRegistry();
  });

  it("hidden -> visible transition triggers exactly one flushLayout per tile", () => {
    const flushLayoutCalled = vi.fn();
    
    // Simulate mounting / registering
    const panels = [{ params: { sessionId: "s1" } }];
    registerTerminal("s1", {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: flushLayoutCalled
    });
    
    // Listen for builder-shown
    const onBuilderShown = () => {
      refreshStageTiles(panels);
    };
    window.addEventListener("meridian:builder-shown", onBuilderShown as any);

    // Simulate transition: hidden -> visible
    // Dispatches event
    window.dispatchEvent(new CustomEvent("meridian:builder-shown"));

    expect(flushLayoutCalled).toHaveBeenCalledTimes(1);

    // Clean up
    window.removeEventListener("meridian:builder-shown", onBuilderShown as any);
  });

  it("visible -> hidden triggers none", () => {
    const flushLayoutCalled = vi.fn();
    
    // Simulate mounting / registering
    const panels = [{ params: { sessionId: "s1" } }];
    registerTerminal("s1", {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: flushLayoutCalled
    });
    
    // Listen for builder-shown
    const onBuilderShown = () => {
      refreshStageTiles(panels);
    };
    window.addEventListener("meridian:builder-shown", onBuilderShown as any);

    // Simulate transition: visible -> hidden
    // We do NOT dispatch "meridian:builder-shown" since activeSurface is not "builder"
    expect(flushLayoutCalled).not.toHaveBeenCalled();

    // Clean up
    window.removeEventListener("meridian:builder-shown", onBuilderShown as any);
  });
});

describe("TerminalTile layoutTile integration", () => {
  beforeEach(() => {
    _clearRegistry();
    serveOwnerConfirmingClaims();
    terminalResizeSpy.mockClear();
    mockCellMetricsValue = { width: 10, height: 20 };
    mockEnvironment = "tauri";
    useStateCallCount = 0;
    useRefCallCount = 0;
    mockOrientation = null;
    setDeadSpy.mockClear();
    setOrientationSpy.mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("routes layoutTile push through computeGrid, resizes terminal, and calls pty_resize through debouncer", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;

    useStateCallCount = 0;
    effectCallback = null;

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    const onStatusChange = vi.fn();

    // Call component function directly
    TerminalTile({
      id: "test-session",
      program: "cmd",
      cwd: "C:/test",
      onStatusChange,
    });

    expect(effectCallback).toBeDefined();
    const cleanup = effectCallback!();
    await flushOwnership();

    const handle = getTerminal("test-session");
    expect(handle).toBeDefined();
    expect(handle?.serialize).toBeTypeOf("function");
    expect(handle?.layoutTile).toBeTypeOf("function");
    expect(handle?.flushLayout).toBeTypeOf("function");

    // Call layoutTile (width 800, height 480)
    // cols = 800 / 10 = 80
    // rows = 480 / 20 = 24
    handle?.layoutTile(800, 480);

    // Flush all async microtasks/timers
    await vi.runAllTimersAsync();

    // PTY should start with these cols/rows
    expect(invokeMock).toHaveBeenCalledWith("pty_start", expect.objectContaining({
      id: "test-session",
      cols: 80,
      rows: 24,
    }));

    // debouncer immediately calls pty_resize on the first push
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "test-session",
      cols: 80,
      rows: 24,
    });

    // Call again with a different width (cols=100)
    invokeMock.mockClear();
    handle?.layoutTile(1000, 480);

    // The resize debouncer uses colsDelayMs = 100ms, so it shouldn't call pty_resize immediately
    expect(invokeMock).not.toHaveBeenCalledWith("pty_resize", expect.any(Object));

    // Call flushLayout
    handle?.flushLayout();

    // After flush, pty_resize should be called
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "test-session",
      cols: 100,
      rows: 24,
    });

    // Cleanup
    if (cleanup) cleanup();
  });

  it("does not look up or delay orientation for a project tile", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;

    effectCallback = null;
    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce(["Process exited", vi.fn()])
      .mockReturnValueOnce([false, setAttentionSpy])
      .mockReturnValueOnce([null, vi.fn()]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    TerminalTile({
      id: "project-session",
      program: "codex",
      cwd: "C:\\dev\\Arbor-codex",
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    getTerminal("project-session")?.layoutTile(800, 480);
    await vi.runAllTimersAsync();

    expect(invokeMock).toHaveBeenCalledWith(
      "pty_start",
      expect.objectContaining({ id: "project-session" }),
    );

    if (cleanup) cleanup();
  });

  it("flushLayout forces pty resize when actual pty size differs from terminal truth", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;

    effectCallback = null;

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    invokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) => {
      if (command === "pty_claim") {
        return Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      }
      if (command === "pty_size") return Promise.resolve([80, 20]);
      return Promise.resolve({});
    });

    TerminalTile({
      id: "truth-session",
      program: "cmd",
      cwd: "C:/test",
      attach: true,
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    const handle = getTerminal("truth-session");

    handle?.layoutTile(1000, 480);
    await vi.runAllTimersAsync();
    invokeMock.mockClear();

    handle?.flushLayout();
    await vi.runAllTimersAsync();

    expect(invokeMock).toHaveBeenCalledWith("pty_size", { id: "truth-session" });
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "truth-session",
      cols: 100,
      rows: 24,
    });

    if (cleanup) cleanup();
  });

  it("flushLayout does not force pty resize when actual pty size matches terminal truth", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;

    effectCallback = null;

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    invokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) => {
      if (command === "pty_claim") {
        return Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      }
      if (command === "pty_size") return Promise.resolve([100, 24]);
      return Promise.resolve({});
    });

    TerminalTile({
      id: "matched-session",
      program: "cmd",
      cwd: "C:/test",
      attach: true,
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    const handle = getTerminal("matched-session");

    handle?.layoutTile(1000, 480);
    await vi.runAllTimersAsync();
    invokeMock.mockClear();

    handle?.flushLayout();
    await vi.runAllTimersAsync();

    expect(invokeMock).toHaveBeenCalledWith("pty_size", { id: "matched-session" });
    expect(invokeMock).not.toHaveBeenCalledWith("pty_resize", expect.any(Object));

    if (cleanup) cleanup();
  });

  it("browser attach adopts pty_size once, then stage layoutTile pushes resize", async () => {
    mockEnvironment = "browser";
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
      getBoundingClientRect() {
        return { width: 800, height: 480, top: 0, left: 0, bottom: 480, right: 800 };
      },
    } as any;

    effectCallback = null;
    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });
    invokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) => {
      if (command === "pty_claim") {
        return Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      }
      if (command === "pty_size") return Promise.resolve([132, 44]);
      return Promise.resolve({});
    });

    TerminalTile({
      id: "browser-attached-session",
      program: "cmd",
      cwd: "C:/test",
      attach: true,
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    await vi.runAllTimersAsync();

    expect(invokeMock).toHaveBeenCalledWith("pty_size", {
      id: "browser-attached-session",
    });
    expect(terminalResizeSpy).toHaveBeenLastCalledWith(132, 44);

    invokeMock.mockClear();
    terminalResizeSpy.mockClear();
    const handle = getTerminal("browser-attached-session");
    // Stage authority push after dock/overlay settle (e.g. Notes router).
    // Host is measurable at 800×480 → grid prefers host over raw panel push.
    handle?.layoutTile(1000, 480);
    handle?.flushLayout();
    await vi.runAllTimersAsync();

    // cols = 800/10 = 80, rows = 480/20 = 24
    expect(terminalResizeSpy).toHaveBeenCalledWith(80, 24);
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "browser-attached-session",
      cols: 80,
      rows: 24,
    });

    if (cleanup) cleanup();
  });

  it("browser spawn path starts the pty then stage layout can resize it", async () => {
    mockEnvironment = "browser";
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
      getBoundingClientRect() {
        return { width: 800, height: 480, top: 0, left: 0, bottom: 480, right: 800 };
      },
    } as any;

    effectCallback = null;
    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });
    invokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) => {
      if (command === "pty_claim") {
        return Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      }
      if (command === "pty_size") return Promise.resolve([80, 24]);
      return Promise.resolve({});
    });

    TerminalTile({
      id: "browser-fresh-session",
      program: "cmd",
      cwd: "C:/test",
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    getTerminal("browser-fresh-session")?.layoutTile(800, 480);
    await vi.runAllTimersAsync();

    expect(invokeMock).toHaveBeenCalledWith(
      "pty_start",
      expect.objectContaining({ id: "browser-fresh-session", cols: 80, rows: 24 }),
    );
    // Stage push may also resize after spawn (dock settle).
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "browser-fresh-session",
      cols: 80,
      rows: 24,
    });

    if (cleanup) cleanup();
  });

  it("a refused pty_start is written into the tile, which stays open for Restart", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;
    terminalWrites.length = 0;
    effectCallback = null;
    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce(["Process exited", setDeadLabelSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    invokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) => {
      if (command === "pty_claim") {
        return Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      }
      if (command === "pty_start") {
        return Promise.reject(new Error("Daemon HTTP 400 (unknown program: muse)"));
      }
      return Promise.resolve({});
    });
    const onStatusChange = vi.fn();

    TerminalTile({
      id: "refused-session",
      program: "muse",
      cwd: "C:/test",
      onStatusChange,
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    getTerminal("refused-session")?.layoutTile(800, 480);
    await vi.runAllTimersAsync();

    expect(invokeMock).toHaveBeenCalledWith("pty_start", expect.objectContaining({ id: "refused-session" }));
    const failure = terminalWrites.find((line) => line.includes("[failed to start muse:"));
    expect(failure).toBeDefined();
    expect(failure).toContain("Daemon HTTP 400 (unknown program: muse)");
    // Not a dead tile: it stays open, readable, and Restart still works.
    expect(setDeadSpy).not.toHaveBeenCalledWith(true);
    expect(onStatusChange).not.toHaveBeenCalledWith("dead");
    consoleError.mockRestore();

    if (cleanup) cleanup();
  });

  it("browser pty_size failure on attach is non-fatal; later layoutTile still resizes", async () => {
    mockEnvironment = "browser";
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
      getBoundingClientRect() {
        return { width: 800, height: 480, top: 0, left: 0, bottom: 480, right: 800 };
      },
    } as any;

    effectCallback = null;
    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });
    invokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) => {
      if (command === "pty_claim") {
        return Promise.resolve({ ok: true, owner: args.viewer, epoch: 1, version: 1 });
      }
      if (command === "pty_size") return Promise.reject(new Error("temporary"));
      return Promise.resolve({});
    });
    const onStatusChange = vi.fn();

    TerminalTile({
      id: "browser-transient-session",
      program: "cmd",
      cwd: "C:/test",
      attach: true,
      onStatusChange,
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    await vi.runAllTimersAsync();
    getTerminal("browser-transient-session")?.layoutTile(800, 480);
    await vi.runAllTimersAsync();

    expect(onStatusChange).not.toHaveBeenCalledWith("dead");
    expect(setDeadSpy).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "browser-transient-session",
      cols: 80,
      rows: 24,
    });

    if (cleanup) cleanup();
  });

  it("with a live terminal at cols/rows C*R, an applyLayout push where cell measurement fails leaves term.resize UNCALLED and sends no pty resize", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;

    useStateCallCount = 0;
    effectCallback = null;

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    const onStatusChange = vi.fn();

    // Render with attach: true to simulate an already-running pty (live)
    TerminalTile({
      id: "live-session",
      program: "cmd",
      cwd: "C:/test",
      attach: true,
      onStatusChange,
    });

    expect(effectCallback).toBeDefined();
    const cleanup = effectCallback!();
    await flushOwnership();

    const handle = getTerminal("live-session");
    expect(handle).toBeDefined();

    // 1. Establish an initial size of 100x24 (differs from 80x24 default to trigger term.resize)
    mockCellMetricsValue = { width: 10, height: 20 };
    handle?.layoutTile(1000, 480);
    handle?.flushLayout();
    await vi.runAllTimersAsync();

    // Verify it resized to 100x24 on the terminal and pty
    expect(terminalResizeSpy).toHaveBeenCalledWith(100, 24);
    expect(invokeMock).toHaveBeenCalledWith("pty_resize", {
      id: "live-session",
      cols: 100,
      rows: 24,
    });

    // Clear spies for the failure phase
    terminalResizeSpy.mockClear();
    invokeMock.mockClear();

    // 2. Make cell measurement fail
    mockCellMetricsValue = null;

    // Call layoutTile with a new width/height that would map to 120x30
    handle?.layoutTile(1200, 600);
    handle?.flushLayout();
    await vi.runAllTimersAsync();

    // Verify terminal.resize was NOT called (terminal keeps its previous size)
    expect(terminalResizeSpy).not.toHaveBeenCalled();

    // Verify pty_resize was NOT called
    expect(invokeMock).not.toHaveBeenCalledWith("pty_resize", expect.any(Object));

    // Cleanup
    if (cleanup) cleanup();
  });

  it("subtracts parent and host computed styles (padding/borders) from pushed layout dimensions", async () => {
    const parentEl = { tagName: "DIV" };
    const hostEl = {
      tagName: "DIV",
      parentElement: parentEl,
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    };

    const originalGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = (el: any) => {
      if (el === hostEl) {
        return {
          paddingLeft: "2px",
          paddingRight: "2px",
          paddingTop: "2px",
          paddingBottom: "2px",
          borderLeftWidth: "2px",
          borderRightWidth: "2px",
          borderTopWidth: "2px",
          borderBottomWidth: "2px",
        } as any;
      }
      if (el === parentEl) {
        return {
          paddingLeft: "4px",
          paddingRight: "4px",
          paddingTop: "4px",
          paddingBottom: "4px",
          borderLeftWidth: "1px",
          borderRightWidth: "1px",
          borderTopWidth: "1px",
          borderBottomWidth: "1px",
        } as any;
      }
      return { visibility: "visible" } as any;
    };

    mockHostRef.current = hostEl as any;

    useStateCallCount = 0;
    effectCallback = null;

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    TerminalTile({
      id: "styled-session",
      program: "cmd",
      cwd: "C:/test",
    });

    expect(effectCallback).toBeDefined();
    const cleanup = effectCallback!();
    await flushOwnership();

    const handle = getTerminal("styled-session");
    expect(handle).toBeDefined();

    // Call layoutTile (width 800, height 480)
    // Parent padding horizontal: 8px, border horizontal: 2px (Total parent: 10px)
    // Host padding horizontal: 4px, border horizontal: 4px (Total host: 8px)
    // Inner width = 800 - 10 - 8 = 782px -> Math.floor(782 / 10) = 78 cols
    // Parent padding vertical: 8px, border vertical: 2px (Total parent: 10px)
    // Host padding vertical: 4px, border vertical: 4px (Total host: 8px)
    // Inner height = 480 - 10 - 8 = 462px -> Math.floor(462 / 20) = 23 rows
    handle?.layoutTile(800, 480);
    await vi.runAllTimersAsync();

    expect(terminalResizeSpy).toHaveBeenCalledWith(78, 23);

    // Cleanup
    if (cleanup) cleanup();
    window.getComputedStyle = originalGetComputedStyle;
  });

  it("uses host getBoundingClientRect when available and valid rather than panel width/height", async () => {
    const parentEl = { tagName: "DIV" };
    const hostEl = {
      tagName: "DIV",
      parentElement: parentEl,
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
      getBoundingClientRect() {
        return {
          width: 780,
          height: 460,
          left: 0,
          top: 0,
          right: 780,
          bottom: 460,
        } as any;
      }
    };

    const originalGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = () => {
      return {
        paddingLeft: "0px",
        paddingRight: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
        borderLeftWidth: "0px",
        borderRightWidth: "0px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
      } as any;
    };

    mockHostRef.current = hostEl as any;

    useStateCallCount = 0;
    effectCallback = null;

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    TerminalTile({
      id: "rect-session",
      program: "cmd",
      cwd: "C:/test",
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    const handle = getTerminal("rect-session");

    handle?.layoutTile(800, 480);
    await vi.runAllTimersAsync();

    expect(terminalResizeSpy).toHaveBeenCalledWith(78, 23);

    if (cleanup) cleanup();
    window.getComputedStyle = originalGetComputedStyle;
  });

  it("copy-on-select: selection change with text writes that text to the clipboard", async () => {
    mockHostRef.current = {
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      closest() { return null; },
      checkVisibility() { return true; },
      clientWidth: 800,
      clientHeight: 480,
    } as any;

    effectCallback = null;
    clipboardWriteTextMock.mockClear();
    clipboardWriteTextMock.mockResolvedValue(undefined);
    // Node 22 ships a getter-only global navigator — shadow it so the tile's
    // browser-only clipboard path has a clipboard to write to.
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: (...a: unknown[]) => clipboardWriteTextMock(...a) } },
      configurable: true,
    });

    vi.spyOn(React, "useRef").mockReturnValue(mockHostRef);
    vi.spyOn(React, "useState")
      .mockReturnValueOnce([false, setDeadSpy])
      .mockReturnValueOnce([false, setAttentionSpy]);
    vi.spyOn(React, "useEffect").mockImplementation((cb) => {
      effectCallback = cb;
    });

    TerminalTile({
      id: "copy-select-session",
      program: "cmd",
      cwd: "C:/test",
    });

    const cleanup = effectCallback!();
    await flushOwnership();
    // Read into a fresh binding so CFA keeps MockTermHandle | null (do not
    // assign null into lastMockTerminal — that permanently narrows it for tsc).
    const mockTerm: MockTermHandle | null = lastMockTerminal;
    expect(mockTerm).not.toBeNull();
    if (!mockTerm) throw new Error("MockTerminal was not constructed");
    expect(mockTerm.selectionChangeCb).toBeTypeOf("function");

    mockTerm.selectionText = "selected-line";
    mockTerm.fireSelectionChange();

    // writeClipboardText is async — let the primary write settle
    await vi.runAllTimersAsync();
    await Promise.resolve();

    expect(clipboardWriteTextMock).toHaveBeenCalledWith("selected-line");

    if (cleanup) cleanup();
  });
});
