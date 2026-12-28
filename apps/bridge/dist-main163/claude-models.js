import { spawn } from "node:child_process";
import { join } from "node:path";
import { probeChildEnvironment } from "./account-auth.js";
import { killProcessTree, scrubChildEnv, } from "./bounded-spawn.js";
import { defaultFileSystem } from "./cli-update-providers.js";
export const CLAUDE_MODELS_TIMEOUT_MS = 30_000;
export const CLAUDE_MODELS_MAX_OUTPUT_BYTES = 512 * 1024;
export const CLAUDE_MODELS_PROBE_ARGS = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--setting-sources",
    "",
    "--strict-mcp-config",
];
export const CLAUDE_MODELS_INIT_STDIN = JSON.stringify({
    type: "control_request",
    request_id: "meridian-models-init",
    request: { subtype: "initialize" },
}) + "\n";
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const HARNESS_NESTING_ENV_NAMES = new Set([
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_AGENT_SDK",
    "CODEX_SHELL",
    "ANTIGRAVITY_AGENT",
]);
function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function stripNestingEnv(env) {
    const next = { ...env };
    for (const key of Object.keys(next)) {
        const upper = key.toUpperCase();
        if (HARNESS_NESTING_ENV_NAMES.has(upper) || upper.startsWith("MERIDIAN_")) {
            delete next[key];
        }
    }
    return next;
}
function parseEffortLevels(raw) {
    if (!Array.isArray(raw))
        return null;
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        if (typeof item !== "string")
            continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed))
            continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out.length > 0 ? out : null;
}
function extractModelId(entry, allowDefaultValue) {
    const resolved = typeof entry.resolvedModel === "string" ? entry.resolvedModel.trim() : "";
    if (resolved && !/\s/.test(resolved))
        return resolved;
    const value = typeof entry.value === "string" ? entry.value.trim() : "";
    if (!value || /\s/.test(value))
        return null;
    if (!allowDefaultValue && value === "default")
        return null;
    return value;
}
function extractModelLabel(id, entry, isDefaultRow) {
    if (isDefaultRow)
        return id;
    const display = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
    if (!display)
        return id;
    // Unsigned probes report bare family names like "Opus" for versioned ids such as
    // "claude-opus-5-6"; fall back to the id so the display formatter preserves the version.
    if (/\d/.test(id) && !/\d/.test(display))
        return id;
    return display;
}
/**
 * Parse Claude Code's `stream-json` `initialize` control_response into inventory models.
 * Keeps non-overflow models in CLI order, resolving aliases like `opus`/`sonnet` through
 * `resolvedModel`, and deduplicating the `default` pointer against concrete entries.
 */
