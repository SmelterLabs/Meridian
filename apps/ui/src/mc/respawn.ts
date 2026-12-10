

/** The exact escape sequence that terminals interpret as Alt+V (ESC + 'v').
 * Sent over pty_write so the receiving CLI (e.g. Claude Code) performs its native
 * image paste from the OS clipboard on Windows.
 */
export const ALT_V = "\x1bv";

/** Try the primary clipboard source; on throw or empty, use the fallback. */
export async function pickClipboardText(
  primary: () => Promise<string>,
  fallback: () => Promise<string>,
): Promise<string> {
  try {
    const t = await primary();
    if (t) return t;
  } catch {
    // fall through
  }
  return fallback();
}

/** Returns whether the clipboard holds an image (any image/* MIME type).
 * Primary and fallback are injected (like pickClipboardText) for testability.
 */
export async function pickClipboardHasImage(
  primary: () => Promise<boolean>,
  fallback: () => Promise<boolean>,
): Promise<boolean> {
  try {
    return await primary();
  } catch {
    // fall through to fallback
  }
  try {
    return await fallback();
  } catch {
    return false;
  }
}

/** Pure decision logic: text (non-empty) wins over image; image triggers Alt+V forward;
 * neither (or empty text + no image) does nothing.
 */
export function pickPasteAction({ text, hasImage }: { text: string; hasImage: boolean }): "paste-text" | "send-alt-v" | "none" {
  if (text) return "paste-text";
  if (hasImage) return "send-alt-v";
  return "none";
}

type CopyKeyEvent = {
  type: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
};

/** Copy only on a keydown copy chord with a live terminal selection. */
export function pickCopyKeyAction(
  e: CopyKeyEvent,
  hasSelection: boolean,
): "copy" | "pass" {
  if (
    e.type === "keydown" &&
    (e.ctrlKey || e.metaKey) &&
    !e.altKey &&
    e.key.toLowerCase() === "c" &&
    hasSelection
  ) {
    return "copy";
  }
  return "pass";
}

/** Right-click copies a selection; without one it retains the paste shortcut. */
export function pickContextMenuAction(hasSelection: boolean): "copy" | "paste" {
  return hasSelection ? "copy" : "paste";
}

/** Try the primary clipboard writer; if it fails, use the fallback writer. */
export async function writeClipboardText(
  text: string,
  primary: (text: string) => Promise<void>,
  fallback: (text: string) => Promise<void>,
): Promise<void> {
  try {
    await primary(text);
  } catch {
    await fallback(text);
  }
}
