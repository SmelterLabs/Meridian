/** The daemon's native folder-picker response — a real path, or null on cancel. */
export type FolderPick = { folder: string | null };

/**
 * Browser-mode Browse: drive the daemon's native folder picker, then launch on
 * a real selection, stay a quiet no-op on cancel, and surface a message on any
 * transport/daemon failure. Extracted (and injected) so it is testable without a
 * DOM or a live picker.
 *
 * An optional `inFlight` ref makes it single-flight: while one pick is pending,
 * further calls return immediately so rapid duplicate Browse clicks can never
 * launch more than one native chooser.
 */
export async function runBrowserBrowse(opts: {
  pick: () => Promise<FolderPick>;
  onFolder: (folder: string) => void;
  onError: (message: string) => void;
  inFlight?: { current: boolean };
}): Promise<void> {
  if (opts.inFlight) {
    if (opts.inFlight.current) return; // a chooser is already open — ignore
    opts.inFlight.current = true;
  }
  try {
    const res = await opts.pick();
    const folder = res?.folder;
    if (typeof folder === "string" && folder) {
      opts.onFolder(folder);
    }
    // null / empty → user cancelled → quiet no-op (no launch, no error)
  } catch (err) {
    opts.onError(
      err instanceof Error && err.message
        ? err.message
        : "Could not open the folder picker.",
    );
  } finally {
    if (opts.inFlight) opts.inFlight.current = false;
  }
}
