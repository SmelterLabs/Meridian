export type GridRect = { left: number; top: number; width: number; height: number };

/** Narrower than this, a tile's header truncates and its harness wraps every line (seen 2026-12-01:
 * seven tiles on a 1280-wide window were ~140 px each). Below it, Arrange grid wraps into rows. */
export const MIN_TILE_COLUMN_WIDTH = 320;

/**
 * Lay out `count` terminals edge to edge in `container`, with a `gap` gutter between tiles and no
 * margin around them (the maintainer, 2026-09-23: the tiles line up with the edges of the stage).
 *
 * When every tile fits at `minWidth` or wider, this is one row of equal, full-height columns,
 * left to right. When they do not, the tiles wrap into the fewest balanced rows that keep each
 * tile at least `minWidth` wide, spread as evenly as possible (seven tiles in two rows are 4 + 3, in
 * three rows 3 + 2 + 2, never 3 + 3 + 1); each row fills the full width and the rows share the
 * height equally. Order is row by row, left to right. Pure.
 */
export function tileColumns(
  count: number,
  container: { width: number; height: number },
  gap = 8,
  minWidth = MIN_TILE_COLUMN_WIDTH,
): GridRect[] {
  if (count <= 0) return [];
  const fit = Math.max(1, Math.floor((container.width + gap) / (minWidth + gap)));
  const rows = Math.ceil(count / Math.min(count, fit));
  const base = Math.floor(count / rows);
  const extra = count % rows; // the first `extra` rows carry one more tile
  const rowH = (container.height - gap * (rows - 1)) / rows;
  const out: GridRect[] = [];
  for (let row = 0; row < rows; row++) {
    const inRow = base + (row < extra ? 1 : 0);
    const colW = (container.width - gap * (inRow - 1)) / inRow;
    for (let i = 0; i < inRow; i++) {
      out.push({
        left: Math.round(i * (colW + gap)),
        top: Math.round(row * (rowH + gap)),
        width: Math.round(colW),
        height: Math.round(rowH),
      });
    }
  }
  return out;
}

/** One full-height column filling `container` — the focused worker's band. */
export function focusedWorkerColumn(
  container: { width: number; height: number },
  gap = 8,
): GridRect | undefined {
  return tileColumns(1, container, gap)[0];
}
