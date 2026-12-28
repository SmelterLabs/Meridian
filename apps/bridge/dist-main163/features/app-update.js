import { join } from "node:path";
import { AppUpdateError, AppUpdater } from "../app-updater.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
/** `/app-update/*`: check for and apply Meridian self-updates (Stable or Main channel). */
export function createAppUpdateFeature({ config, options, requireAuth, log }, activeWork, onLanded) {
    const respond = (status) => {
        const { chatTurns, reviews } = activeWork();
        return { ...status, activeWork: chatTurns + reviews, activeChatTurns: chatTurns, activeReviews: reviews };
    };
    const updater = options.appUpdater ?? new AppUpdater({
        settingsPath: join(config.appDataDir, "app-update-settings.json"),
        onLanded,
        log,
    });
    const handle = async (req, res, { method, path }) => {
        if (!requireAuth(req, res))
            return true;
        const expected = path === "/app-update/status" ? "GET"
            : path === "/app-update/channel" ? "PUT"
                : "POST";
        if (method !== expected) {
            res.setHeader("Allow", expected);
            sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
            return true;
        }
        let body = {};
        if (method === "POST" || method === "PUT") {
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
                case "/app-update/status":
                    sendJson(res, 200, { ...respond(updater.getStatus()) });
                    return true;
                case "/app-update/check": {
                    const status = await updater.check();
                    sendJson(res, 200, { ...respond(status) });
                    return true;
                }
                case "/app-update/channel": {
                    const channel = body.channel;
                    if (channel !== "stable" && channel !== "main") {
                        sendJson(res, 400, { error: "channel must be 'stable' or 'main'.", code: "invalid_channel" });
                        return true;
                    }
                    const status = await updater.setChannel(channel);
                    sendJson(res, 200, { ...respond(status) });
                    return true;
                }
                case "/app-update/apply": {
                    const result = await updater.apply();
                    sendJson(res, 200, { ...result, status: respond(result.status) });
                    return true;
                }
                case "/app-update/switch-back": {
                    // The tag is the release the user confirmed; the updater refuses any other.
                    const tag = typeof body.tag === "string" ? body.tag.trim() : "";
                    if (!tag) {
                        sendJson(res, 400, { error: "tag is required.", code: "invalid_tag" });
                        return true;
                    }
                    const result = await updater.switchBack(tag);
                    sendJson(res, 200, { ...result, status: respond(result.status) });
                    return true;
                }
                default:
                    return false;
            }
        }
        catch (error) {
            if (error instanceof AppUpdateError) {
                sendJson(res, error.statusCode, { ok: false, error: error.message, code: error.code });
            }
            else {
                sendJson(res, 500, { ok: false, error: "App update request failed.", code: "app_update_error" });
            }
            return true;
        }
    };
    return { handle, updater };
}
//# sourceMappingURL=app-update.js.map