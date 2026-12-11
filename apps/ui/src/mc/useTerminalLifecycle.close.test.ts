import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  effects: [] as Array<() => unknown>,
  listeners: new Map<string, (payload: unknown) => void>(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (effect: () => unknown) => { mocks.effects.push(effect); },
}));
vi.mock("../transport", () => ({ getTransport: () => ({
  call: mocks.call,
  subscribe: (name: string, callback: (payload: unknown) => void) => {
    mocks.listeners.set(name, callback);
    return Promise.resolve(() => {});
  },
}) }));
import { useTerminalLifecycle } from "./useTerminalLifecycle";

function mount(persistent = false) {
  const panel = { id: "panel", params: { sessionId: "pty", persistent }, api: { close: vi.fn() } };
  let current: typeof panel | undefined = panel;
  const stage = { getApi: () => ({ getPanel: () => current, panels: current ? [current] : [] }) };
  const stageHandle = { current: stage };
  const onCloseError = vi.fn();
  const lifecycle = useTerminalLifecycle({ stageHandle: stageHandle as any, onCloseError });
  return { panel, stageHandle, lifecycle, onCloseError, replace: () => { current = { ...panel, api: { close: vi.fn() } }; } };
}

describe("a lifecycle whose stage is held back", () => {
  beforeEach(() => {
    mocks.effects.length = 0;
    mocks.listeners.clear();
  });
  it("subscribes to nothing, so the terminal socket stays closed", () => {
    useTerminalLifecycle({ stageHandle: { current: null }, enabled: false });
    for (const effect of mocks.effects) effect();
    expect([...mocks.listeners.keys()]).toEqual([]);
  });
  it("subscribes to fleet spawn and close once the stage is wanted", () => {
    useTerminalLifecycle({ stageHandle: { current: null } });
    for (const effect of mocks.effects) effect();
    expect([...mocks.listeners.keys()].sort()).toEqual(["fleet:close", "fleet:spawn"]);
  });
});

describe("lifecycle close entry points", () => {
  beforeEach(() => {
    mocks.call.mockReset().mockResolvedValue({});
    mocks.effects.length = 0;
    mocks.listeners.clear();
  });
  it("reports a rejected close and leaves the panel available for retry", async () => {
    const f = mount();
    mocks.call.mockRejectedValueOnce(new Error("offline"));
    await f.lifecycle.handleClose("panel");
    expect(f.panel.api.close).not.toHaveBeenCalled();
    expect(f.onCloseError).toHaveBeenCalledWith(expect.stringContaining("offline"));
    await f.lifecycle.handleClose("panel");
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
  });
  it("coalesces slow closes and checks the captured owning stage", async () => {
    const f = mount();
    let resolve!: () => void;
    mocks.call.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
    const first = f.lifecycle.handleClose("panel");
    const second = f.lifecycle.handleClose("panel");
    expect(mocks.call).toHaveBeenCalledTimes(1);
    expect(f.panel.api.close).not.toHaveBeenCalled();
    f.replace();
    resolve();
    await Promise.all([first, second]);
    expect(f.panel.api.close).not.toHaveBeenCalled();
  });
  it("detaches persistent panels without termination", async () => {
    const f = mount(true);
    await f.lifecycle.handleClose("panel");
    expect(mocks.call).not.toHaveBeenCalled();
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
  });
  it("routes fleet close failures through the same visible error path", async () => {
    const f = mount();
    for (const effect of mocks.effects) effect();
    mocks.call.mockImplementation((command: string) => command === "pty_close"
      ? Promise.reject(new Error("fleet offline")) : Promise.resolve({}));
    mocks.listeners.get("fleet:close")?.({ id: "pty" });
    await vi.waitFor(() => expect(f.onCloseError).toHaveBeenCalledWith(expect.stringContaining("fleet offline")));
    expect(f.panel.api.close).not.toHaveBeenCalled();
  });
});
