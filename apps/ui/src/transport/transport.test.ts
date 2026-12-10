import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe("environment selection", () => {
  it("is always the browser environment — Meridian is browser-served, the Tauri transport stayed in Atlas", async () => {
    const { detectEnvironment } = await import("./index");

    expect(detectEnvironment()).toBe("browser");
  });

  it("selects one HttpTransport singleton in the browser", async () => {
    const { getTransport, HttpTransport } = await import("./index");

    const first = getTransport();

    expect(first).toBeInstanceOf(HttpTransport);
    expect(getTransport()).toBe(first);
  });

  it("treats webview-window enumeration as empty in a browser", async () => {
    const { safeGetAllWebviewWindows } = await import("./index");

    await expect(safeGetAllWebviewWindows()).resolves.toEqual([]);
  });
});

describe("NullTransport", () => {
  it("rejects calls with a typed unavailable error", async () => {
    const { NullTransport, TransportUnavailableError } = await import("./index");

    await expect(new NullTransport().call("pty_list_sessions", { active: true }))
      .rejects.toBeInstanceOf(TransportUnavailableError);
  });

  it("uses inert browser-safe subscription and asset behavior", async () => {
    const { NullTransport } = await import("./index");
    const callback = vi.fn();
    const transport = new NullTransport();

    const unsubscribe = await transport.subscribe("pty:data:session-1", callback);
    unsubscribe();

    expect(callback).not.toHaveBeenCalled();
    expect(transport.assetUrl("/artifacts/result.png")).toBe("/artifacts/result.png");
  });
});
