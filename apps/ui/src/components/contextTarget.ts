import {
  menuSections, shouldOpenThemedContextMenu,
  type ContextMenuController, type ContextMenuItem,
} from "./ContextMenu";

/**
 * What a right-click landed on, read once from the event's target, and the rules every surface shares:
 *
 * - A text field keeps the browser's own menu, so paste, spellcheck and undo keep working.
 * - Highlighted text and a link each get a copy item, wherever they are.
 * - A surface with nothing to offer suppresses the browser's menu instead of showing it.
 *
 * Shift+Right-click and a right-click inside a terminal are left alone by `shouldOpenThemedContextMenu`.
 */

/** As much of an element as the readers need; a real element and the test DOM's node both fit. */
export type ContextNode = {
  tagName?: string;
  parentNode?: unknown;
  childNodes?: ArrayLike<unknown>;
  getAttribute?: (name: string) => string | null;
  isContentEditable?: boolean;
  textContent?: string | null;
  href?: unknown;
  type?: unknown;
};

export type ContextTarget = {
  /** The target and its ancestors, innermost first. */
  path: readonly ContextNode[];
  /** Inside a text field: the browser's own menu answers. */
  editable: boolean;
  /** The highlighted text, exactly as highlighted; empty when nothing is. */
  selection: string;
  /** The address of the link the right-click landed on. */
  linkHref: string | null;
  /** Inside a modal dialog, where actions of the page underneath are out of reach. */
  inModal: boolean;
};

export function hasClass(node: ContextNode, name: string): boolean {
  const value = typeof node.getAttribute === "function" ? node.getAttribute("class") : null;
  return Boolean(value && value.split(/\s+/).includes(name));
}

function tagOf(node: ContextNode): string {
  return typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
}

/** Input types that hold no text: a native menu on them offers nothing. */
const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);

function isTextField(node: ContextNode): boolean {
  const tag = tagOf(node);
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = typeof node.type === "string" && node.type ? node.type : node.getAttribute?.("type") ?? "text";
    return !NON_TEXT_INPUTS.has(type.toLowerCase());
  }
  if (node.isContentEditable === true) return true;
  const editable = node.getAttribute?.("contenteditable");
  return editable != null && editable !== "false";
}

function pathOf(target: unknown): ContextNode[] {
  const path: ContextNode[] = [];
  let current = target as ContextNode | null | undefined;
  // The bound is a guard against a malformed tree, not a depth anyone reaches.
  for (let depth = 0; current && typeof current === "object" && depth < 512; depth++) {
    // A text node is not what was clicked; documents and windows have no tag.
    if (typeof current.tagName === "string") path.push(current);
    current = current.parentNode as ContextNode | null | undefined;
  }
  return path;
}

/** The first element under `node`, itself included, that `match` accepts. */
export function findWithin(node: ContextNode, match: (node: ContextNode) => boolean): ContextNode | null {
  if (match(node)) return node;
  const children = node.childNodes;
  if (!children) return null;
  for (let index = 0; index < children.length; index++) {
    const child = children[index] as ContextNode | null;
    if (!child || typeof child.tagName !== "string") continue;
    const found = findWithin(child, match);
    if (found) return found;
  }
  return null;
}

export function readContextTarget(target: unknown, selection = ""): ContextTarget {
  const path = pathOf(target);
  const link = path.find((node) => tagOf(node) === "A" && (node.getAttribute?.("href") ?? "") !== "");
  const linkHref = link
    ? (typeof link.href === "string" && link.href ? link.href : link.getAttribute?.("href") ?? null)
    : null;
  return {
    path,
    editable: path.some(isTextField),
    selection: selection.trim() ? selection : "",
    linkHref,
    inModal: path.some((node) => node.getAttribute?.("aria-modal") === "true"),
  };
}

/** The text highlighted on the page now. A selection inside a text field is not part of it. */
export function selectedText(): string {
  try {
    const view = typeof window === "undefined" ? null : (window as { getSelection?: () => { toString(): string } | null });
    return view?.getSelection?.()?.toString() ?? "";
  } catch {
    return "";
  }
}

/** Put text on the clipboard; a refusal (no permission, no focus) is not an error anyone can act on. */
export function copyText(text: string): void {
  try {
    void navigator.clipboard?.writeText(text).catch(() => {});
  } catch {
    /* No clipboard in this context. */
  }
}

/** The copy items every surface offers: the highlighted text, then the link under the pointer. */
export function copyMenuActions(target: ContextTarget, copy: (text: string) => void = copyText) {
  return [
    target.selection !== "" && {
      key: "copy-selection",
      label: "Copy selection",
      onSelect: () => copy(target.selection),
    },
    target.linkHref !== null && {
      key: "copy-link",
      label: "Copy link address",
      onSelect: () => copy(target.linkHref!),
    },
  ];
}

export function copyMenuItems(target: ContextTarget, copy?: (text: string) => void): ContextMenuItem[] {
  return menuSections(copyMenuActions(target, copy));
}

type AnswerEvent = Parameters<ContextMenuController["open"]>[0];

/**
 * Answer a right-click on a surface that is not a terminal: the themed menu when there are items, and no menu
 * at all when there are none. The event is left untouched, for the browser or an inner handler, when Shift is
 * held, when the target is in a terminal, when something already answered it, and in a text field.
 * Returns true when the themed menu opened.
 */
export function answerContextMenu(
  menu: Pick<ContextMenuController, "open">,
  event: AnswerEvent,
  target: ContextTarget,
  items: readonly ContextMenuItem[],
  ariaLabel?: string,
): boolean {
  if (!shouldOpenThemedContextMenu(event)) return false;
  if (target.editable) return false;
  if (menu.open(event, items, ariaLabel)) return true;
  // Nothing to offer here: no menu, rather than the browser's.
  event.preventDefault();
  return false;
}
