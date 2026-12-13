/**
 * What every drag-to-reorder list in the cockpit shares: where a drop lands relative to the row
 * under the pointer, and the order that results. The sidebar's pinned projects and the reviewer
 * ranking in Settings both read these, and both mark rows with `data-dragging` and
 * `data-drop-position` so the drop indicator looks the same everywhere.
 */
export type DropPlacement = "before" | "after";

interface RowRect {
  readonly top: number;
  readonly height: number;
}

/** Above the row's middle drops before it, below drops after it. */
export function dropPlacementAt(
  rect: RowRect | null | undefined,
  clientY: number | undefined,
  fallback: DropPlacement = "before",
): DropPlacement {
  if (!rect || typeof clientY !== "number" || rect.height <= 0) return fallback;
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}

/** The list with `key` moved so that it ends at `index`. The other keys keep their order. */
export function moveKeyToIndex(keys: readonly string[], key: string, index: number): string[] {
  const others = keys.filter((entry) => entry !== key);
  if (others.length === keys.length) return [...keys];
  const at = Math.max(0, Math.min(others.length, index));
  others.splice(at, 0, key);
  return others;
}

/**
 * Where a row dragged to height `clientY` ends up: one place for every other row whose middle is
 * above the pointer. `rects` holds the rows other than the dragged one, in list order.
 */
export function dropIndexAt(rects: readonly (RowRect | null | undefined)[], clientY: number): number {
  let index = 0;
  for (const rect of rects) {
    if (dropPlacementAt(rect, clientY, "before") === "after") index += 1;
  }
  return index;
}

/**
 * The row that shows the drop line, and on which edge, for a move of `key` to `index`.
 * `null` when the move would leave the list as it is.
 */
export function dropIndicatorFor(
  keys: readonly string[],
  key: string,
  index: number,
): { key: string; placement: DropPlacement } | null {
  if (keys.indexOf(key) === index) return null;
  const others = keys.filter((entry) => entry !== key);
  if (others.length === 0) return null;
  if (index < others.length) return { key: others[Math.max(0, index)]!, placement: "before" };
  return { key: others[others.length - 1]!, placement: "after" };
}
