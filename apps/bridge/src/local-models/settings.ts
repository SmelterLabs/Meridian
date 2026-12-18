/**
 * How Meridian treats the models on a local server: `local-model-settings.json`
 * in the Bridge's data folder, replaced atomically.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { LocalModelSettings } from "../../../../shared/contracts/local-model-lifecycle.js";
import { replaceFileAtomic } from "../atomic-file.js";

export const LOCAL_MODEL_SETTINGS_FILE = "local-model-settings.json";

/** One model per server is the default: a second large model rarely fits beside the first. */
export const DEFAULT_LOCAL_MODEL_SETTINGS: LocalModelSettings = { oneModelPerServer: true };

/** A `PUT /models/local/settings` body that cannot be saved. The message is shown to the user. */
export class LocalModelSettingsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalModelSettingsInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseLocalModelSettings(body: unknown): LocalModelSettings {
  if (!isRecord(body)) throw new LocalModelSettingsInputError("Settings must be an object.");
  const unknown = Object.keys(body).find((key) => key !== "oneModelPerServer");
  if (unknown !== undefined) throw new LocalModelSettingsInputError(`Unknown setting "${unknown}".`);
  if (typeof body.oneModelPerServer !== "boolean") {
    throw new LocalModelSettingsInputError("oneModelPerServer must be true or false.");
  }
  return { oneModelPerServer: body.oneModelPerServer };
}

export class LocalModelSettingsStore {
  private readonly path: string;
  private current: LocalModelSettings | null = null;

  constructor(appDataDir: string) {
    this.path = join(appDataDir, LOCAL_MODEL_SETTINGS_FILE);
  }

  /** The saved settings. A file that is missing or cannot be read means the defaults. */
  async read(): Promise<LocalModelSettings> {
    if (this.current) return this.current;
    let settings = DEFAULT_LOCAL_MODEL_SETTINGS;
    try {
      const raw: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (isRecord(raw) && typeof raw.oneModelPerServer === "boolean") {
        settings = { oneModelPerServer: raw.oneModelPerServer };
      }
    } catch {
      // Defaults.
    }
    this.current = settings;
    return settings;
  }

  async write(settings: LocalModelSettings): Promise<LocalModelSettings> {
    await replaceFileAtomic(this.path, `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`, {
      ensureDir: true, description: "The local model settings file",
    });
    this.current = settings;
    return settings;
  }
}
