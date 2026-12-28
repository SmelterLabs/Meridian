// @ts-check
/**
 * The one human-readable model display formatter, imported by both the cockpit
 * (apps/ui) and the Bridge (apps/bridge). Plain JavaScript (ES module) with a
 * hand-written `model-display.d.ts` beside it,
 * so tsc and Vite both import it with no build step.
 *
 * Canonical `<provider>:<modelId>` values stay untouched for API calls, storage
 * and CLI flags; this module only formats what a human reads.
 */

export const PROVIDER_DISPLAY_NAMES = Object.freeze({
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  opencode: "OpenCode",
  muse: "Muse",
});

/**
 * Tier / pricing / availability qualifiers, stripped only from the TAIL.
 * Leading matches are kept (`free-willy-3` → `Free Willy 3`).
 */
const TRAILING_QUALIFIERS = new Set([
  "free",
  "paid",
  "trial",
  "contributor",
  "community",
  "preview",
  "beta",
  "alpha",
  "experimental",
  "exp",
  "nightly",
  "latest",
  "stable",
  "public",
  "hosted",
  "cloud",
  "tier",
]);

const EFFORT_LABELS = Object.freeze({
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
});

const ACRONYMS = Object.freeze({
  gpt: "GPT",
  oss: "OSS",
  glm: "GLM",
  llm: "LLM",
  ai: "AI",
  api: "API",
});

const KNOWN_PROVIDER_KEYS = new Set(Object.keys(PROVIDER_DISPLAY_NAMES));

/** @param {object} obj @param {string} key */
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * A token that carries a name: starts with a letter and is not a qualifier.
 * @param {string} token
 * @returns {boolean}
 */
export function isWordToken(token) {
  return /^[a-z]/i.test(token) && !TRAILING_QUALIFIERS.has(token.toLowerCase());
}

/**
 * Split a canonical `<provider>:<modelId>` string into its provider key and
 * bare model id. Only known provider keys are treated as a provider prefix so
 * bare `name:tag` model ids like `qwen3:8b` or `mistral:latest` stay intact.
 *
 * @param {string | null | undefined} raw
 * @returns {{ provider: string | null; modelId: string }}
 */
export function parseCanonicalModelId(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { provider: null, modelId: "" };
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const left = trimmed.slice(0, colonIdx).trim();
    const right = trimmed.slice(colonIdx + 1).trim();
    const lowerLeft = left.toLowerCase();
    if (!left.includes("/") && right.length > 0 && KNOWN_PROVIDER_KEYS.has(lowerLeft)) {
      return { provider: lowerLeft, modelId: right };
    }
  }
  return { provider: null, modelId: trimmed };
}

/**
 * Human-readable provider display name for a provider key or canonical model id.
 *
 * @param {string | null | undefined} providerOrModelId
 * @param {string} [fallback]
 * @returns {string}
 */
export function providerDisplayName(providerOrModelId, fallback = "PM") {
  const raw = typeof providerOrModelId === "string" ? providerOrModelId.trim() : "";
  if (!raw) return fallback;
  const parsed = parseCanonicalModelId(raw);
  const colonIdx = raw.indexOf(":");
  const fallbackKey = colonIdx > 0 && !raw.slice(0, colonIdx).includes("/")
    ? raw.slice(0, colonIdx).trim().toLowerCase()
    : raw.toLowerCase();
  const key = parsed.provider ?? fallbackKey;
  /** @type {Record<string, string>} */
  const map = PROVIDER_DISPLAY_NAMES;
  return hasOwn(map, key) ? map[key] : (key || fallback);
}

/**
 * Strip any vendor/path prefix: `opencode/muse-spark-…` and `example-local/qwen9.9-11b`
 * both reduce to the final segment a human says out loud.
 *
 * @param {string} id
 * @returns {string}
 */
export function modelSegment(id) {
  const raw = id.trim();
  const cut = raw.lastIndexOf("/");
  return cut >= 0 ? raw.slice(cut + 1).trim() : raw;
}

/**
 * Internal tokenizer shared by `modelTokens` and `humanizeModelId`: splits a
 * segment into tokens and strips trailing tier qualifiers (keeping `latest`
 * for `~` rolling aliases).
 *
 * @param {string} segment
 * @param {boolean} rollingAlias
 * @returns {string[]}
 */
