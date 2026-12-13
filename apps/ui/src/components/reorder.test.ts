import { describe, expect, it } from "vitest";
import { dropIndexAt, dropIndicatorFor, dropPlacementAt, moveKeyToIndex } from "./reorder";

const rows = (count: number, skip?: number) =>
  Array.from({ length: count }, (_, index) => ({ top: index * 40, height: 40 })).filter((_, index) => index !== skip);

describe("reorder helpers", () => {
  it("drops before a row above its middle and after it below", () => {
    expect(dropPlacementAt({ top: 40, height: 40 }, 59)).toBe("before");
    expect(dropPlacementAt({ top: 40, height: 40 }, 60)).toBe("after");
    expect(dropPlacementAt(undefined, 60, "after")).toBe("after");
    expect(dropPlacementAt({ top: 0, height: 0 }, 10)).toBe("before");
  });

  it("finds where a dragged row lands from the rows it has passed", () => {
    // Row 0 of four is being dragged; the other three sit at 40, 80 and 120.
    expect(dropIndexAt(rows(4, 0), 10)).toBe(0);
    expect(dropIndexAt(rows(4, 0), 59)).toBe(0);
    expect(dropIndexAt(rows(4, 0), 61)).toBe(1);
    expect(dropIndexAt(rows(4, 0), 500)).toBe(3);
    expect(dropIndexAt(rows(4, 3), -20)).toBe(0);
  });

  it("moves one key and keeps the rest in order", () => {
    expect(moveKeyToIndex(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveKeyToIndex(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveKeyToIndex(["a", "b", "c"], "b", 99)).toEqual(["a", "c", "b"]);
    expect(moveKeyToIndex(["a", "b", "c"], "missing", 0)).toEqual(["a", "b", "c"]);
  });

  it("puts the drop line on the row the move lands beside, and nowhere for no move", () => {
    expect(dropIndicatorFor(["a", "b", "c"], "c", 0)).toEqual({ key: "a", placement: "before" });
    expect(dropIndicatorFor(["a", "b", "c"], "a", 1)).toEqual({ key: "c", placement: "before" });
    expect(dropIndicatorFor(["a", "b", "c"], "a", 2)).toEqual({ key: "c", placement: "after" });
    expect(dropIndicatorFor(["a", "b", "c"], "b", 1)).toBeNull();
    expect(dropIndicatorFor(["a"], "a", 0)).toBeNull();
  });
});
