export type CellSize = { width: number; height: number }; // CSS px per cell
export type Grid = { cols: number; rows: number };

function isPositiveFinite(n: number): boolean {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** VS Code's getXtermScaledDimensions math, verbatim:
 *  cols = max(floor((widthPx * dpr) / (cell.width * dpr + letterSpacing)), 1)
 *  rows = max(floor((heightPx * dpr) / floor(ceil(cell.height * dpr) * lineHeight)), 1)
 *  REFUSE invalid input: widthPx <= 0, heightPx <= 0, cell.width <= 0, cell.height <= 0,
 *  dpr <= 0, or any NaN → return null. NEVER clamp a bad measurement into a tiny grid —
 *  a null tells the caller to use lastKnownGrid instead. Pure. */
export function computeGrid(
  widthPx: number,
  heightPx: number,
  cell: CellSize,
  dpr: number,
  letterSpacing = 0,
  lineHeight = 1,
): Grid | null {
  if (
    !isPositiveFinite(widthPx) ||
    !isPositiveFinite(heightPx) ||
    !isPositiveFinite(cell.width) ||
    !isPositiveFinite(cell.height) ||
    !isPositiveFinite(dpr)
  ) {
    return null;
  }

  const colsDenom = cell.width * dpr + letterSpacing;
  const cols = Math.max(1, Math.floor((widthPx * dpr) / colsDenom));

  const cellH_dpr = cell.height * dpr;
  const rowUnit = Math.floor(Math.ceil(cellH_dpr) * lineHeight);
  const rowsDenom = rowUnit > 0 ? rowUnit : 1; // guard degenerate lineHeight; still honor max(1)
  const rows = Math.max(1, Math.floor((heightPx * dpr) / rowsDenom));

  return { cols, rows };
}

/** Cross-tile last-known-good grid (VS Code's _lastKnownGridDimensions pattern):
 *  a tile that cannot compute (hidden at spawn, bad metrics) adopts the last grid ANY tile
 *  computed successfully, instead of an 80x24 default. Module-level singleton. */
let _last: Grid | null = null;

export const lastKnownGrid: {
  get(): Grid | null;
  set(g: Grid): void; // ignore invalid grids (cols/rows < 1 or NaN)
} = {
  get(): Grid | null {
    return _last;
  },
  set(g: Grid): void {
    if (!g || typeof g !== "object") return;
    const { cols, rows } = g;
    if (
      typeof cols !== "number" ||
      typeof rows !== "number" ||
      !Number.isFinite(cols) ||
      !Number.isFinite(rows) ||
      cols < 1 ||
      rows < 1
    ) {
      return;
    }
    _last = { cols, rows };
  },
};
