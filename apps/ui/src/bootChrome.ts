import { getTransport } from "./transport";
import { MERIDIAN_ZOOM_EVENT } from "./zoomPolicy";
import { installCtrlArmingWheel } from "./passiveWheel";
import { installCockpitZoomHandlers } from "./zoomPolicy";
import { openExternalUrl } from "./transport/open";
import type { detectEnvironment } from "./transport";

/** External links open in the SYSTEM browser — the page must never navigate away
 *  (the external brief-link incident, 2026-06-11). Same-origin anchors stay in-app. */
export function installExternalLinkGuard(opts: {
  document: Document;
  origin: string;
  openUrl?: (url: string) => Promise<void> | void;
}): void {
  const openUrl = opts.openUrl ?? openExternalUrl;
  opts.document.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || !/^https?:/i.test(a.href)) return;
    if (new URL(a.href).origin === opts.origin) return;
    e.preventDefault();
    const result = openUrl(a.href) as { catch?: (error: unknown) => void } | void;
    if (result && result.catch) {
      result.catch(console.error);
    }
  });
}

const DEFAULT_ZOOM = 1.0;

/** Cockpit zoom = WebView2 RasterizationScale (compositor render density), set
 *  from Rust via the set_cockpit_zoom command — NOT CSS `zoom`, NOT ZoomFactor.
 *  Higher rasterization density = bigger AND sharper while CSS coordinate
 *  space stays normal, so Gridstack drag/resize work natively (CSS `zoom` broke
 *  them — the M2.9.1 regression). Spec:
 *  docs/superpowers/specs/2026-06-13-cockpit-com-rasterization-zoom-design.md.
 *  Boot scale is applied Rust-side at window build (minimizes unzoomed flash);
 *  DEFAULT_ZOOM here stays in sync for the mail-pane math + runtime steps.
 */
export function installZoomChrome(environment: ReturnType<typeof detectEnvironment>): void {
  if (window.__atlasZoom == null) {
    window.__atlasZoom = DEFAULT_ZOOM;
  }
  function stepZoom(dir: 1 | -1 | 0) {
    const current = (window.__atlasZoom as number) ?? DEFAULT_ZOOM;
    const next =
      dir === 0
        ? DEFAULT_ZOOM
        : Math.round(Math.min(2.6, Math.max(0.6, current + 0.2 * dir)) * 10) / 10;
    window.__atlasZoom = next;
    getTransport().call("set_cockpit_zoom", { zoom: next }).catch(console.error);
    window.dispatchEvent(new CustomEvent(MERIDIAN_ZOOM_EVENT, { detail: next }));
  }

  installCockpitZoomHandlers({
    environment,
    stepZoom,
    addKeydownListener: (listener) => window.addEventListener("keydown", listener),
    installCtrlWheel: (onCtrlWheel) => {
      installCtrlArmingWheel(window, { onCtrlWheel });
    },
  });
}
