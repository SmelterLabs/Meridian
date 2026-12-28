import { isWaiting } from "../../../shared/test-capacity.mjs";

/** Charge only working time. Sample during the operation, not just at expiry: the
 *  queue may have cleared by then. Stopping returns the credit for a shared budget. */
export function taskTimeout(folder: string, ms: number, expire: () => void): () => number {
  let last = performance.now();
  let paused = 0;
  const deadline = last + ms;
  const check = () => {
    const now = performance.now();
    let waiting = false;
    try { waiting = isWaiting(folder); } catch { /* An unavailable ledger cannot extend a deadline. */ }
    if (waiting) paused += now - last;
    last = now;
    const left = deadline + paused - now;
    if (left <= 0) expire();
    else timer = setTimeout(check, waiting ? 1000 : Math.min(1000, Math.ceil(left))).unref();
  };
  let timer = setTimeout(check, Math.min(1000, ms)).unref();
  return () => {
    clearTimeout(timer);
    return paused;
  };
}
