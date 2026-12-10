import type { TransportEnvironment } from "./transport";

declare global {
  interface Window {
    /** Cockpit user-zoom factor (owned by main.tsx stepZoom). */
    __atlasZoom?: number;
  }
}

/** Window event name for zoom steps — single-sourced so a typo can't desync
 * the dispatcher (bootChrome) from the listeners. Moved here from Atlas's
 * mail/mailPanes during the Meridian extraction; the mail panes stayed behind. */
export const MERIDIAN_ZOOM_EVENT = "meridian:zoom";

export type CockpitZoomPolicy = {
  ownsKeyShortcuts: boolean;
  ownsCtrlWheel: boolean;
};

export type ZoomDirection = 1 | -1 | 0;

export type CockpitZoomHandlerOptions = {
  environment: TransportEnvironment;
  stepZoom: (direction: ZoomDirection) => void;
  addKeydownListener: (listener: (event: KeyboardEvent) => void) => void;
  installCtrlWheel: (listener: (event: WheelEvent) => void) => void;
};

export function cockpitZoomPolicy(environment: TransportEnvironment): CockpitZoomPolicy {
  const atlasOwnsZoom = environment === "tauri";
  return {
    ownsKeyShortcuts: atlasOwnsZoom,
    ownsCtrlWheel: atlasOwnsZoom,
  };
}

export function installCockpitZoomHandlers({
  environment,
  stepZoom,
  addKeydownListener,
  installCtrlWheel,
}: CockpitZoomHandlerOptions): void {
  const policy = cockpitZoomPolicy(environment);

  addKeydownListener((event) => {
    if (!policy.ownsKeyShortcuts) return;
    if (!event.ctrlKey) return;

    let direction: ZoomDirection;
    if (event.key === "+" || event.key === "=") direction = 1;
    else if (event.key === "-") direction = -1;
    else if (event.key === "0") direction = 0;
    else return;

    event.preventDefault();
    stepZoom(direction);
  });

  if (!policy.ownsCtrlWheel) return;
  installCtrlWheel((event) => {
    if (!event.ctrlKey || event.deltaY === 0) return;
    event.preventDefault();
    stepZoom(event.deltaY < 0 ? 1 : -1);
  });
}
