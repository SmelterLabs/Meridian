/** Opening things outside Meridian — the ONE seam for it.
 *
 * Meridian is browser-served, so external URLs open in a new tab and local
 * paths have no opener by design (a tab cannot reach the filesystem). The old
 * Tauri `@tauri-apps/plugin-opener` branches lived in Atlas and were deleted
 * in the extraction.
 *
 * Every caller outside `src/transport/` goes through this module (enforced by
 * the import guard in `parity.test.ts`).
 *
 * ⚠ POPUP BLOCKING: the browser branch must be reached SYNCHRONOUSLY from the
 * click handler — a single `await` first loses the user gesture and Chrome
 * silently blocks the window. `openExternalUrl` is deliberately not async.
 */

/** Thrown when the running environment has no way to honour the request, so a
 * caller can surface it instead of swallowing it. */
export class OpenUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenUnavailableError";
  }
}

/** Open a web URL outside Meridian in a new tab. Synchronous by design — see
 * the popup-blocking note above. */
export function openExternalUrl(url: string, win?: Window | null): void {
  if (!url) return;
  const targetWin = win ?? (typeof window !== "undefined" ? window : null);
  const opened = targetWin?.open(url, "_blank", "noopener");
  if (!opened) {
    console.error("link was blocked by the browser — allow pop-ups for Meridian", url);
  }
}

/** Open a local file/folder path in its OS handler. There is no browser
 * equivalent — a browser tab cannot reach the filesystem — so this REJECTS
 * rather than resolving quietly, and the caller must show the failure. */
export async function openLocalPath(_path: string): Promise<void> {
  throw new OpenUnavailableError(
    "opening local files needs the desktop app — the browser UI can't reach the filesystem",
  );
}
