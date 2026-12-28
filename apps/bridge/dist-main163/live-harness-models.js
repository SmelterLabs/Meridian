import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
export function museSettingsPath(env = process.env) {
    const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.USERPROFILE?.trim() || homedir(), ".config");
    return join(configHome, "muse", "settings.json");
}
/** The `model` in Muse's settings document, or null when it names none. */
export function parseMuseSettingsModel(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return null;
    const model = parsed.model;
    if (typeof model !== "string")
        return null;
    const trimmed = model.trim();
    return MODEL_ID_RE.test(trimmed) ? trimmed : null;
}
export async function readLiveHarnessModels(deps = {}) {
    const readText = deps.readText ?? ((path) => readFile(path, "utf8"));
    const models = {};
    try {
        const muse = parseMuseSettingsModel(await readText(museSettingsPath(deps.env)));
        if (muse)
            models.muse = muse;
    }
    catch {
        // Muse not installed or settings unreadable: no entry.
    }
    return models;
}
//# sourceMappingURL=live-harness-models.js.map