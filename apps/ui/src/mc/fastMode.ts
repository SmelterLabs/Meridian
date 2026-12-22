/**
 * CLIs whose offered models have a paid fast lane. Everything else is always off. Claude is absent: its fast
 * lane covers none of the models Meridian offers when switched on by a launch flag (Opus 5.6 has none on the
 * Anthropic API, and Fable 5.2 needs `/fast` typed in the session). The Runtime still knows the Claude flag.
 */
export const FAST_CAPABLE_HARNESSES = ["codex"] as const;
export type FastCapableHarness = (typeof FAST_CAPABLE_HARNESSES)[number];

/** The switch's name and what the lane costs against standard speed. */
export const FAST_LABELS: Record<FastCapableHarness, string> = {
  codex: "Codex Fast",
};
export const FAST_MULTIPLIERS: Record<FastCapableHarness, string> = {
  codex: "2.5×",
};

/** Legacy single-global key from the first Fast toggle (live <1h). Dropped, never migrated. */
export const FAST_MODE_LEGACY_KEY = "meridian.fastMode";

export function isFastCapableHarness(harness: string): harness is FastCapableHarness {
  return (FAST_CAPABLE_HARNESSES as readonly string[]).includes(harness);
}

export function fastModeStorageKey(harness: FastCapableHarness): string {
  return `meridian.fastMode.${harness}`;
}

/** Storage keys the rail listens for across windows. */
export const FAST_MODE_STORAGE_KEYS: readonly string[] = FAST_CAPABLE_HARNESSES.map(
  (h) => fastModeStorageKey(h),
);

function browserStorage(): Storage | undefined {
  return typeof globalThis.localStorage === "undefined"
    ? undefined
    : globalThis.localStorage;
}

/** Drop the short-lived global key so a stale true never arms two paid lanes. */
function scrubLegacyKey(storage: Storage | undefined): void {
  try {
    storage?.removeItem(FAST_MODE_LEGACY_KEY);
  } catch {
    // fail-closed: ignore
  }
}

/**
 * Read at launch/turn time so another cockpit window's toggle is honored.
 * Non-capable harnesses always return false without a storage read.
 */
export function readFastMode(
  harness: string,
  storage = browserStorage(),
): boolean {
  if (!isFastCapableHarness(harness)) return false;
  try {
    scrubLegacyKey(storage);
    return storage?.getItem(fastModeStorageKey(harness)) === "true";
  } catch {
    return false;
  }
}

const fastModeListeners = new Set<() => void>();
let fastModeStorageListenerInstalled = false;

function notifyFastModeListeners(): void {
  for (const listener of [...fastModeListeners]) listener();
}

function onFastModeStorage(event: Event): void {
  const key = (event as StorageEvent).key;
  if (key !== null && key !== undefined && !FAST_MODE_STORAGE_KEYS.includes(key)) return;
  notifyFastModeListeners();
}

/**
 * Subscribe to Fast changes: fired by `writeFastMode` in this window and by
 * the `storage` event from another window, so every surface reads the same
 * lane without polling storage.
 */
export function subscribeFastMode(listener: () => void): () => void {
  fastModeListeners.add(listener);
  if (!fastModeStorageListenerInstalled && typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("storage", onFastModeStorage);
    fastModeStorageListenerInstalled = true;
  }
  return () => {
    fastModeListeners.delete(listener);
  };
}

export function writeFastMode(
  harness: string,
  fast: boolean,
  storage = browserStorage(),
): void {
  if (!isFastCapableHarness(harness)) return;
  const key = fastModeStorageKey(harness);
  try {
    scrubLegacyKey(storage);
    storage?.setItem(key, String(fast));
  } catch {
    // Storage failures keep the premium lane fail-closed.
    return;
  }
  if (typeof globalThis.dispatchEvent !== "function") {
    notifyFastModeListeners();
    return;
  }
  // McRail and MissionControl also consume the keyed event in this window.
  const event = typeof StorageEvent === "function"
    ? new StorageEvent("storage", { key })
    : Object.assign(new Event("storage"), { key });
  globalThis.dispatchEvent(event);
  if (!fastModeStorageListenerInstalled) notifyFastModeListeners();
}
