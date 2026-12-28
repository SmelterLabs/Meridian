import { fields, limitedString } from "../project-chat/acp.js";
import { tokenCount } from "./tokens.js";
/** A counter a CLI may leave out counts as zero; one it sends malformed makes the reading unusable. */
const optional = (value) => value === undefined || value === null ? 0 : tokenCount(value) ? value : undefined;
/** A window of zero is a CLI saying it does not know, not a model with no room. */
const windowSize = (value) => (tokenCount(value) && value > 0 ? value : null);
/** Uncached input, cache read and cache write of one request, reported apart (Claude, Grok). */
function requestReading(input, cacheRead, cacheWrite, window) {
    const read = optional(cacheRead);
    const write = optional(cacheWrite);
    if (!tokenCount(input) || read === undefined || write === undefined)
        return null;
    return { used: input + read + write, window, basis: "request", input, cacheRead: read, cacheWrite: write };
}
/** Claude Code: `message.usage` of an `assistant` frame. The caller passes main-loop frames only; a
 *  subagent's request fills the subagent's window, not this session's. */
export function claudeRequestContext(usage, window = null) {
    const raw = fields(usage);
    if (!raw)
        return null;
    return requestReading(raw.input_tokens, raw.cache_read_input_tokens, raw.cache_creation_input_tokens, window);
}
/** Claude Code: the window of `model` in a `result` frame's `modelUsage`. The map also lists the models
 *  subagents ran on, so an entry is taken only when it is the session's model, or the only one there. */
export function claudeContextWindow(modelUsage, model) {
    const map = fields(modelUsage);
    if (!map)
        return null;
    const entries = Object.entries(map).map(([id, value]) => [id, fields(value)]);
    const named = model
        ? entries.find(([id, value]) => id === model || value?.canonicalModel === model)
        : undefined;
    const chosen = named ?? (entries.length === 1 ? entries[0] : undefined);
    return windowSize(chosen?.[1]?.contextWindow);
}
/** Codex: `tokenUsage` of `thread/tokenUsage/updated`. `last` is the latest response; its `inputTokens`
 *  already includes what was read from and written to the cache. */
export function codexContext(tokenUsage) {
    const usage = fields(tokenUsage);
    const last = fields(usage?.last);
    if (!last || !tokenCount(last.inputTokens))
        return null;
    const read = optional(last.cachedInputTokens);
    const write = optional(last.cacheWriteInputTokens);
    const reading = { used: last.inputTokens, window: windowSize(usage?.modelContextWindow), basis: "request" };
    // The parts are given only when they fit inside the total they are parts of.
    if (read !== undefined && write !== undefined && read + write <= last.inputTokens) {
        reading.input = last.inputTokens - read - write;
        reading.cacheRead = read;
        reading.cacheWrite = write;
    }
    return reading;
}
/** Agent Client Protocol: a `usage_update` session update, the agent's own gauge of its context. */
export function acpGaugeContext(update) {
    const raw = fields(update);
    if (!raw || raw.sessionUpdate !== "usage_update" || !tokenCount(raw.used))
        return null;
    return { used: raw.used, window: windowSize(raw.size), basis: "gauge" };
}
/** Grok: `usage` of a `response_completed` session notification, one per model response. */
export function grokRequestContext(update, window = null) {
    const raw = fields(update);
    if (!raw || raw.sessionUpdate !== "response_completed")
        return null;
    const usage = fields(raw.usage);
    if (!usage)
        return null;
    return requestReading(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens, window);
}
/** Grok's model list (`models` of `session/new`, and `_x.ai/models/update`): the current model and every
 *  model's context window. */
export class GrokModelWindows {
    current = "";
    windows = new Map();
    update(models) {
        const raw = fields(models);
        if (!raw)
            return;
        if (limitedString(raw.currentModelId, 256))
            this.current = raw.currentModelId;
        if (!Array.isArray(raw.availableModels))
            return;
        for (const value of raw.availableModels.slice(0, 128)) {
            const model = fields(value);
            const size = windowSize(fields(model?._meta)?.totalContextTokens);
            if (limitedString(model?.modelId, 256) && size !== null)
                this.windows.set(model.modelId, size);
        }
    }
    /** `model_changed` session notification. */
    select(modelId) {
        if (limitedString(modelId, 256))
            this.current = modelId;
    }
    window() {
        return this.windows.get(this.current) ?? null;
    }
}
/**
 * The window each model was last reported with, so a reading that arrives without one can still be drawn.
 *
 * Claude Code names the window only when a reply ends, and a task's first reply can run for a long time. Until
 * then the reading takes the window this CLI last reported for the same model id, marked `windowAssumed`.
 * A window is only ever one a CLI reported; a model nobody has reported yet has none.
 */
export class KnownContextWindows {
    windows = new Map();
    remember(model, window) {
        if (model && typeof window === "number" && window > 0)
            this.windows.set(model, window);
    }
    /** Stamp a driver's reading for `model`, filling a missing window from what is remembered. */
    stamp(reading, model, now = new Date()) {
        const stamped = { ...reading, model, at: now.toISOString() };
        if (reading.window !== null) {
            this.remember(model, reading.window);
            return stamped;
        }
        const known = this.windows.get(model);
        return known === undefined ? stamped : { ...stamped, window: known, windowAssumed: true };
    }
}
/** A context reading read back from the saved session index; anything malformed is no reading. */
export function parseContextUsage(value) {
    const raw = fields(value);
    if (!raw || !tokenCount(raw.used) || (raw.basis !== "request" && raw.basis !== "gauge"))
        return undefined;
    if (!limitedString(raw.model, 512) || !limitedString(raw.at, 64))
        return undefined;
    if (raw.window !== null && windowSize(raw.window) === null)
        return undefined;
    const reading = {
        used: raw.used, window: raw.window === null ? null : raw.window, basis: raw.basis, model: raw.model, at: raw.at,
    };
    if (raw.windowAssumed === true && reading.window !== null)
        reading.windowAssumed = true;
    for (const part of ["input", "cacheRead", "cacheWrite"]) {
        if (tokenCount(raw[part]))
            reading[part] = raw[part];
    }
    return reading;
}
//# sourceMappingURL=context-usage.js.map