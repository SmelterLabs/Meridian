import { describe, expect, it } from "vitest";
import {
  layoutSizeFromReference,
  overlayRepair,
  referenceWithContainerWidth,
  type Box,
} from "./overlaySync";

const box = (left: number, top: number, width: number, height: number): Box => ({
  left,
  top,
  width,
  height,
});

describe("overlayRepair", () => {
  it("returns null when the overlay already matches the reference", () => {
    const ref = box(100, 50, 800, 1200);
    expect(overlayRepair(ref, box(100, 50, 800, 1200), { left: 0, top: 0 })).toBeNull();
  });

  it("ignores sub-tolerance jitter (fractional px rounding)", () => {
    const ref = box(100, 50, 800, 1200);
    expect(overlayRepair(ref, box(101, 49, 799, 1201), { left: 0, top: 0 })).toBeNull();
  });

  it("repairs a stale squeezed overlay under a wide reference (the tile-reflow bug)", () => {
    // The frame/reference expanded back to 800px but the render-overlay copy
    // was left at the squeezed 300px — the live tile kept drawing narrow.
    const repair = overlayRepair(
      box(100, 50, 800, 1200),
      box(100, 50, 300, 1200),
      { left: 0, top: 0 },
    );
    expect(repair).toEqual({ left: 100, top: 50, width: 800, height: 1200 });
  });

  it("repairs position-only staleness (overlay parked at the wrong spot)", () => {
    const repair = overlayRepair(
      box(400, 300, 600, 400),
      box(0, 0, 600, 400),
      { left: 0, top: 0 },
    );
    expect(repair).toEqual({ left: 400, top: 300, width: 600, height: 400 });
  });

  it("translates into root-relative coordinates", () => {
    // Overlay root sits at (20, 80) in the viewport: the returned left/top
    // must be relative to it, exactly like Dockview's own sync math.
    const repair = overlayRepair(
      box(120, 130, 500, 400),
      box(120, 130, 250, 400),
      { left: 20, top: 80 },
    );
    expect(repair).toEqual({ left: 100, top: 50, width: 500, height: 400 });
  });

  it("never repairs against a zero-size reference (hidden / mid-mount stage)", () => {
    // A 0x0 placeholder means the surface is hidden or mid-layout — writing
    // that to the overlay would be the fit-on-show landmine all over again.
    expect(
      overlayRepair(box(0, 0, 0, 0), box(100, 50, 300, 400), { left: 0, top: 0 }),
    ).toBeNull();
    expect(
      overlayRepair(box(10, 10, 500, 0), box(10, 10, 500, 400), { left: 0, top: 0 }),
    ).toBeNull();
  });

  it("allows negative root-relative positions (floating overflow off-stage)", () => {
    const repair = overlayRepair(
      box(-40, 10, 500, 400),
      box(0, 10, 500, 400),
      { left: 0, top: 0 },
    );
    expect(repair).toEqual({ left: -40, top: 10, width: 500, height: 400 });
  });
});

describe("referenceWithContainerWidth", () => {
  it("uses the settled floating-container width when Dockview's placeholder is stale", () => {
    expect(referenceWithContainerWidth(box(100, 50, 100, 1200), 333)).toEqual(
      box(100, 50, 333, 1200),
    );
  });

  it("keeps the placeholder width when the floating container is not measurable", () => {
    expect(referenceWithContainerWidth(box(100, 50, 500, 1200), 0)).toEqual(
      box(100, 50, 500, 1200),
    );
  });
});

describe("layoutSizeFromReference", () => {
  it("returns the settled content size for a layoutTile push", () => {
    expect(layoutSizeFromReference(box(100, 50, 258, 810))).toEqual({
      width: 258,
      height: 810,
    });
  });

  it("refuses zero or negative sizes (hidden / mid-mount)", () => {
    expect(layoutSizeFromReference(box(0, 0, 0, 0))).toBeNull();
    expect(layoutSizeFromReference(box(10, 10, 500, 0))).toBeNull();
    expect(layoutSizeFromReference(box(10, 10, 0, 400))).toBeNull();
  });
});
