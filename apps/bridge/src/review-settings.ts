import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { isLocalCanonicalModel } from "./local-models/provider.js";
import { offeredModel } from "./offered-model.js";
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

/**
 * Picks the highest-ranked available reviewer model for a task.
 * - Filters `rankedModels` to models currently available in the fleet (falling back to `availableModels`
 *   in order when `rankedModels` is empty or none of its entries are currently available).
 * - When `excludeAuthorProvider` is true and `authorModel` is known, picks the first candidate whose
 *   provider differs from `authorModel`'s provider; if none exists, falls back to the first candidate
 *   whose exact `provider:model` id differs from `authorModel`.
 * - When `excludeAuthorProvider` is false, skips only the exact `authorModel`.
 * - If all candidates are eliminated, returns the top available candidate (or `null` when none exist).
 */
export function pickReviewerModel(input: PickReviewerModelInput): string | null {
  const availableList: string[] = [];
  const availableSet = new Set<string>();
  for (const raw of input.availableModels) {
    const id = raw.trim();
    // A model on a local server is never chosen for the user: a review would swap what their server has
    // loaded. It stays selectable by hand.
    if (!id || availableSet.has(id) || isLocalCanonicalModel(id)) continue;
    availableSet.add(id);
    availableList.push(id);
  }
  if (availableList.length === 0) return null;

  const filteredRanked = rankedAvailable(input.rankedModels, availableList);
  const candidates = filteredRanked.length > 0 ? filteredRanked : availableList;
  const author = input.authorModel?.trim() || null;
  const authorProvider = providerOf(author);

  if (input.excludeAuthorProvider && author && authorProvider) {
    const diffProvider = candidates.find((id) => providerOf(id) !== authorProvider);
    if (diffProvider) return diffProvider;
    const diffModel = candidates.find((id) => id !== author);
    if (diffModel) return diffModel;
    return candidates[0] ?? availableList[0] ?? null;
  }

  if (author) {
    const diffModel = candidates.find((id) => id !== author);
    if (diffModel) return diffModel;
    return candidates[0] ?? availableList[0] ?? null;
  }

  return candidates[0] ?? availableList[0] ?? null;
}

export interface PickNextFallbackReviewerInput extends PickReviewerModelInput {
  /** Models already tried for this commit (will never be returned again). */
  readonly triedModels: readonly string[];
}

/**
 * Picks the next eligible fallback reviewer model after a review failure (e.g., quota, rate limit,
 * or CLI startup refusal).
 * - Uses `rankedModels` (filtered to currently available models) when configured, or falls back to
 *   `availableModels` when `rankedModels` is empty.
 * - Always skips models in `triedModels`.
 * - Respects `excludeAuthorProvider`: prefers a different provider than `authorModel`, then a
 *   different exact model id, then the next untried candidate.
 * - Returns `null` when no untried eligible candidate remains.
 */
export function pickNextFallbackReviewerModel(input: PickNextFallbackReviewerInput): string | null {
  const triedSet = new Set<string>();
  for (const raw of input.triedModels) {
    const id = raw.trim();
    if (id) triedSet.add(id);
  }

  const availableUntried: string[] = [];
  const availableSet = new Set<string>();
  for (const raw of input.availableModels) {
    const id = raw.trim();
    // As in `pickReviewerModel`: a local model is never a fallback nobody chose.
    if (!id || availableSet.has(id) || isLocalCanonicalModel(id)) continue;
    availableSet.add(id);
    if (!triedSet.has(id)) availableUntried.push(id);
  }
  if (availableUntried.length === 0) return null;

  const hasConfiguredLadder = input.rankedModels.some((raw) => raw.trim().length > 0);
  const candidates = hasConfiguredLadder
    ? rankedAvailable(input.rankedModels, [...availableSet]).filter((id) => !triedSet.has(id))
    : availableUntried;

  if (candidates.length === 0) return null;

  const author = input.authorModel?.trim() || null;
  const authorProvider = providerOf(author);

  if (input.excludeAuthorProvider && author && authorProvider) {
    const diffProvider = candidates.find((id) => providerOf(id) !== authorProvider);
    if (diffProvider) return diffProvider;
    const diffModel = candidates.find((id) => id !== author);
    if (diffModel) return diffModel;
    return candidates[0] ?? null;
  }

  if (author) {
    const diffModel = candidates.find((id) => id !== author);
    if (diffModel) return diffModel;
    return candidates[0] ?? null;
  }

  return candidates[0] ?? null;
}

export class ReviewSettingsStore {
  private cached: StoredReviewSettings | undefined;

  constructor(private readonly appDataDir: string) {}

  private filePath(): string {
    return join(this.appDataDir, SETTINGS_FILE);
  }

  load(): StoredReviewSettings {
    if (this.cached) return copy(this.cached);
    const path = this.filePath();
    try {
      if (statSync(path).size <= MAX_SETTINGS_BYTES) {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        this.cached = sanitizeSettings(parsed);
        return copy(this.cached);
      }
    } catch {
      // Missing or malformed settings file: return defaults cleanly.
    }
    this.cached = cloneDefaults();
    return copy(this.cached);
  }

  /** Saves the whole object. Automation settings that `next` does not carry keep their saved values. */
  save(next: ReviewSettings): StoredReviewSettings {
    const sanitized = sanitizeSettings(next.automation ? next : { ...next, automation: this.load().automation });
    const path = this.filePath();
    const temp = join(this.appDataDir, `review-settings-${randomUUID()}.tmp`);
    replaceFileAtomicSync(path, JSON.stringify(sanitized, null, 2), {
      tmpPath: temp, ensureDir: true, write: { flag: "wx", mode: 0o600 }, description: "The review settings file",
    });
    this.cached = sanitized;
    return copy(sanitized);
  }
}
