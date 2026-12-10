export type Rect = { top: number; left: number; width: number; height: number };

/**
 * Adjust a dragged floating tile's proposed top-left so an edge snaps to a
 * nearby target. Per axis, the candidate resting positions are:
 *   - container inner edges (FLUSH, no gap): 0 and containerSize - selfSize
 *   - for each other tile: same-side edges ALIGN exactly (matching lefts/tops),
 *     and opposite-side edges ABUT with a small `gap` (sit beside/below with a
 *     gutter). Snaps to the nearest candidate within `threshold`.
 * Pure (no DOM). Position only (resize is handled separately).
 */
export function snapFloating(
  proposed: { left: number; top: number },
  self: { width: number; height: number },
  others: Rect[],
  container: { width: number; height: number },
  threshold = 12,
  gap = 6,
): { left: number; top: number } {
  const snap1D = (
    start: number,
    size: number,
    containerSize: number,
    edges: { near: number; far: number }[],
  ): number => {
    const candidates: number[] = [0, containerSize - size]; // container edges: flush
    for (const e of edges) {
      candidates.push(e.near); // align near edges (e.g. left-to-left): exact
      candidates.push(e.far - size); // align far edges (right-to-right): exact
      candidates.push(e.far + gap); // abut after (sit beside/below): gap
      candidates.push(e.near - gap - size); // abut before (sit before/above): gap
    }
    let best: { pos: number; dist: number } | null = null;
    for (const c of candidates) {
      const d = Math.abs(start - c);
      if (best === null || d < best.dist) best = { pos: c, dist: d };
    }
    return best && best.dist <= threshold ? best.pos : start;
  };

  const xEdges = others.map((o) => ({ near: o.left, far: o.left + o.width }));
  const yEdges = others.map((o) => ({ near: o.top, far: o.top + o.height }));
  return {
    left: snap1D(proposed.left, self.width, container.width, xEdges),
    top: snap1D(proposed.top, self.height, container.height, yEdges),
  };
}
