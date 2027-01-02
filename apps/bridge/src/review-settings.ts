import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { isLocalCanonicalModel } from "./local-models/provider.js";
import { fastModelOf, offeredModel } from "./offered-model.js";
import { AUTOMATION_DEFAULTS, automationInputError, readGlobalAutomation } from "../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../shared/contracts/automation.js";
import type { ReviewSettings, TaskReviewBrowserMode } from "../../../shared/contracts/review.js";

/** Review settings as the Bridge holds them: the automation values are always all present. */
export type StoredReviewSettings = ReviewSettings & { automation: AutomationSettings };

const SETTINGS_FILE = "review-settings.json";
const MAX_SETTINGS_BYTES = 128 * 1024;
const MAX_RANKED_MODELS = 64;
const MAX_MODEL_ID_LENGTH = 512;
export const MAX_INSTRUCTIONS_LENGTH = 16_000;

export const DEFAULT_UI_VERIFY_MODE: TaskReviewBrowserMode = "visible";

export function isValidUiVerifyMode(raw: unknown): raw is TaskReviewBrowserMode {
  return raw === "headless" || raw === "visible";
}

export const DEFAULT_REVIEW_SETTINGS: Readonly<StoredReviewSettings> = Object.freeze({
  rankedModels: [],
  excludeAuthorProvider: true,
  verifyUiByDefault: false,
  uiVerifyMode: DEFAULT_UI_VERIFY_MODE,
  instructions: "",
  automation: AUTOMATION_DEFAULTS,
});

function cloneDefaults(): StoredReviewSettings {
  return {
    rankedModels: [],
    excludeAuthorProvider: DEFAULT_REVIEW_SETTINGS.excludeAuthorProvider,
    verifyUiByDefault: DEFAULT_REVIEW_SETTINGS.verifyUiByDefault,
    uiVerifyMode: DEFAULT_UI_VERIFY_MODE,
    instructions: DEFAULT_REVIEW_SETTINGS.instructions,
    automation: { ...AUTOMATION_DEFAULTS },
  };
}

function copy(settings: StoredReviewSettings): StoredReviewSettings {
  return { ...settings, rankedModels: [...settings.rankedModels], automation: { ...settings.automation } };
}

function sanitizeRankedModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_MODEL_ID_LENGTH || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_RANKED_MODELS) break;
  }
  return out;
}

function sanitizeSettings(raw: unknown): StoredReviewSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cloneDefaults();
  const obj = raw as Record<string, unknown>;
  return {
    rankedModels: sanitizeRankedModels(obj.rankedModels),
    excludeAuthorProvider: typeof obj.excludeAuthorProvider === "boolean"
      ? obj.excludeAuthorProvider
      : DEFAULT_REVIEW_SETTINGS.excludeAuthorProvider,
    verifyUiByDefault: typeof obj.verifyUiByDefault === "boolean"
      ? obj.verifyUiByDefault
      : DEFAULT_REVIEW_SETTINGS.verifyUiByDefault,
    uiVerifyMode: isValidUiVerifyMode(obj.uiVerifyMode)
      ? obj.uiVerifyMode
      : DEFAULT_UI_VERIFY_MODE,
    instructions: typeof obj.instructions === "string"
      ? obj.instructions.slice(0, MAX_INSTRUCTIONS_LENGTH)
      : DEFAULT_REVIEW_SETTINGS.instructions,
    // A file from before these settings has none of them, and an unreadable value is never "on".
    automation: readGlobalAutomation(obj.automation),
  };
}

/**
 * Checks a `PUT /review/settings` body. `current` is what is saved now: the automation settings a
 * body leaves out keep their saved values, so a page from before they existed, which sends the
 * whole object without them, cannot switch them back to the defaults.
 */
