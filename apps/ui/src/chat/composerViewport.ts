import { MERIDIAN_ZOOM_EVENT } from "../zoomPolicy";

/** Fixed elements use layout coordinates, but pinch zoom and the on-screen
 * keyboard can leave only part of that viewport visible. */
export function composerViewport() {
  const view = window.visualViewport;
  return {
    left: view?.offsetLeft ?? 0,
    top: view?.offsetTop ?? 0,
    width: view?.width ?? window.innerWidth,
    height: view?.height ?? window.innerHeight,
  };
}

export function watchComposerBounds(card: Element | null, place: () => void) {
  const viewport = window.visualViewport;
  const observer = card && typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
  if (card) observer?.observe(card);
  window.addEventListener("resize", place);
  window.addEventListener(MERIDIAN_ZOOM_EVENT, place);
  viewport?.addEventListener("resize", place);
  viewport?.addEventListener("scroll", place);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", place);
    window.removeEventListener(MERIDIAN_ZOOM_EVENT, place);
    viewport?.removeEventListener("resize", place);
    viewport?.removeEventListener("scroll", place);
  };
}
