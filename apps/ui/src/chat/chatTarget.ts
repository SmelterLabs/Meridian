import type { ChatTarget } from "./phoneNextStep";

/** How long the place a button took the person to stays marked. The stylesheet's animation is as long. */
export const CHAT_TARGET_MARK_MS = 1800;

/** The mark the stylesheet draws: a ring that fades, or a still one where motion is reduced. */
export const CHAT_TARGET_MARK = "data-pointed-at";

const PLACES: Record<ChatTarget, string> = {
  composer: ".project-chat-shell .project-chat-composer-card",
  approval: ".project-chat-shell .project-chat-approval",
  plan: '.project-chat-shell [data-testid="plan-progress-track"]',
};

const marks = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function mark(place: HTMLElement): void {
  const before = marks.get(place);
  if (before !== undefined) clearTimeout(before);
  place.removeAttribute(CHAT_TARGET_MARK);
  // Reading a size makes the browser take the mark off now, so that pressing again plays it from the start.
  void place.offsetWidth;
  place.setAttribute(CHAT_TARGET_MARK, "true");
  marks.set(place, setTimeout(() => {
    marks.delete(place);
    place.removeAttribute(CHAT_TARGET_MARK);
  }, CHAT_TARGET_MARK_MS));
}

/**
 * Takes the person to where a step in the conversation is taken, so that it can be seen: the place is scrolled
 * into view, marked for a moment, and holds the focus. Focus alone was not enough: the message box draws no
 * ring of its own, so a press that only moved the cursor looked like a press that did nothing. An approval or
 * a plan that has gone in the meantime leaves the message box as the place. Returns whether there was one.
 */
export function showChatTarget(root: HTMLElement | null, target: ChatTarget, reducedMotion: boolean): boolean {
  if (!root) return false;
  const asked = root.querySelector<HTMLElement>(PLACES[target]);
  const place = asked ?? root.querySelector<HTMLElement>(PLACES.composer);
  if (!place) return false;
  place.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "nearest" });
  const control = asked && target !== "composer" ? "button:not([disabled])" : "textarea";
  place.querySelector<HTMLElement>(control)?.focus({ preventScroll: true });
  mark(place);
  return true;
}
