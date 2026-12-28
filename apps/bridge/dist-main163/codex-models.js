import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubChildEnv } from "./bounded-spawn.js";
import { JsonRpcStdio, fields, spawnCodex } from "./project-chat/acp.js";
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseCacheModel(value) {
    if (!isRecord(value))
        return null;
    if (typeof value.slug !== "string" ||
        typeof value.display_name !== "string" ||
        typeof value.default_reasoning_level !== "string" ||
        !Array.isArray(value.supported_reasoning_levels) ||
        (value.visibility !== "list" && value.visibility !== "hide")) {
        return null;
    }
    const supportedReasoningLevels = [];
    for (const level of value.supported_reasoning_levels) {
        if (!isRecord(level) || typeof level.effort !== "string")
            return null;
        supportedReasoningLevels.push({ effort: level.effort });
    }
    return {
        slug: value.slug,
        ...(Array.isArray(value.service_tiers) || Array.isArray(value.additional_speed_tiers)
            ? { fast: hasFastTier(value.service_tiers, value.additional_speed_tiers) } : {}),
        display_name: value.display_name,
        default_reasoning_level: value.default_reasoning_level,
        supported_reasoning_levels: supportedReasoningLevels,
        visibility: value.visibility,
    };
}
function parseCodexModelCache(value) {
    if (!isRecord(value) || typeof value.fetched_at !== "string" || !Array.isArray(value.models)) {
        return null;
    }
    if (!Number.isFinite(Date.parse(value.fetched_at)))
        return null;
    const models = [];
    for (const model of value.models) {
        const parsed = parseCacheModel(model);
        if (parsed)
            models.push(parsed);
    }
    return { fetched_at: value.fetched_at, models };
}
/** Merge already-parsed Codex cache documents without reading files or mutating inputs. */
export function mergeCodexModelCaches(inputs) {
    const models = [];
    const byId = new Map();
    let fetchedAt = "";
    let fetchedAtMs = Number.NEGATIVE_INFINITY;
    for (const input of inputs) {
        const cache = parseCodexModelCache(input.json);
        if (!cache)
            continue;
        const cacheFetchedAtMs = Date.parse(cache.fetched_at);
        if (cacheFetchedAtMs > fetchedAtMs) {
            fetchedAt = cache.fetched_at;
            fetchedAtMs = cacheFetchedAtMs;
        }
        for (const model of cache.models) {
            const existing = byId.get(model.slug);
            if (existing) {
                // Account failover must not move an opted-in turn to a route without that tier.
                if (existing.fast !== model.fast && existing.fast !== false) {
                    const ordinary = { ...existing, fast: false };
                    models[models.indexOf(existing)] = ordinary;
                    byId.set(model.slug, ordinary);
                }
                if (!existing.accounts.includes(input.accountId)) {
                    existing.accounts.push(input.accountId);
                }
                continue;
            }
            const efforts = Array.from(new Set(model.supported_reasoning_levels.map((level) => level.effort)));
            const merged = {
                id: model.slug,
                ...(model.fast !== undefined ? { fast: model.fast } : {}),
                label: model.display_name,
                efforts,
                defaultEffort: model.default_reasoning_level,
                visible: model.visibility === "list",
                accounts: [input.accountId],
            };
            byId.set(model.slug, merged);
            models.push(merged);
        }
    }
    return { fetchedAt, models };
}
/** One account's whole probe (start the CLI, `initialize`, every `model/list` page) must fit in this. */
export const CODEX_PROBE_TIMEOUT_MS = 20_000;
const CODEX_PROBE_MAX_PAGES = 8;
// Codex replaced the speed list with named service tiers. An explicit list wins.
function hasFastTier(tiers, legacy) {
    if (Array.isArray(tiers))
        return tiers.some(tier => fields(tier)?.id === "priority");
    return Array.isArray(legacy) && legacy.includes("fast");
}
function probeModelToCacheModel(value) {
    const model = fields(value);
    if (!model)
        return null;
    const slug = typeof model.model === "string" && model.model ? model.model : model.id;
    if (typeof slug !== "string" || !slug || !Array.isArray(model.supportedReasoningEfforts))
        return null;
    const levels = [];
    for (const level of model.supportedReasoningEfforts) {
        const effort = fields(level)?.reasoningEffort;
        if (typeof effort === "string")
            levels.push({ effort });
    }
    return {
        slug,
        display_name: typeof model.displayName === "string" && model.displayName ? model.displayName : slug,
        default_reasoning_level: typeof model.defaultReasoningEffort === "string" ? model.defaultReasoningEffort : "",
        supported_reasoning_levels: levels,
        ...(Array.isArray(model.serviceTiers) ? { service_tiers: model.serviceTiers } : {}),
        ...(Array.isArray(model.additionalSpeedTiers) ? { additional_speed_tiers: model.additionalSpeedTiers } : {}),
        visibility: model.hidden === true ? "hide" : "list",
    };
}
/**
 * Ask the installed Codex CLI what models one account has: `codex app-server`, `initialize`, then
 * `model/list` (hidden models included, every page), and the child is ended as soon as the answer is read.
 * The CLI sends its own version to the model service and rewrites the home's `models_cache.json`, so a
 * cache left by an older Codex on the same PC is replaced, not read. Rejects on a CLI that cannot start,
 * answers with an error or takes longer than `timeoutMs` in all.
 */
