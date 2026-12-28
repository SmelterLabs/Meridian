/**
 * Slice A — Bridge provider model catalog.
 *
 * Discovers the live model lineups for the three providers the OpenCode
 * harness can use — OpenCode Zen (`opencode/*`), OpenRouter
 * (`openrouter/*`), and Nous Portal (`nous/*`) — and serves them to the
 * grouped picker (Slice B1) via `GET /models/catalog`.
 *
 * Sources:
 * - OpenCode Zen: the available ids the runtime's `POST /opencode/models`
 *   reports (it runs `opencode models`; that output IS the live Zen rotation)
 *   joined with the models.dev cache (`<private home>/cache/opencode/models.json`)
 *   for labels/context windows. Cache-only free ids are NOT listed.
 * - OpenRouter: public `GET https://openrouter.ai/api/v1/models` (no key).
 * - Nous Portal: `GET https://inference-api.nousresearch.com/v1/models`
 *   with the key from OpenCode's global `auth.json` (`nous` entry). When the
 *   entry is absent the Nous provider is `unavailable`, not an error.
 *
 * "Free" means: `pricing.prompt === 0 && pricing.completion === 0`, OR the
 * id ends with `:free` or `-free`.
 *
 * Degradation: per-provider fetch failure serves that provider's last-known
 * lists with `status: "stale"`; with no last-known the provider is
 * `status: "unavailable"` with empty lists. One provider failing never fails
 * the route. Provider payloads are stripped to the picker fields before
 * caching or returning, and the Nous key never leaves the Authorization
 * header (never in responses, the on-disk cache, logs, or errors).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { opencodeHome } from "./child-env.js";
export const MODELS_CATALOG_FILENAME = "models-catalog.json";
/** Catalog refresh window: refetch when older than 15 minutes. */
export const MODELS_CATALOG_TTL_MS = 15 * 60 * 1000;
/** Minimum interval between forced refreshes (5 s) to prevent outbound request storms. */
export const MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS = 5_000;
/** Bounded per-provider fetch timeout (10 s each). */
export const MODELS_CATALOG_FETCH_TIMEOUT_MS = 10_000;
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const NOUS_MODELS_URL = "https://inference-api.nousresearch.com/v1/models";
export const OPENCODE_ZEN_FREE_QUOTA_GROUP = "opencode-zen-free";
export const OPENROUTER_FREE_QUOTA_GROUP = "openrouter-free";
export const NOUS_FREE_QUOTA_GROUP = "nous-free";
const PROVIDER_LABELS = {
    opencode: "OpenCode Zen",
    openrouter: "OpenRouter",
    nous: "Nous Portal",
};
function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
/**
 * Free rule: explicit zero/zero pricing wins over an id suffix. A rotated id
 * still ending in `:free` is paid when the provider reports a nonzero price.
 * Use the suffix only when pricing is not provided (e.g. OpenCode CLI ids).
 */
export function isFreeModel(id, pricing) {
    if (pricing !== undefined)
        return pricing.prompt === 0 && pricing.completion === 0;
    return id.endsWith(":free") || id.endsWith("-free");
}
/**
 * Quota group derivation from the available id prefix and the free rule
 * (`$0/$0` pricing, or suffix `:free` / `-free` without pricing). Paid models
 * and unknown prefixes have no shared group.
 */