export function validateReviewSettingsInput(
  raw: unknown,
  current?: Pick<StoredReviewSettings, "automation">,
): { ok: true; settings: StoredReviewSettings } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Expected a JSON object for review settings." };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.rankedModels !== undefined) {
    if (!Array.isArray(obj.rankedModels)) {
      return { ok: false, error: "rankedModels must be an array of model ids." };
    }
    if (obj.rankedModels.length > MAX_RANKED_MODELS) {
      return { ok: false, error: `rankedModels cannot exceed ${MAX_RANKED_MODELS} entries.` };
    }
    for (const item of obj.rankedModels) {
      if (typeof item !== "string" || !item.trim() || item.trim().length > MAX_MODEL_ID_LENGTH) {
        return { ok: false, error: "Each rankedModels entry must be a non-empty model id string." };
      }
    }
  }

  if (obj.excludeAuthorProvider !== undefined && typeof obj.excludeAuthorProvider !== "boolean") {
    return { ok: false, error: "excludeAuthorProvider must be a boolean." };
  }
  if (obj.verifyUiByDefault !== undefined && typeof obj.verifyUiByDefault !== "boolean") {
    return { ok: false, error: "verifyUiByDefault must be a boolean." };
  }
  if (obj.uiVerifyMode !== undefined && !isValidUiVerifyMode(obj.uiVerifyMode)) {
    return { ok: false, error: 'uiVerifyMode must be "headless" or "visible".' };
  }
  if (obj.instructions !== undefined) {
    if (typeof obj.instructions !== "string") {
      return { ok: false, error: "instructions must be a string." };
    }
    if (obj.instructions.length > MAX_INSTRUCTIONS_LENGTH) {
      return { ok: false, error: `instructions cannot exceed ${MAX_INSTRUCTIONS_LENGTH} characters.` };
    }
  }

  if (obj.automation !== undefined) {
    const error = automationInputError(obj.automation);
    if (error) return { ok: false, error };
  }
  const saved = current?.automation ?? AUTOMATION_DEFAULTS;
  return {
    ok: true,
    settings: sanitizeSettings({ ...obj, automation: { ...saved, ...(obj.automation as object | undefined) } }),
  };
}

function providerOf(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  const trimmed = modelId.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  return trimmed.slice(0, colon);
}

export interface PickReviewerModelInput {
  readonly rankedModels: readonly string[];
  readonly availableModels: readonly string[];
  readonly authorModel: string | null | undefined;
  readonly excludeAuthorProvider: boolean;
}

/** The ranking as it applies today: each entry on the model it continues on, without repeats or models not offered. */
function rankedAvailable(rankedModels: readonly string[], available: readonly string[]): string[] {
  const models = available.map((id) => ({ id }));
  const current = rankedModels.map((raw) => offeredModel(models, raw.trim())).filter((id) => id !== undefined);
  return [...new Set(current)];
}

/** The offered models a review may run on, without repeats. A model on a local server is left out: a review would
 *  swap what the person's server has loaded. It stays selectable by hand. */
function reviewableModels(availableModels: readonly string[]): string[] {
  return [...new Set(availableModels.map((raw) => raw.trim()).filter((id) => id && !isLocalCanonicalModel(id)))];
}

/** What may be chosen when no ranking says so: never a Fast version, which uses its allowance faster. */
function unranked(models: readonly string[]): string[] {
  return models.filter((id) => fastModelOf(id) === null);
}

/**
 * The first candidate that is not the author, or the first one when all of them are. With
 * `excludeAuthorProvider`, one from another provider goes before another model of the author's own.
 * A model and its Fast version are one model at two speeds, so neither reviews the other's work.
 */
function avoidingAuthor(candidates: readonly string[], input: PickReviewerModelInput): string | null {
  const author = input.authorModel?.trim();
  const provider = providerOf(author);
  const model = (id: string) => fastModelOf(id) ?? id;
  return (input.excludeAuthorProvider && provider ? candidates.find((id) => providerOf(id) !== provider) : undefined)
    ?? (author ? candidates.find((id) => model(id) !== model(author)) : undefined)
    ?? candidates[0] ?? null;
}

