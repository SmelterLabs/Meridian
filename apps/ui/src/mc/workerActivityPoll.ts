import { getWorkerActivitySnapshot, invalidateActivityFreshness, publishActivityFreshness, type WorkerActivityClientOptions } from "../transport/workerActivity";
import { applyBridgeActivitySnapshot, markWorkerActivityUnknown } from "./workerActivity";
import { applyObserved, parseObserved } from "./observedActivity";

/** One cockpit-wide poll. Tiles do not each poll. */
export const WORKER_ACTIVITY_POLL_MS = 1000;

type FetchSnapshot = () => Promise<Parameters<typeof applyBridgeActivitySnapshot>[0]>;

let subscribers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let generation = 0;
let inFlight: number | null = null;
let requestStartedAt = 0;
let fetchSnapshot: FetchSnapshot = () => getWorkerActivitySnapshot();
export interface ActivityVisibility {
  hidden(): boolean;
  subscribe(listener: () => void): () => void;
}
const documentVisibility: ActivityVisibility = {
  hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  subscribe: (listener) => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return () => {};
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};
let visibility = documentVisibility;
let stopVisibility: (() => void) | null = null;

async function tick(gen: number): Promise<void> {
  if (visibility.hidden()) return;
  if (inFlight === gen) {
    if (Date.now() - requestStartedAt >= 8000) { invalidateActivityFreshness(); markWorkerActivityUnknown("Status poll stale; activity unverified"); }
    return;
  }
  inFlight = gen;
  requestStartedAt = Date.now();
  try {
    const rows = await fetchSnapshot();
    if (gen !== generation || subscribers === 0 || visibility.hidden()) return;
    publishActivityFreshness(rows);
    applyBridgeActivitySnapshot(rows);
    applyObserved(parseObserved(rows));
  } catch {
    if (gen === generation && subscribers > 0) { invalidateActivityFreshness(); markWorkerActivityUnknown("Disconnected; activity unverified"); }
  } finally {
    if (inFlight === gen) inFlight = null;
  }
}

/**
 * Start the shared poll. The returned function is the only cleanup.
 * The last subscriber stops the timer. A response that lands after stop
 * is ignored.
 */
export function startWorkerActivityPoll(options?: {
  fetchSnapshot?: FetchSnapshot;
  intervalMs?: number;
  client?: WorkerActivityClientOptions;
  visibility?: ActivityVisibility;
}): () => void {
  if (options?.fetchSnapshot) fetchSnapshot = options.fetchSnapshot;
  else if (options?.client) {
    const client = options.client;
    fetchSnapshot = () => getWorkerActivitySnapshot(client);
  }
  subscribers += 1;
  if (subscribers === 1) {
    visibility = options?.visibility ?? documentVisibility;
    stopVisibility = visibility.subscribe(() => {
      generation += 1;
      invalidateActivityFreshness();
      markWorkerActivityUnknown("Visibility changed; activity unverified");
      if (!visibility.hidden()) void tick(generation);
    });
    const gen = generation;
    void tick(gen);
    const interval = options?.intervalMs ?? WORKER_ACTIVITY_POLL_MS;
    timer = setInterval(() => {
      void tick(generation);
    }, interval);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    subscribers = Math.max(0, subscribers - 1);
    if (subscribers === 0) {
      stopVisibility?.(); stopVisibility = null;
      generation += 1;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }
  };
}

/** Test-only. Drops the shared timer. */
export function _resetWorkerActivityPollForTests(): void {
  stopVisibility?.(); stopVisibility = null;
  visibility = documentVisibility;
  inFlight = null;
  generation += 1;
  subscribers = 0;
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  fetchSnapshot = () => getWorkerActivitySnapshot();
}
