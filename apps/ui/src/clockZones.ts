/** Time zone helpers shared by the title bar clock and its setting. */

const formats = new Map<string, Intl.DateTimeFormat | null>();

/** A 24-hour `HH:MM` formatter for a zone, or for the computer's own zone when none is given. Null: not a zone here. */
function clockFormat(zone: string | undefined): Intl.DateTimeFormat | null {
  const key = zone ?? "";
  if (!formats.has(key)) {
    let format: Intl.DateTimeFormat | null = null;
    try {
      format = new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(zone ? { timeZone: zone } : {}),
      });
    } catch {
      // A zone this browser does not know is not shown.
    }
    formats.set(key, format);
  }
  return formats.get(key) ?? null;
}

/** `HH:MM` in a zone, from the IANA database through Intl, so daylight saving turns itself. Null: not a zone here. */
export function clockTime(date: Date, zone?: string): string | null {
  return clockFormat(zone)?.format(date) ?? null;
}

/** The computer's own zone as the browser reports it, such as `Europe/Paris`. */
export function localTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The zone's proper name (`europe/paris` becomes `Europe/Paris`), or null when it is not one. */
export function canonicalTimeZone(value: string): string | null {
  if (!value.trim()) return null;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The short name shown beside a zone's time: its city, `New York` for `America/New_York`. */
export function zoneLabel(zone: string): string {
  return zone.slice(zone.lastIndexOf("/") + 1).replace(/_/g, " ");
}

/** Every zone name the browser knows, for the setting's suggestions. */
export function knownTimeZones(): string[] {
  const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  let names: string[] = [];
  try { names = supported ? supported("timeZone") : []; } catch { /* An older browser: no suggestions. */ }
  return names.includes("UTC") ? names : ["UTC", ...names];
}
