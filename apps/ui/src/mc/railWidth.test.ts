import { describe, expect, it } from "vitest";
import { RAIL_MIN_WIDTH, clampRailWidth, railMaxWidth, readRailWidth, writeRailWidth } from "./railWidth";

function fakeStorage() {
  const store = new Map<string, string>();
  return { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), store };
}

describe("rail width", () => {
  it("clamps between the stock width and 40% of the window", () => {
    expect(railMaxWidth(2000)).toBe(800);
    expect(clampRailWidth(100, 2000)).toBe(RAIL_MIN_WIDTH);
    expect(clampRailWidth(500.4, 2000)).toBe(500);
    expect(clampRailWidth(5000, 2000)).toBe(800);
    expect(clampRailWidth(Number.NaN, 2000)).toBe(RAIL_MIN_WIDTH);
    // A tiny window never pushes the max below the min.
    expect(clampRailWidth(400, 300)).toBe(RAIL_MIN_WIDTH);
  });

  it("remembers the width under meridian.rail.width and reads it back clamped", () => {
    const storage = fakeStorage();
    expect(readRailWidth(2000, storage)).toBe(RAIL_MIN_WIDTH);
    writeRailWidth(420.6, storage);
    expect(storage.store.get("meridian.rail.width")).toBe("421");
    expect(readRailWidth(2000, storage)).toBe(421);
    // Re-read on a narrower window clamps to that window's max.
    expect(readRailWidth(900, storage)).toBe(360);
  });
});
