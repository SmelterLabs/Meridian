/**
 * How long a read the page repeats on a timer may take before it is given up.
 *
 * A connection can stop carrying data without closing (a network change, a sleeping laptop, a proxy that
 * dropped its state). A request on it then never ends, and the browser keeps its connection: with six
 * connections per host on HTTP/1.x, a handful of polls stuck this way left every later request waiting.
 * Giving the read up closes that connection, and the next poll opens a good one. Only reads have a limit:
 * a request that changes something is never cut short by the page, because the page could not tell
 * whether the Bridge had acted on it.
 */
export const PERIODIC_READ_TIMEOUT_MS = 15_000;
/** The same for a task's status, which reads Git and may ask GitHub. */
export const STATUS_READ_TIMEOUT_MS = 30_000;

/** A signal that aborts after `ms`, or when `signal` does. Call `done` when the read has finished. */
export function readDeadline(ms: number, signal?: AbortSignal | null): { signal: AbortSignal; done(): void } {
  const controller = new AbortController();
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("The Bridge did not answer in time.", "TimeoutError")),
    ms,
  );
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    },
  };
}
