export interface ReflowDecision {
  shouldReflow: boolean;
  nextReflowWidth: number;
}

/**
 * Pure helper to decide whether the terminal stage should reflow based on client width.
 * Prevents layout calculations against minimized/tiny viewport sizes, arms future
 * reflows on restore, and filters out sub-threshold jitter.
 */
export function evaluateReflow(
  currentWidth: number,
  lastReflowWidth: number,
  minWidth: number,
  jitterThreshold: number = 24
): ReflowDecision {
  if (currentWidth <= minWidth) {
    return {
      shouldReflow: false,
      nextReflowWidth: 0,
    };
  }
  if (Math.abs(currentWidth - lastReflowWidth) < jitterThreshold) {
    return {
      shouldReflow: false,
      nextReflowWidth: lastReflowWidth,
    };
  }
  return {
    shouldReflow: true,
    nextReflowWidth: currentWidth,
  };
}

/**
 * Dockview parks a re-parented floating panel in a 100px placeholder for a
 * frame or two while it reflows (dock, tidy, collapse/expand). Nothing at or
 * below this width is a layout a terminal should ever adopt: the xterm grid
 * would reflow its buffer into a strip and the pty would get a transient
 * tiny size.
 */
export const MIN_TILE_LAYOUT_WIDTH = 100;

/** Sub-cell jitter (overlay repair, sub-pixel drift) never re-derives a grid. */
export const TILE_LAYOUT_JITTER_PX = 6;


export type LayoutSize = { width: number; height: number };

export interface TileLayoutDecision {
  shouldLayout: boolean;
  /** The size to remember as the last laid-out one (null = armed by a tiny width). */
  next: LayoutSize | null;
}

/**
 * Tile-level reflow guard: the choke point in front of term.resize and
 * pty_resize. A width at or below `minWidth` is a transient placeholder, not
 * a layout — skip it and arm, so the restore that follows always lays out
 * (even back to the exact previous size). Sub-`jitter` movement in both axes
 * is ignored against the last size actually laid out, so drift accumulates
 * until it is real.
 */
export function evaluateTileLayout(
  width: number,
  height: number,
  last: LayoutSize | null,
  minWidth: number = MIN_TILE_LAYOUT_WIDTH,
  jitter: number = TILE_LAYOUT_JITTER_PX,
): TileLayoutDecision {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= minWidth || height <= 0) {
    return { shouldLayout: false, next: null };
  }
  if (last && Math.abs(width - last.width) < jitter && Math.abs(height - last.height) < jitter) {
    return { shouldLayout: false, next: last };
  }
  return { shouldLayout: true, next: { width, height } };
}

export type NudgeGrid = { cols: number; rows: number };

export type RepaintNudge = {
  /** The xterm grid the tile just moved to (called on every layout that changes the grid). */
  layoutPushed(term: NudgeGrid): void;
  /** The runtime now holds this grid: a real pty_resize went out, the pty spawned, or its size was adopted. */
  ptySized(grid: NudgeGrid): void;
  dispose(): void;
};

/**
 * A terminal xterm can clear without destroying scrollback.
 * `clear()` keeps the cursor line and does nothing when the cursor is already
 * home, so a full-screen frame also needs erase-display. Those bytes stay in
 * xterm; they are not written to the child.
 */
export type FrameTerminal = {
  buffer?: { active?: { type?: string } };
  clear: () => void;
  write: (data: string | Uint8Array, callback?: () => void) => void;
};

/** Blank the visible frame only on the alternate screen. Normal-buffer CLIs keep their scrollback. */
export function clearAlternateFrame(term: FrameTerminal): void {
  if (term.buffer?.active?.type !== "alternate") return;
  term.clear();
  term.write("\x1b[2J\x1b[H");
}

/**
 * Forces a TUI repaint after layout pushes settle.
 *
 * Two cases. A layout that went THROUGH an intermediate grid and ENDED where
 * the runtime already was never produces a pty_resize (nothing changed for
 * the pty), so the TUI keeps the frame xterm painted at the intermediate
 * width. A layout that lands on a NEW size does send one pty_resize, and a
 * normal-buffer CLI repaints from that. A full-screen TUI on the alternate
 * buffer (Muse) redraws only the dirty region and leaves the reflowed cells,
 * so when `needsFullRepaint` is true the same cols-1 then cols pair is sent
 * anyway.
 *
 * The pair is two direct `sendResize` calls, `stepMs` apart. Callers must
 * not pass them through the cols debouncer: its delay is longer than
 * `stepMs`, so cols-1 and cols would collapse into the final size the child
 * already has. `beforePair` runs once, before the first send, so the screen
 * can be cleared before the SIGWINCH that repaints it.
 *
 * Nothing is sent before the pty grid is known (spawn/attach path).
 */
export function createRepaintNudge(
  sendResize: (cols: number, rows: number) => unknown,
  opts?: {
    settleMs?: number;
    stepMs?: number;
    /** Checked at settle. Alternate-buffer TUIs need the pair even after a real pty_resize. */
    needsFullRepaint?: () => boolean;
    /** Once, immediately before the cols-1 send. Not called when the pair is skipped. */
    beforePair?: () => void;
    setTimeoutFn?: (fn: () => void, ms: number) => unknown;
    clearTimeoutFn?: (id: unknown) => void;
  },
): RepaintNudge {
  const settleMs = opts?.settleMs ?? 150;
  const stepMs = opts?.stepMs ?? 50;
  const setT = opts?.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts?.clearTimeoutFn ?? ((id) => clearTimeout(id as any));

  let ptyGrid: NudgeGrid | null = null;
  let termGrid: NudgeGrid | null = null;
  let intermediateSeen = false;
  /** A layout left the pty grid. Not cleared by ptySized — the follow-up pair may still be required. */
  let gridMoved = false;
  let settleTimer: unknown | null = null;
  let stepTimer: unknown | null = null;
  let disposed = false;

  const same = (a: NudgeGrid | null, b: NudgeGrid | null) =>
    !!a && !!b && a.cols === b.cols && a.rows === b.rows;

  const cancelSettle = () => {
    if (settleTimer != null) {
      clearT(settleTimer);
      settleTimer = null;
    }
  };

  const onSettle = () => {
    settleTimer = null;
    if (disposed || !ptyGrid || !same(termGrid, ptyGrid)) return;
    const force = gridMoved && !!opts?.needsFullRepaint?.();
    const should = intermediateSeen || force;
    intermediateSeen = false;
    gridMoved = false;
    if (!should) return;
    const { cols, rows } = ptyGrid;
    if (cols < 2) return;
    opts?.beforePair?.();
    if (disposed) return;
    sendResize(cols - 1, rows);
    stepTimer = setT(() => {
      stepTimer = null;
      if (disposed) return;
      sendResize(cols, rows);
    }, stepMs);
  };

  return {
    layoutPushed(term) {
      if (disposed) return;
      termGrid = term;
      if (!ptyGrid) return;
      if (!same(term, ptyGrid)) {
        intermediateSeen = true;
        gridMoved = true;
      }
      cancelSettle();
      settleTimer = setT(onSettle, settleMs);
    },
    ptySized(grid) {
      if (disposed) return;
      ptyGrid = grid;
      // The child was told this size. That is enough for a normal-buffer CLI.
      // gridMoved stays set so an alternate-buffer TUI still gets the pair.
      intermediateSeen = false;
    },
    dispose() {
      disposed = true;
      cancelSettle();
      if (stepTimer != null) {
        clearT(stepTimer);
        stepTimer = null;
      }
    },
  };
}