export function quotaGroupForCatalogModel(id, pricing) {
    if (!isFreeModel(id, pricing))
        return undefined;
    if (id.startsWith("opencode/"))
        return OPENCODE_ZEN_FREE_QUOTA_GROUP;
    if (id.startsWith("openrouter/"))
        return OPENROUTER_FREE_QUOTA_GROUP;
    if (id.startsWith("nous/"))
        return NOUS_FREE_QUOTA_GROUP;
    return undefined;
}
function compareModelId(a, b) {
    if (a.id < b.id)
        return -1;
    if (a.id > b.id)
        return 1;
    return 0;
}
function toFiniteNumber(value) {
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    if (typeof value === "string" && value.trim().length > 0) {
        const parsed = Number(value);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return undefined;
}
function parsePricing(raw) {
    if (!isPlainObject(raw))
        return undefined;
    const prompt = toFiniteNumber(raw.prompt);
    const completion = toFiniteNumber(raw.completion);
    if (prompt === undefined || completion === undefined)
        return undefined;
    return { prompt, completion };
}
/**
 * Strip one OpenRouter/Nous-shaped entry to the picker fields, prefixing the
 * provider-returned id with the available provider prefix. Ids are kept
 * byte-for-byte (including Nous `~`-prefixed rolling aliases) — never
 * normalised, lowercased, or trimmed. Returns null for unusable entries.
 */
function stripRemoteEntry(raw, prefix) {
    if (!isPlainObject(raw))
        return null;
    const rawId = raw.id;
    if (typeof rawId !== "string" || rawId.length === 0)
        return null;
    const id = rawId.startsWith(`${prefix}/`) ? rawId : `${prefix}/${rawId}`;
    const label = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : id;
    const model = { id, label };
    const contextLength = toFiniteNumber(raw.context_length ?? raw.contextLength);
    if (contextLength !== undefined && contextLength > 0) {
        model.contextLength = Math.floor(contextLength);
    }
    const pricing = parsePricing(raw.pricing);
    if (pricing !== undefined)
        model.pricing = pricing;
    if (Array.isArray(raw.aliases)) {
        const aliases = raw.aliases.filter((alias) => typeof alias === "string");
        if (aliases.length > 0)
            model.aliases = aliases;
    }
    return model;
}
function splitFreePaid(models) {
    const free = [];
    const paid = [];
    for (const model of models) {
        (isFreeModel(model.id, model.pricing) ? free : paid).push(model);
    }
    free.sort(compareModelId);
    paid.sort(compareModelId);
    return { free, paid };
}
function unavailableProvider(id) {
    return {
        id,
        label: PROVIDER_LABELS[id],
        status: "unavailable",
        fetchedAt: null,
        free: [],
        paid: [],
    };
}
function staleOrUnavailable(cached, id) {
    const previous = cached?.providers.find((provider) => provider.id === id);
    if (!previous || previous.fetchedAt === null)
        return unavailableProvider(id);
    return { ...previous, status: "stale" };
}
function isCatalog(value) {
    if (!isPlainObject(value))
        return false;
    if (typeof value.fetchedAt !== "string")
        return false;
    if (!Array.isArray(value.providers))
        return false;
    const ids = new Set();
    for (const provider of value.providers) {
        if (!isPlainObject(provider))
            return false;
        if (provider.id !== "opencode" &&
            provider.id !== "openrouter" &&
            provider.id !== "nous") {
            return false;
        }
        if (provider.status !== "live" &&
            provider.status !== "stale" &&
            provider.status !== "unavailable") {
            return false;
        }
        if (provider.fetchedAt !== null &&
            typeof provider.fetchedAt !== "string") {
            return false;
        }
        if (!Array.isArray(provider.free) || !Array.isArray(provider.paid)) {
            return false;
        }
        ids.add(provider.id);
    }
    return ids.size === value.providers.length;
}
async function defaultFetchJson(url, headers = {}) {
    const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(MODELS_CATALOG_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
        // The URL carries no secrets (keys travel in headers only), so it is
        // safe to name; the status is all the detail a stale marker needs.
        throw new Error(`GET ${url} failed with status ${response.status}`);
    }
    return (await response.json());
}
function defaultOpencodeHome(projectDir) {
    return opencodeHome(projectDir ?? "models-catalog");
}
/**
 * The runtime owns the `opencode` binary and its resolution; the Bridge asks
 * it for the available ids instead of spawning a second copy.
 */
async function defaultListOpencodeModels(runtime) {
    if (!runtime)
        throw new Error("runtime origin not configured");
    const response = await fetch(`${runtime.origin}/opencode/models`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${runtime.token}`,
            Origin: runtime.origin,
            "X-Meridian-Client": "cockpit",
            Accept: "application/json",
        },
        signal: AbortSignal.timeout(MODELS_CATALOG_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`POST /opencode/models failed with status ${response.status}`);
    }
    const payload = (await response.json());
    // Runtime answers 200 with an empty fallback list when the CLI could not be asked; that is not a live Zen catalog.
    if (!isPlainObject(payload) || payload.live !== true || payload.fallback !== false) {
        throw new Error("POST /opencode/models did not return a live model list");
    }
    const models = Array.isArray(payload.models) ? payload.models : null;
    if (models === null)
        throw new Error("POST /opencode/models returned no model list");
    return models
        .filter((id) => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
}
/**
 * Best-effort models.dev cache read for Zen labels/context windows. The
 * cache file holds `{ opencode: { models: { "<key>": { name, limit: {
 * context } } } } }` keyed WITHOUT the `opencode/` prefix. Missing or
 * unreadable cache degrades to derived labels — never a provider failure.
 */
async function defaultReadOpencodeModelMeta(projectDir) {
    const meta = new Map();
    let parsed;
    try {
        const raw = await readFile(join(defaultOpencodeHome(projectDir), "cache", "opencode", "models.json"), "utf8");
        parsed = JSON.parse(raw);
    }
    catch {
        return meta;
    }
    if (!isPlainObject(parsed))
        return meta;
    const provider = parsed.opencode;
    if (!isPlainObject(provider))
        return meta;
    const models = provider.models;
    if (!isPlainObject(models))
        return meta;
    for (const [key, entry] of Object.entries(models)) {
        if (!isPlainObject(entry))
            continue;
        const label = typeof entry.name === "string" && entry.name.length > 0
            ? entry.name
            : undefined;
        let contextLength;
        if (isPlainObject(entry.limit)) {
            const context = toFiniteNumber(entry.limit.context);
            if (context !== undefined && context > 0) {
                contextLength = Math.floor(context);
            }
        }
        const value = {
            ...(label !== undefined ? { label } : {}),
            ...(contextLength !== undefined ? { contextLength } : {}),
        };
        meta.set(key, value);
        meta.set(`opencode/${key}`, value);
    }
    return meta;
}
/**
 * Read the `nous` entry from OpenCode's global auth.json — the same file
 * task configurations are copied from. Absent file, absent entry, or empty key all mean
 * "no Nous key" (the provider is `unavailable`), never an error, and the key
 * is returned only to the in-memory Authorization header.
 */
async function defaultReadNousKey() {
    const userHome = (process.env.USERPROFILE ||
        process.env.HOME ||
        "").trim();
    if (userHome.length === 0)
        return undefined;
    let parsed;
    try {
        const raw = await readFile(join(userHome, ".local", "share", "opencode", "auth.json"), "utf8");
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (!isPlainObject(parsed))
        return undefined;
    const entry = parsed.nous;
    if (!isPlainObject(entry))
        return undefined;
    return typeof entry.key === "string" && entry.key.length > 0
        ? entry.key
        : undefined;
}
function deriveLabel(id) {
    const last = id.split("/").pop() ?? id;
    return last.length > 0 ? last : id;
}
export class ModelsCatalog {
    filePath;
    projectDir;
    now;
    minRefreshIntervalMs;
    fetchJson;
    listOpencodeModels;
    readOpencodeModelMeta;
    readNousKey;
    memory = null;
    inFlight = null;
    constructor(appDataDir, options = {}) {
        this.filePath = join(appDataDir, MODELS_CATALOG_FILENAME);
        this.projectDir = options.projectDir;
        this.now = options.now ?? Date.now;
        this.minRefreshIntervalMs =
            options.minRefreshIntervalMs ?? MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS;
        this.fetchJson = options.fetchJson ?? defaultFetchJson;
        const projectDir = this.projectDir;
        const runtime = options.runtime;
        this.listOpencodeModels =
            options.listOpencodeModels ?? (() => defaultListOpencodeModels(runtime));
        this.readOpencodeModelMeta =
            options.readOpencodeModelMeta ??
                (() => defaultReadOpencodeModelMeta(projectDir));
        this.readNousKey = options.readNousKey ?? defaultReadNousKey;
    }
    async readDiskCache() {
        if (this.memory !== null)
            return this.memory;
        let parsed;
        try {
            parsed = JSON.parse(await readFile(this.filePath, "utf8"));
        }
        catch {
            return null;
        }
        if (!isCatalog(parsed))
            return null;
        this.memory = parsed;
        return parsed;
    }
    async writeDiskCache(catalog) {
        try {
            await mkdir(dirname(this.filePath), { recursive: true });
            // The catalog holds stripped picker fields only — no keys, ever.
            await writeFile(this.filePath, `${JSON.stringify(catalog)}\n`, "utf8");
        }
        catch {
            // Cache persistence is best-effort; the in-memory copy still serves.
        }
    }
    isFresh(cached) {
        const age = this.now() - Date.parse(cached.fetchedAt);
        return Number.isFinite(age) && age >= 0 && age < MODELS_CATALOG_TTL_MS;
    }
    isWithinFloor(cached) {
        const age = this.now() - Date.parse(cached.fetchedAt);
        return Number.isFinite(age) && age >= 0 && age < this.minRefreshIntervalMs;
    }
    async getCatalog(options = {}) {
        if (this.inFlight !== null) {
            return this.inFlight;
        }
        const cached = await this.readDiskCache();
        if (cached !== null) {
            if (options.refresh && this.isWithinFloor(cached)) {
                return cached;
            }
            if (!options.refresh && this.isFresh(cached)) {
                return cached;
            }
        }
        if (this.inFlight !== null) {
            return this.inFlight;
        }
        const fetchPromise = (async () => {
            const fetchedAt = new Date(this.now()).toISOString();
            const [opencode, openrouter, nous] = await Promise.all([
                this.fetchOpencode(cached, fetchedAt),
                this.fetchOpenRouter(cached, fetchedAt),
                this.fetchNous(cached, fetchedAt),
            ]);
            const catalog = {
                fetchedAt,
                providers: [opencode, openrouter, nous],
            };
            this.memory = catalog;
            await this.writeDiskCache(catalog);
            return catalog;
        })();
        this.inFlight = fetchPromise;
        fetchPromise.finally(() => {
            if (this.inFlight === fetchPromise) {
                this.inFlight = null;
            }
        });
        return fetchPromise;
    }
    async fetchOpencode(cached, fetchedAt) {
        let ids;
        try {
            ids = await this.listOpencodeModels();
        }
        catch {
            return staleOrUnavailable(cached, "opencode");
        }
        // Best-effort enrichment: a missing cache still yields a live provider
        // with labels derived from the available ids.
        let meta;
        try {
            meta = await this.readOpencodeModelMeta();
        }
        catch {
            meta = new Map();
        }
        const seen = new Set();
        const models = [];
        for (const id of ids) {
            if (!id.startsWith("opencode/") || seen.has(id))
                continue;
            seen.add(id);
            const entry = meta.get(id) ?? meta.get(id.slice("opencode/".length));
            const model = { id, label: entry?.label ?? deriveLabel(id) };
            if (entry?.contextLength !== undefined) {
                model.contextLength = entry.contextLength;
            }
            models.push(model);
        }
        if (models.length === 0)
            return staleOrUnavailable(cached, "opencode");
        const { free, paid } = splitFreePaid(models);
        return {
            id: "opencode",
            label: PROVIDER_LABELS.opencode,
            status: "live",
            fetchedAt,
            free,
            paid,
        };
    }
    async fetchRemoteProvider(cached, id, headers) {
        const url = id === "openrouter" ? OPENROUTER_MODELS_URL : NOUS_MODELS_URL;
        let raw;
        try {
            raw = await this.fetchJson(url, headers);
        }
        catch {
            return staleOrUnavailable(cached, id);
        }
        const entries = isPlainObject(raw) && Array.isArray(raw.data) ? raw.data : null;
        if (entries === null)
            return staleOrUnavailable(cached, id);
        const seen = new Set();
        const models = [];
        for (const entry of entries) {
            const model = stripRemoteEntry(entry, id);
            if (model === null || seen.has(model.id))
                continue;
            seen.add(model.id);
            models.push(model);
        }
        if (models.length === 0)
            return staleOrUnavailable(cached, id);
        const { free, paid } = splitFreePaid(models);
        return {
            id,
            label: PROVIDER_LABELS[id],
            status: "live",
            fetchedAt: new Date(this.now()).toISOString(),
            free,
            paid,
        };
    }
    async fetchOpenRouter(cached, fetchedAt) {
        const provider = await this.fetchRemoteProvider(cached, "openrouter", {});
        // fetchRemoteProvider stamps its own instant; align it to the catalog
        // fetch so one getCatalog call yields one coherent fetchedAt.
        return provider.status === "live" ? { ...provider, fetchedAt } : provider;
    }
    async fetchNous(cached, fetchedAt) {
        let key;
        try {
            key = await this.readNousKey();
        }
        catch {
            return staleOrUnavailable(cached, "nous");
        }
        // No `nous` entry in auth.json: the provider is unavailable, not an
        // error. Last-known lists (if any) still degrade to stale.
        if (!key)
            return staleOrUnavailable(cached, "nous");
        const provider = await this.fetchRemoteProvider(cached, "nous", {
            // The key lives only in this header object — never in the catalog,
            // the disk cache, logs, or thrown errors.
            Authorization: `Bearer ${key}`,
        });
        return provider.status === "live" ? { ...provider, fetchedAt } : provider;
    }
}
//# sourceMappingURL=models-catalog.js.map