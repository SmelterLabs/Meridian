import type { CSSProperties } from "react";

// Permanently-mounted surfaces (Builder, Mail) must keep a full-size box when
// dormant: a display:none stage measures 0×0 and Dockview's resize watcher then
// clamps every floating tile to the top-left corner. visibility:hidden alone
// keeps geometry but still intersects the viewport for xterm's
// IntersectionObserver and CSS animations — so we ALSO translate far offscreen
// so hidden terminals pause rendering automatically. position:absolute + inset:0
// keeps the dormant surface out of the flex flow while another surface renders
// (.surface-container is position:relative).
const OFFSCREEN = "translateX(-200000px)";

export function builderWrapperStyle(active: boolean): CSSProperties {
  return {
    position: "absolute",
    inset: 0,
    visibility: active ? "visible" : "hidden",
    pointerEvents: active ? "auto" : "none",
    transform: active ? undefined : OFFSCREEN,
  };
}

/** Stamp data-stage-hidden="true" when dormant; omit the attr when active. */
export function stageHiddenAttr(active: boolean): "true" | undefined {
  return active ? undefined : "true";
}

/**
 * Per-workspace stage box inside Mission Control. Active stages inherit the
 * surface's visibility (never force "visible" — that defeats surface dormancy).
 * Inactive stages keep a full-size absolute box but move offscreen so
 * getBoundingClientRect-based work and xterm IO pause.
 */
export function workspaceStageStyle(active: boolean): CSSProperties {
  return {
    position: active ? "relative" : "absolute",
    inset: active ? undefined : 0,
    width: "100%",
    height: "100%",
    // NEVER explicit "visible"/"auto" on the active stage: an explicitly-visible
    // child DEFEATS the Builder surface's own visibility-hidden — tiles floated
    // over EVERY surface and swallowed clicks app-wide (2026-07-04 regression).
    // undefined = inherit the surface's visibility, which is the whole point.
    visibility: active ? undefined : "hidden",
    pointerEvents: active ? undefined : "none",
    transform: active ? undefined : OFFSCREEN,
    display: "flex",
    flexDirection: "column",
  };
}
