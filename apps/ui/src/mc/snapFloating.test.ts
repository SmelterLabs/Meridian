import { describe, it, expect } from "vitest";
import { snapFloating, type Rect } from "./snapFloating";

const self = { width: 400, height: 300 };
const container = { width: 1000, height: 800 };
const GAP = 6;

describe("snapFloating", () => {
  it("leaves position unchanged when far from every edge/tile", () => {
    expect(snapFloating({ left: 300, top: 250 }, self, [], container)).toEqual({ left: 300, top: 250 });
  });

  it("snaps FLUSH to the container left edge (no gap)", () => {
    expect(snapFloating({ left: 5, top: 250 }, self, [], container).left).toBe(0);
  });

  it("snaps FLUSH to the container right edge (no gap)", () => {
    // container.width - self.width = 600
    expect(snapFloating({ left: 596, top: 250 }, self, [], container).left).toBe(600);
  });

  it("aligns same-side edges EXACTLY (left-to-left, no gap)", () => {
    const others: Rect[] = [{ left: 500, top: 50, width: 300, height: 200 }];
    expect(snapFloating({ left: 504, top: 400 }, self, others, container).left).toBe(500);
  });

  it("aligns same-side edges EXACTLY (top-to-top, no gap)", () => {
    const others: Rect[] = [{ left: 50, top: 120, width: 300, height: 200 }];
    expect(snapFloating({ left: 700, top: 124 }, self, others, container).top).toBe(120);
  });

  it("ABUTS with a gap when sitting to the RIGHT of another tile", () => {
    const others: Rect[] = [{ left: 100, top: 50, width: 200, height: 200 }]; // right=300
    expect(snapFloating({ left: 304, top: 400 }, self, others, container).left).toBe(300 + GAP);
  });

  it("ABUTS with a gap when sitting BELOW another tile", () => {
    const others: Rect[] = [{ left: 700, top: 100, width: 200, height: 150 }]; // bottom=250
    expect(snapFloating({ left: 50, top: 254 }, self, others, container).top).toBe(250 + GAP);
  });

  it("does not snap when just outside the threshold", () => {
    expect(snapFloating({ left: 20, top: 400 }, self, [], container).left).toBe(20);
  });
});
