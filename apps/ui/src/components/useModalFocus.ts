import { useEffect, useRef, type RefObject } from "react";
import { dismissOverflowMenuWithin } from "../mc/overflowMenu";
import { closeContextMenu, isInsideContextMenu } from "./ContextMenu";

/**
 * Shared modal-focus helper for cockpit dialogs (slice I-MODAL).
 *
 * One hook call wires a dialog surface with:
 * - focus containment (Tab / Shift+Tab wrap inside the top dialog),
 * - background inertness (siblings up the ancestor chain get `inert` +
 *   `aria-hidden`, restored on close; preexisting values are preserved),
 * - Escape to close (via `onClose`, top dialog only),
 * - initial focus (explicit ref, else first focusable, else the dialog),
 * - focus restore to the still-connected opener on close.
 *
 * Nesting: a module-level stack tracks open dialogs; only the top entry
 * handles Tab/Escape and owns the inert application. Closing the top
 * re-applies the next dialog's inertness and returns focus into it.
 *
 * Usage for a new panel:
 * ```tsx
 * const closeRef = useRef<HTMLButtonElement>(null);
 * const dialogRef = useModalFocus({ onClose, initialFocus: closeRef });
 * // ...
 * <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Title">
 * ```
 * Panels gated by an `open` flag pass `active: open` and keep the hook call
 * above the early `return null`. Do not add a second Escape handler: the hook
 * owns Escape (exactly one `onClose` per press, deduplicated across the
 * dialog-level and document-level listeners).
 *
 * Focus discovery walks `childNodes` (no `querySelectorAll`) and reads
 * disabled/hidden/tabindex state at event time, so controls that enable,
 * disable, hide, or mount while the dialog is open are honored on the next
 * Tab without re-rendering the hook.
 */

export interface ModalFocusOptions {
  /** When false the dialog is inactive (gated panels pass `open`). Default true. */
  readonly active?: boolean;
  /** Called once per Escape press while this dialog is the top dialog. */
  readonly onClose?: () => void;
  /** Element to focus on open. Defaults to the first focusable child, else the dialog. */
  readonly initialFocus?: RefObject<HTMLElement | null> | null;
  /** Restore focus to the opener on close. Default true. */
  readonly restoreFocus?: boolean;
}

interface ModalEntry {
  readonly dialog: HTMLElement;
}

/** Open dialogs, innermost last. Only the top entry traps Tab/Escape. */
const modalStack: ModalEntry[] = [];

interface InertRecord {
  readonly el: Element;
  readonly hadInert: boolean;
  readonly hadAriaHidden: boolean;
}

/** Elements the current top dialog inerted; restored when it closes or yields. */
let appliedInert: InertRecord[] = [];

/** Events already handled by one of the two keydown listeners (dedup). */
const handledEvents = new WeakSet<object>();

/** Elements that never take focus; inerting them would only add noise. */
const NON_RENDERED_TAGS = new Set([
  "BASE",
  "HEAD",
  "LINK",
  "META",
  "NOSCRIPT",
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "TITLE",
]);

const FOCUSABLE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);

function getAttr(el: Element, name: string): string | null {
  if (typeof el.getAttribute !== "function") return null;
  try {
    const value = el.getAttribute(name);
    return value === null || value === undefined ? null : String(value);
  } catch {
    return null;
  }
}

function hasAttr(el: Element, name: string): boolean {
  if (typeof el.hasAttribute === "function") {
    try {
      return el.hasAttribute(name);
    } catch {
      /* fall through to getAttribute */
    }
  }
  return getAttr(el, name) !== null;
}

function isDisabled(el: Element): boolean {
  const matches = (el as Element & { matches?: unknown }).matches;
  if (typeof matches === "function") {
    try {
      // Native :disabled covers own disabledness plus inherited disabled
      // fieldset semantics, including the first-legend exception.
      if ((matches.call(el, ":disabled") as boolean) === true) return true;
    } catch {
      /* selector unsupported; fall through to the manual checks */
    }
  }
  const withDisabled = el as Element & { disabled?: unknown };
  if (withDisabled.disabled === true) return true;
  if (hasAttr(el, "disabled")) return true;
  return hasDisabledFieldsetAncestor(el);
}

