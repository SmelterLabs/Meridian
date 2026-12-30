import { useEffect, useState, useSyncExternalStore } from "react";
import { PHONE_QUERY, isPhoneScreen } from "../smallScreen";
import { IconNext } from "./chatShared";
import type { PhoneNextStep } from "./phoneNextStep";

function subscribePhone(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  try {
    const query = window.matchMedia(PHONE_QUERY);
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  } catch {
    return () => {};
  }
}

/** True while the window is phone-width, and again false when it is widened past it. */
export function usePhoneScreen(): boolean {
  return useSyncExternalStore(subscribePhone, isPhoneScreen, () => false);
}

/** How much shorter than the page the visible part must be before a keyboard is taken to be up. */
const KEYBOARD_MIN_PX = 150;

/**
 * True while an on-screen keyboard covers part of the page. A keyboard shrinks the visible viewport and not
 * the page, so the two heights are compared; where the page shrinks with it, the tallest height seen at this
 * width stands in for the page.
 */
export function useKeyboardOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setOpen(false);
      return;
    }
    const view = window.visualViewport;
    let tallest = 0;
    let width = window.innerWidth;
    const read = () => {
      if (window.innerWidth !== width) {
        width = window.innerWidth;
        tallest = 0;
      }
      const visible = view?.height ?? window.innerHeight;
      tallest = Math.max(tallest, window.innerHeight, visible);
      setOpen(tallest - visible > KEYBOARD_MIN_PX);
    };
    read();
    view?.addEventListener?.("resize", read);
    window.addEventListener("resize", read);
    return () => {
      view?.removeEventListener?.("resize", read);
      window.removeEventListener("resize", read);
    };
  }, [enabled]);
  return open;
}

/**
 * The bar above the message box on a phone: the open task's state in a few words and one button with the
 * recommended action. It is given the step and draws it; what the step is, and what the button does, belong
 * to Details. The stylesheet shows it at phone width only.
 */
export function PhoneNextStepBar({ step, compact = false, onAct, onDetails }: {
  step: PhoneNextStep | null;
  /** The keyboard is up: one line. */
  compact?: boolean;
  /** The main button. */
  onAct: () => void;
  /** The Details control beside it. */
  onDetails: () => void;
}) {
  if (!step) return null;
  const disabled = step.kind === "action" && step.disabled;
  const reason = step.kind === "action" && step.disabled ? step.reason : undefined;
  // Where the main button already opens Details, a second Details control would do the same thing.
  const showDetails = step.kind === "action" || step.kind === "chat";
  return (
    <section
      className="phone-next-step"
      aria-label="Next step"
      data-testid="phone-next-step"
      data-kind={step.kind}
      data-tone={step.tone}
      data-compact={compact ? "true" : undefined}
    >
      {/* The words are the live region, so a change of state is read out once and the buttons are not. */}
      <p className="phone-next-step-words" role="status" aria-live="polite" data-testid="phone-next-step-words">
        {/* The spinner is for something that is running here. A task that only waits (for its pull request's
            checks) keeps the dot in its own colour, so it does not look as if the agent is working. Meridian's
            own next step has the row's two arrows, which stand still. */}
        {step.kind === "quiet" && step.meridian
          ? <span className="phone-next-step-mark" aria-hidden="true"><IconNext /></span>
          : step.kind === "quiet" && step.tone === "active"
          ? <span className="project-chat-task-spinner phone-next-step-mark" aria-hidden="true" />
          : <span className="phone-next-step-dot phone-next-step-mark" aria-hidden="true" />}
        <span className="phone-next-step-text">
          <span className="phone-next-step-state">{step.words}</span>
          {step.detail && <span className="phone-next-step-detail">{step.detail}</span>}
          {reason && <span className="phone-next-step-detail" data-testid="phone-next-step-reason">{reason}</span>}
        </span>
      </p>
      {step.kind !== "quiet" && (
        <div className="phone-next-step-buttons">
          <button
            type="button"
            className="phone-next-step-action"
            data-testid="phone-next-step-action"
            disabled={disabled}
            onClick={onAct}
          >
            {step.label}
          </button>
          {showDetails && (
            <button
              type="button"
              className="phone-next-step-details"
              data-testid="phone-next-step-details"
              aria-label="Open Details: findings, reviewer and more"
              onClick={onDetails}
            >
              Details
            </button>
          )}
        </div>
      )}
    </section>
  );
}
