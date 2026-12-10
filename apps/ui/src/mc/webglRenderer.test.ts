import { describe, it, expect, vi } from "vitest";
import { tryLoadWebglAddon, WebglAddonLike } from "./webglRenderer";
import type { Terminal } from "@xterm/xterm";

describe("webglRenderer helper", () => {
  function createFakeTerm() {
    return {
      loadAddon: vi.fn(),
    } as unknown as Terminal;
  }

  it("successfully loads WebGL addon when supported", () => {
    let contextLossListener: ((e?: unknown) => void) | undefined;
    const disposeFn = vi.fn();

    class FakeWebglAddon implements WebglAddonLike {
      dispose = disposeFn;
      onContextLoss = (listener: (e?: unknown) => void) => {
        contextLossListener = listener;
        return { dispose: vi.fn() };
      };
    }

    const term = createFakeTerm();
    const handle = tryLoadWebglAddon(term, FakeWebglAddon);

    expect(handle.addon).toBeInstanceOf(FakeWebglAddon);
    expect(term.loadAddon).toHaveBeenCalledWith(handle.addon);
    expect(contextLossListener).toBeDefined();
  });

  it("handles constructor throw cleanly and falls back to DOM renderer without crash", () => {
    class ThrowingWebglAddon implements WebglAddonLike {
      constructor() {
        throw new Error("WebGL context creation failed");
      }
      dispose = vi.fn();
      onContextLoss = vi.fn();
    }

    const term = createFakeTerm();
    const handle = tryLoadWebglAddon(term, ThrowingWebglAddon);

    expect(handle.addon).toBeNull();
    expect(term.loadAddon).not.toHaveBeenCalled();
    expect(() => handle.dispose()).not.toThrow();
  });

  it("handles loadAddon throw by disposing partial addon and returning null", () => {
    const disposeFn = vi.fn();
    class FakeWebglAddon implements WebglAddonLike {
      dispose = disposeFn;
      onContextLoss = vi.fn();
    }

    const term = {
      loadAddon: vi.fn(() => {
        throw new Error("loadAddon failed");
      }),
    } as unknown as Terminal;

    const handle = tryLoadWebglAddon(term, FakeWebglAddon);

    expect(handle.addon).toBeNull();
    expect(disposeFn).toHaveBeenCalledTimes(1);
    expect(() => handle.dispose()).not.toThrow();
  });

  it("disposes addon once on context loss", () => {
    let contextLossListener: ((e?: unknown) => void) | undefined;
    const disposeFn = vi.fn();

    class FakeWebglAddon implements WebglAddonLike {
      dispose = disposeFn;
      onContextLoss = (listener: (e?: unknown) => void) => {
        contextLossListener = listener;
        return { dispose: vi.fn() };
      };
    }

    const term = createFakeTerm();
    const handle = tryLoadWebglAddon(term, FakeWebglAddon);

    expect(handle.addon).not.toBeNull();
    expect(disposeFn).not.toHaveBeenCalled();

    // Trigger context loss
    contextLossListener?.();

    expect(disposeFn).toHaveBeenCalledTimes(1);
    expect(handle.addon).toBeNull();

    // Calling handle.dispose afterwards should not dispose again
    handle.dispose();
    expect(disposeFn).toHaveBeenCalledTimes(1);
  });

  it("disposes addon on cleanup", () => {
    const unsubscribeContextLoss = vi.fn();
    const disposeFn = vi.fn();

    class FakeWebglAddon implements WebglAddonLike {
      dispose = disposeFn;
      onContextLoss = () => {
        return { dispose: unsubscribeContextLoss };
      };
    }

    const term = createFakeTerm();
    const handle = tryLoadWebglAddon(term, FakeWebglAddon);

    expect(disposeFn).not.toHaveBeenCalled();
    handle.dispose();

    expect(disposeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribeContextLoss).toHaveBeenCalledTimes(1);
    expect(handle.addon).toBeNull();
  });
});
