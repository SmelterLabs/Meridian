import { describe, it, expect, vi } from "vitest";
import { createHostChromeCache } from "./hostChromeCache";

function style(partial: Record<string, string>): CSSStyleDeclaration {
  return partial as unknown as CSSStyleDeclaration;
}

describe("createHostChromeCache", () => {
  it("computes padding+border insets from a single getComputedStyle call", () => {
    const getComputedStyle = vi.fn(() =>
      style({
        paddingLeft: "4px",
        paddingRight: "6px",
        paddingTop: "2px",
        paddingBottom: "3px",
        borderLeftWidth: "1px",
        borderRightWidth: "1px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
      }),
    );
    const cache = createHostChromeCache({ getComputedStyle });
    const host = {} as HTMLElement;

    const a = cache.get(host, 13);
    expect(a).toEqual({ insetX: 12, insetY: 5 });
    expect(getComputedStyle).toHaveBeenCalledTimes(1);
  });

  it("returns the cached value for the same font size without re-reading style", () => {
    const getComputedStyle = vi.fn(() =>
      style({
        paddingLeft: "2px",
        paddingRight: "2px",
        paddingTop: "1px",
        paddingBottom: "1px",
        borderLeftWidth: "0px",
        borderRightWidth: "0px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
      }),
    );
    const cache = createHostChromeCache({ getComputedStyle });
    const host = {} as HTMLElement;

    cache.get(host, 13);
    cache.get(host, 13);
    cache.get(host, 13);
    expect(getComputedStyle).toHaveBeenCalledTimes(1);
  });

  it("invalidates the cache when font size changes", () => {
    const getComputedStyle = vi.fn(() =>
      style({
        paddingLeft: "4px",
        paddingRight: "4px",
        paddingTop: "4px",
        paddingBottom: "4px",
        borderLeftWidth: "0px",
        borderRightWidth: "0px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
      }),
    );
    const cache = createHostChromeCache({ getComputedStyle });
    const host = {} as HTMLElement;

    cache.get(host, 13);
    cache.get(host, 16);
    expect(getComputedStyle).toHaveBeenCalledTimes(2);
  });

  it("invalidate() forces the next get to recompute", () => {
    const getComputedStyle = vi.fn(() =>
      style({
        paddingLeft: "1px",
        paddingRight: "1px",
        paddingTop: "1px",
        paddingBottom: "1px",
        borderLeftWidth: "0px",
        borderRightWidth: "0px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
      }),
    );
    const cache = createHostChromeCache({ getComputedStyle });
    const host = {} as HTMLElement;

    cache.get(host, 13);
    cache.invalidate();
    cache.get(host, 13);
    expect(getComputedStyle).toHaveBeenCalledTimes(2);
  });
});
