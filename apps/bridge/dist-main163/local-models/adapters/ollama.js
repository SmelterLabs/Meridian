/**
 * Ollama, through its own HTTP API:
 * `GET /api/version` (`{ version }`), `GET /api/tags` (every model on disk) and
 * `GET /api/ps` (the models in memory, each with the `context_length` it was
 * loaded with). A chat request loads its model.
 *
 * `POST /api/generate` with a model and no prompt loads that model and answers
 * once it is in memory; the same request with `keep_alive: 0` unloads it.
 */
import { cleanContext, cleanModelId, cleanVersion, collectModels, describeFailure, okRecord, recordList, } from "../adapter.js";
/**
 * How long the warm-up request asks Ollama to keep the model. It only covers
 * the gap until the turn's first request: every later request sets the time
 * again from the server's own setting.
 */
export const OLLAMA_WARM_KEEP_ALIVE = "30m";
export const ollamaAdapter = {
    kind: "ollama",
    async identify(client) {
        const [versionResult, tagsResult] = await Promise.all([client.get("/api/version"), client.get("/api/tags")]);
        const version = cleanVersion(okRecord(versionResult)?.version);
        // Both answers are required: another server may answer one unknown path with a JSON body.
        if (version === null || recordList(okRecord(tagsResult)?.models) === null)
            return null;
        return {
            runtime: "Ollama",
            version,
            capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true },
        };
    },
    async listModels(client) {
        const [tagsResult, runningResult] = await Promise.all([client.get("/api/tags"), client.get("/api/ps")]);
        const tags = recordList(okRecord(tagsResult)?.models);
        if (tags === null)
            return null;
        const running = recordList(okRecord(runningResult)?.models);
        const loaded = new Map();
        for (const row of running ?? []) {
            const context = cleanContext(row.context_length);
            for (const id of [cleanModelId(row.model), cleanModelId(row.name)]) {
                if (id !== null)
                    loaded.set(id, context);
            }
        }
        return collectModels(tags.map((row) => {
            const id = cleanModelId(row.model) ?? cleanModelId(row.name);
            if (id === null)
                return null;
            return {
                id,
                name: id,
                contextWindow: loaded.get(id) ?? null,
                // Without the running list the loaded state is not known, which is not the same as not loaded.
                state: running === null ? "unknown" : loaded.has(id) ? "loaded" : "not_loaded",
            };
        }));
    },
    async load(io, model, options) {
        const body = { model, keep_alive: OLLAMA_WARM_KEEP_ALIVE, stream: false };
        return describeFailure(await io.post("/api/generate", body, options), "loading the model");
    },
    async unload(io, model, options) {
        const body = { model, keep_alive: 0, stream: false };
        return describeFailure(await io.post("/api/generate", body, options), "unloading the model");
    },
};
//# sourceMappingURL=ollama.js.map