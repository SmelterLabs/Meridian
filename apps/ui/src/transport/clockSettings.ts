import type { ClockSettings, ClockSettingsUpdate } from "../../../../shared/contracts/clock-settings";
import { browserEndpoints, requestBridge } from "./http";

export type { ClockSettings, ClockSettingsUpdate };

/** The Bridge refuses a longer list: more does not fit in the title bar. */
export const MAX_CLOCK_ZONES = 4;

function url(): string {
  return `${browserEndpoints().httpBase}/clock/settings`;
}

function parse(body: unknown): readonly string[] {
  const zones = (body as Partial<ClockSettings> | null)?.zones;
  if (!Array.isArray(zones)) throw new Error("The Bridge did not return the clock settings.");
  return zones.filter((zone): zone is string => typeof zone === "string" && zone.length > 0);
}

// ---------------------------------------------------------------------------
// The extra time zones, as one store for the title bar and Settings: read from the Bridge once, on
// the first subscribe, and replaced by the Bridge's answer after each save. Until the Bridge has
// answered, and when it cannot, there are none and the title bar shows local time only.
// ---------------------------------------------------------------------------
let zones: readonly string[] = [];
let requested = false;
const listeners = new Set<() => void>();

function publish(next: readonly string[]): void {
  zones = next;
  for (const listener of listeners) listener();
}

export function subscribeClockZones(listener: () => void): () => void {
  listeners.add(listener);
  if (!requested && typeof fetch === "function") {
    requested = true;
    requestBridge(url(), { method: "GET" })
      .then(async (res) => publish(parse(await res.json())))
      .catch(() => { /* No answer: local time only. */ });
  }
  return () => {
    listeners.delete(listener);
  };
}

export function getClockZones(): readonly string[] {
  return zones;
}

/** Save the whole list; the title bar follows the Bridge's answer. Rejects with the Bridge's own sentence. */
export async function saveClockZones(next: readonly string[]): Promise<readonly string[]> {
  const update: ClockSettingsUpdate = { zones: next };
  const res = await requestBridge(url(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  const saved = parse(await res.json());
  publish(saved);
  return saved;
}

/** Test seam: set the zones without a Bridge, and let the next subscribe ask again. */
export function resetClockZonesForTests(next: readonly string[] = []): void {
  zones = next;
  requested = false;
  listeners.clear();
}
