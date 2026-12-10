// Dockview's always-renderer (renderer: "always") keeps every tile's real DOM
// in an absolutely positioned `.dv-render-overlay` container and COPIES the
// geometry of an in-group placeholder (`.dv-content-container`) onto it via
// rAF-deferred, memo-guarded sync code. That copy is the only thing sizing a
// tile's content: xterm fits against it and the pty gets those cols. The copy
// can be left stale — dockview 7.0.2's group `setSize` re-applies an old
// `_pendingSize` on visibility flips, and the rAF sync drops writes during
// re-parent dances (tidy, redock) — leaving the tile frame wide while the
// content (and the pty) stay at a squeezed size, with no later event to heal
// it. This module is the reconciliation: at resize-settle we re-derive what
// the overlay SHOULD be from live placeholder geometry and re-assert it.

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Dockview can leave a floating group's inner placeholder at its 100px
 * pre-layout default even after the outer resize container has its final
 * width. Preserve the placeholder's content-area position and height, but use
 * the settled container's client width when it is measurable.
 */
export function referenceWithContainerWidth(
  reference: Box,
  containerWidth: number,
): Box {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return reference;
  if (reference.width === containerWidth) return reference;
  return { ...reference, width: containerWidth };
}

/**
 * Content-box size the stage should push into layoutTile after overlay
 * reconciliation. Returns null when the reference is unusable (hidden /
 * mid-mount) so callers never invent a grid from garbage.
 *
 * The geometry rebuild deleted the tile-side ResizeObserver that used to
 * re-fit after overlayRepair rewrote the frame; this pure helper is the
 * authority-side replacement — call layoutTile with the result once the
 * overlay (or its reference) has settled.
 */
export function layoutSizeFromReference(reference: Box): {
  width: number;
  height: number;
} | null {
  if (reference.width <= 0 || reference.height <= 0) return null;
  if (!Number.isFinite(reference.width) || !Number.isFinite(reference.height)) {
    return null;
  }
  return { width: reference.width, height: reference.height };
}

/**
 * Pure repair decision. Given live viewport boxes of the in-group placeholder
 * (the truth dockview's own sync copies from), the render-overlay container
 * (the copy), and the overlay's positioning root, return the root-relative px
 * geometry the overlay should have — or null when it is already faithful
 * within `tolerance` (or the reference is unusable: a 0-size placeholder is a
 * hidden / mid-mount surface, never a size to write).
 */
export function overlayRepair(
  reference: Box,
  overlay: Box,
  root: { left: number; top: number },
  tolerance = 2,
): Box | null {
  if (reference.width <= 0 || reference.height <= 0) return null;
  const target: Box = {
    left: reference.left - root.left,
    top: reference.top - root.top,
    width: reference.width,
    height: reference.height,
  };
  const current: Box = {
    left: overlay.left - root.left,
    top: overlay.top - root.top,
    width: overlay.width,
    height: overlay.height,
  };
  const faithful =
    Math.abs(target.left - current.left) <= tolerance &&
    Math.abs(target.top - current.top) <= tolerance &&
    Math.abs(target.width - current.width) <= tolerance &&
    Math.abs(target.height - current.height) <= tolerance;
  return faithful ? null : target;
}
