import { beforeEach, describe, expect, it, vi } from "vitest";

type TauriGlobal = typeof globalThis & { isTauri?: boolean };

beforeEach(() => {
  vi.resetModules();
  delete (globalThis as TauriGlobal).isTauri;
});

describe("browser module loading", () => {
  it("loads the transport seam without native globals and selects HttpTransport", async () => {
    const { detectEnvironment, getTransport, HttpTransport } = await import("./index");

    expect(detectEnvironment()).toBe("browser");
    expect(getTransport()).toBeInstanceOf(HttpTransport);
  });
});
