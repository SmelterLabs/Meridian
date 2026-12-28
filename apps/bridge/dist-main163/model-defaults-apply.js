import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";
import { effortOptionsForModel, isModelSelectable, normalizePersistedModel, } from "./model-defaults-policy.js";
export const MODEL_CHANGES_FILENAME = "model-changes.json";
export const MODEL_CHANGES_CAP = 50;
export class ModelChangeApplyError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "ModelChangeApplyError";
        this.code = code;
    }
}
function normalized(harness, model) {
    return normalizePersistedModel(harness, model);
}
function cloneProfiles(doc) {
    return doc.profiles.map((p) => ({
        ...p,
        capabilities: [...p.capabilities],
        limits: { ...p.limits },
    }));
}
function defaultProfileIndex(profiles, harness) {
    const byId = profiles.findIndex((p) => p.id === harness);
    if (byId >= 0)
        return byId;
    return profiles.findIndex((p) => p.harness === harness);
}
function addReport(reports, entry) {
    if (entry.profiles === 0)
        return;
    const existing = reports.find((r) => r.harness === entry.harness && r.from === entry.from && r.to === entry.to && r.reason === entry.reason);
    if (existing) {
        // Replace the merged line (reports are readonly-shaped objects by convention).
        const idx = reports.indexOf(existing);
        reports[idx] = {
            ...existing,
            profiles: existing.profiles + entry.profiles,
        };
        return;
    }
    reports.push(entry);
}
export function planModelChanges(input) {
    const { inventory, at } = input;
    if (input.setDefault !== null) {
        const { harness, model, effort } = input.setDefault;
        if (!isModelSelectable(harness, model, inventory)) {
            return { code: "model_not_selectable" };
        }
        if (!effortOptionsForModel(harness, model, inventory).includes(effort)) {
            return { code: "effort_not_supported" };
        }
    }
    const profiles = cloneProfiles(input.profiles);
    const reports = [];
    // 1. Supersessions first.
    for (const sup of input.supersessions) {
        const harness = sup.harness;
        const fromNorm = normalized(harness, sup.from);
        const toNorm = normalized(harness, sup.to);
        if (fromNorm === toNorm)
            continue;
        let profileCount = 0;
        for (let i = 0; i < profiles.length; i++) {
            const profile = profiles[i];
            if (profile.harness !== harness)
                continue;
            if (normalized(harness, profile.model) !== fromNorm)
                continue;
            const efforts = effortOptionsForModel(harness, sup.to, inventory);
            let effort = profile.effort;
            if (effort !== null && !efforts.includes(effort)) {
                effort = efforts[0] ?? effort;
            }
            profiles[i] = { ...profile, model: sup.to, effort };
            profileCount += 1;
        }
        addReport(reports, {
            harness,
            from: sup.from,
            to: sup.to,
            reason: "superseded",
            profiles: profileCount,
            at,
        });
    }
    // 2. Default change, against the post-supersession state.
    if (input.setDefault !== null) {
        const { harness, model, effort } = input.setDefault;
        const idx = defaultProfileIndex(profiles, harness);
        const profile = profiles[idx];
        if (profile && (profile.model !== model || profile.effort !== effort)) {
            const previousModel = normalized(harness, profile.model);
            profiles[idx] = { ...profile, model, effort };
            // For an effort-only change from==to on the line; the profile count shows it.
            addReport(reports, {
                harness,
                from: previousModel,
                to: model,
                reason: "default-changed",
                profiles: 1,
                at,
            });
        }
    }
    return {
        profiles: { revision: input.profiles.revision, profiles },
        report: reports,
    };
}
function isTypedError(result) {
    return "code" in result;
}
async function writeChangesLog(appDataDir, report) {
    const existing = await readModelChanges({ appDataDir });
    const next = [...report, ...existing].slice(0, MODEL_CHANGES_CAP);
    const filePath = join(appDataDir, MODEL_CHANGES_FILENAME);
    const tmpPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    await replaceFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`, { tmpPath, ensureDir: true });
}
export async function readModelChanges(deps) {
    let raw;
    try {
        raw = await readFile(join(deps.appDataDir, MODEL_CHANGES_FILENAME), "utf8");
    }
    catch (err) {
        if (err.code === "ENOENT")
            return [];
        throw err;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return [];
    }
    if (!Array.isArray(parsed))
        return [];
    const out = [];
    for (const item of parsed) {
        if (item !== null && typeof item === "object" &&
            typeof item.harness === "string" &&
            typeof item.from === "string" &&
            typeof item.to === "string" &&
            (item.reason === "superseded" || item.reason === "default-changed") &&
            typeof item.profiles === "number" &&
            typeof item.at === "string") {
            const { harness, from, to, reason, profiles, at } = item;
            if (profiles > 0)
                out.push({ harness, from, to, reason, profiles, at });
            if (out.length >= MODEL_CHANGES_CAP)
                break;
        }
    }
    return out;
}
export async function commitModelChanges(deps, request) {
    const profilesDoc = await deps.profilesStore.getDocument();
    const planned = planModelChanges({
        profiles: profilesDoc,
        supersessions: request.supersessions,
        setDefault: request.setDefault,
        inventory: request.inventory,
        at: request.at,
    });
    if (isTypedError(planned)) {
        throw new ModelChangeApplyError(planned.code, planned.code === "model_not_selectable"
            ? `Model is not selectable for this harness: ${request.setDefault?.model ?? ""}`
            : `Effort is not supported for this model: ${request.setDefault?.effort ?? ""}`);
    }
    if (planned.report.length === 0)
        return [];
    await deps.profilesStore.save(planned.profiles.profiles, profilesDoc.revision, request.inventory);
    await writeChangesLog(deps.appDataDir, planned.report);
    return planned.report;
}
//# sourceMappingURL=model-defaults-apply.js.map