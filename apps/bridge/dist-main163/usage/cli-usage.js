import { fields } from "../project-chat/acp.js";
import { addCounts, tokenCount } from "./tokens.js";
/** Normalize the provider's final usage object. Missing counters stay unknown. */
export function turnCounts(raw) {
    const usage = fields(raw);
    if (!usage)
        return null;
    const input = usage.inputTokens ?? usage.input_tokens ?? null;
    const output = usage.outputTokens ?? usage.output_tokens ?? null;
    const cached = usage.cachedInputTokens ?? usage.cachedReadTokens ?? usage.cache_read_input_tokens ?? null;
    const created = usage.cache_creation_input_tokens ?? 0;
    if (![input, output, cached].every((value) => value === null || tokenCount(value)) || !tokenCount(created))
        return null;
    // Claude reports uncached input separately from cache reads and writes. Codex includes both.
    let inclusive = tokenCount(input)
        ? input + created + (tokenCount(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0)
        : null;
    const total = usage.totalTokens ?? usage.total_tokens ??
        (inclusive !== null && tokenCount(output) ? inclusive + output : null);
    if (!tokenCount(total) || (inclusive !== null && inclusive > total) || (tokenCount(output) && output > total))
        return null;
    // Some ACP agents separate cache reads and writes. Fold those in only when the reported
    // total reconciles exactly, without counting them twice on agents with inclusive input.
    const cacheWrite = usage.cachedWriteTokens ?? 0;
    const thought = usage.thoughtTokens ?? 0;
    if (inclusive !== null && tokenCount(output) && tokenCount(cacheWrite) && tokenCount(thought)
        && (tokenCount(usage.cachedReadTokens) || tokenCount(usage.cachedWriteTokens))) {
        const cache = (tokenCount(usage.cachedReadTokens) ? usage.cachedReadTokens : 0) + cacheWrite;
        if (total === inclusive + output + thought + cache)
            inclusive += cache;
    }
    return {
        input: inclusive, output: tokenCount(output) ? output : null,
        cached: tokenCount(cached) ? cached : null, total,
    };
}
/** Codex's total includes prior turns, even on resume. Each new total identifies one last response. */
export class CodexTurnUsage {
    previousTotal;
    counts = null;
    turnId = "";
    update(turnId, raw, active) {
        const usage = fields(raw);
        const total = fields(usage?.total)?.totalTokens;
        if (tokenCount(total)) {
            if (total === this.previousTotal)
                return;
            this.previousTotal = total;
        }
        if (!active)
            return;
        const last = turnCounts(usage?.last);
        if (!last)
            return;
        if (this.turnId !== turnId)
            this.counts = null;
        this.turnId = turnId;
        this.counts = addCounts(this.counts, last);
    }
    finish(turnId) {
        const result = turnId === this.turnId ? this.counts : null;
        this.counts = null;
        return result;
    }
}
//# sourceMappingURL=cli-usage.js.map