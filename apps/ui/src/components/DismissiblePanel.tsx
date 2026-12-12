import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "./useModalFocus";
import "./dismissiblePanel.css";

export interface DismissiblePanelProps {
  readonly title: string;
  readonly onClose: () => void;
  /** Extra header controls (Refresh, …) placed before Close. */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

/**
 * Modal panel in a body portal. Focus moves to Close on open; Tab wraps
 * inside while open and the background is inert; Escape from any focused
 * control inside closes; on unmount focus returns to the element that was
 * focused when it opened. Behavior comes from the shared useModalFocus hook.
 */
export function DismissiblePanel({ title, onClose, actions, children }: DismissiblePanelProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus({ onClose, initialFocus: closeRef });
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="mc-insight-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="mc-insight-panel" role="dialog" aria-modal="true" aria-label={title}>
        <header className="mc-insight-panel-header">
          <h2 className="mc-insight-panel-title">{title}</h2>
          <div className="mc-insight-panel-actions">
            {actions}
            <button ref={closeRef} type="button" className="mc-insight-button" onClick={onClose}>
              Close
            </button>
          </div>
        </header>
        <div className="mc-insight-panel-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