function tokenizeSegment(segment, rollingAlias) {
  const tokens = segment
    .split(/[-_\s[\]()~:]+/)
    .filter((token) => token.length > 0);
  let end = tokens.length;
  while (end > 0 && TRAILING_QUALIFIERS.has(tokens[end - 1].toLowerCase())) {
    if (rollingAlias && tokens[end - 1].toLowerCase() === "latest") break;
    end -= 1;
  }
  return tokens.slice(0, end);
}

/**
 * Split a raw model id into clean name/version tokens with trailing tier
 * qualifiers removed (keeping `latest` for `~` rolling aliases).
 *
 * @param {string} id
 * @returns {string[]}
 */
export function modelTokens(id) {
  return tokenizeSegment(modelSegment(id), id.includes("~"));
}

/**
 * Humanise a single token while preserving intentional mixed-case tokens
 * (`MiMo`), `v2.5`, OpenAI `o3`/`o4` prefixes, parameter counts (`27B`),
 * context sizes (`900K`, `1M`), and well-known acronyms (`GPT`, `OSS`, `GLM`).
 *
 * @param {string} token
 * @returns {string}
 */
export function humaniseToken(token) {
  const lower = token.toLowerCase();
  if (/[A-Z]/.test(token)) {
    return token;
  }
  /** @type {Record<string, string>} */
  const acronyms = ACRONYMS;
  if (hasOwn(acronyms, lower)) {
    return acronyms[lower];
  }
  if (/^v\d/.test(token)) return token;
  if (/^o\d+$/.test(token)) return token;
  if (/^\d+(?:\.\d+)?[bkm]$/i.test(token)) return token.toUpperCase();
  return token.charAt(0).toUpperCase() + token.slice(1);
}

const EFFORT_PROVIDERS = new Set(["codex", "antigravity"]);

/**
 * Whether this provider/id family encodes reasoning effort as a trailing
 * `-low`/`-medium`/`-high`/`-xhigh` token. Third-party OpenCode/OpenRouter
 * models like `phi-4-medium` use `medium` as a model size, not an effort tier.
 *
 * @param {string | null} provider
 * @param {string} segment
 * @returns {boolean}
 */
function supportsIdEffortSuffix(provider, segment) {
  if (provider) return EFFORT_PROVIDERS.has(provider);
  return /^(?:gemini|gpt|claude)-/i.test(segment);
}

/**
 * Deterministic structural humanizer for any raw model id (with or without
 * `<provider>:` or `vendor/` prefix). Returns `null` when the id carries no
 * word tokens (e.g. `opencode/free`, `openrouter/2024-11-20`, `2024`).
 *
 * @param {string | null | undefined} id
 * @param {{ readonly provider?: string | null | undefined }} [options]
 * @returns {string | null}
 */
