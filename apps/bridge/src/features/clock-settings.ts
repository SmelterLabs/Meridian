import { ClockSettingsError, ClockSettingsUnreadableError } from "../clock-settings.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import type { FeatureContext, FeatureHandler } from "./context.js";

/** `GET` and `PUT /clock/settings`: the extra time zones in the title bar. */
export function createClockSettingsFeature({ options, config, requireAuth, log }: FeatureContext) {
  const handle: FeatureHandler = async (req, res, { method }) => {
    if (!requireAuth(req, res)) return true;
    const store = options.clockSettings;
    if (!store) {
      req.resume();
      sendJson(res, 503, { error: "Clock settings are unavailable." });
      return true;
    }
    try {
      if (method === "GET") {
        req.resume();
        sendJson(res, 200, { ...store.get() });
      } else if (method === "PUT") {
        const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 16 * 1024));
        if (!Buffer.isBuffer(raw)) {
          sendJson(res, raw.status, { error: raw.message });
          return true;
        }
        let body: unknown;
        try { body = JSON.parse(raw.toString("utf8")); }
        catch { throw new ClockSettingsError("Invalid JSON body."); }
        sendJson(res, 200, { ...store.set(body) });
      } else {
        res.setHeader("Allow", "GET, PUT");
        sendJson(res, 405, { error: "Method not allowed." });
      }
    } catch (error) {
      if (error instanceof ClockSettingsError) sendJson(res, 400, { error: error.message });
      else if (error instanceof ClockSettingsUnreadableError) sendJson(res, 503, { error: error.message });
      else {
        log("[clock] settings could not be saved: " + String(error));
        sendJson(res, 503, { error: "The settings could not be saved." });
      }
    }
    return true;
  };
  return { handle };
}
