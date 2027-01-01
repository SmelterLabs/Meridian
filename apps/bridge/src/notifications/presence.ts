/** A page on the screen says so every 15 seconds (`PRESENCE_BEAT_MS` in the page). Silence for longer than this
 *  is a page that is gone: a phone freezes one without a word. */
export const PRESENCE_TTL_MS = 40_000;

/**
 * Which devices have Meridian on the screen, so that they are not told what is in front of the person. Said by
 * the page, not worked out in the service worker: a browser may take the permission back from one that
 * receives a push and shows nothing, and an iPhone does.
 */
export class Presence {
  /** Per device, each page on the screen and when it last said so. */
  private readonly pages = new Map<string, Map<string, number>>();
  private readonly waiting = new Map<string, Set<(looking: boolean) => void>>();

  constructor(private readonly ttlMs = PRESENCE_TTL_MS, private readonly now: () => number = Date.now) {}

  says(device: string, page: string, visible: boolean): void {
    const pages = this.pages.get(device) ?? new Map<string, number>();
    // Every reload is a new page, and a closed one may never say goodbye.
    for (const [id, at] of pages) if (this.now() - at >= this.ttlMs) pages.delete(id);
    if (visible) pages.set(page, this.now());
    else pages.delete(page);
    if (pages.size) this.pages.set(device, pages);
    else this.pages.delete(device);
    if (visible) this.settle(device, true);
    else if (!pages.size) this.settle(device, false);
  }

  /**
   * Whether somebody has Meridian on the screen of this device. A page that said so a while ago may have gone
   * since, so its next word is waited for: a notification is held for some seconds and never lost to a page
   * that is no longer there.
   */
  stillLooking(device: string): Promise<boolean> {
    const last = Math.max(Number.NEGATIVE_INFINITY, ...(this.pages.get(device)?.values() ?? []));
    const left = last + this.ttlMs - this.now();
    if (!(left > 0)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiting = this.waiting.get(device) ?? new Set();
      this.waiting.set(device, waiting);
      const done = (looking: boolean) => { clearTimeout(timer); waiting.delete(done); resolve(looking); };
      const timer = setTimeout(() => done(false), left);
      timer.unref?.();
      waiting.add(done);
    });
  }

  private settle(device: string, looking: boolean): void {
    for (const done of [...this.waiting.get(device) ?? []]) done(looking);
    this.waiting.delete(device);
  }
}
