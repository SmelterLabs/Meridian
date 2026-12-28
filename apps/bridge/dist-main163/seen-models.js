/**
 * Which models of the coding CLIs somebody has already seen. The updates list announces a model a CLI
 * starts to offer, until it is marked seen. That is kept here, in `seen-models.json` in the Bridge's
 * data folder, and not in the browser, so a model marked seen on one device is seen on all of them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { MODEL_DEFAULTS_HARNESSES } from "./model-defaults-policy.js";
const FILE_NAME = "seen-models.json";
/** More than a person marks in one press; a longer list is a mistake or not from the page. */
export const MAX_SEEN_REQUEST = 500;
const MAX_ID_LENGTH = 200;
export class SeenModelsError extends Error {
}
export function seenModelKey(provider, id) {
    return `${provider}:${id}`;
}
function isProvider(value) {
    return typeof value === "string" && MODEL_DEFAULTS_HARNESSES.includes(value);
}
/** A list a page sent, checked. Throws `SeenModelsError` with a sentence. */
export function checkSeenRequest(body) {
    const models = body?.models;
    if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(models)) {
        throw new SeenModelsError("Send { models } with a list of { provider, id }.");
    }
    if (models.length > MAX_SEEN_REQUEST)
        throw new SeenModelsError(`At most ${MAX_SEEN_REQUEST} models can be marked seen at once.`);
    return models.map((entry) => {
        const { provider, id } = (entry ?? {});
        if (!isProvider(provider) || typeof id !== "string" || !id || id.length > MAX_ID_LENGTH) {
            throw new SeenModelsError("Each model needs a provider Meridian knows and the model's id.");
        }
        return { provider, id };
    });
}
export class SeenModelsStore {
    log;
    path;
    constructor(appDataDir, log = () => { }) {
        this.log = log;
        this.path = join(appDataDir, FILE_NAME);
    }
    /** What is saved. A missing or unreadable file is nothing saved, which the next reading fills in quietly. */
    read() {
        try {
            const parsed = JSON.parse(readFileSync(this.path, "utf8"));
            const seen = {};
            if (parsed?.seen && typeof parsed.seen === "object" && !Array.isArray(parsed.seen)) {
                for (const [key, at] of Object.entries(parsed.seen))
                    seen[key] = typeof at === "string" ? at : "";
            }
            const seeded = new Set(Array.isArray(parsed?.seededProviders) ? parsed.seededProviders.filter(isProvider) : []);
            return { seen, seeded };
        }
        catch {
            return { seen: {}, seeded: new Set() };
        }
    }
    write(seen, seeded) {
        const file = { seen, seededProviders: MODEL_DEFAULTS_HARNESSES.filter((provider) => seeded.has(provider)) };
        replaceFileAtomicSync(this.path, JSON.stringify(file, null, 2), { ensureDir: true });
    }
    /**
     * The models in the CLIs' lists that nobody has marked seen.
     *
     * The first clean, non-empty list read for a provider is taken as seen whole and announces nothing:
     * a new install, a provider signed in to later, and an install from before this file existed would
     * otherwise announce every model they have. An empty list and a built-in list standing in for a
     * failed read prove nothing about what the CLI offers, so they neither announce nor count as that
     * first reading.
     */
    reconcile(harnesses, now = new Date().toISOString()) {
        const { seen, seeded } = this.read();
        const unseen = [];
        let changed = false;
        for (const provider of MODEL_DEFAULTS_HARNESSES) {
            const harness = harnesses[provider];
            if (!harness || harness.models.length === 0 || (harness.source === "static" && harness.error !== null))
                continue;
            const first = !seeded.has(provider);
            for (const model of harness.models) {
                const key = seenModelKey(provider, model.id);
                if (Object.prototype.hasOwnProperty.call(seen, key))
                    continue;
                if (first)
                    seen[key] = now;
                else
                    unseen.push({ provider, id: model.id, label: model.label });
            }
            if (first) {
                seeded.add(provider);
                changed = true;
            }
        }
        if (changed) {
            try {
                this.write(seen, seeded);
            }
            catch (error) {
                // Not saved: the same reading is taken as the first one again next time, and still announces nothing.
                this.log(`[models] the seen models could not be saved: ${String(error)}`);
            }
        }
        return unseen;
    }
    /** Stops announcing these models. Throws when the file cannot be replaced, so the page can say so. */
    markSeen(models, now = new Date().toISOString()) {
        if (models.length === 0)
            return;
        const { seen, seeded } = this.read();
        for (const { provider, id } of models) {
            const key = seenModelKey(provider, id);
            if (!Object.prototype.hasOwnProperty.call(seen, key))
                seen[key] = now;
        }
        this.write(seen, seeded);
    }
}
//# sourceMappingURL=seen-models.js.map