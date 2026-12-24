import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void) | undefined>,
  refs: [] as Array<{ current: any }>,
  call: vi.fn(),
  callbacks: new Map<string, (payload?: unknown) => void>(),
  writes: [] as unknown[],
}));
vi.mock("../components/ConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm: async () => true, dialog: null }) }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => {
    const ref = { current: initial };
    mocks.refs.push(ref);
    return ref;
  },
  useEffect: (effect: () => (() => void) | undefined) => { mocks.effects.push(effect); },
}));
vi.mock("../transport", () => ({
  detectEnvironment: () => "tauri",
  getTransport: () => ({
    call: mocks.call,
    subscribe: async (topic: string, callback: (payload?: unknown) => void) => {
      mocks.callbacks.set(topic, callback);
      return () => mocks.callbacks.delete(topic);
    },
  }),
}));
vi.mock("../theme/theme", () => ({ getTheme: () => "celestial", subscribeTheme: () => () => {} }));
vi.mock("./webglRenderer", () => ({ tryLoadWebglAddon: () => ({ dispose() {} }) }));
vi.mock("./terminalRegistry", () => ({ registerTerminal() {}, unregisterTerminal() {}, recordOutputBytes() {} }));
vi.mock("@xterm/addon-serialize", () => ({ SerializeAddon: class { serialize() { return ""; } } }));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  cols = 80; rows = 24; options = {}; buffer = { active: { type: "normal" } };
  loadAddon() {} open() {} resize() {} dispose() {} onData() {}
  onSelectionChange() { return { dispose() {} }; }
  attachCustomKeyEventHandler() {}
  write(data: unknown, done?: () => void) { mocks.writes.push(data); done?.(); }
} }));
import { TerminalTile } from "./TerminalTile";
import { closeTerminal } from "./terminalClose";

let cleanup: (() => void) | undefined;
async function mount() {
  const panel = { params: { sessionId: "exit-pty" }, api: { close: vi.fn() } };
  const errors: unknown[] = [];
  const onAutoClose = vi.fn((termination?: Promise<void>) => {
    void closeTerminal(panel, () => panel, termination).catch((error) => errors.push(error));
  });
  TerminalTile({ id: "exit-pty", program: "codex", cwd: "C:/test", attach: true, onAutoClose });
  mocks.refs[0].current = { addEventListener() {}, removeEventListener() {} };
  cleanup = mocks.effects[0]();
  // Listener registration awaits data subscription before subscribing to exit.
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  return { panel, errors, onAutoClose };
}
const closes = () => mocks.call.mock.calls.filter(([name]) => name === "pty_close");

describe("process-exit cleanup and auto-close", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.effects.length = 0; mocks.refs.length = 0; mocks.writes.length = 0; mocks.callbacks.clear();
    mocks.call.mockReset().mockResolvedValue([]);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { cleanup?.(); cleanup = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("shares a slow termination with auto-close and keeps final output before the exit marker", async () => {
    const f = await mount();
    let resolve!: () => void;
    mocks.call.mockImplementation((name: string) => name === "pty_close"
      ? new Promise<void>((done) => { resolve = done; }) : Promise.resolve([]));
    mocks.callbacks.get("pty:data:exit-pty")?.({ b64: btoa("final output") });
    mocks.callbacks.get("pty:exit:exit-pty")?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.onAutoClose).toHaveBeenCalledTimes(1);
    expect(f.panel.api.close).not.toHaveBeenCalled();
    const output = mocks.writes.map((value) => typeof value === "string" ? value : new TextDecoder().decode(value as Uint8Array)).join("");
    expect(output).toContain("final output");
    expect(output).toContain("[process exited]");
    expect(output.indexOf("final output")).toBeLessThan(output.indexOf("[process exited]"));
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
    expect(closes()).toHaveLength(1);
  });

  it.each([false, true])("preserves a rejected cleanup without retrying from auto-close (slow=%s)", async (slow) => {
    const f = await mount();
    let reject!: (error: Error) => void;
    const failure = new Error("cleanup offline");
    mocks.call.mockImplementation((name: string) => name === "pty_close"
      ? (slow ? new Promise<void>((_resolve, fail) => { reject = fail; }) : Promise.reject(failure)) : Promise.resolve([]));
    mocks.callbacks.get("pty:exit:exit-pty")?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.onAutoClose).toHaveBeenCalledTimes(1);
    expect(closes()).toHaveLength(1);
    expect(f.panel.api.close).not.toHaveBeenCalled();
    if (slow) {
      reject(failure);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(f.errors).toEqual([expect.objectContaining({ message: "cleanup offline" })]);
    expect(closes()).toHaveLength(1);
  });
});
