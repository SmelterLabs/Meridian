import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDocumentVisible, onVisibilityChange } from "./visibility";

describe("visibility", () => {
  let visibilityState: DocumentVisibilityState;

  beforeEach(() => {
    visibilityState = "visible";
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("isDocumentVisible reflects document.visibilityState", () => {
    visibilityState = "visible";
    expect(isDocumentVisible()).toBe(true);
    visibilityState = "hidden";
    expect(isDocumentVisible()).toBe(false);
  });

  it("onVisibilityChange registers and unregisters visibilitychange", () => {
    const cb = vi.fn();
    const unsub = onVisibilityChange(cb);
    expect(document.addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    unsub();
    expect(document.removeEventListener).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
    );
  });
});
