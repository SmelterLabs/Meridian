import { readBodyBuffer, sendJson } from "../http-util.js";
import { ClaudeModelsLoader } from "../claude-models.js";
import { CodexModelsLoader } from "../codex-models.js";
import { ModelChangeApplyError } from "../model-defaults-apply.js";
import { MODEL_DEFAULTS_BASELINE, policyViewFromProfiles } from "../model-defaults-policy.js";
import { newestPerFamily } from "../model-family.js";
import { createModelFleet, validateModelDefaultsBody } from "../model-fleet.js";
import { localInventoryModels } from "../local-models/catalog.js";
import { createModelInventoryService } from "../model-inventory.js";
import { handleProfilesRoute } from "../profiles-routes.js";
import { readLiveHarnessModels } from "../live-harness-models.js";
import { MalformedProfilesError } from "../profiles.js";
import { checkSeenRequest, SeenModelsError, SeenModelsStore } from "../seen-models.js";
import { validateRefreshBody } from "../cli-updates.js";
export function createProfiles({ options, config, log, requireAuth, isClosing }, cliUpdatesManager) {
    const claudeModels = options.claudeModels ??
        new ClaudeModelsLoader({
            accountManager: options.accountManager,
            ...(options.accountBindings ? { accountBindings: options.accountBindings } : {}),
            log,
        });
    const codexModels = options.codexModels ??
        new CodexModelsLoader({
            accountManager: options.accountManager,
            ...(options.accountBindings ? { accountBindings: options.accountBindings } : {}),
            log,
        });
    const modelFleet = (() => {
        if (options.modelFleet !== undefined)
            return options.modelFleet;
        const inventory = createModelInventoryService({
            appDataDir: config.appDataDir,
            claudeModels,
            codexModels,
        });
        return createModelFleet({
            appDataDir: config.appDataDir,
            inventory,
            profilesStore: options.profilesStore,
            ...(options.localModelCatalog ? { localModels: localInventoryModels(options.localModelCatalog) } : {}),
        });
    })();
    const seenModels = options.seenModels ?? new SeenModelsStore(config.appDataDir, log);
    let postUpdateRefreshInFlight = null;
    const unsubscribeRunComplete = modelFleet
        ? cliUpdatesManager.onRunComplete(() => {
            if (isClosing())
                return;
            const fleet = modelFleet;
            const run = Promise.resolve()
                .then(() => fleet.refresh())
                .then(() => undefined, (error) => {
                log(`[bridge] post-update model inventory refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            })
                .finally(() => {
                if (postUpdateRefreshInFlight === run) {
                    postUpdateRefreshInFlight = null;
                }
            });
            postUpdateRefreshInFlight = run;
        })
        : undefined;
    function sendModelFleetError(res, error) {
        if (error instanceof ModelChangeApplyError) {
            sendJson(res, 400, { error: error.message, code: error.code });
            return;
        }
        if (error instanceof MalformedProfilesError) {
            sendJson(res, 500, { error: error.message });
            return;
        }
        log(`[bridge] model fleet request failed: ${error instanceof Error ? error.message : String(error)}`);
        sendJson(res, 500, { error: "Model fleet request failed.", code: "model_fleet_error" });
    }
    async function readModelFleetJsonBody(req, res) {
        const raw = await readBodyBuffer(req, 4096);
        if (!Buffer.isBuffer(raw)) {
            sendJson(res, raw.status, {
                error: raw.message,
                code: raw.status === 413 ? "payload_too_large" : "bad_request",
            });
            return { ok: false };
        }
        try {
            return { ok: true, value: JSON.parse(raw.toString("utf8")) };
        }
        catch {
            sendJson(res, 400, { error: "Malformed JSON body.", code: "bad_request" });
            return { ok: false };
        }
    }
    async function handleModelsPolicy(req, res, method) {
        if (method === "GET") {
            let doc;
            try {
                doc = await options.profilesStore.getDocument();
            }
            catch (err) {
                if (err instanceof MalformedProfilesError) {
                    sendJson(res, 500, { error: err.message });
                    return;
                }
                throw err;
            }
            const derived = policyViewFromProfiles(doc.profiles);
            sendJson(res, 200, {
                state: "active",
                revision: doc.revision,
                harnesses: derived.harnesses,
                baseline: MODEL_DEFAULTS_BASELINE,
            });
            return;
        }
        if (method !== "PUT") {
            res.setHeader("Allow", "GET, PUT");
            sendJson(res, 405, { error: "Method not allowed." });
            return;
        }
        // The policy is a view over the profile document; edits go through PUT /profiles.
        req.resume();
        sendJson(res, 409, { error: "policy is derived from profiles; PUT /profiles" });
    }
    return {
        async handle(req, res, { method, path, url }) {
            if (path === "/models/policy") {
                if (!requireAuth(req, res))
                    return true;
                await handleModelsPolicy(req, res, method);
                return true;
            }
            if (path === "/models/catalog") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed." });
                    return true;
                }
                if (cliUpdatesManager.holdsStarts()) {
                    sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
                    return true;
                }
                cliUpdatesManager.incrementInFlightStarts();
                try {
                    const catalog = await options.modelsCatalog.getCatalog({
                        refresh: url.searchParams.get("refresh") === "1",
                    });
                    sendJson(res, 200, catalog);
                }
                finally {
                    cliUpdatesManager.decrementInFlightStarts();
                }
                return true;
            }
            if (path === "/models/codex") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed." });
                    return true;
                }
                const { status, body } = await codexModels.load();
                if (!("models" in body)) {
                    sendJson(res, status, { ...body });
                    return true;
                }
                // Earlier versions stay in the list, for their labels, but are not offered.
                const offered = new Set(newestPerFamily(body.models.filter((model) => model.visible)).map((model) => model.id));
                sendJson(res, status, { ...body, models: body.models.map((model) => ({ ...model, visible: offered.has(model.id) })) });
                return true;
            }
            if (path === "/models/inventory") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
                    return true;
                }
                if (!modelFleet) {
                    sendJson(res, 503, {
                        error: "Model inventory is unavailable.", code: "model_inventory_unavailable",
                    });
                    return true;
                }
                try {
                    const snapshot = await modelFleet.snapshot();
                    sendJson(res, 200, snapshot);
                }
                catch (error) {
                    sendModelFleetError(res, error);
                }
                return true;
            }
            if (path === "/models/inventory/refresh") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "POST") {
                    res.setHeader("Allow", "POST");
                    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
                    return true;
                }
                if (!modelFleet) {
                    sendJson(res, 503, {
                        error: "Model inventory is unavailable.", code: "model_inventory_unavailable",
                    });
                    return true;
                }
                const parsed = await readModelFleetJsonBody(req, res);
                if (!parsed.ok)
                    return true;
                const validation = validateRefreshBody(parsed.value);
                if (!validation.ok) {
                    sendJson(res, 400, { error: validation.error ?? "Invalid request body.", code: "bad_request" });
                    return true;
                }
                if (cliUpdatesManager.holdsStarts()) {
                    sendJson(res, 409, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
                    return true;
                }
                try {
                    const snapshot = await modelFleet.refresh();
                    sendJson(res, 200, snapshot);
                }
                catch (error) {
                    sendModelFleetError(res, error);
                }
                return true;
            }
            if (path === "/models/defaults") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "PUT") {
                    res.setHeader("Allow", "PUT");
                    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
                    return true;
                }
                if (!modelFleet) {
                    sendJson(res, 503, {
                        error: "Model inventory is unavailable.", code: "model_inventory_unavailable",
                    });
                    return true;
                }
                const parsed = await readModelFleetJsonBody(req, res);
                if (!parsed.ok)
                    return true;
                const validation = validateModelDefaultsBody(parsed.value);
                if (!validation.ok) {
                    sendJson(res, 400, { error: validation.error, code: "bad_request" });
                    return true;
                }
                if (cliUpdatesManager.holdsStarts()) {
                    sendJson(res, 409, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
                    return true;
                }
                try {
                    const snapshot = await modelFleet.setDefault(validation.input);
                    sendJson(res, 200, snapshot);
                }
                catch (error) {
                    sendModelFleetError(res, error);
                }
                return true;
            }
            // The models nobody has marked seen, and marking them: one answer for every device ("seen-models.ts").
            if (path === "/models/new" || path === "/models/new/seen") {
                if (!requireAuth(req, res))
                    return true;
                const wanted = path === "/models/new" ? "GET" : "POST";
                if (method !== wanted) {
                    res.setHeader("Allow", wanted);
                    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
                    return true;
                }
                if (!modelFleet) {
                    sendJson(res, 503, { error: "Model inventory is unavailable.", code: "model_inventory_unavailable" });
                    return true;
                }
                try {
                    if (method === "POST") {
                        const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 256 * 1024));
                        if (!Buffer.isBuffer(raw)) {
                            sendJson(res, raw.status, { error: raw.message, code: raw.status === 413 ? "payload_too_large" : "bad_request" });
                            return true;
                        }
                        let body;
                        try {
                            body = JSON.parse(raw.toString("utf8"));
                        }
                        catch {
                            throw new SeenModelsError("Malformed JSON body.");
                        }
                        seenModels.markSeen(checkSeenRequest(body));
                    }
                    sendJson(res, 200, { models: seenModels.reconcile((await modelFleet.snapshot()).harnesses) });
                }
                catch (error) {
                    if (error instanceof SeenModelsError)
                        sendJson(res, 400, { error: error.message, code: "bad_request" });
                    else if (method === "POST") {
                        log(`[models] marking models seen failed: ${error instanceof Error ? error.message : String(error)}`);
                        sendJson(res, 503, { error: "The models could not be marked seen. Try again.", code: "seen_models_unsaved" });
                    }
                    else
                        sendModelFleetError(res, error);
                }
                return true;
            }
            if (path === "/profiles") {
                if (!requireAuth(req, res))
                    return true;
                if (await handleProfilesRoute(req, res, { method, path }, options.profilesStore, readLiveHarnessModels))
                    return true;
            }
            return false;
        },
        stop() {
            unsubscribeRunComplete?.();
            return postUpdateRefreshInFlight ?? Promise.resolve();
        },
    };
}
//# sourceMappingURL=profiles.js.map