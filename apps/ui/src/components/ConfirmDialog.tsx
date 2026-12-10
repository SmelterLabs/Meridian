import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "./useModalFocus";
import "./ConfirmDialog.css";

export interface ConfirmOptions {
  title: string;
  /** Plain explanation under the title; line breaks are kept. */
  detail?: string;
  /** A folder, or a list of paths or commit subjects, shown in monospace. */
  path?: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "danger" | "default";
}

/**
 * The cockpit's yes/no question, in place of the browser's `window.confirm`.
 * Escape, Cancel and a click on the backdrop all answer no. A danger question
 * opens with Cancel focused, so Enter never destroys anything by accident.
 */
export function ConfirmDialog({
  open,
  title,
  detail,
  path,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "default",
  onConfirm,
  onCancel,
}: ConfirmOptions & { open: boolean; onConfirm: () => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLDivElement>({
    active: open,
    onClose: onCancel,
    initialFocus: tone === "danger" ? cancelRef : confirmRef,
  });
  const titleId = useId();
  const bodyId = useId();
  if (!open) return null;

  const hasBody = Boolean(detail || path);
  const dialog = (
    <div
      className="meridian-confirm-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className={`meridian-confirm-dialog${tone === "danger" ? " is-danger" : ""}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        {...(hasBody ? { "aria-describedby": bodyId } : {})}
      >
        <h2 id={titleId} className="meridian-confirm-title">{title}</h2>
        {hasBody ? (
          <div id={bodyId} className="meridian-confirm-body">
            {detail ? <p className="meridian-confirm-detail">{detail}</p> : null}
            {path ? <code className="meridian-confirm-path">{path}</code> : null}
          </div>
        ) : null}
        <div className="meridian-confirm-actions">
          <button ref={cancelRef} type="button" className="meridian-confirm-cancel" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button ref={confirmRef} type="button" className="meridian-confirm-ok" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

/**
 * One confirm per component: `await confirm({...})` resolves true or false,
 * and `dialog` is rendered once anywhere in the component's tree. Asking again
 * while a question is open answers the earlier one no.
 */
export function useConfirmDialog(): {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  dialog: ReactNode;
} {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const pending = useRef<((answer: boolean) => void) | null>(null);
  const confirm = useCallback((next: ConfirmOptions) => new Promise<boolean>((resolve) => {
    pending.current?.(false);
    pending.current = resolve;
    setOptions(next);
  }), []);
  const settle = (answer: boolean) => {
    const resolve = pending.current;
    pending.current = null;
    setOptions(null);
    resolve?.(answer);
  };
  const dialog = options ? (
    <ConfirmDialog {...options} open onConfirm={() => settle(true)} onCancel={() => settle(false)} />
  ) : null;
  return { confirm, dialog };
}
