import type { Terminal } from "@xterm/xterm";
import { getCellMetrics } from "../cellMetrics";
import { computeGrid, lastKnownGrid, type Grid } from "../gridGeometry";
import { createHostChromeCache } from "../hostChromeCache";
import { clearAlternateFrame, createRepaintNudge, evaluateTileLayout, type LayoutSize } from "../reflowGuard";
import { createResizeDebouncer } from "../resizeDebouncer";
import { createTermResizeCoalescer } from "../termResizeCoalescer";
import { transport } from "./terminalConnection";

export function createTerminalLayout({
  id, host, term, attach, seed, browserViewer, clearSeedParam,
  demoteOnConflict, isReadOnly, isDisposed, hasStartLatchFired, fireStartLatch,
}: {
  id: string;
  host: HTMLDivElement;
  term: Terminal;
  attach: boolean;
  seed?: string | Uint8Array;
  browserViewer: boolean;
  clearSeedParam: () => void;
  demoteOnConflict: (error: unknown) => boolean;
  isReadOnly: () => boolean;
  isDisposed: () => boolean;
  hasStartLatchFired: () => boolean;
  fireStartLatch: (grid?: Grid | null) => void;
}) {
  // A layout that passes THROUGH an intermediate grid but ends where the
  // runtime already is sends no pty_resize, so the TUI never repaints the
  // strip xterm drew meanwhile. A resize that lands on a NEW size does send
  // one pty_resize; Muse (alternate screen, absolute cursor) redraws only
  // the dirty region and leaves the reflowed cells. Once the pushes settle,
  // cols-1 then cols forces a full repaint — sent straight to the runtime,
  // not through the cols debouncer, or the pair would collapse into the
  // size the child already has. The alternate frame is cleared first.
  // Fed only after the pty grid is known, so the spawn path is never nudged.
  const repaintNudge = createRepaintNudge((cols, rows) => {
    if (isDisposed() || isReadOnly()) return;
    transport().call("pty_resize", { id, rows, cols }).catch((e) => {
      demoteOnConflict(e);
    });
  }, {
    needsFullRepaint: () => term.buffer?.active?.type === "alternate",
    beforePair: () => {
      if (!isDisposed()) clearAlternateFrame(term);
    },
  });

  // Adopt the pty grid before replay or any live byte reaches xterm.
  // Browser viewers must adopt the pty's REAL grid BEFORE painting the
  // replay: writing 57-col content into the default 80x24 grid wraps and
  // tears every line, and the later resize reflows the damage into
  // permanent scrollback scars (the all-day "artifacted tiles"). This is
  // the desktop stage's size-before-paint rule, applied to the browser.
  const initialPaintReady = (async () => {
    if (browserViewer && (attach || seed)) {
      try {
        const actual = await transport().call("pty_size", { id });
        if (!isDisposed() && Array.isArray(actual)) {
          const [cols, rows] = actual as [number, number];
          if (Number.isFinite(cols) && cols > 0 && Number.isFinite(rows) && rows > 0) {
            repaintNudge.ptySized({ cols, rows });
            if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
          }
        }
      } catch {
        // transient size failure: paint at the current grid
      }
    }
    if (!isDisposed() && seed && seed.length > 0) {
      term.write(seed);
      clearSeedParam();
    }
  })();

  let debouncer: ReturnType<typeof createResizeDebouncer>;
  debouncer = createResizeDebouncer(
    (cols, rows) => {
      // Read-only tiles never push a size (see applyLayout); this is the
      // second lock on the same door for anything queued before the demotion.
      if (isReadOnly()) return;
      // Stage-authority layout pushes (post-dock overlay settle) must reach
      // the daemon from every surface that runs Mission Control — including
      // the browser SPA. Suppressing browser pty_resize left a workspace's
      // docked router stuck at the dockview 100px-placeholder spawn grid
      // (~12×78) whenever desktop was closed. Attach still adopts pty_size
      // for the initial buffer paint (see reconcilePtySize below).
      repaintNudge.ptySized({ cols, rows });
      transport().call("pty_resize", { id, rows, cols }).catch((e) => {
        // A lost race demotes instead of retrying: another tab owns the terminal.
        if (demoteOnConflict(e)) return;
        // Resize can fail transiently during boot / reattach warmup (pty not
        // fully started yet) — it is NOT a reliable backend-death signal.
        // Real death still surfaces via pty_write (can't-type) and the pty
        // exit event, so do NOT latch the tile dead here.
        debouncer.invalidate();
        console.warn("pty_resize failed (transient, not latching dead)", e);
      });
    },
    { colsDelayMs: 100 }
  );


  const termResize = createTermResizeCoalescer((cols, rows) => {
    term.resize(cols, rows);
  });

  const hostChrome = createHostChromeCache();

  let lastPushedWidth: number | null = null;
  let lastPushedHeight: number | null = null;
  /** Last content size actually laid out (reflow guard state; null = armed). */
  let lastLaidOut: LayoutSize | null = null;
  /** The grid that layout derived; a term grid that differs (daemon adopt) must re-lay out. */
  let lastLaidOutGrid: Grid | null = null;

  const reconcilePtySize = () => {
    if (isDisposed()) return;
    transport().call("pty_size", { id })
      .then((actual) => {
        if (isDisposed()) return;
        if (!Array.isArray(actual)) return;
        const [cols, rows] = actual as [number, number];
        if (Number.isFinite(cols) && Number.isFinite(rows) && cols > 0 && rows > 0) {
          repaintNudge.ptySized({ cols, rows });
        }
        // Read-only tiles adopt the owner grid locally and never push back.
        if (isReadOnly()) {
          if (
            Number.isFinite(cols) &&
            Number.isFinite(rows) &&
            cols > 0 &&
            rows > 0 &&
            (cols !== term.cols || rows !== term.rows)
          ) {
            term.resize(cols, rows);
          }
          return;
        }
        if (browserViewer) {
          if (
            Number.isFinite(cols) &&
            Number.isFinite(rows) &&
            cols > 0 &&
            rows > 0 &&
            (cols !== term.cols || rows !== term.rows)
          ) {
            // Direct resize for daemon-adopt path (not layout thrash).
            term.resize(cols, rows);
          }
          return;
        }
        if (cols !== term.cols || rows !== term.rows) {
          debouncer.forceApply(term.cols, term.rows);
        }
      })
      .catch(() => {
        // pty_size can fail transiently during attach/layout. Keep the
        // current terminal grid; the next attach/layout reconciliation retries.
      });
  };

  const getElementStyle = (el: HTMLElement) => {
    try {
      if (
        typeof window !== "undefined" &&
        typeof window.getComputedStyle === "function" &&
        el &&
        (typeof el === "object" && ("nodeType" in el || "tagName" in el || (typeof Element !== "undefined" && (el as any) instanceof Element)))
      ) {
        return window.getComputedStyle(el);
      }
    } catch {
      // ignore
    }
    return null;
  };

  const applyLayout = (widthPx: number, heightPx: number) => {
    if (isDisposed()) return;
    lastPushedWidth = widthPx;
    lastPushedHeight = heightPx;
    // Read-only tiles never lay out: the local grid stays on the adopted
    // owner size, so a portrait phone cannot drag a desktop-owned PTY
    // with it — and an unconfirmed tile never pushes a size it was not
    // granted.
    if (isReadOnly()) return;

    let innerWidth = widthPx;
    let innerHeight = heightPx;
    let usingMeasured = false;

    const rect = (typeof window !== "undefined" && host && typeof host.getBoundingClientRect === "function")
      ? host.getBoundingClientRect()
      : null;

    if (rect && rect.width > 20 && rect.height > 20) {
      innerWidth = rect.width;
      innerHeight = rect.height;
      usingMeasured = true;
    }

    const { fontFamily, fontSize: fontSizePx } = term.options;
    if (!fontFamily || !fontSizePx) return;

    // One getComputedStyle(host) via the chrome cache (invalidates on font-size change).
    const hostInsets = hostChrome.get(host, fontSizePx);
    innerWidth -= hostInsets.insetX;
    innerHeight -= hostInsets.insetY;

    if (!usingMeasured && host.parentElement) {
      const parentStyle = getElementStyle(host.parentElement);
      if (parentStyle) {
        const paddingLeft = parseFloat(parentStyle.paddingLeft) || 0;
        const paddingRight = parseFloat(parentStyle.paddingRight) || 0;
        const paddingTop = parseFloat(parentStyle.paddingTop) || 0;
        const paddingBottom = parseFloat(parentStyle.paddingBottom) || 0;
        const borderLeft = parseFloat(parentStyle.borderLeftWidth) || 0;
        const borderRight = parseFloat(parentStyle.borderRightWidth) || 0;
        const borderTop = parseFloat(parentStyle.borderTopWidth) || 0;
        const borderBottom = parseFloat(parentStyle.borderBottomWidth) || 0;

        innerWidth -= paddingLeft + paddingRight + borderLeft + borderRight;
        innerHeight -= paddingTop + paddingBottom + borderTop + borderBottom;
      }
    }

    // Reflow guard: Dockview's ~100px re-parent placeholder is not a layout
    // (it would reflow the buffer into a strip and push a tiny pty size),
    // and sub-cell jitter never re-derives the grid. A skipped tiny width
    // arms the guard so the restore — even to the exact previous size —
    // lays out again.
    // Jitter is only skippable while xterm still holds the grid this
    // layout last derived: the attach path adopts the daemon's grid into
    // xterm directly, and the settle re-apply at the same pixel size is
    // what brings the tile back to its frame.
    const decision = evaluateTileLayout(innerWidth, innerHeight, lastLaidOut);
    const gridDrifted =
      lastLaidOutGrid !== null && (term.cols !== lastLaidOutGrid.cols || term.rows !== lastLaidOutGrid.rows);
    lastLaidOut = decision.next;
    if (!decision.shouldLayout && !(decision.next && gridDrifted)) return;

    const cell = getCellMetrics(term, host, fontFamily, fontSizePx);
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
    const grid = cell ? computeGrid(innerWidth, innerHeight, cell, dpr) : null;


    const isSpawnPath = !attach && !hasStartLatchFired();
    if (isSpawnPath) {
      fireStartLatch(grid);
    }

    const target = grid ?? (isSpawnPath ? lastKnownGrid.get() : null);
    if (!target) return;
    lastLaidOutGrid = target;

    // Coalesce term.resize behind rAF; skip unchanged geometry.
    if (target.cols !== term.cols || target.rows !== term.rows) {
      termResize.request(target.cols, target.rows);
      lastKnownGrid.set(target);
      repaintNudge.layoutPushed(target);
    }

    // Prefer checkVisibility (covers CSS visibility); only fall back to a style
    // read when the API is missing — avoids a second getComputedStyle every layout.
    const visible = (() => {
      if (!host) return false;
      if (typeof host.checkVisibility === "function") {
        return host.checkVisibility({ visibilityProperty: true });
      }
      const style = getElementStyle(host);
      return !style || style.visibility !== "hidden";
    })();

    debouncer.request(target.cols, target.rows, visible);
    // Do NOT re-adopt daemon size here on browser: a stage layoutTile push
    // after dock/overlay repair is the authority. Re-adopting immediately
    // would snap back to a stale pre-dock grid (the router ~12×78 bug).
  };

  /**
   * The grid this tile's frame holds right now, read without laying anything
   * out or sending a size. Null when the frame or the cell cannot be measured
   * yet, or the frame is Dockview's narrow placeholder. A tile that is about
   * to start its program uses it: a read-only tile is never laid out, so
   * without it the first terminal of a page started at 80x24 and was resized
   * after its program had drawn.
   */
  const measureGrid = (): Grid | null => {
    if (isDisposed() || typeof host.getBoundingClientRect !== "function") return null;
    const rect = host.getBoundingClientRect();
    if (!rect || !(rect.width > 20) || !(rect.height > 20)) return null;
    const { fontFamily, fontSize: fontSizePx } = term.options;
    if (!fontFamily || !fontSizePx) return null;
    const insets = hostChrome.get(host, fontSizePx);
    const width = rect.width - insets.insetX;
    const height = rect.height - insets.insetY;
    if (!evaluateTileLayout(width, height, null).shouldLayout) return null;
    const cell = getCellMetrics(term, host, fontFamily, fontSizePx);
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
    return cell ? computeGrid(width, height, cell, dpr) : null;
  };

  const reapplyLayout = () => {
    if (lastPushedWidth !== null && lastPushedHeight !== null) {
      applyLayout(lastPushedWidth, lastPushedHeight);
    }
  };

  const refitFont = () => {
    // The frame hasn't moved, but a different number of cells may now fit.
    lastLaidOut = null;
    hostChrome.invalidate();
    reapplyLayout();
  };

  const flushLayout = () => {
    reapplyLayout();
    termResize.flush();
    debouncer.flush();
    reconcilePtySize();
  };

  return { repaintNudge, initialPaintReady, debouncer, termResize, reconcilePtySize, applyLayout, flushLayout, refitFont, measureGrid };
}
