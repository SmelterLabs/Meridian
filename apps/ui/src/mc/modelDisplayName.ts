/**
 * Display-only derivation of a human-readable model name from a raw model id.
 *
 * Profile labels in the real store fail the rail's readability contract in
 * two directions (86akh8bq4, 86akh6k6z):
 *
 *   - `opencode/muse-spark-1.3-contributor-free` — the label IS the raw id;
 *     352px of text in a 159px rail.
 *   - a harness-shaped label (`Grok`, `Opencode`, `Claude`) hides which
 *     model is actually running. Sibling existence used to be the trigger
 *     and left every single-profile harness unnamed.
 *
 * Nothing here touches what launches. `profiles.json`, the recorded profile,
 * eligibility and admission are untouched; only what a human READS changes, and
 * the exact id always survives in the accessible details.
 *
 * The derivation is structural — provider prefix, separator, trailing tier
 * words, version shape — never a lookup table of today's models. A new
 * `opencode/<something>-free` added tomorrow renders sensibly with no code
 * change here. When the structure yields nothing meaningful we return null and
 * the caller renders the raw label unchanged: a wrong friendly name is worse
 * than a long true one.
 */

import {
  formatModelDisplayName as sharedFormatModelDisplayName,
  formatProviderModelLabel as sharedFormatProviderModelLabel,
  humaniseToken,
  humanizeModelId,
  isWordToken,
  modelTokens,
  providerDisplayName,
  type FormatModelOptions,
} from "../../../../shared/model-display.js";
import { SHARED_MODELS } from "../models/sharedModels";

export { providerDisplayName };

/**
 * Format a standalone human-readable model name backed by `shared/models.json`
 * plus the deterministic structural fallback humanizer.
 */
export function formatModelDisplayName(
  rawId: string | null | undefined,
  options?: FormatModelOptions,
): string {
  return sharedFormatModelDisplayName(SHARED_MODELS, rawId, options);
}

/**
 * Format a `Provider · Model` display string backed by `shared/models.json`
 * without duplicating the provider name.
 */
export function formatProviderModelLabel(
  rawId: string | null | undefined,
  options?: Omit<FormatModelOptions, "includeFamilyPrefix">,
): string {
  return sharedFormatProviderModelLabel(SHARED_MODELS, rawId, options);
}

/** `v4`, `1.3`, `27b`, `2024` — a version or size, not a word. */
function isVersionToken(token: string): boolean {
  return /^v?\d/i.test(token);
}

/**
 * A readable name for a raw model id, or null when the id has no name in it.
 *
 * `opencode/muse-spark-1.3-contributor-free` → `Muse Spark 1.3`
 * `opencode/mimo-v2.5-free`                 → `Mimo v2.5`
 * `opencode/deepseek-v4-flash-free`         → `Deepseek v4 Flash`
 * `llama.cpp/qwen3.8-27b`                   → `Qwen3.8 27B`
 * `nous/openai/gpt-sol`                     → `Gpt Sol`
 * `nous/~openai/gpt-sol-latest`             → `Gpt Sol Latest` (rolling alias keeps "latest")
 * `openrouter/inclusionai/ling-3.0-flash-fin:free` → `Ling 3.0 Flash Fin` (`:free` dropped like `-free`)
 * `opencode/free`, `openrouter/2024-11-20`  → null (nothing to name)
 */
export function modelDisplayName(id: string | null | undefined): string | null {
  return humanizeModelId(id);
}

/**
 * The model FAMILY: the leading words before the first version or size token.
 *
 * `muse-spark-1.3-contributor-free` → `Muse Spark`
 * `qwen3.8-27b`                     → `Qwen3.8`
 * `deepseek-v4-flash-free`          → `Deepseek`
 *
 * This is what goes next to a harness word in a narrow rail — the full name
 * would push a two-word label past the width that started this card.
 */
export function modelFamilyName(id: string | null | undefined): string | null {
  if (typeof id !== "string") return null;
  const tokens = modelTokens(id);
  if (!tokens.some(isWordToken)) return null;
  const stop = tokens.findIndex(isVersionToken);
  const family = stop > 0 ? tokens.slice(0, stop) : tokens;
  return family.map(humaniseToken).join(" ");
}

