import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { capturedRefs, hooks } = vi.hoisted(() => ({
  capturedRefs: [] as { current: unknown }[],
  hooks: {
    refIndex: 0,
    effects: [] as { setup: () => void | (() => void); deps?: readonly unknown[] }[],
  },
}));

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: vi.fn().mockResolvedValue({}),
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useRef: (initialValue: unknown) => {
      const index = hooks.refIndex++;
      return capturedRefs[index] ??= { current: initialValue };
    },
    useState: (initialValue: unknown) => [initialValue, vi.fn()],
    useEffect: (setup: () => void | (() => void), deps?: readonly unknown[]) => {
      hooks.effects.push({ setup, deps });
    },
    useImperativeHandle: (
      ref: { current: unknown } | undefined,
      create: () => unknown,
    ) => {
      if (ref) ref.current = create();
    },
  };
});

import { TerminalStage, type TerminalStageHandle } from "./TerminalStage";
import { MIN_TILE_LAYOUT_WIDTH } from "./reflowGuard";
import { tileColumns } from "./tileColumns";

function renderStage(active?: boolean) {
  const stageRef: { current: TerminalStageHandle | null } = { current: null };
  hooks.refIndex = 0;
  hooks.effects.length = 0;
  const element = TerminalStage({ stageRef, active });
  let dockviewProps: Record<string, unknown> | undefined;
  const visit = (node: any) => {
    if (!node || dockviewProps) return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node.props?.onReady === "function") {
      dockviewProps = node.props;
    } else {
      visit(node.props?.children);
    }
  };
  visit(element);
  if (!dockviewProps || !stageRef.current) throw new Error("stage did not render");
  return { dockviewProps, stage: stageRef.current };
}

function fakeApi() {
  const panels: any[] = [];
  return {
    panels,
    addFloatingGroup: vi.fn(),
    onDidAddPanel: vi.fn(() => ({ dispose: vi.fn() })),
    onDidRemovePanel: vi.fn((_listener: (panel: unknown) => void) => ({ dispose: vi.fn() })),
    onDidActivePanelChange: vi.fn(() => ({ dispose: vi.fn() })),
    activePanel: null,
    addPanel: vi.fn(),
    removePanel: vi.fn(),
  };
}

function floatingTermPanel(id: string, folder = "C:\\dev\\Atlas") {
  return {
    id,
    params: { folder, sessionId: id, harness: "claude" },
    api: { updateParameters: vi.fn() },
    group: {
      api: {
        location: { type: "floating" },
        boundingBox: { left: 0, top: 0, width: 680, height: 440 },
        setSize: vi.fn(),
        moveTo: vi.fn(),
      },
    },
  };
}

// After onReady fills the API and reconcile refs, only containerRef is still null.
function setHost(host: { clientWidth: number; clientHeight: number }) {
  const containerRef = capturedRefs.find((r) => r.current === null);
  if (!containerRef) throw new Error("containerRef not found");
  containerRef.current = host;
}