export function humanizeModelId(id, options = {}) {
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  if (!trimmed) return null;

  const parsed = parseCanonicalModelId(trimmed);
  const provider = parsed.provider ?? (typeof options.provider === "string" && options.provider.trim()
    ? options.provider.trim().toLowerCase()
    : null);
  const { modelId } = parsed;
  let segment = modelSegment(modelId);
  if (!segment) return null;

  const rollingAlias = modelId.includes("~");

  // Extract trailing bracketed context suffix like `opus[1m]` or `claude-opus-5-5[200k]`.
  /** @type {string | null} */
  let contextSuffix = null;
  const bracketMatch = /\[(\d+(?:\.\d+)?[km])\]$/i.exec(segment);
  if (bracketMatch) {
    contextSuffix = bracketMatch[1].toUpperCase();
    segment = segment.slice(0, bracketMatch.index);
  }

  const tokens = tokenizeSegment(segment, rollingAlias);

  // Strip trailing 8-digit release date stamps (`-20251001`) when preceded by a name.
  if (tokens.length > 1 && /^\d{8}$/.test(tokens[tokens.length - 1]) && tokens.slice(0, -1).some(isWordToken)) {
    tokens.pop();
  }

  // Extract trailing effort variant (`-low`, `-medium`, `-high`, `-xhigh`) only for
  // providers/families that encode effort in the id and when a version/size precedes it.
  /** @type {string | null} */
  let effortSuffix = null;
  if (tokens.length >= 2 && supportsIdEffortSuffix(provider, segment)) {
    const tailLower = tokens[tokens.length - 1].toLowerCase();
    /** @type {Record<string, string>} */
    const efforts = EFFORT_LABELS;
    const prefix = tokens.slice(0, -1);
    if (
      hasOwn(efforts, tailLower) &&
      prefix.some(isWordToken) &&
      prefix.some((token) => /\d/.test(token))
    ) {
      effortSuffix = efforts[tailLower];
      tokens.pop();
    }
  }

  // Extract trailing context window size (`-900k`, `-1m`, `-200k`) when preceded by a model name.
  if (!contextSuffix && tokens.length >= 2) {
    const tail = tokens[tokens.length - 1];
    if (/^\d+(?:\.\d+)?[km]$/i.test(tail) && tokens.slice(0, -1).some(isWordToken)) {
      contextSuffix = tail.toUpperCase();
      tokens.pop();
    }
  }

  if (!tokens.some(isWordToken)) return null;

  // Merge hyphenated major-minor version pairs with a single-digit minor
  // (`claude-opus-5-5` → `5.5`, `claude-3-5-sonnet` → `3.5`), leaving 2-digit
  // sizes/dates (`llama-3-70`, `mistral-small-24-09`) unmerged.
  /** @type {string[]} */
  const merged = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    const afterNext = tokens[i + 2];
    const prev = merged[merged.length - 1];
    if (
      prev !== undefined &&
      !/^\d+$/.test(prev) &&
      /^\d{1,2}$/.test(cur) &&
      next !== undefined &&
      /^\d$/.test(next) &&
      !(afterNext !== undefined && /^\d{1,2}$/.test(afterNext))
    ) {
      merged.push(`${cur}.${next}`);
      i += 1;
      continue;
    }
    merged.push(cur);
  }

  const words = merged.map(humaniseToken);

  // Join tokens cleanly: `GPT` + version (`6.2`, `6`, `5.6`, `4o`) or `OSS` stays hyphenated (`GPT-6.2`, `GPT-OSS`).
  let result = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (i === 0) {
      result = word;
      continue;
    }
    const prev = words[i - 1];
    if (prev === "GPT" && (/^\d+(?:\.\d+)?[a-z]?$/i.test(word) || word === "OSS")) {
      result += `-${word}`;
    } else {
      result += ` ${word}`;
    }
  }

  if (contextSuffix) result += ` · ${contextSuffix}`;
  if (effortSuffix) result += ` (${effortSuffix})`;
  return result;
}

/**
 * @param {string} value
 * @param {string} candidate
 * @param {boolean} [allowBracketSuffix]
 */
function hasToleratedSuffix(value, candidate, allowBracketSuffix = true) {
  if (allowBracketSuffix && value.startsWith(`${candidate}[`)) return true;
  if (!value.startsWith(`${candidate}-`)) return false;
  return /^\d{8}(?:\[.*\])?$/.test(value.slice(candidate.length + 1));
}

/**
 * Look up a model id in `shared/models.json` by canonical id or alias.
 * Deliberately does NOT follow `legacy` upgrades: display labels must name
 * the id that was actually recorded (e.g. "Grok 4.6 replaced by Grok 4.7"),
 * never silently relabel a retired id as its replacement.
 *
 * @param {{ readonly harnesses: Readonly<Record<string, { readonly models: readonly { readonly id: string; readonly label: string; readonly aliases?: readonly string[] }[]; readonly legacy?: Readonly<Record<string, string>> }>> } | null | undefined} modelsTable
 * @param {string | null | undefined} provider
 * @param {string} rawModelId
 * @returns {{ harness: string; id: string; label: string; exact: boolean } | null}
 */
export function lookupSharedModel(modelsTable, provider, rawModelId) {
  if (!modelsTable?.harnesses || typeof modelsTable.harnesses !== "object") return null;
  const trimmed = typeof rawModelId === "string" ? rawModelId.trim() : "";
  if (!trimmed) return null;

  const providerKey = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const harnessesToSearch =
    providerKey && hasOwn(modelsTable.harnesses, providerKey)
      ? [[providerKey, modelsTable.harnesses[providerKey]]]
      : Object.entries(modelsTable.harnesses);

  const key = trimmed.toLowerCase();

  for (const [harness, table] of harnessesToSearch) {
    if (!table || !Array.isArray(table.models)) continue;
    for (const model of table.models) {
      if (!model || typeof model.id !== "string" || typeof model.label !== "string") continue;
      const allowBracket = !model.id.includes("[");
      const normCanonical = model.id.trim().toLowerCase();
      if (key === normCanonical || hasToleratedSuffix(key, normCanonical, allowBracket)) {
        return { harness, id: model.id, label: model.label, exact: key === normCanonical };
      }
      if (!Array.isArray(model.aliases)) continue;
      for (const alias of model.aliases) {
        if (typeof alias !== "string") continue;
        const normAlias = alias.trim().toLowerCase();
        if (key === normAlias || hasToleratedSuffix(key, normAlias, allowBracket)) {
          return { harness, id: model.id, label: model.label, exact: false };
        }
      }
    }
  }
  return null;
}

