import { readBodyText, sendJson } from "./http-util.js";
import { MalformedProfilesError, ProfilesRevisionConflictError, ProfilesValidationError, } from "./profiles.js";
/** The most a saved profiles document may hold. The server reads the body up to this before the route sees it. */
export const MAX_PROFILES_BODY_BYTES = 1024 * 1024;
function documentBody(doc) {
    return {
        revision: doc.revision,
        profiles: doc.profiles,
    };
}
/**
 * GET /profiles · PUT /profiles — revisioned profile document.
 * Auth is applied by the server before this is called.
 */
export async function handleProfilesRoute(req, res, route, store, 
/** What each flagless harness will really run; GET adds it as `liveModels`. */
liveModels = async () => ({})) {
    if (route.path !== "/profiles")
        return false;
    const method = route.method;
    if (method === "GET") {
        try {
            const doc = await store.getDocument();
            sendJson(res, 200, { ...documentBody(doc), liveModels: await liveModels().catch(() => ({})) });
        }
        catch (err) {
            if (err instanceof MalformedProfilesError) {
                sendJson(res, 500, { error: err.message });
                return true;
            }
            throw err;
        }
        return true;
    }
    if (method !== "PUT") {
        res.setHeader("Allow", "GET, PUT");
        sendJson(res, 405, { error: "Method not allowed." });
        return true;
    }
    const contentType = req.headers["content-type"] ?? "";
    const mime = contentType.split(";")[0]?.trim().toLowerCase();
    if (mime !== "application/json") {
        sendJson(res, 415, { error: 'Content-Type must be "application/json".' });
        return true;
    }
    const body = await readBodyText(req, MAX_PROFILES_BODY_BYTES);
    if (!body.ok) {
        sendJson(res, body.status, { error: body.message });
        return true;
    }
    let parsed;
    try {
        parsed = JSON.parse(body.text);
    }
    catch {
        sendJson(res, 400, { error: "Invalid JSON body." });
        return true;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJson(res, 400, { error: "Body must be a JSON object." });
        return true;
    }
    const record = parsed;
    const unknown = Object.keys(record).find((key) => key !== "revision" && key !== "profiles");
    if (unknown !== undefined) {
        sendJson(res, 400, {
            error: "Payload contains unsupported or extra fields.",
            field: unknown,
        });
        return true;
    }
    try {
        const saved = await store.save(record.profiles, record.revision);
        sendJson(res, 200, documentBody(saved));
    }
    catch (err) {
        if (err instanceof MalformedProfilesError) {
            sendJson(res, 500, { error: err.message });
            return true;
        }
        if (err instanceof ProfilesRevisionConflictError) {
            sendJson(res, 409, {
                error: err.message,
                revision: err.current.revision,
                profiles: err.current.profiles,
            });
            return true;
        }
        if (err instanceof ProfilesValidationError) {
            sendJson(res, 400, { error: err.message, field: err.field });
            return true;
        }
        throw err;
    }
    return true;
}
//# sourceMappingURL=profiles-routes.js.map