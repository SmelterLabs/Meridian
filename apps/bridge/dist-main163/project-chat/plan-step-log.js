import { fields, limitedString } from "./acp.js";
import { MAX_MESSAGE, parsePersistedMessages } from "./store.js";
/** A step log keeps the newest rows of an attempt, within both of these. */
export const MAX_STEP_LOG_MESSAGES = 200;
export const MAX_STEP_LOG_CHARS = 512 * 1024;
/** The closing reply kept as a step's `summary`. */
export const MAX_STEP_SUMMARY = 2000;
/** The part of the closing reply quoted in the transcript when a parallel step is merged. */
export const MAX_STEP_NOTICE_SUMMARY = 280;
const MAX_SENT_PROMPT = 256 * 1024;
const MAX_STEP_ERROR = 1024;
/** Shortens `text` to at most `max` characters plus an ellipsis, ending on a whole word. */
export function truncateAtWord(text, max) {
    const trimmed = text.trim();
    if (trimmed.length <= max)
        return trimmed;
    let cut = trimmed.slice(0, max);
    // Only back up to a word boundary when the cut landed inside a word.
    if (!/\s/.test(trimmed[max])) {
        const boundary = cut.search(/\s\S*$/);
        if (boundary > max / 2)
            cut = cut.slice(0, boundary);
        else if (/[\uD800-\uDBFF]$/.test(cut))
            cut = cut.slice(0, -1);
    }
    return `${cut.replace(/[\s,;:([{\-–—]+$/u, "")}…`;
}
/** The closing reply of an attempt: its last assistant row that says anything. */
export function planStepClosingReply(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role === "assistant" && message.text.trim())
            return message.text.trim();
    }
    return "";
}
/** The transcript line for a parallel step that finished and was merged: one sentence, then the step's
 *  closing reply on its own line as running text, cut at a word boundary. */
export function planStepMergedNotice(stepNumber, total, title, closingReply) {
    const snippet = truncateAtWord(closingReply.replace(/\s+/g, " "), MAX_STEP_NOTICE_SUMMARY);
    return `Step ${stepNumber}/${total} (${title}) finished and merged.${snippet ? `\n${snippet}` : ""}`;
}
/** Records one running step attempt: the rows a transcript would show for it, bounded. */
export class PlanStepRecorder {
    log;
    /** When the log was last written to disk (ms), for throttling saves while the step runs. */
    savedAt = 0;
    rows = new Map();
    replyIds = new Map();
    constructor(init) {
        this.log = {
            stepId: init.stepId,
            attempt: init.attempt,
            ...(init.parallel ? { parallel: true } : {}),
            sentPrompt: init.sentPrompt.slice(0, MAX_SENT_PROMPT),
            messages: [],
            startedAt: init.startedAt,
        };
    }
    /** Takes a row the way a stream `message` event carries it: with `append`, `message.text` is only the new
     *  part. Returns what changed (to broadcast), or null when nothing did. */
    upsert(message, mode) {
        const { images: _images, files: _files, ...row } = message;
        const held = this.rows.get(row.id);
        if (!held) {
            if (!row.text && row.role === "assistant")
                return null;
            const added = { ...row, text: row.text.slice(0, MAX_MESSAGE) };
            this.rows.set(added.id, added);
            this.log.messages.push(added);
            this.trim();
            return { message: { ...added }, mode: "replace" };
        }
        if (mode === "append") {
            const slice = row.text.slice(0, Math.max(0, MAX_MESSAGE - held.text.length));
            const { text: _text, ...rest } = row;
            Object.assign(held, rest);
            if (!slice)
                return null;
            held.text += slice;
            this.trim();
            return { message: { ...held, text: slice }, mode: "append" };
        }
        Object.assign(held, row, { text: row.text.slice(0, MAX_MESSAGE) });
        this.trim();
        return { message: { ...held }, mode: "replace" };
    }
    /** A reply delta straight from a CLI driver (a parallel step has no transcript of its own to mirror). */
    delta(replyKey, text, mode, model) {
        let id = this.replyIds.get(replyKey);
        if (!id) {
            if (this.replyIds.size >= MAX_STEP_LOG_MESSAGES * 4)
                return null;
            id = `${this.log.stepId}:${this.log.attempt}:reply-${this.replyIds.size + 1}`;
            this.replyIds.set(replyKey, id);
        }
        return this.upsert({ id, role: "assistant", text, model }, mode);
    }
    /** Ends the attempt: nothing is running any more, whatever the rows last said. */
    finish(outcome, finishedAt, error) {
        for (const message of this.log.messages) {
            if (message.role === "tool" && (message.status === "running" || message.status === "pending")) {
                message.status = "interrupted";
            }
        }
        this.log.outcome = outcome;
        this.log.finishedAt = finishedAt;
        const summary = truncateAtWord(planStepClosingReply(this.log.messages), MAX_STEP_SUMMARY);
        if (summary)
            this.log.summary = summary;
        if (outcome === "failed" && error)
            this.log.error = error.slice(0, MAX_STEP_ERROR);
    }
    trim() {
        const { messages } = this.log;
        let chars = 0;
        for (const message of messages)
            chars += message.text.length;
        while (messages.length > 1 && (messages.length > MAX_STEP_LOG_MESSAGES || chars > MAX_STEP_LOG_CHARS)) {
            const dropped = messages.shift();
            chars -= dropped.text.length;
            this.rows.delete(dropped.id);
            this.log.truncated = true;
        }
    }
}
/** Reads a step log file's content. A log found on disk is never running: an attempt that was cut off by
 *  the Bridge stopping reads as interrupted. */
