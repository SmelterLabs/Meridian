import { normPath } from "./projectModel";

/**
 * Where a terminal was opened when its folder is not a project's own folder:
 * a task's copy of a project. The Runtime records only the folder, so the
 * project the tile belongs to and the task's title are remembered here, per
 * browser, keyed by the folder. Two readers: a page reload puts the tile back
 * on its project's screen (not on Home Base, where a folder no project owns
 * would otherwise go), and the tile title says the task's title instead of
 * the copy's folder name.
 */
export type TerminalPlace = {
  /** The project whose screen the tile lives on. */
  projectFolder: string;
  /** What the tile title says in place of the folder name. */
  label: string;
};

export const TERMINAL_PLACES_KEY = "meridian.terminalPlaces.v1";
/** Oldest entries are dropped past this; a closed task's entry is harmless until then. */
const MAX_PLACES = 200;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function storageOrNull(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Tile titles read this on every render, so the stored text is parsed once per change. */
let parsedCache: { raw: string; places: Record<string, TerminalPlace> } | null = null;

function readPlaces(storage?: StorageLike): Record<string, TerminalPlace> {
  try {
    const raw = storageOrNull(storage)?.getItem(TERMINAL_PLACES_KEY);
    if (!raw) return {};
    if (parsedCache?.raw === raw) return parsedCache.places;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const places: Record<string, TerminalPlace> = {};
    for (const [folder, value] of Object.entries(parsed as Record<string, unknown>)) {
      const place = value as Partial<TerminalPlace> | null;
      if (place && typeof place.projectFolder === "string" && typeof place.label === "string") {
        places[folder] = { projectFolder: place.projectFolder, label: place.label };
      }
    }
    parsedCache = { raw, places };
    return places;
  } catch {
    return {};
  }
}

export function rememberTerminalPlace(folder: string, place: TerminalPlace, storage?: StorageLike): void {
  const key = normPath(folder);
  if (!key || !place.projectFolder.trim() || !place.label.trim()) return;
  try {
    const places = { ...readPlaces(storage) };
    // Re-insert so the newest write is last and the cap drops the oldest.
    delete places[key];
    places[key] = { projectFolder: place.projectFolder, label: place.label.trim() };
    const kept = Object.entries(places).slice(-MAX_PLACES);
    storageOrNull(storage)?.setItem(TERMINAL_PLACES_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage blocked: the tile still opens; its title falls back to the folder name.
  }
}

export function terminalPlaceFor(folder: string | null | undefined, storage?: StorageLike): TerminalPlace | null {
  if (!folder) return null;
  return readPlaces(storage)[normPath(folder)] ?? null;
}
