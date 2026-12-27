import { yieldFallbackOnStall } from "../transport/liveStreamSocket";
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
 * - An out-of-band change hint (`subscribe`) reads at once when idle, or queues one follow-up read right after
 *   the read in flight finishes without aborting it.
 * - A read that hangs is given up after `timeoutMs`, because nothing else would ever start the next one.
 * - A hidden page does not ask, unless `whileHidden` says something still listens there.
 * - Back on the page or back online, the read in flight is given up (the connection may have died without an
 *   error) and a new one starts at once, not a poll or a timeout later; only the page's initial non-persisted
 *   `pageshow` leaves the opening read alone.
 *
 * `read` must settle when its signal aborts. Returns the stop function.
 */
export function startListPoll(opts: {
  read: (signal: AbortSignal) => Promise<unknown>;
  whileHidden?: () => boolean;
  subscribe?: (nudge: () => void) => () => void;
  pollMs?: number;
  timeoutMs?: number;
}): () => void {
  let round: AbortController | null = null;
  let opened = false;
  const tick = createSequencedTick(async () => {
    if (opened && !isDocumentVisible() && !opts.whileHidden?.()) return;
    opened = true;
    const mine = new AbortController();
    round = mine;
    const stopYield = yieldFallbackOnStall(opts.pollMs ?? SESSION_POLL_MS);
    const timeout = setTimeout(() => mine.abort(), opts.timeoutMs ?? LIST_POLL_TIMEOUT_MS);
    try {
      await opts.read(mine.signal);
    } finally {
      stopYield?.();
      clearTimeout(timeout);
      if (round === mine) round = null;
    }
  });
  const restart = () => {
    round?.abort();
    tick.run();
  };
  const nudge = () => {
    if (isDocumentVisible() || opts.whileHidden?.()) tick.run();
  };
  tick.run();
  const offSignal = opts.subscribe?.(nudge);
  const timer = setInterval(() => {
    if (isDocumentVisible() || opts.whileHidden?.()) tick.runUnlessInflight();
  }, opts.pollMs ?? SESSION_POLL_MS);
  const offResume = onPageResume(({ persisted, wasHidden, online }) => {
    if (persisted || wasHidden || online) restart();
    else tick.runUnlessInflight();
  });
  const onHiddenOnline = () => {
    if (!isDocumentVisible() && opts.whileHidden?.()) restart();
  };
  if (typeof window !== "undefined") window.addEventListener("online", onHiddenOnline);
  return () => {
    offSignal?.();
    clearInterval(timer);
    offResume();
    if (typeof window !== "undefined") window.removeEventListener("online", onHiddenOnline);
    tick.dispose();
    round?.abort();
  };
}
