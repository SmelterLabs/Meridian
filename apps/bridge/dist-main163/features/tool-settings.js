import { readBodyBuffer, sendJson } from "../http-util.js";
import { ToolSettingsError } from "../tool-settings.js";
/**
 * `GET` and `PUT /tools/settings`: what Meridian decides for a person when it starts an AI tool.
 * The stored settings are the only source: chats, tasks and terminal starts read the same store.
 */
export function createToolSettingsFeature({ options, config, requireAuth, log }) {
    const handle = async (req, res, { method }) => {
        if (!requireAuth(req, res))
            return true;
        const store = options.toolSettings;
        if (!store) {
            req.resume();
            sendJson(res, 503, { error: "Tool settings are unavailable." });
            return true;
        }
        try {
            if (method === "GET") {
                req.resume();
                sendJson(res, 200, { ...store.get() });
            }
            else if (method === "PUT") {
                const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 16 * 1024));
                if (!Buffer.isBuffer(raw)) {
                    sendJson(res, raw.status, { error: raw.message });
                    return true;
                }
                let body;
                try {
                    body = JSON.parse(raw.toString("utf8"));
                }
                catch {
                    throw new ToolSettingsError("Invalid JSON body.");
                }
                sendJson(res, 200, { ...store.set(body) });
            }
            else {
                res.setHeader("Allow", "GET, PUT");
                sendJson(res, 405, { error: "Method not allowed." });
            }
        }
        catch (error) {
            if (error instanceof ToolSettingsError)
                sendJson(res, 400, { error: error.message });
            else {
                log("[tools] settings could not be saved: " + String(error));
                sendJson(res, 503, { error: "The settings could not be saved." });
            }
        }
        return true;
    };
    return { handle };
}
//# sourceMappingURL=tool-settings.js.map