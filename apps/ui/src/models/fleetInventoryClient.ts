import { getModelFleet, type ModelFleetOptions, type ModelFleetSnapshot } from "../transport/modelFleet";

/**
 * Live Fleet inventory for the model pickers. `primeFleetInventory` loads it
 * once at startup and never rejects: a failure leaves the previous snapshot,
 * and no snapshot means the static registry. The Fleet window pushes every
 * snapshot it accepts, so Refresh updates pickers without another page load.
 */

let cached: ModelFleetSnapshot | null = null;
let revision = 0;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** The last Fleet snapshot, or null before the first successful load. */
export function getLiveFleetInventory(): ModelFleetSnapshot | null {
  return cached;
}

/** Fires after a prime or a Fleet-window snapshot replaces the cache. */
export function subscribeFleetInventory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Store a snapshot the Fleet window already accepted. A later prime cannot overwrite it. */
export function publishFleetInventory(next: ModelFleetSnapshot): void {
  revision += 1;
  cached = next;
  emit();
}

/**
 * Load the inventory into the module cache. Never rejects. Concurrent callers
 * share one request. A snapshot published while this request is in flight wins.
 */
export function primeFleetInventory(options: ModelFleetOptions = {}): Promise<void> {
  if (inFlight) return inFlight;
  const seen = revision;
  const run = getModelFleet(options).then(
    (result) => {
      if (revision !== seen) return;
      cached = result;
      revision += 1;
      emit();
    },
    () => {
      // Fail open: pickers keep the static registry, or the last good snapshot.
    },
  );
  inFlight = run.finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Test hook: drop the cache, the in-flight prime and every subscriber. */
export function resetFleetInventoryForTesting(): void {
  cached = null;
  revision += 1;
  inFlight = null;
  listeners.clear();
}
