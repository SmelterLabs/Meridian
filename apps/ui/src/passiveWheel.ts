/**
 * Ctrl+wheel zoom needs preventDefault, which requires a non-passive wheel
 * listener. Registering non-passive on every wheel event forces the main
 * thread to handle compositor scrolling. Arm the non-passive listener only
 * while Control is held.
 */

export type PassiveWheelHost = {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
};

export type PassiveWheelHandlers = {
  onCtrlWheel: (e: WheelEvent) => void;
};

/**
 * Returns cleanup. Tracks Control keydown/keyup + blur; arms non-passive
 * wheel only while Control is held.
 */
export function installCtrlArmingWheel(
  host: PassiveWheelHost,
  handlers: PassiveWheelHandlers,
): () => void {
  let armed = false;

  const wheelListener = (e: Event) => {
    handlers.onCtrlWheel(e as WheelEvent);
  };

  const arm = () => {
    if (armed) return;
    host.addEventListener("wheel", wheelListener, { passive: false });
    armed = true;
  };

  const disarm = () => {
    if (!armed) return;
    host.removeEventListener("wheel", wheelListener);
    armed = false;
  };

  const onKeyDown = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.key === "Control" || ke.ctrlKey) arm();
  };

  const onKeyUp = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.key === "Control" || !ke.ctrlKey) disarm();
  };

  const onBlur = () => disarm();

  host.addEventListener("keydown", onKeyDown);
  host.addEventListener("keyup", onKeyUp);
  host.addEventListener("blur", onBlur);

  return () => {
    disarm();
    host.removeEventListener("keydown", onKeyDown);
    host.removeEventListener("keyup", onKeyUp);
    host.removeEventListener("blur", onBlur);
  };
}

/** True when the non-passive wheel listener should be registered (for tests). */
export function shouldArmNonPassiveWheel(ctrlHeld: boolean): boolean {
  return ctrlHeld;
}
