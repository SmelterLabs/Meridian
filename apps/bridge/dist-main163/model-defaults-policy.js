import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
function inventoryModelsFor(harness, inventory) {
    if (inventory === null || inventory === undefined)
        return [];
    if (Array.isArray(inventory))
        return inventory;
    if ("models" in inventory)
        return inventory.models;
    return inventory[harness]?.models ?? [];
}
/**
 * Per-harness launch defaults. The baseline below is read from the repo's
 * `shared/` folder: every profile store is seeded from it, and
 * `GET /models/policy` reports the baseline beside the view derived from the
 * live profile document.
 */
export const MODEL_DEFAULTS_HARNESSES = [
    "claude",
    "codex",
    "grok",
    "antigravity",
    // Appended, never inserted: `harnessOrder` in profiles.ts walks this list
    // after anything the registry's fleet order already named, and
    // seedProfilesFromBaseline assigns profile `rank` from that index.
    "opencode",
    "muse",
];
/**
 * The repo's `shared/` folder, resolved from this module: it runs from
 * apps/bridge/{src,dist}/, three levels under the repo root (the same rule as
 * `meridianOpencodeSeedPath`).
 */
const SHARED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "shared");
function readShared(file) {
    return JSON.parse(readFileSync(resolve(SHARED_DIR, file), "utf8"));
}
/** `shared/models.json`: catalogue, effort tiers and legacy upgrades per harness. */
export const SHARED_MODELS = readShared("models.json");
/** `shared/coding-model-policy.json`: default model + effort (the Runtime reads it too). */
const SHARED_DEFAULTS = readShared("coding-model-policy.json");
function sharedHarness(harness) {
    const entry = SHARED_MODELS.harnesses[harness];
    if (!entry)
        throw new Error(`shared/models.json has no "${harness}" harness`);
    return entry;
}
function sharedDefault(harness) {
    const entry = SHARED_DEFAULTS.harnesses[harness];
    if (!entry)
        throw new Error(`shared/coding-model-policy.json has no "${harness}" harness`);
    return { model: entry.model, effort: entry.effort };
}
/** Launch defaults per harness (the ids the CLIs accept today). */
export const DEFAULT_CLAUDE_MODEL = sharedDefault("claude").model;
export const CODEX_MODEL = sharedDefault("codex").model;
export const CODEX_EFFORT = sharedDefault("codex").effort;
export const GROK_MODEL = sharedDefault("grok").model;
export const ANTIGRAVITY_MODEL = sharedDefault("antigravity").model;
export const OPENCODE_MODEL = sharedDefault("opencode").model;
/**
 * Muse's profile-layer model id. Muse has NO selectable model: the
 * browser-signed-in subscription pins it server-side. A profile record cannot
 * carry an empty model, so the profile layer uses this sentinel.
 */
export const MUSE_SUBSCRIPTION_PROFILE_MODEL = "subscription-default";
/** Muse exposes no reasoning-effort flag; "n/a" is the same sentinel OpenCode uses. */
export const MUSE_SUBSCRIPTION_EFFORT = "n/a";
export function legacyModelUpgrade(harness, model) {
    const key = harness.trim().toLowerCase();
    const selection = model?.trim();
    if (key === "antigravity" && !selection)
        return ANTIGRAVITY_MODEL;
    if (!selection)
        return model;
    const table = SHARED_MODELS.harnesses[key];
    const current = table?.legacy[selection];
    if (current !== undefined)
        return current;
    if (table?.retiredProviders?.some((provider) => selection.startsWith(`${provider}/`))) {
        return SHARED_DEFAULTS.harnesses[key]?.model ?? model;
    }
    return model;
}
export function normalizePersistedModel(harness, model) {
    return legacyModelUpgrade(harness, model);
}
/** The resolved baseline, one entry per harness. */
export const MODEL_DEFAULTS_BASELINE = {
    claude: { primary: sharedDefault("claude"), fallback: null },
    codex: { primary: sharedDefault("codex"), fallback: null },
    grok: { primary: sharedDefault("grok"), fallback: null },
    antigravity: { primary: sharedDefault("antigravity"), fallback: null },
    opencode: { primary: sharedDefault("opencode"), fallback: null },
    // Muse is subscription-only. BOTH fallbacks are null and must stay null: a
    // non-null fallback would reroute Muse onto a model outside the
    // browser subscription. There is also nothing to fall back TO.
    muse: {
        primary: {
            model: MUSE_SUBSCRIPTION_PROFILE_MODEL,
            effort: MUSE_SUBSCRIPTION_EFFORT,
        },
        fallback: null,
    },
};
function selectableIds(harness) {
    return sharedHarness(harness)
        .models.filter((model) => model.selectable !== false)
        .map((model) => model.id);
}
/** Selectable model ids per harness — the same set the cockpit lists. */
export const SELECTABLE_MODELS = {
    claude: selectableIds("claude"),
    codex: selectableIds("codex"),
    grok: selectableIds("grok"),
    antigravity: selectableIds("antigravity"),
    opencode: selectableIds("opencode"),
    // Exactly one entry, the subscription sentinel — no Muse profile can name a billable model.
    muse: [MUSE_SUBSCRIPTION_PROFILE_MODEL],
};
export function effortOptionsForModel(harness, model, inventory) {
    const live = inventoryModelsFor(harness, inventory).find((entry) => entry.id === model);
    if (live?.efforts !== null && live?.efforts !== undefined && live.efforts.length > 0) {
        return live.efforts;
    }
    const table = sharedHarness(harness);
    const override = table.models.find((entry) => entry.id === model)?.efforts;
    return override ?? table.efforts;
}
export function isModelSelectable(harness, model, inventory) {
    if (SELECTABLE_MODELS[harness].includes(model))
        return true;
    // An earlier version is not offered, but a profile already on it must not block the next save.
    if (sharedHarness(harness).models.some((entry) => entry.id === model))
        return true;
    return inventoryModelsFor(harness, inventory).some((entry) => entry.id === model);
}
/**
 * Derive the model-defaults view from a profile list. The primary is
 * the harness-id profile (falling back to the first profile on the harness);
 * the fallback follows `fallbackProfileId`.
 */
export function policyViewFromProfiles(profiles) {
    const byId = new Map(profiles.map((profile) => [profile.id, profile]));
    function selectionOf(profile, fallback) {
        if (profile === undefined)
            return { ...fallback };
        return {
            model: profile.model,
            effort: profile.effort ?? fallback.effort,
        };
    }
    function fallbackOf(profile) {
        if (profile?.fallbackProfileId == null)
            return null;
        const target = byId.get(profile.fallbackProfileId);
        if (target === undefined)
            return null;
        return {
            model: target.model,
            effort: target.effort ?? "high",
        };
    }
    const harnesses = {};
    for (const harness of MODEL_DEFAULTS_HARNESSES) {
        const baseline = MODEL_DEFAULTS_BASELINE[harness];
        const primary = profiles.find((p) => p.id === harness) ??
            profiles.find((p) => p.harness === harness);
        const selection = selectionOf(primary, baseline.primary);
        harnesses[harness] = {
            primary: selection,
            fallback: fallbackOf(primary),
            previousPrimary: { ...selection },
        };
    }
    return { schemaVersion: 1, revision: 1, harnesses };
}
//# sourceMappingURL=model-defaults-policy.js.map