/** Compare display strings ignoring case, spacing and punctuation, so
 *  `Gpt 5.3 Codex Spark` is recognisably about `Codex`. */
function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Would naming the model next to this label just say the same word twice?
 *  This is what keeps `Codex · Codex` suppressed without naming Codex: the
 *  model `gpt-5.3-codex-spark` reads `Gpt 5.3 Codex Spark`, which already
 *  contains the label. */
function saysTheSameThing(label: string, modelName: string): boolean {
  const a = normalise(label);
  const b = normalise(modelName);
  if (!a || !b) return false;
  return b.includes(a) || a.includes(b);
}

/** Is this label just the harness's own name (`Opencode` on harness
 *  `opencode`)? Such a label names the runner, not the model. */
export function isHarnessShapedLabel(
  label: string,
  harness: string | null | undefined,
): boolean {
  const h = typeof harness === "string" ? normalise(harness) : "";
  if (!h) return false;
  return normalise(label) === h;
}

/** The minimum a sibling profile has to tell us to matter here. */
export type LabelPeer = {
  readonly harness?: string | null;
  readonly model?: string | null;
};

/**
 * Does the store hold another profile on this harness running a DIFFERENT
 * model? That — not the harness's name — is what makes a bare `Opencode`
 * unreadable: it is the one label two seats can both wear while running
 * unrelated models.
 *
 * OpenCode hosts many vendors, so it collects siblings and gets disambiguated.
 * A harness with a single profile (`Claude` on `opus[1m]`, `Antigravity` on
 * `gemini-3.8-flash`) names exactly one thing and is left alone — which is also
 * why this is a property of the roster rather than a list of harness names we
 * decided were vague.
 */
export function harnessLabelIsAmbiguous(
  harness: string | null | undefined,
  model: string | null | undefined,
  peers: readonly LabelPeer[] | undefined,
): boolean {
  const h = typeof harness === "string" ? normalise(harness) : "";
  if (!h || !peers || peers.length === 0) return false;
  const mine = (typeof model === "string" ? model : "").trim();
  return peers.some((peer) => {
    if (normalise(typeof peer.harness === "string" ? peer.harness : "") !== h) {
      return false;
    }
    const theirs = (typeof peer.model === "string" ? peer.model : "").trim();
    return theirs.length > 0 && theirs !== mine;
  });
}

/** Is this label a raw model id rather than a name a human chose? Either it
 *  carries a provider prefix (`opencode/…` — no human writes a label with a
 *  slash in it) or it is character-for-character the model it runs. */
export function isRawModelIdLabel(
  label: string,
  model: string | null | undefined,
): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (trimmed.includes("/")) return true;
  const m = typeof model === "string" ? model.trim() : "";
  return m.length > 0 && trimmed === m;
}

/**
 * Compact wording for a model sitting on a harness-shaped label.
 *
 * A recorded model is enough — sibling existence is not the trigger. When the
 * model already contains the harness word we return the model itself
 * (`Grok 4.7`, `Codex Spark`) so the caller does not print the word twice.
 * Starting at the matching token keeps `gpt-5.3-codex-spark` to `Codex Spark`
 * instead of the longer full name. Otherwise the family, which is short
 * enough to sit next to the harness word on a 159px rail.
 */
function modelSegmentForHarnessLabel(
  label: string,
  modelId: string,
): string | null {
  const tokens = modelTokens(modelId);
  if (!tokens.some(isWordToken)) return null;
  const full = tokens.map(humaniseToken).join(" ");
  const family = modelFamilyName(modelId);
  if (!full || !family) return null;

  if (saysTheSameThing(label, full)) {
    const labelNorm = normalise(label);
    const matchIdx = tokens.findIndex((token) => normalise(token) === labelNorm);
    if (matchIdx >= 0) {
      return tokens.slice(matchIdx).map(humaniseToken).join(" ");
    }
    return full;
  }
  return family;
}

/**
 * What each harness that takes no model flag will really run, as the Bridge
 * read it from that CLI's own settings (`liveModels` on GET /profiles). Muse is
 * the one such harness: its profile holds the `subscription-default` sentinel
 * and the CLI chooses the model. Set by the profile fetch, read when a label
 * is drawn.
 */