export function parseClaudeInitializeModels(stdout) {
    const clean = stdout.replace(ANSI_ESCAPE_RE, "");
    const lines = clean.split(/\r?\n/);
    let rawModels = null;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("{"))
            continue;
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (!isPlainObject(parsed) || parsed.type !== "control_response")
            continue;
        const outer = parsed.response;
        if (!isPlainObject(outer) || outer.subtype === "error")
            continue;
        const inner = outer.response;
        if (isPlainObject(inner) && Array.isArray(inner.models)) {
            rawModels = inner.models;
            break;
        }
    }
    if (!rawModels)
        return [];
    const models = [];
    const seen = new Set();
    const deferredDefaults = [];
    for (const item of rawModels) {
        if (!isPlainObject(item) || item.overflow === true)
            continue;
        const value = typeof item.value === "string" ? item.value.trim() : "";
        if (value === "default") {
            deferredDefaults.push(item);
            continue;
        }
        const id = extractModelId(item, false);
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        models.push({
            id,
            label: extractModelLabel(id, item, false),
            efforts: parseEffortLevels(item.supportedEffortLevels),
        });
    }
    for (const item of deferredDefaults) {
        const id = extractModelId(item, false);
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        models.push({
            id,
            label: extractModelLabel(id, item, true),
            efforts: parseEffortLevels(item.supportedEffortLevels),
        });
    }
    return models;
}
/** Merge live Claude model lists across accounts in account order without mutating inputs. */
export function mergeClaudeModelLists(lists) {
    const out = [];
    const byId = new Map();
    for (const list of lists) {
        for (const model of list) {
            const existing = byId.get(model.id);
            if (!existing) {
                const copy = {
                    id: model.id,
                    label: model.label,
                    efforts: model.efforts ? [...model.efforts] : null,
                };
                byId.set(model.id, copy);
                out.push(copy);
                continue;
            }
            if (existing.label === existing.id && model.label !== model.id) {
                existing.label = model.label;
            }
            if (existing.efforts === null && model.efforts !== null) {
                existing.efforts = [...model.efforts];
            }
        }
    }
    return out;
}
export function resolveClaudeProbeExecutable(platform, env) {
    if (platform === "win32") {
        const appdata = env.APPDATA?.trim();
        if (!appdata)
            return null;
        return join(appdata, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    }
    return "claude";
}
/**
 * Run a bounded process with an already-prepared environment (preserving an account's
 * `CLAUDE_CONFIG_DIR` and optional setup token from `probeChildEnvironment`).
 */
function runPreparedProcess(executable, args, options) {
    return new Promise((resolve) => {
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const stdoutChunks = [];
        const stderrChunks = [];
        let timedOut = false;
        let timer = null;
        let settled = false;
        let child;
        try {
            child = spawn(executable, [...args], {
                env: options.env,
                shell: false,
                windowsHide: true,
                stdio: ["pipe", "pipe", "pipe"],
            });
        }
        catch {
            resolve({
                exitCode: 1,
                signal: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                aborted: false,
            });
            return;
        }
        const pid = child.pid;
        if (options.timeoutMs > 0) {
            timer = setTimeout(() => {
                timedOut = true;
                if (pid)
                    killProcessTree(pid);
            }, options.timeoutMs);
            timer.unref();
        }
        child.stdin.on("error", () => { });
        child.stdin.end(options.stdin);
        child.stdout.on("data", (chunk) => {
            if (stdoutBytes >= options.maxOutputBytes)
                return;
            const remaining = options.maxOutputBytes - stdoutBytes;
            const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
            stdoutChunks.push(slice);
            stdoutBytes += slice.length;
        });
        child.stderr.on("data", (chunk) => {
            if (stderrBytes >= options.maxOutputBytes)
                return;
            const remaining = options.maxOutputBytes - stderrBytes;
            const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
            stderrChunks.push(slice);
            stderrBytes += slice.length;
        });
        const finish = (exitCode, signal) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            resolve({
                exitCode,
                signal,
                stdout: Buffer.concat(stdoutChunks).toString("utf8"),
                stderr: Buffer.concat(stderrChunks).toString("utf8"),
                timedOut,
                aborted: false,
            });
        };
        child.once("error", () => finish(1, null));
        child.once("close", (code, signal) => finish(code, signal));
    });
}
export async function probeClaudeModels(target = {}, options = {}) {
    const platform = options.platform ?? process.platform;
    const baseEnv = options.env ?? process.env;
    const fs = options.fs ?? defaultFileSystem;
    const timeoutMs = options.timeoutMs ?? CLAUDE_MODELS_TIMEOUT_MS;
    const executable = resolveClaudeProbeExecutable(platform, baseEnv);
    if (!executable) {
        return { ok: false, error: "Claude CLI executable not found" };
    }
    if (platform === "win32") {
        let exists = false;
        try {
            exists = await fs.fileExists(executable);
        }
        catch {
            exists = false;
        }
        if (!exists) {
            return { ok: false, error: "Claude CLI executable not found" };
        }
    }
    const childEnv = target.home !== undefined
        ? stripNestingEnv(probeChildEnvironment("claude", target.home, baseEnv, target.accountId ?? "claude_personal"))
        : scrubChildEnv(baseEnv, { stripHarnessNesting: true });
    try {
        const result = options.runner
            ? await options.runner(executable, CLAUDE_MODELS_PROBE_ARGS, {
                stdin: CLAUDE_MODELS_INIT_STDIN,
                env: childEnv,
                timeoutMs,
                maxOutputBytes: CLAUDE_MODELS_MAX_OUTPUT_BYTES,
            })
            : await runPreparedProcess(executable, CLAUDE_MODELS_PROBE_ARGS, {
                stdin: CLAUDE_MODELS_INIT_STDIN,
                env: childEnv,
                timeoutMs,
                maxOutputBytes: CLAUDE_MODELS_MAX_OUTPUT_BYTES,
            });
        if (result.timedOut) {
            return { ok: false, error: "Claude CLI timed out" };
        }
        if (result.aborted) {
            return { ok: false, error: "Claude CLI aborted" };
        }
        if (result.exitCode !== 0) {
            return { ok: false, error: "Claude CLI failed" };
        }
        const models = parseClaudeInitializeModels(result.stdout);
        if (models.length === 0) {
            return { ok: false, error: "Claude CLI returned no models" };
        }
        return { ok: true, models };
    }
    catch {
        return { ok: false, error: "Claude CLI failed" };
    }
}
/**
 * Reads the installed Claude CLI's supported models across bound Claude accounts
 * (or the ambient environment when no Claude account is bound yet).
 */
export class ClaudeModelsLoader {
    options;
    log;
    probe;
    constructor(options) {
        this.options = options;
        this.log = options.log ?? ((message) => console.warn(message));
        this.probe =
            options.probe ??
                ((target) => probeClaudeModels(target, {
                    ...(options.platform !== undefined ? { platform: options.platform } : {}),
                    ...(options.env !== undefined ? { env: options.env } : {}),
                    ...(options.fs !== undefined ? { fs: options.fs } : {}),
                    ...(options.runner !== undefined ? { runner: options.runner } : {}),
                }));
    }
    async load() {
        let targets = [];
        try {
            const accounts = await this.options.accountManager.getAccounts();
            for (const account of accounts) {
                if (account.provider !== "claude")
                    continue;
                const home = this.options.accountBindings?.resolve(account.id);
                if (home)
                    targets.push({ accountId: account.id, home });
            }
        }
        catch {
            // Fall back to a single ambient probe if the account roster cannot be read.
        }
        if (targets.length === 0) {
            return this.probe({});
        }
        const results = await Promise.all(targets.map(async (target) => {
            try {
                return await this.probe(target);
            }
            catch {
                this.log(`Claude CLI model probe failed for account ${target.accountId ?? "default"}.`);
                return { ok: false, error: "Claude CLI failed" };
            }
        }));
        const lists = [];
        let firstError = null;
        for (const result of results) {
            if (result.ok) {
                if (result.models.length > 0)
                    lists.push(result.models);
            }
            else if (firstError === null) {
                firstError = result.error;
            }
        }
        if (lists.length === 0) {
            return { ok: false, error: firstError ?? "Claude CLI returned no models" };
        }
        return { ok: true, models: mergeClaudeModelLists(lists) };
    }
}
//# sourceMappingURL=claude-models.js.map