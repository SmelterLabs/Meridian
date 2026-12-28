/**
 * What Meridian decides for a person when it starts an AI tool: whether the tool's approval
 * prompts are answered for them, and whether API keys and tokens in the environment reach the tool. Each differs from one person to the next, so
 * each is a setting, saved in `tool-settings.json` in the Bridge's data folder.
 *
 * Until something is saved, every tool asks the person and nothing is answered for them. Keys stay removed, which is what every version has done.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { mayExist } from "./earlier-install.js";
export const TOOL_IDS = ["claude", "codex", "antigravity", "grok", "opencode", "muse"];
const FILE_NAME = "tool-settings.json";
function everyTool(mode) {
    return Object.fromEntries(TOOL_IDS.map((id) => [id, mode]));
}
/** A new install: every tool asks, and nothing is answered for the person. */
export const NEW_INSTALL_TOOL_SETTINGS = {
    approvals: everyTool("ask"),
    passApiKeys: false,
};
/** What every version before these settings did: approve everything. */
export const EARLIER_TOOL_SETTINGS = {
    approvals: everyTool("auto"),
    passApiKeys: false,
};
export class ToolSettingsError extends Error {
}
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** A stored document read leniently: anything missing or unknown falls back to the new-install value. */
function fromStored(value) {
    const stored = isRecord(value) ? value : {};
    const approvals = isRecord(stored.approvals) ? stored.approvals : {};
    return {
        approvals: Object.fromEntries(TOOL_IDS.map((id) => [
            id, approvals[id] === "auto" ? "auto" : approvals[id] === "ask" ? "ask" : NEW_INSTALL_TOOL_SETTINGS.approvals[id],
        ])),
        passApiKeys: stored.passApiKeys === true,
    };
}
/** A change a person asked for, checked strictly: an unknown tool, key or value refuses the whole change. */
function checkUpdate(value) {
    if (!isRecord(value))
        throw new ToolSettingsError("Send an object with the settings to change.");
    for (const key of Object.keys(value)) {
        if (key !== "approvals" && key !== "passApiKeys") {
            throw new ToolSettingsError(`Unknown setting: ${key.slice(0, 64)}`);
        }
    }
    const update = {};
    if (value.approvals !== undefined) {
        if (!isRecord(value.approvals))
            throw new ToolSettingsError("approvals must be an object of tool to \"ask\" or \"auto\".");
        update.approvals = {};
        for (const [tool, mode] of Object.entries(value.approvals)) {
            if (!TOOL_IDS.includes(tool))
                throw new ToolSettingsError(`Unknown tool: ${tool.slice(0, 64)}`);
            if (mode !== "ask" && mode !== "auto")
                throw new ToolSettingsError(`The setting for ${tool} must be "ask" or "auto".`);
            update.approvals[tool] = mode;
        }
    }
    if (value.passApiKeys !== undefined) {
        if (typeof value.passApiKeys !== "boolean")
            throw new ToolSettingsError("passApiKeys must be true or false.");
        update.passApiKeys = value.passApiKeys;
    }
    return update;
}
export class ToolSettingsStore {
    path;
    cached = null;
    constructor(appDataDir) {
        this.path = join(appDataDir, FILE_NAME);
    }
    read() {
        try {
            return JSON.parse(readFileSync(this.path, "utf8"));
        }
        catch {
            return undefined;
        }
    }
    write(settings) {
        replaceFileAtomicSync(this.path, JSON.stringify(settings, null, 2), { ensureDir: true });
        this.cached = settings;
        return settings;
    }
    /** The settings in force. Read once and kept: this is asked on every permission request and every start. */
    get() {
        this.cached ??= fromStored(this.read());
        return this.cached;
    }
    /** True when Meridian approves this tool's requests for the person. */
    autoApproves(tool) {
        return this.get().approvals[tool] === "auto";
    }
    /** Apply a change and save it. Throws `ToolSettingsError` with a sentence; nothing is saved then. */
    set(value) {
        const update = checkUpdate(value);
        const current = this.get();
        return this.write({
            approvals: { ...current.approvals, ...update.approvals },
            passApiKeys: update.passApiKeys ?? current.passApiKeys,
        });
    }
    /**
     * Run at an install's first start with these settings. One from before them approved everything, so that
     * is saved as its setting and it behaves as it did.
     * A new install, and any install that already has a settings file, is left alone. Returns true
     * when the earlier behaviour was saved.
     */
    keepEarlierBehaviour(existingInstall) {
        if (!existingInstall || mayExist(this.path))
            return false;
        this.write(EARLIER_TOOL_SETTINGS);
        return true;
    }
}
//# sourceMappingURL=tool-settings.js.map