let liveHarnessModels: Readonly<Record<string, string>> = {};
const liveHarnessListeners = new Set<() => void>();

export function setLiveHarnessModels(next: unknown): void {
  const cleaned: Record<string, string> = {};
  if (next && typeof next === "object" && !Array.isArray(next)) {
    for (const [harness, model] of Object.entries(next as Record<string, unknown>)) {
      if (typeof model === "string" && model.trim()) cleaned[harness.trim().toLowerCase()] = model.trim();
    }
  }
  if (JSON.stringify(cleaned) === JSON.stringify(liveHarnessModels)) return;
  liveHarnessModels = cleaned;
  liveHarnessListeners.forEach((listener) => listener());
}

/** Tile titles drawn before the profile fetch redraw when the live models arrive. */
export function subscribeLiveHarnessModels(listener: () => void): () => void {
  liveHarnessListeners.add(listener);
  return () => liveHarnessListeners.delete(listener);
}

export function liveHarnessModel(harness: string | null | undefined): string | null {
  const key = typeof harness === "string" ? harness.trim().toLowerCase() : "";
  return (key && liveHarnessModels[key]) || null;
}

/**
 * What a seat's profile should READ as, given the label a human (or a seeder)
 * put in `profiles.json`, the harness it runs on and the exact model id.
 *
 *   raw id label      → the readable name derived from it, else unchanged
 *   harness-shaped    → full model identity for the worker list: OpenCode
 *                       shows only its model; other CLIs keep their name.
 *                       Muse's subscription sentinel reads as the model the
 *                       Muse CLI is really set to (liveHarnessModel), and
 *                       as plain `Muse` when that is unknown: never a
 *                       fixed name, which went stale once already.
 *   anything else     → unchanged
 *
 * Sibling existence used to be the trigger and hid the model on every
 * single-profile harness (Grok, Claude, Antigravity). A recorded model is
 * enough. The `peers` argument is still accepted so call sites keep passing
 * the roster; it is no longer consulted.
 *
 * The label is never rewritten into something we cannot justify from its own
 * text, and the exact id is the caller's job to keep in the details.
 */
export function profileDisplayLabel(
  label: string,
  harness: string | null | undefined,
  model: string | null | undefined,
  _peers?: readonly LabelPeer[],
): string {
  const trimmed = label.trim();
  if (!trimmed) return trimmed;

  if (isRawModelIdLabel(trimmed, model)) {
    return modelDisplayName(trimmed) ?? trimmed;
  }

  if (isHarnessShapedLabel(trimmed, harness)) {
    const modelId = typeof model === "string" ? model.trim() : "";
    if (!modelId) return trimmed;
    const h = harness?.trim().toLowerCase();
    if (h === "opencode") return modelDisplayName(modelId) ?? trimmed;
    if (h === "muse" && modelId === "subscription-default") {
      const live = liveHarnessModel("muse");
      return (live && modelDisplayName(live)) || trimmed;
    }
    if (h === "antigravity" && modelId.startsWith("gemini-")) {
      const name = modelDisplayName(modelId.replace(/^gemini-/, "").replace(/-(low|medium|high)$/, ""));
      if (name) return `${trimmed} ${name}`;
    }
    if (h === "claude" && /^claude-[a-z]+-\d/.test(modelId)) {
      const name = modelDisplayName(modelId.replace(/-(\d+)-(\d+)(?=-|$)/, "-$1.$2"));
      if (name) return name;
    }
    if (h === "codex" && /^gpt-\d/.test(modelId) && !modelId.includes("-codex-")) {
      const name = modelDisplayName(modelId)?.replace(/^Gpt (\d+(?:\.\d+)?)/, "GPT-$1");
      if (name) return `${trimmed} ${name}`;
    }
    const segment = modelSegmentForHarnessLabel(trimmed, modelId);
    if (!segment) return trimmed;
    // The model already names what the label names — one phrase, not two.
    if (saysTheSameThing(trimmed, segment)) return segment;
    return `${trimmed} · ${segment}`;
  }

  return trimmed;
}
