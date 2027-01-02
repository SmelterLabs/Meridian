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

/** The settings file is there and could not be read or parsed. The message is shown to the user. */
export class LocalModelSettingsUnreadableError extends Error {}

export class LocalModelSettingsStore {
  private readonly path: string;
  private current: LocalModelSettings | null = null;

  constructor(appDataDir: string) {
    this.path = join(appDataDir, LOCAL_MODEL_SETTINGS_FILE);
  }

  private async readStrict(): Promise<LocalModelSettings> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_LOCAL_MODEL_SETTINGS;
      throw new LocalModelSettingsUnreadableError(
        `Meridian could not read ${LOCAL_MODEL_SETTINGS_FILE} in its data folder. Try again in a moment.`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new LocalModelSettingsUnreadableError(
        `${LOCAL_MODEL_SETTINGS_FILE} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    if (!isRecord(raw)) {
      throw new LocalModelSettingsUnreadableError(
        `${LOCAL_MODEL_SETTINGS_FILE} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    return typeof raw.oneModelPerServer === "boolean"
      ? { oneModelPerServer: raw.oneModelPerServer }
      : DEFAULT_LOCAL_MODEL_SETTINGS;
  }

  /** The saved settings, for running swaps. A missing, damaged or unreadable file falls back to defaults without caching the failure. */
  async read(): Promise<LocalModelSettings> {
    if (this.current) return this.current;
    try {
      const settings = await this.readStrict();
      this.current = settings;
      return settings;
    } catch (error) {
      if (!(error instanceof LocalModelSettingsUnreadableError)) throw error;
      return DEFAULT_LOCAL_MODEL_SETTINGS;
    }
  }

  /** The saved settings, for showing and changing them. Throws on an unreadable or damaged file. */
  async readSaved(): Promise<LocalModelSettings> {
    const settings = await this.readStrict();
    this.current = settings;
    return settings;
  }

  async write(settings: LocalModelSettings): Promise<LocalModelSettings> {
    await this.readSaved();
    await replaceFileAtomic(this.path, `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`, {
      ensureDir: true, description: "The local model settings file",
    });
    this.current = settings;
    return settings;
  }
}
