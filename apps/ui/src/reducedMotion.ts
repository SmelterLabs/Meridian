/** Whether the person asked their system for less motion, for effects a script starts. A stylesheet asks the same itself. */
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const motionPreference = () => typeof window === "undefined" ? undefined : window.matchMedia?.(REDUCED_MOTION);
export const prefersReducedMotion = () => motionPreference()?.matches ?? false;

export function subscribeReducedMotion(listener: () => void) {
  const preference = motionPreference();
  preference?.addEventListener?.("change", listener);
  return () => preference?.removeEventListener?.("change", listener);
}
