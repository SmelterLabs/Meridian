/**
 * The extra time zones the title bar shows beside the computer's own time. They differ from one
 * person to the next, so they are a setting: saved in `clock-settings.json` in the Bridge's data
 * folder, and none until some are saved. The Bridge keeps them, not the browser, so every browser
 * that opens this install shows the same clocks.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClockSettings } from "../../../shared/contracts/clock-settings.js";
import { replaceFileAtomicSync } from "./atomic-file.js";

export type { ClockSettings };

/** The two zones every install showed before the clock became a setting. */
export const EARLIER_CLOCK_ZONES: readonly string[] = ["UTC", "America/Chicago"];

/** More than this does not fit in the title bar beside the buttons. */
export const MAX_CLOCK_ZONES = 4;

const FILE_NAME = "clock-settings.json";

export class ClockSettingsError extends Error {}

/** The zone's canonical IANA name (`america/chicago` becomes `America/Chicago`), or null when it is not one. */
export function canonicalTimeZone(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || value.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** A list a person sent, checked: real zones, each once. Throws `ClockSettingsError` with a sentence. */
export function checkClockZones(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ClockSettingsError("Send { zones } with a list of time zone names.");
  const zones: string[] = [];
  for (const entry of value) {
    const zone = canonicalTimeZone(entry);
    if (!zone) {
      const shown = typeof entry === "string" ? `"${entry.slice(0, 64)}"` : "That entry";
      throw new ClockSettingsError(`${shown} is not a time zone. Use a name such as UTC or Europe/Paris.`);
    }
    if (!zones.includes(zone)) zones.push(zone);
  }
  if (zones.length > MAX_CLOCK_ZONES) throw new ClockSettingsError(`The title bar has room for ${MAX_CLOCK_ZONES} extra time zones.`);
  return zones;
}

export class ClockSettingsStore {
  private readonly path: string;

  constructor(appDataDir: string) {
    this.path = join(appDataDir, FILE_NAME);
  }

  private exists(): boolean {
    try {
      readFileSync(this.path);
      return true;
    } catch {
      return false;
    }
  }

  /** The saved zones. A missing or unreadable file, and any entry that is not a zone, count as nothing saved. */
  get(): ClockSettings {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      const saved = (parsed as { zones?: unknown } | null)?.zones;
      if (!Array.isArray(saved)) return { zones: [] };
      const zones = saved.map(canonicalTimeZone).filter((zone): zone is string => zone !== null);
      return { zones: [...new Set(zones)].slice(0, MAX_CLOCK_ZONES) };
    } catch {
      return { zones: [] };
    }
  }

  set(body: unknown): ClockSettings {
    if (!body || typeof body !== "object" || Array.isArray(body) || !("zones" in body)) {
      throw new ClockSettingsError("Send { zones } with a list of time zone names.");
    }
    const zones = checkClockZones((body as { zones: unknown }).zones);
    replaceFileAtomicSync(this.path, JSON.stringify({ zones }, null, 2), { ensureDir: true });
    return this.get();
  }

  /**
   * Run once when the Bridge starts. An install that was already in use showed `EARLIER_CLOCK_ZONES`
   * in its title bar, so they are saved as its setting and its clocks do not change. A new install
   * and one that already has a settings file (even an empty list) are left alone. Returns true when
   * the earlier zones were saved.
   */
  keepEarlierZones(existingInstall: boolean): boolean {
    if (!existingInstall || this.exists()) return false;
    replaceFileAtomicSync(this.path, JSON.stringify({ zones: EARLIER_CLOCK_ZONES }, null, 2), { ensureDir: true });
    return true;
  }
}