/** Fallback for DOMs without :disabled matching: a control is effectively
 * disabled inside a disabled fieldset unless it sits in that fieldset's
 * first legend. Evaluated per ancestor level for nested fieldsets. */
function hasDisabledFieldsetAncestor(el: Element): boolean {
  let node: Node | null = el.parentNode;
  while (node && node.nodeType === 1) {
    const current = node as Element;
    if (typeof current.tagName === "string" && current.tagName.toUpperCase() === "FIELDSET") {
      const fieldsetDisabled =
        (current as Element & { disabled?: unknown }).disabled === true || hasAttr(current, "disabled");
      if (fieldsetDisabled && !isInFirstLegend(current, el)) return true;
    }
    node = current.parentNode;
  }
  return false;
}

function isInFirstLegend(fieldset: Element, el: Element): boolean {
  const children = fieldset.childNodes;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index] as Element;
    if (!child || (child as Node).nodeType !== 1) continue;
    if (typeof child.tagName === "string" && child.tagName.toUpperCase() === "LEGEND") {
      try {
        return child.contains(el);
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** Effective tabindex: explicit attribute first, then the IDL property. */
function tabIndexValue(el: Element): number | null {
  const attr = getAttr(el, "tabindex");
  if (attr !== null) {
    const parsed = Number.parseInt(attr, 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const withTabIndex = el as Element & { tabIndex?: unknown };
  if (typeof withTabIndex.tabIndex === "number") return withTabIndex.tabIndex;
  return null;
}

function isInert(el: Element): boolean {
  if (hasAttr(el, "inert")) return true;
  const withInert = el as Element & { inert?: unknown };
  return withInert.inert === true;
}

function isHidden(el: Element, tag: string): boolean {
  if (hasAttr(el, "hidden")) return true;
  if (tag === "INPUT") {
    const type = getAttr(el, "type");
    if (type !== null && type.toLowerCase() === "hidden") return true;
    const withType = el as Element & { type?: unknown };
    if (typeof withType.type === "string" && withType.type.toLowerCase() === "hidden") return true;
  }
  const style = (el as Element & { style?: { display?: unknown; visibility?: unknown } }).style;
  if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const computed = window.getComputedStyle(el);
      if (computed && (computed.display === "none" || computed.visibility === "hidden")) return true;
    } catch {
      /* fall through to rect check */
    }
  }
  const rects = (el as Element & { getClientRects?: unknown }).getClientRects;
  if (typeof rects === "function") {
    try {
      return (rects.call(el) as { length: number }).length === 0;
    } catch {
      return false;
    }
  }
  return false;
}

function isFocusableElement(el: Element): boolean {
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "" || NON_RENDERED_TAGS.has(tag)) return false;
  if (isDisabled(el)) return false;
  const tabIndex = tabIndexValue(el);
  if (tabIndex !== null && tabIndex < 0) return false;
  if (isHidden(el, tag)) return false;
  if (FOCUSABLE_TAGS.has(tag)) {
    if (tag === "A") {
      const href = getAttr(el, "href");
      return href !== null && href.length > 0;
    }
    return true;
  }
  // Generic elements need an explicit non-negative tabindex attribute.
  // (A bare IDL default cannot be distinguished from "unset" everywhere.)
  const attr = getAttr(el, "tabindex");
  if (attr !== null) {
    const parsed = Number.parseInt(attr, 10);
    if (!Number.isNaN(parsed) && parsed >= 0) return true;
  }
  if (hasAttr(el, "contenteditable")) {
    return getAttr(el, "contenteditable") !== "false";
  }
  return false;
}

/**
 * Focusable descendants of `root` in document order, computed live at call
 * time. Inert subtrees are skipped. Exported for panels/tests; the trap
 * itself calls it on every Tab press.
 */
export function getFocusableElements(root: Element | null | undefined): HTMLElement[] {
  const found: HTMLElement[] = [];
  if (!root || typeof root.childNodes === "undefined") return found;
  const visit = (node: Node): void => {
    const children = node.childNodes;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index] as Element;
      if (!child || (child as Node).nodeType !== 1) continue;
      if (isInert(child)) continue;
      if (isFocusableElement(child)) found.push(child as HTMLElement);
      visit(child as unknown as Node);
    }
  };
  visit(root as unknown as Node);
  return found;
}

