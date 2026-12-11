/** Unsent message text, kept in `localStorage` so it outlives the page. */
export const DRAFTS_KEY = "meridian.chatDrafts";
/** The draft key of the New task composer, which belongs to no task yet. */
export const NEW_TASK_DRAFT_KEY = "\u0000new-task";
/** The project the New task composer was open on; absent when it was closed. */
export const NEW_TASK_PROJECT_KEY = "meridian.newTaskProject";

const MAX_DRAFTS = 40;
const SAVE_DELAY_MS = 300;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Unsent text per conversation, with the reading and writing of a `Map`.
 *
 * It is saved to `localStorage` because a phone or tablet may discard a backgrounded page outright: the app
 * then starts cold, and a half-written message held only in memory would be gone. Saves are batched a moment
 * after typing stops and forced when the page is hidden, which is the last moment a page is sure to run.
 * Only the newest `MAX_DRAFTS` drafts are kept. Attachments are not saved: a file cannot be put in storage.
 */
export class DraftStore {
  private map: Map<string, string> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listening = false;

  private entries(): Map<string, string> {
    if (this.map) return this.map;
    const map = new Map<string, string>();
    try {
      const parsed: unknown = JSON.parse(storage()?.getItem(DRAFTS_KEY) ?? "[]");
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "string" && row[1]) map.set(row[0], row[1]);
        }
      }
    } catch {
      // Corrupt or unreadable storage: start with no drafts.
    }
    return this.map = map;
  }

  get(key: string): string | undefined {
    return this.entries().get(key);
  }

  set(key: string, text: string): void {
    const map = this.entries();
    if (map.get(key) === text) return;
    // Re-inserting moves the draft to the end: the order is oldest first.
    map.delete(key);
    map.set(key, text);
    this.schedule();
  }

  delete(key: string): void {
    if (this.entries().delete(key)) this.schedule();
  }

  clear(): void {
    this.map = new Map();
    this.flush();
  }

  /** Forgets what is in memory, as a new page would: the next read comes from storage. */
  reload(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.map = null;
  }

  private schedule(): void {
    if (!this.listening && typeof window !== "undefined" && typeof document !== "undefined") {
      this.listening = true;
      window.addEventListener("pagehide", this.flush);
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") this.flush(); });
    }
    if (this.timer === undefined) this.timer = setTimeout(this.flush, SAVE_DELAY_MS);
  }

  /** Writes the drafts now. */
  flush = (): void => {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const store = storage();
    if (!store || !this.map) return;
    const rows = [...this.map].slice(-MAX_DRAFTS);
    // Storage that is full takes fewer drafts: the newest half, then none.
    for (let keep = rows.length; ; keep = Math.floor(keep / 2)) {
      try {
        if (keep === 0) store.removeItem(DRAFTS_KEY);
        else store.setItem(DRAFTS_KEY, JSON.stringify(rows.slice(-keep)));
        return;
      } catch {
        if (keep === 0) return;
      }
    }
  };
}

/** Where the New task composer was open when the page was last used, or null. */
export function readNewTaskProject(): string | null {
  try {
    return storage()?.getItem(NEW_TASK_PROJECT_KEY) || null;
  } catch {
    return null;
  }
}

export function writeNewTaskProject(projectKey: string | null): void {
  try {
    if (projectKey === null) storage()?.removeItem(NEW_TASK_PROJECT_KEY);
    else storage()?.setItem(NEW_TASK_PROJECT_KEY, projectKey);
  } catch {
    // Storage can be disabled.
  }
}