describe("TerminalStage tidy() arranges floating terminal tiles into columns", () => {
  beforeEach(() => {
    capturedRefs.length = 0;
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function boot(active?: boolean) {
    const { dockviewProps, stage } = renderStage(active);
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
    const host = { clientWidth: 1200, clientHeight: 800 };
    setHost(host);
    return { api, stage, host };
  }

  it("floats N tiles as equal full-height columns across the stage", () => {
    const { api, stage } = boot();
    const tiles = [
      floatingTermPanel("term-1", "C:\\dev\\Atlas-w1"),
      floatingTermPanel("term-2", "C:\\dev\\Atlas-w2"),
      floatingTermPanel("term-3", "C:\\dev\\Atlas-w3"),
    ];
    api.panels.push(...tiles);

    stage.tidy();

    // Edge to edge, no gutter: tidy hands tileColumns a gap of 0.
    const rects = tileColumns(3, { width: 1200, height: 800 }, 0);
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(3);
    tiles.forEach((tile, index) => {
      expect(api.addFloatingGroup).toHaveBeenNthCalledWith(index + 1, tile, {
        x: rects[index].left,
        y: rects[index].top,
        width: rects[index].width,
        height: rects[index].height,
      });
    });
    expect(api.removePanel).not.toHaveBeenCalled();
    expect(api.addPanel).not.toHaveBeenCalled();
  });

  it("does nothing on an empty stage", () => {
    const { api, stage } = boot();
    stage.tidy();
    expect(api.addFloatingGroup).not.toHaveBeenCalled();
  });

  function bootWithLayoutEvents(active = true) {
    vi.useFakeTimers();
    const win = Object.assign(new EventTarget(), {
      clearTimeout: globalThis.clearTimeout,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: vi.fn(),
    });
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const observe = vi.fn();
    const disconnect = vi.fn();
    let notifyResize = () => {};
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("ResizeObserver", class {
      observe = observe;
      disconnect = disconnect;
      constructor(callback: () => void) {
        notifyResize = callback;
      }
    });
    const { api, stage, host } = boot(active);
    const cleanups = hooks.effects.map(({ setup }) => setup());
    const tile = floatingTermPanel("term-1");
    api.panels.push(tile);
    const resizeWindow = () => win.dispatchEvent(new Event("resize"));
    const changeVisibility = () => doc.dispatchEvent(new Event("visibilitychange"));
    return {
      api, stage, host, tile, doc, observe, disconnect, notifyResize, resizeWindow, changeVisibility,
      unmount: () => cleanups.forEach((cleanup) => cleanup?.()),
    };
  }

  it("coalesces stage and window resize events and skips duplicate dimensions", () => {
    const { api, host, tile, observe, notifyResize, resizeWindow } = bootWithLayoutEvents();
    expect(observe).toHaveBeenCalledWith(host);
    host.clientWidth = 900;
    notifyResize();
    vi.advanceTimersByTime(50);
    host.clientHeight = 650;
    resizeWindow();
    vi.advanceTimersByTime(50);
    expect(api.addFloatingGroup).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(api.addFloatingGroup).toHaveBeenCalledExactlyOnceWith(tile, {
      x: 0, y: 0, width: 900, height: 650,
    });

    host.clientWidth = 950;
    notifyResize();
    host.clientWidth = 900;
    notifyResize();
    resizeWindow();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(1);
  });

  it.each([
    { clientWidth: MIN_TILE_LAYOUT_WIDTH, clientHeight: 800 },
    { clientWidth: 1200, clientHeight: 0 },
  ])("re-tidies at the previous size after a tiny stage (%o)", (tiny) => {
    const { api, stage, host, notifyResize } = bootWithLayoutEvents();
    stage.tidy();
    const previous = { ...host };

    Object.assign(host, tiny);
    notifyResize();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(1);

    Object.assign(host, previous);
    notifyResize();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(2);
  });

  it("fills the stage with the remaining tile after a panel closes", () => {
    const { api, stage, tile } = bootWithLayoutEvents();
    const removed = floatingTermPanel("term-2");
    api.panels.push(removed);
    stage.tidy();
    api.addFloatingGroup.mockClear();

    api.panels.pop();
    api.onDidRemovePanel.mock.calls.forEach(([listener]) => listener(removed));
    expect(api.addFloatingGroup).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(api.addFloatingGroup).toHaveBeenCalledExactlyOnceWith(tile, {
      x: 0, y: 0, width: 1200, height: 800,
    });
  });

  it("arranges once when a panel is removed and immediately replaced", () => {
    const { api, stage, tile } = bootWithLayoutEvents();
    api.panels.pop();
    api.onDidRemovePanel.mock.calls.forEach(([listener]) => listener(tile));
    vi.advanceTimersByTime(25);
    stage.addTerminal("claude", "C:\\dev\\Atlas", undefined, { sessionId: "replacement", fast: false });
    const replacement = floatingTermPanel("replacement");
    api.panels.push(replacement);

    vi.advanceTimersByTime(25);
    expect(api.addFloatingGroup).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).toHaveBeenCalledExactlyOnceWith(replacement, {
      x: 0, y: 0, width: 1200, height: 800,
    });
  });

  it("debounces visibility restore at the same dimensions", () => {
    const { api, stage, doc, changeVisibility } = bootWithLayoutEvents();
    stage.tidy();
    doc.visibilityState = "hidden";
    changeVisibility();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(1);

    doc.visibilityState = "visible";
    changeVisibility();
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).toHaveBeenCalledTimes(2);
  });

  it("re-tidies a changed stage on activation after ignoring dormant resize events", () => {
    const { api, stage, host, tile, notifyResize, resizeWindow } = bootWithLayoutEvents();
    stage.tidy();
    api.addFloatingGroup.mockClear();
    host.clientWidth = 1000;
    notifyResize();

    renderStage(false);
    host.clientHeight = 700;
    resizeWindow();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).not.toHaveBeenCalled();

    renderStage(true);
    const activation = hooks.effects.find(({ deps }) => deps?.length === 1 && deps[0] === true);
    if (!activation) throw new Error("active effect not found");
    activation.setup();
    expect(api.addFloatingGroup).toHaveBeenCalledExactlyOnceWith(tile, {
      x: 0, y: 0, width: 1000, height: 700,
    });
  });

  it.each(["dispose", "unmount"] as const)("cancels pending layout on %s", (end) => {
    const { api, stage, unmount, disconnect, host, notifyResize, resizeWindow } = bootWithLayoutEvents();
    notifyResize();
    if (end === "dispose") stage.dispose?.();
    else unmount();

    host.clientWidth = 900;
    resizeWindow();
    vi.advanceTimersByTime(100);
    expect(api.addFloatingGroup).not.toHaveBeenCalled();
    if (end === "unmount") expect(disconnect).toHaveBeenCalledOnce();
  });
});