export async function probeCodexModels(home, options = {}) {
    const timeoutMs = options.timeoutMs ?? CODEX_PROBE_TIMEOUT_MS;
    const env = {
        ...scrubChildEnv(options.env ?? process.env, { stripHarnessNesting: true }),
        CODEX_HOME: home,
    };
    const child = options.spawnAppServer
        ? options.spawnAppServer(home, env)
        : spawnCodex(home, env);
    const rpc = new JsonRpcStdio(child, () => { }, () => { }, () => { }, "Codex");
    let timedOut = false;
    const deadline = setTimeout(() => {
        timedOut = true;
        rpc.close();
    }, timeoutMs);
    try {
        await rpc.request("initialize", {
            clientInfo: { name: "meridian", version: "0.1.0" },
            capabilities: { experimentalApi: true },
        }, timeoutMs + 1_000);
        rpc.notify("initialized", {});
        const models = [];
        let cursor = null;
        for (let page = 0; page < CODEX_PROBE_MAX_PAGES; page += 1) {
            const result = fields(await rpc.request("model/list", { includeHidden: true, limit: 100, ...(cursor ? { cursor } : {}) }, timeoutMs + 1_000));
            if (!result || !Array.isArray(result.data))
                throw new Error("Codex returned no model list.");
            for (const entry of result.data) {
                const model = probeModelToCacheModel(entry);
                if (model)
                    models.push(model);
            }
            cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
            if (!cursor)
                break;
        }
        if (models.length === 0)
            throw new Error("Codex returned no models.");
        return { fetched_at: (options.now?.() ?? new Date()).toISOString(), models };
    }
    catch (error) {
        throw timedOut ? new Error("Codex model probe timed out.") : error;
    }
    finally {
        clearTimeout(deadline);
        rpc.close();
        await rpc.exited;
    }
}
/**
 * Reads every currently bound Codex account's models afresh for each request: from `models_cache.json`,
 * or with `live`, from the installed CLI itself, falling back to that account's cache when the CLI
 * cannot be asked.
 */
export class CodexModelsLoader {
    options;
    warnedAccounts = new Set();
    log;
    readTextFile;
    probe;
    constructor(options) {
        this.options = options;
        this.log = options.log ?? ((message) => console.warn(message));
        this.readTextFile = options.readTextFile ?? readFile;
        this.probe = options.probe ?? ((home) => probeCodexModels(home));
    }
    async load(options = {}) {
        const accounts = await this.options.accountManager.getAccounts();
        const homes = [];
        for (const account of accounts) {
            if (account.provider !== "codex")
                continue;
            const home = this.options.accountBindings?.resolve(account.id);
            if (home)
                homes.push({ accountId: account.id, home });
        }
        // Accounts are asked side by side (a cold CLI start takes seconds), and merged in account order.
        const read = await Promise.all(homes.map(async ({ accountId, home }) => {
            if (options.live) {
                try {
                    const json = await this.probe(home);
                    if (parseCodexModelCache(json))
                        return { accountId, json };
                    this.log(`Codex CLI gave no model list for account ${accountId}; using its models cache.`);
                }
                catch (error) {
                    this.log(`Codex CLI model probe failed for account ${accountId} (${error instanceof Error ? error.message : String(error)}); using its models cache.`);
                }
            }
            try {
                const text = await this.readTextFile(join(home, "models_cache.json"), "utf8");
                const json = JSON.parse(text);
                if (!parseCodexModelCache(json))
                    throw new Error("invalid cache shape");
                return { accountId, json };
            }
            catch {
                if (!this.warnedAccounts.has(accountId)) {
                    this.warnedAccounts.add(accountId);
                    this.log(`Codex models cache unavailable for account ${accountId}.`);
                }
                return null;
            }
        }));
        const inputs = read.filter((input) => input !== null);
        if (inputs.length === 0) {
            return { status: 503, body: { error: "no Codex models cache found" } };
        }
        return { status: 200, body: mergeCodexModelCaches(inputs) };
    }
}
//# sourceMappingURL=codex-models.js.map