import { describe, it, expect } from "vitest";
import { tileColumns, focusedWorkerColumn, MIN_TILE_COLUMN_WIDTH } from "./tileColumns";

const C = { width: 1000, height: 800 };
/** Wide enough that four or five tiles stay in one row. */
const WIDE = { width: 2000, height: 800 };

describe("tileColumns", () => {
  it("returns nothing for zero terminals", () => {
    expect(tileColumns(0, C)).toEqual([]);
  });

  it("one terminal fills the stage edge to edge", () => {
    const [r] = tileColumns(1, C, 8);
    expect(r.left).toBe(0);
    expect(r.top).toBe(0);
    expect(r.width).toBe(1000);
    expect(r.height).toBe(800);
  });

  it("every terminal is a full-height column in a single row while each column stays wide enough", () => {
    const g = tileColumns(4, WIDE, 8);
    expect(g).toHaveLength(4);
    for (const r of g) {
      expect(r.top).toBe(0); // all start at the top edge
      expect(r.height).toBe(800); // all run the full height
    }
    // left-to-right, each column to the right of the previous (with a gutter)
    expect(g[0].left).toBe(0); // the first column starts at the left edge
    expect(g[1].left).toBeGreaterThan(g[0].left + g[0].width);
    expect(g[2].left).toBeGreaterThan(g[1].left + g[1].width);
    expect(g[3].left).toBeGreaterThan(g[2].left + g[2].width);
    // the last column ends at the right edge (within rounding)
    expect(g[3].left + g[3].width).toBeGreaterThanOrEqual(1999);
    expect(g[3].left + g[3].width).toBeLessThanOrEqual(2000);
  });

  it("columns get narrower as the count grows", () => {
    const two = tileColumns(2, WIDE, 8);
    const five = tileColumns(5, WIDE, 8);
    expect(five[0].width).toBeLessThan(two[0].width);
    expect(five[0].height).toBe(two[0].height); // height unchanged — always full
  });
});

describe("tileColumns wraps when columns would be too narrow", () => {
  it("seven tiles on a 1280-wide stage become two balanced full-width rows (4 + 3)", () => {
    const g = tileColumns(7, { width: 1280, height: 800 }, 0);
    expect(g).toHaveLength(7);
    expect(g.slice(0, 4).every((r) => r.top === 0 && r.height === 400)).toBe(true);
    expect(g.slice(4).every((r) => r.top === 400 && r.height === 400)).toBe(true);
    expect(g.slice(0, 4).map((r) => r.width)).toEqual([320, 320, 320, 320]);
    expect(g.slice(4).map((r) => r.left)).toEqual([0, 427, 853]);
    // Every row ends at the right edge, and no tile is narrower than the minimum.
    expect(g[3].left + g[3].width).toBe(1280);
    expect(g[6].left + g[6].width).toBe(1280);
    expect(Math.min(...g.map((r) => r.width))).toBeGreaterThanOrEqual(MIN_TILE_COLUMN_WIDTH);
  });

  it("spreads tiles evenly across three rows: 3 + 2 + 2, not 3 + 3 + 1", () => {
    const g = tileColumns(7, { width: 1000, height: 900 }, 0);
    const perRow = [0, 300, 600].map((top) => g.filter((r) => r.top === top).length);
    expect(perRow).toEqual([3, 2, 2]);
    expect(g.filter((r) => r.top === 600).map((r) => r.width)).toEqual([500, 500]);
  });

  it("keeps one row when every column is at least the minimum width", () => {
    const g = tileColumns(7, { width: 7 * MIN_TILE_COLUMN_WIDTH, height: 800 }, 0);
    expect(g.every((r) => r.top === 0 && r.height === 800)).toBe(true);
  });

  it("a stage too narrow for even one minimum column stacks one tile per row", () => {
    const g = tileColumns(3, { width: 300, height: 900 }, 0);
    expect(g.map((r) => [r.left, r.top, r.width, r.height])).toEqual([[0, 0, 300, 300], [0, 300, 300, 300], [0, 600, 300, 300]]);
  });
});

describe("focusedWorkerColumn", () => {
  it("fills the band as a single edge-to-edge column", () => {
    const r = focusedWorkerColumn(C, 8);
    expect(r).toEqual({
      left: 0,
      top: 0,
      width: 1000,
      height: 800,
    });
  });
});