/**
 * Strip a leading `<Provider> · ` prefix from a label if present.
 *
 * @param {string} label
 * @returns {string}
 */
function stripProviderPrefix(label) {
  const trimmed = label.trim();
  const sep = trimmed.indexOf(" · ");
  if (sep <= 0) return trimmed;
  const head = trimmed.slice(0, sep).trim().toLowerCase();
  if (KNOWN_PROVIDER_KEYS.has(head)) {
    return trimmed.slice(sep + 3).trim();
  }
  return trimmed;
}

/**
 * Detect whether a label is actually a raw model id / kebab-case slug rather
 * than a clean human display name.
 *
 * @param {string} label
 * @param {string} modelId
 * @returns {boolean}
 */
function isRawSlugLabel(label, modelId) {
  const trimmed = label.trim();
  if (!trimmed) return true;
  if (trimmed.includes("/") && !/\s/.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  const lowerId = modelId.trim().toLowerCase();
  if (lower === lowerId) return true;
  const tail = modelSegment(modelId).toLowerCase();
  if (tail && lower === tail) return true;
  // Hyphenated all-lowercase slugs like `claude-opus-5-5` or `gpt-6.2-sol`.
  if (trimmed === lower && /[-_[\]:]/.test(trimmed)) return true;
  return false;
}

/**
 * Idempotently normalize a human label: turn Codex-style `GPT-6.2-Sol` hyphens
 * into spaces and format a trailing `900K` context window with ` · 900K`
 * without ever doubling `·`.
 *
 * @param {string} label
 * @returns {string}
 */
function cleanHumanLabel(label) {
  let cleaned = label
    .trim()
    .replace(/\b(GPT-\d+(?:\.\d+)?)-([A-Za-z])/g, "$1 $2")
    .replace(/(?:\s*·\s*|\s+)900k$/i, " · 900K");
  // Capitalize all-lowercase live labels like `"grok 5"` → `"Grok 5"`.
  if (cleaned && cleaned === cleaned.toLowerCase()) {
    cleaned = cleaned
      .split(/\s+/)
      .map((part) => (part === "·" ? part : humaniseToken(part)))
      .join(" ");
  }
  return cleaned;
}

/**
 * Preserve an explicit bracketed context suffix (e.g. `claude-opus-5-5[200k]`)
 * or trailing effort suffix (e.g. `gemini-4-neon-high`) when a static table
 * label omitted it.
 *
 * @param {string} label
 * @param {string} modelId
 * @returns {string}
 */
function preserveExplicitSuffixes(label, modelId) {
  let out = label;
  const bracketMatch = /\[(\d+(?:\.\d+)?[km])\]$/i.exec(modelId.trim());
  if (bracketMatch) {
    const ctx = bracketMatch[1].toUpperCase();
    if (!/\b\d+(?:\.\d+)?[km]\b/i.test(out)) {
      out = `${out} · ${ctx}`;
    }
  }
  const effortMatch = /-(low|medium|high|xhigh)$/i.exec(modelId.trim());
  if (effortMatch && !/\([^()]+\)$/.test(out)) {
    /** @type {Record<string, string>} */
    const efforts = EFFORT_LABELS;
    const key = effortMatch[1].toLowerCase();
    if (hasOwn(efforts, key)) {
      out = `${out} (${efforts[key]})`;
    }
  }
  return out;
}

/**
 * Apply or strip the leading `Claude ` family prefix consistently across
 * catalogue, live, and humanized names when `includeFamilyPrefix` is set.
 *
 * @param {string} name
 * @param {string | null | undefined} harness
 * @param {boolean} includeFamilyPrefix
 * @returns {string}
 */
function applyFamilyPrefix(name, harness, includeFamilyPrefix) {
  if (harness !== "claude") return name;
  if (includeFamilyPrefix) {
    return /^claude\b/i.test(name) ? name : `Claude ${name}`;
  }
  return /^claude\s+/i.test(name) ? name.replace(/^claude\s+/i, "").trim() : name;
}

/**
 * Format a standalone human-readable model name (without `Provider · `).
 *
 * @param {{ readonly harnesses: Readonly<Record<string, { readonly models: readonly { readonly id: string; readonly label: string; readonly aliases?: readonly string[] }[]; readonly legacy?: Readonly<Record<string, string>> }>> } | null | undefined} modelsTable
 * @param {string | null | undefined} rawId
 * @param {{ readonly provider?: string | null | undefined; readonly preferredLabel?: string | null | undefined; readonly includeFamilyPrefix?: boolean | undefined }} [options]
 * @returns {string}
 */
export function formatModelDisplayName(modelsTable, rawId, options = {}) {
  if (typeof rawId === "string" && rawId.startsWith("codex:") && rawId.endsWith("@fast")) {
    return formatModelDisplayName(modelsTable, rawId.slice(0, -5), {
      ...options, preferredLabel: options.preferredLabel?.replace(/ · Fast$/, ""),
    }) + " · Fast";
  }
  const raw = typeof rawId === "string" ? rawId.trim() : "";
  if (!raw) return "";

  const parsed = parseCanonicalModelId(raw);
  const provider = parsed.provider ?? (typeof options.provider === "string" && options.provider.trim()
    ? options.provider.trim().toLowerCase()
    : null);
  const modelId = parsed.modelId;
  const includeFamilyPrefix = options.includeFamilyPrefix !== false;

  // Muse's `subscription-default` sentinel is a placeholder, not a model name.
  if (provider === "muse" && modelId.toLowerCase() === "subscription-default") {
    return "Muse";
  }

  const strippedPreferred = typeof options.preferredLabel === "string"
    ? stripProviderPrefix(options.preferredLabel)
    : "";
  const preferredIsHuman = strippedPreferred.length > 0 && !isRawSlugLabel(strippedPreferred, modelId);

  const shared = lookupSharedModel(modelsTable, provider, modelId);

  if (shared && (shared.exact || !preferredIsHuman)) {
    const resolved =
      preferredIsHuman &&
      /\([^()]+\)$/.test(strippedPreferred) &&
      !/\([^()]+\)$/.test(shared.label)
        ? cleanHumanLabel(strippedPreferred)
        : preserveExplicitSuffixes(shared.label, modelId);
    return applyFamilyPrefix(resolved, provider ?? shared.harness, includeFamilyPrefix);
  }

  if (preferredIsHuman) {
    return applyFamilyPrefix(cleanHumanLabel(strippedPreferred), provider, includeFamilyPrefix);
  }

  const humanized = humanizeModelId(modelId, { provider });
  if (humanized) {
    return applyFamilyPrefix(humanized, provider, includeFamilyPrefix);
  }

  return strippedPreferred || modelId || raw;
}

/**
 * Format a `Provider · Model` display string without duplicating the provider name.
 *
 * @param {{ readonly harnesses: Readonly<Record<string, { readonly models: readonly { readonly id: string; readonly label: string; readonly aliases?: readonly string[] }[]; readonly legacy?: Readonly<Record<string, string>> }>> } | null | undefined} modelsTable
 * @param {string | null | undefined} rawId
 * @param {{ readonly provider?: string | null | undefined; readonly preferredLabel?: string | null | undefined }} [options]
 * @returns {string}
 */
export function formatProviderModelLabel(modelsTable, rawId, options = {}) {
  const raw = typeof rawId === "string" ? rawId.trim() : "";
  if (!raw) return "";

  const parsed = parseCanonicalModelId(raw);
  const provider = parsed.provider ?? (typeof options.provider === "string" && options.provider.trim()
    ? options.provider.trim().toLowerCase()
    : null);

  const modelPart = formatModelDisplayName(modelsTable, raw, {
    ...options,
    provider,
    includeFamilyPrefix: false,
  });

  if (!provider) return modelPart;

  const provLabel = providerDisplayName(provider);
  if (!modelPart) return provLabel;

  const lowerModel = modelPart.toLowerCase();
  const lowerProv = provLabel.toLowerCase();

  if (lowerModel === lowerProv) return provLabel;

  // Avoid `Grok · Grok 4.7` or `Muse · Muse Wonder 1.0`.
  if (lowerModel.startsWith(`${lowerProv} `) || lowerModel.startsWith(`${lowerProv}-`)) {
    return modelPart;
  }

  return `${provLabel} · ${modelPart}`;
}