function inertElement(el: Element): void {
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (NON_RENDERED_TAGS.has(tag)) return;
  if (typeof el.setAttribute !== "function") return;
  const hadInert = isInert(el);
  const hadAriaHidden = hasAttr(el, "aria-hidden");
  appliedInert.push({ el, hadInert, hadAriaHidden });
  try {
    if (!hadInert) el.setAttribute("inert", "");
    if (!hadAriaHidden) el.setAttribute("aria-hidden", "true");
  } catch {
    /* attribute write failed; record stays so restore is still attempted */
  }
}

function clearAppliedInert(): void {
  const records = appliedInert;
  appliedInert = [];
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    try {
      if (!record.hadInert && typeof record.el.removeAttribute === "function") {
        record.el.removeAttribute("inert");
      }
      if (!record.hadAriaHidden && typeof record.el.removeAttribute === "function") {
        record.el.removeAttribute("aria-hidden");
      }
    } catch {
      /* best effort; never break dialog teardown */
    }
  }
}

/**
 * Inert every sibling subtree from the dialog up to (not including) `<body>`.
 * Body itself is never inerted, so the dialog can never swallow itself.
 */
function applyBackgroundInert(dialog: HTMLElement): void {
  clearAppliedInert();
  const doc = dialog.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const body = doc?.body ?? null;
  if (!body || typeof body.contains !== "function") return;
  try {
    if (!body.contains(dialog)) return;
  } catch {
    return;
  }
  let child: Node | null = dialog;
  while (child && child !== body) {
    const parent: Node | null = child.parentNode;
    if (!parent) return;
    const siblings = parent.childNodes;
    for (let index = 0; index < siblings.length; index += 1) {
      const sibling = siblings[index] as Element;
      if (sibling === (child as unknown as Element)) continue;
      if (!sibling || (sibling as Node).nodeType !== 1) continue;
      inertElement(sibling);
    }
    child = parent;
  }
}

function isTopDialog(dialog: HTMLElement): boolean {
  return modalStack.length > 0 && modalStack[modalStack.length - 1]?.dialog === dialog;
}

function safePreventDefault(event: { preventDefault?: unknown }): void {
  if (typeof event.preventDefault === "function") {
    try {
      (event.preventDefault as () => void).call(event);
    } catch {
      /* test doubles may throw; the trap still applies */
    }
  }
}

function safeStopPropagation(event: { stopPropagation?: unknown }): void {
  if (typeof event.stopPropagation === "function") {
    try {
      (event.stopPropagation as () => void).call(event);
    } catch {
      /* ignore */
    }
  }
}

function safeFocus(el: { focus?: unknown } | null | undefined): void {
  if (el && typeof el.focus === "function") {
    try {
      (el.focus as () => void).call(el);
    } catch {
      /* opener removed mid-teardown or test double; ignore */
    }
  }
}

/** Test-only escape hatch: drop the stack and restore any inert we own. */
export function resetModalFocusState(): void {
  modalStack.length = 0;
  clearAppliedInert();
}