/**
 * Picks the highest-ranked available reviewer model for a task, avoiding its author (`avoidingAuthor`).
 * When `rankedModels` is empty or none of its entries is available, the choice is among the available models
 * in order, without Fast versions. `null` when there is nothing to choose from.
 */
export function pickReviewerModel(input: PickReviewerModelInput): string | null {
  const available = reviewableModels(input.availableModels);
  const ranked = rankedAvailable(input.rankedModels, available);
  return avoidingAuthor(ranked.length > 0 ? ranked : unranked(available), input);
}

export interface PickNextFallbackReviewerInput extends PickReviewerModelInput {
  /** Models already tried for this commit (will never be returned again). */
  readonly triedModels: readonly string[];
}

/**
 * Picks the next reviewer model after a review failure (e.g., quota, rate limit, or CLI startup refusal),
 * avoiding the author as the first pick does. It never repeats a tried model, and a ranking is the whole
 * list: only without one are the available models used, without Fast versions. `null` when none is left.
 */
export function pickNextFallbackReviewerModel(input: PickNextFallbackReviewerInput): string | null {
  const tried = new Set(input.triedModels.map((raw) => raw.trim()));
  const available = reviewableModels(input.availableModels);
  const hasRanking = input.rankedModels.some((raw) => raw.trim().length > 0);
  const candidates = hasRanking ? rankedAvailable(input.rankedModels, available) : unranked(available);
  return avoidingAuthor(candidates.filter((id) => !tried.has(id)), input);
}

/** The review settings file is there and could not be read or parsed. The message is shown to the user. */
export class ReviewSettingsUnreadableError extends Error {}

export class ReviewSettingsStore {
  private cached: StoredReviewSettings | undefined;

  constructor(private readonly appDataDir: string) {}

  private filePath(): string {
    return join(this.appDataDir, SETTINGS_FILE);
  }

  private readStrict(): StoredReviewSettings {
    const path = this.filePath();
    let size: number;
    try {
      size = statSync(path).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return cloneDefaults();
      throw new ReviewSettingsUnreadableError(
        `Meridian could not read ${SETTINGS_FILE} in its data folder. Try again in a moment.`,
      );
    }
    if (size > MAX_SETTINGS_BYTES) {
      throw new ReviewSettingsUnreadableError(
        `${SETTINGS_FILE} in Meridian's data folder is too large or damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return cloneDefaults();
      throw new ReviewSettingsUnreadableError(
        `Meridian could not read ${SETTINGS_FILE} in its data folder. Try again in a moment.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ReviewSettingsUnreadableError(
        `${SETTINGS_FILE} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ReviewSettingsUnreadableError(
        `${SETTINGS_FILE} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    return sanitizeSettings(parsed);
  }

  /** Runtime read: returns defaults on a missing, damaged or unreadable file without caching a failure. */
  load(): StoredReviewSettings {
    if (this.cached) return copy(this.cached);
    try {
      const settings = this.readStrict();
      this.cached = settings;
      return copy(settings);
    } catch (error) {
      if (!(error instanceof ReviewSettingsUnreadableError)) throw error;
      return cloneDefaults();
    }
  }

  /** Settings read for editing and saving: throws on a damaged or unreadable file instead of returning defaults. */
  readSaved(): StoredReviewSettings {
    const settings = this.readStrict();
    this.cached = settings;
    return copy(settings);
  }

  /** Saves the whole object. Automation settings that `next` does not carry keep their saved values. */
  save(next: ReviewSettings): StoredReviewSettings {
    const existing = this.readSaved();
    const sanitized = sanitizeSettings(next.automation ? next : { ...next, automation: existing.automation });
    const path = this.filePath();
    const temp = join(this.appDataDir, `review-settings-${randomUUID()}.tmp`);
    replaceFileAtomicSync(path, JSON.stringify(sanitized, null, 2), {
      tmpPath: temp, ensureDir: true, write: { flag: "wx", mode: 0o600 }, description: "The review settings file",
    });
    this.cached = sanitized;
    return copy(sanitized);
  }
}