export function readPersistedPlanStepLog(raw) {
    const obj = fields(raw);
    if (!obj || !limitedString(obj.stepId, 64) || typeof obj.sentPrompt !== "string")
        return undefined;
    if (typeof obj.attempt !== "number" || !Number.isInteger(obj.attempt) || obj.attempt < 1)
        return undefined;
    if (!limitedString(obj.startedAt, 64))
        return undefined;
    const messages = parsePersistedMessages(obj.messages)
        .slice(-MAX_STEP_LOG_MESSAGES)
        .map(({ imageOrder: _order, images: _images, files: _files, ...message }) => message);
    for (const message of messages) {
        if (message.role === "tool" && (message.status === "running" || message.status === "pending")) {
            message.status = "interrupted";
        }
    }
    const log = {
        stepId: obj.stepId,
        attempt: obj.attempt,
        sentPrompt: obj.sentPrompt.slice(0, MAX_SENT_PROMPT),
        messages,
        startedAt: obj.startedAt,
        outcome: obj.outcome === "done" || obj.outcome === "failed" ? obj.outcome : "interrupted",
    };
    if (obj.parallel === true)
        log.parallel = true;
    if (obj.truncated === true)
        log.truncated = true;
    if (limitedString(obj.finishedAt, 64))
        log.finishedAt = obj.finishedAt;
    if (typeof obj.summary === "string" && obj.summary)
        log.summary = obj.summary.slice(0, MAX_STEP_SUMMARY + 1);
    if (typeof obj.error === "string" && obj.error)
        log.error = obj.error.slice(0, MAX_STEP_ERROR);
    return log;
}
/** What the API and the stream say about a step: the plan's own facts, joined with its latest attempt's log
 *  when there is one for this very step. The plan is the authority on status, commit and error. */
export function composePlanStepLog(plan, stepIndex, log, live) {
    const step = plan.steps[stepIndex];
    if (!step)
        return undefined;
    const own = log && log.stepId === step.id ? log : undefined;
    const error = step.error ?? own?.error;
    return {
        stepIndex,
        stepId: step.id,
        title: step.title,
        status: step.status,
        prompt: step.prompt,
        ...(own ? { sentPrompt: own.sentPrompt } : {}),
        messages: own ? own.messages.map((message) => ({ ...message })) : [],
        ...(own?.summary ? { summary: own.summary } : {}),
        ...(step.commitSha ? { commitSha: step.commitSha } : {}),
        ...(error ? { error } : {}),
        live: Boolean(own) && live,
        attempt: own?.attempt ?? 0,
        ...(own?.parallel ? { parallel: true } : {}),
        ...(own?.outcome && !live ? { outcome: own.outcome } : {}),
        ...(own ? { startedAt: own.startedAt } : {}),
        ...(own?.finishedAt ? { finishedAt: own.finishedAt } : {}),
        ...(own?.truncated ? { truncated: true } : {}),
    };
}
//# sourceMappingURL=plan-step-log.js.map