export function useModalFocus<T extends HTMLElement = HTMLDivElement>(
  options: ModalFocusOptions = {},
): RefObject<T | null> {
  const { active = true, onClose, initialFocus = null, restoreFocus = true } = options;
  const dialogRef = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFocusRef = useRef(initialFocus);
  initialFocusRef.current = initialFocus;
  const restoreRef = useRef(restoreFocus);
  restoreRef.current = restoreFocus;

  useEffect(() => {
    if (!active) return;
    if (typeof document === "undefined") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const doc = dialog.ownerDocument ?? document;

    const opener =
      doc.activeElement instanceof HTMLElement ? (doc.activeElement as HTMLElement) : null;

    // The dialog itself is the focus fallback (zero focusables, focus-in
    // redirect), so it must be programmatically focusable. Restored on close.
    let addedTabIndex = false;
    try {
      if (getAttr(dialog, "tabindex") === null && typeof dialog.setAttribute === "function") {
        dialog.setAttribute("tabindex", "-1");
        addedTabIndex = true;
      }
    } catch {
      addedTabIndex = false;
    }

    const entry: ModalEntry = { dialog };
    modalStack.push(entry);
    applyBackgroundInert(dialog);

    const initial = initialFocusRef.current?.current ?? null;
    if (initial && typeof dialog.contains === "function") {
      let inside = false;
      try {
        inside = dialog.contains(initial);
      } catch {
        inside = false;
      }
      if (inside) safeFocus(initial);
      else safeFocus(getFocusableElements(dialog)[0] ?? dialog);
    } else {
      safeFocus(getFocusableElements(dialog)[0] ?? dialog);
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTopDialog(dialog)) return;
      if (handledEvents.has(event)) return;
      if (event.key === "Escape") {
        handledEvents.add(event);
        safePreventDefault(event);
        safeStopPropagation(event);
        // Escape closes the innermost thing first: an open menu, then the dialog.
        if (!closeContextMenu() && !dismissOverflowMenuWithin(dialog)) onCloseRef.current?.();
        return;
      }
      if (event.key !== "Tab") return;
      handledEvents.add(event);
      const items = getFocusableElements(dialog);
      if (items.length === 0) {
        safePreventDefault(event);
        safeFocus(dialog);
        return;
      }
      const first = items[0] as HTMLElement;
      const last = items[items.length - 1] as HTMLElement;
      const activeEl = doc.activeElement;
      // Membership in the LIVE list, not mere containment: focus on the
      // dialog itself (zero eligible children, then children enabled), on a
      // control disabled after it was focused, or anywhere outside must all
      // wrap — dialog.contains(dialog) is true but must never let Tab reach
      // the background.
      const listed = activeEl !== null && items.indexOf(activeEl as HTMLElement) >= 0;
      if (event.shiftKey) {
        if (activeEl === (first as unknown as Element) || !listed) {
          safePreventDefault(event);
          safeFocus(last);
        }
      } else if (activeEl === (last as unknown as Element) || !listed) {
        safePreventDefault(event);
        safeFocus(first);
      }
    };

    const onFocusIn = (event: FocusEvent): void => {
      if (!isTopDialog(dialog)) return;
      const target = event.target as Node | null;
      if (!(target instanceof Node)) return;
      try {
        if (dialog.contains(target)) return;
      } catch {
        return;
      }
      // A right-click menu opened from this dialog is rendered outside its element; focus there has not escaped.
      if (isInsideContextMenu(target)) return;
      // Focus escaped the top dialog (programmatic move, removed control):
      // pull it back instead of letting Tab roam the inert background.
      safeFocus(getFocusableElements(dialog)[0] ?? dialog);
    };

    // Two listeners for one trap: the dialog-level bubble listener serves
    // dispatches that never reach `document` listeners, and the
    // document-level capture listener serves dispatches outside the dialog
    // subtree (plus real-browser Tab from a stray outside focus). The
    // handled-set keeps a single press to a single action.
    try {
      dialog.addEventListener("keydown", onKeyDown as EventListener);
    } catch {
      /* test double without addEventListener; document listener still guards */
    }
    try {
      doc.addEventListener("keydown", onKeyDown as EventListener, true);
    } catch {
      /* non-functional document stub; dialog listener still guards */
    }
    try {
      doc.addEventListener("focusin", onFocusIn as EventListener, true);
    } catch {
      /* optional guard; the trap works without it */
    }

    return () => {
      try {
        dialog.removeEventListener("keydown", onKeyDown as EventListener);
      } catch {
        /* ignore */
      }
      try {
        doc.removeEventListener("keydown", onKeyDown as EventListener, true);
      } catch {
        /* ignore */
      }
      try {
        doc.removeEventListener("focusin", onFocusIn as EventListener, true);
      } catch {
        /* ignore */
      }
      const index = modalStack.lastIndexOf(entry);
      if (index >= 0) modalStack.splice(index, 1);
      const next = modalStack[modalStack.length - 1];
      if (next) applyBackgroundInert(next.dialog);
      else clearAppliedInert();
      if (addedTabIndex) {
        try {
          dialog.removeAttribute("tabindex");
        } catch {
          /* ignore */
        }
      }
      if (restoreRef.current && opener && opener !== doc.body && opener.isConnected !== false) {
        safeFocus(opener);
      }
    };
  }, [active]);

  return dialogRef;
}
