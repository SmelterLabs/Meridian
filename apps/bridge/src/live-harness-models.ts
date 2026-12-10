import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The model a harness will actually run when Meridian passes it no model flag.
 *
 * Muse is the one harness Meridian launches that way: its profile carries the
 * `subscription-default` sentinel and the CLI picks the model from its own
 * settings file. The rail used to print a fixed name for it ("Muse 1.3
 * Contributor") that went stale the day the CLI's model changed (the maintainer,
 * 2026-11-20: the tile ran muse-wonder-1.0). The name now comes from the
 * same file the CLI reads, on every profile list. Unreadable or malformed:
 * no entry, and the rail shows the bare harness name rather than a guess.
 */
export type LiveHarnessModels = Readonly<Record<string, string>>;

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;

export function museSettingsPath(env: Record<string, string | undefined> = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.USERPROFILE?.trim() || homedir(), ".config");
  return join(configHome, "muse", "settings.json");
}

/** The `model` in Muse's settings document, or null when it names none. */
export function parseMuseSettingsModel(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const model = (parsed as Record<string, unknown>).model;
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  return MODEL_ID_RE.test(trimmed) ? trimmed : null;
}

export async function readLiveHarnessModels(
  deps: {
    readonly env?: Record<string, string | undefined>;
    readonly readText?: (path: string) => Promise<string>;
  } = {},
): Promise<LiveHarnessModels> {
  const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"));
  const models: Record<string, string> = {};
  try {
    const muse = parseMuseSettingsModel(await readText(museSettingsPath(deps.env)));
    if (muse) models.muse = muse;
  } catch {
    // Muse not installed or settings unreadable: no entry.
  }
  return models;
}
