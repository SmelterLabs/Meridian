import { describe, expect, it, vi } from "vitest";
import { cockpitZoomPolicy, installCockpitZoomHandlers, MERIDIAN_ZOOM_EVENT } from "./zoomPolicy";

const zoomTransport = vi.hoisted(() => ({ call: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./transport", () => ({
  getTransport: () => zoomTransport,
}));

import { installZoomChrome } from "./bootChrome";

function installFor(environment: "tauri" | "browser") {
  let keydown: ((event: KeyboardEvent) => void) | undefined;
  let ctrlWheel: ((event: WheelEvent) => void) | undefined;
  const stepZoom = vi.fn();
  const installCtrlWheel = vi.fn((listener: (event: WheelEvent) => void) => {
    ctrlWheel = listener;
  });

  installCockpitZoomHandlers({
    environment,
    stepZoom,
    addKeydownListener: (listener) => {
      keydown = listener;
    },
    installCtrlWheel,
  });

  return { ctrlWheel, installCtrlWheel, keydown, stepZoom };
}

describe("cockpit zoom ownership", () => {
  it("lets Arbor own keyboard and Ctrl+wheel zoom only in Tauri", () => {
    expect(cockpitZoomPolicy("tauri")).toEqual({
      ownsKeyShortcuts: true,
      ownsCtrlWheel: true,
    });
    expect(cockpitZoomPolicy("browser")).toEqual({
      ownsKeyShortcuts: false,
      ownsCtrlWheel: false,
    });
  });

  it("leaves browser Ctrl+/−/0 and Ctrl+wheel entirely to Chrome", () => {
    const installed = installFor("browser");
    const preventDefault = vi.fn();

    for (const key of ["+", "=", "-", "0"]) {
      installed.keydown?.({ ctrlKey: true, key, preventDefault } as unknown as KeyboardEvent);
    }

    expect(preventDefault).not.toHaveBeenCalled();
    expect(installed.stepZoom).not.toHaveBeenCalled();
    expect(installed.installCtrlWheel).not.toHaveBeenCalled();
    expect(installed.ctrlWheel).toBeUndefined();
  });

  it("keeps Tauri keyboard zoom interception and directions", () => {
    const installed = installFor("tauri");
    const cases: Array<[string, 1 | -1 | 0]> = [
      ["+", 1],
      ["=", 1],
      ["-", -1],
      ["0", 0],
    ];

    for (const [key, direction] of cases) {
      const preventDefault = vi.fn();
      installed.keydown?.({ ctrlKey: true, key, preventDefault } as unknown as KeyboardEvent);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(installed.stepZoom).toHaveBeenLastCalledWith(direction);
    }
  });

  it("keeps Tauri Ctrl-wheel arming and zoom interception", () => {
    const installed = installFor("tauri");
    const preventDefault = vi.fn();

    expect(installed.installCtrlWheel).toHaveBeenCalledOnce();
    installed.ctrlWheel?.({ ctrlKey: true, deltaY: -1, preventDefault } as unknown as WheelEvent);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(installed.stepZoom).toHaveBeenCalledWith(1);
  });

  it("wires the tested handlers to the transport zoom command and zoom event", () => {
    // Behavioural replacement for the old source-text wiring guard (S0-J):
    // install the real boot chrome against a fake window and press Ctrl++.
    const listeners = new Map<string, Array<(event: never) => void>>();
    const dispatched: Array<{ type: string; detail: unknown }> = [];
    const fakeWindow: Record<string, unknown> = {
      addEventListener: (type: string, listener: (event: never) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      removeEventListener: () => {},
      dispatchEvent: (event: { type: string; detail: unknown }) => {
        dispatched.push(event);
        return true;
      },
    };
    (globalThis as Record<string, unknown>).window = fakeWindow;
    (globalThis as Record<string, unknown>).CustomEvent = class {
      constructor(
        readonly type: string,
        readonly init?: { detail: unknown },
      ) {}
      get detail() {
        return this.init?.detail;
      }
    };
    zoomTransport.call.mockClear();

    installZoomChrome("tauri");
    const preventDefault = vi.fn();
    for (const listener of listeners.get("keydown") ?? []) {
      listener({ ctrlKey: true, key: "+", preventDefault } as never);
    }

    expect(preventDefault).toHaveBeenCalled();
    expect(zoomTransport.call).toHaveBeenCalledWith("set_cockpit_zoom", { zoom: 1.2 });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].type).toBe(MERIDIAN_ZOOM_EVENT);
    expect(dispatched[0].detail).toBe(1.2);
    expect(fakeWindow.__meridianZoom).toBe(1.2);
  });
});
