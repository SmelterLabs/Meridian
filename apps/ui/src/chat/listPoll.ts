import { createSequencedTick } from "../mc/visiblePoll";
import { isDocumentVisible, onPageResume } from "../visibility";
import { SESSION_POLL_MS } from "./chatShared";

/** A read that has not answered by now is given up, so the poll after it can start. */
export const LIST_POLL_TIMEOUT_MS = 60_000;

/**
 * The task list poll: `read` now, then every `pollMs`. Rules, each with its reason:
 *
 * - One read at a time. A tick that finds the last read still running is skipped: reads that overlap pile up on
 *   a slow link, and a round slower than the period would otherwise always be overtaken and never shown.
 * - A read that hangs is given up after `timeoutMs`, because nothing else would ever start the next one.
 * - A hidden page does not ask, unless `whileHidden` says something still listens there.
 * - Back on the page, the read in flight is given up (the connection may have died while the page was frozen)
 *   and a new one starts at once, not a poll later.
 *
 * `read` must settle when its signal aborts. Returns the stop function.
 */
export function startListPoll(opts: {
  read: (signal: AbortSignal) => Promise<unknown>;
  whileHidden?: () => boolean;
  pollMs?: number;
  timeoutMs?: number;
}): () => void {
  let round: AbortController | null = null;
  const tick = createSequencedTick(async () => {
    const mine = new AbortController();
    round = mine;
    const timeout = setTimeout(() => mine.abort(), opts.timeoutMs ?? LIST_POLL_TIMEOUT_MS);
    try {
      await opts.read(mine.signal);
    } finally {
      clearTimeout(timeout);
      if (round === mine) round = null;
    }
  });
  tick.run();
  const timer = setInterval(() => {
    if (isDocumentVisible() || opts.whileHidden?.()) tick.runUnlessInflight();
  }, opts.pollMs ?? SESSION_POLL_MS);
  const offResume = onPageResume(({ persisted, wasHidden }) => {
    if (persisted || wasHidden) {
      round?.abort();
      tick.run();
    } else {
      tick.runUnlessInflight();
    }
  });
  return () => {
    clearInterval(timer);
    offResume();
    tick.dispose();
    round?.abort();
  };
}
