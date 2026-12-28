import { join } from "node:path";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { DeployBusyError, NO_RESTART_BLOCKERS, PostMergeDeploy, restartBlockerTotal, } from "../post-merge-deploy.js";
const LAYERS = ["ui", "bridge", "runtime"];
/** `/deploy/*`: what landed merges left to put live, and the explicit actions that put it live. */
export function createDeployFeature({ config, options, requireAuth, log }, work) {
    const { chatTurns } = work;
    const restartBlockers = work.restartBlockers ?? (() => NO_RESTART_BLOCKERS);
    const deploy = options.postMergeDeploy ?? new PostMergeDeploy({
        storePath: join(config.appDataDir, "deploy-pending.json"),
        restartBlocking: () => restartBlockerTotal(restartBlockers()),
        ...(work.prepareRestart ? { prepareRestart: work.prepareRestart } : {}),
        ...(work.launcherRestart ? { launcherRestart: work.launcherRestart } : {}),
        log,
    });
    /** `chatTurns` stays for pages built before the breakdown existed. */
    const workInFlight = () => ({ chatTurns: chatTurns(), restartBlockers: restartBlockers() });
    const handle = async (req, res, { method, path }) => {
        if (!requireAuth(req, res))
            return true;
        const expected = path === "/deploy/status" ? "GET" : "POST";
        if (method !== expected) {
            res.setHeader("Allow", expected);
            sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
            return true;
        }
        let body = {};
        if (method === "POST") {
            const raw = await readBodyBuffer(req, 4096);
            if (!Buffer.isBuffer(raw)) {
                sendJson(res, raw.status, { error: raw.message });
                return true;
            }
            const text = raw.toString("utf8").trim();
            if (text) {
                try {
                    const parsed = JSON.parse(text);
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
                        throw new Error();
                    body = parsed;
                }
                catch {
                    sendJson(res, 400, { error: "Malformed JSON body.", code: "invalid_json" });
                    return true;
                }
            }
        }
        try {
            switch (path) {
                case "/deploy/status":
                    sendJson(res, 200, { ...deploy.status(), ...workInFlight() });
                    return true;
                case "/deploy/restart-bridge":
                    deploy.restartBridge();
                    sendJson(res, 200, { ok: true, ...workInFlight() });
                    return true;
                case "/deploy/restart-runtime":
                    deploy.restartRuntime();
                    sendJson(res, 202, { ok: true, started: true });
                    return true;
                case "/deploy/ui-loaded": {
                    if (typeof body.sha !== "string" || body.sha.length > 64) {
                        sendJson(res, 400, { error: "A build sha is required.", code: "invalid_request" });
                        return true;
                    }
                    sendJson(res, 200, { ok: true, cleared: deploy.uiLoaded(body.sha) });
                    return true;
                }
                case "/deploy/clear": {
                    const layer = body.layer;
                    if (!LAYERS.includes(layer)) {
                        sendJson(res, 400, { error: "layer must be ui, bridge or runtime.", code: "invalid_request" });
                        return true;
                    }
                    deploy.clear(layer);
                    sendJson(res, 200, { ok: true });
                    return true;
                }
                default:
                    return false;
            }
        }
        catch (error) {
            if (error instanceof DeployBusyError) {
                sendJson(res, 409, { ok: false, error: error.message, code: error.code });
            }
            else {
                sendJson(res, 500, { ok: false, error: "Deploy request failed.", code: "deploy_error" });
            }
            return true;
        }
    };
    return { handle, deploy, onLanded: deploy.onLanded, onChatIdle: deploy.onChatIdle };
}
//# sourceMappingURL=deploy.js.map