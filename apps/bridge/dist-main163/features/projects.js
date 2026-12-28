import { readBodyBuffer, sendJson } from "../http-util.js";
import { patchProjectSettings, ProjectSettingsError, readProjectSettings } from "../project-settings.js";
import { ProjectsFolderError, ProjectsFolderStore } from "../projects-folder.js";
import { RegistryWriter } from "../registry-writer.js";
import { StarterDocsError, StarterDocsStore } from "../starter-docs.js";
import { PROJECT_REGISTRY_ERROR_CODE, ProjectRegistryUnavailableError, readProjectRegistryRows, toDaemonProjectRow, } from "../project-registry.js";
import { handleRegistryRoute } from "../registry-routes.js";
export function createProjects({ options, config, requireAuth, log }) {
    const writer = options.registryRouteDeps?.writer ?? (options.registryPath && new RegistryWriter(options.registryPath));
    const projectsFolder = options.registryRouteDeps?.projectsFolder ?? new ProjectsFolderStore(config.appDataDir);
    const starterDocs = options.registryRouteDeps?.starterDocs ?? new StarterDocsStore(config.appDataDir);
    async function handleProjectsList(res, asReload = false) {
        let rows;
        try {
            rows = await readProjectRegistryRows(options.registryPath);
        }
        catch (error) {
            if (!(error instanceof ProjectRegistryUnavailableError))
                throw error;
            sendJson(res, 503, {
                error: error.message,
                code: PROJECT_REGISTRY_ERROR_CODE,
                failure: error.failure,
                ...(error.registryPath !== undefined ? { registryPath: error.registryPath } : {}),
            });
            return;
        }
        const shaped = rows.map(toDaemonProjectRow);
        if (asReload) {
            sendJson(res, 200, { ok: true, projects: shaped });
            return;
        }
        sendJson(res, 200, shaped);
    }
    /** Told after a project's settings are saved, so whatever reads them can look again. */
    let settingsChanged;
    return {
        onSettingsChanged(listener) { settingsChanged = listener; },
        async handle(req, res, { method, path, url }) {
            if (path === "/projects/settings") {
                if (!requireAuth(req, res))
                    return true;
                const key = url.searchParams.get("project") ?? "";
                try {
                    if (!writer)
                        throw new Error("Registry unavailable.");
                    if (method === "GET") {
                        sendJson(res, 200, { ...await readProjectSettings(writer.registryPath, key) });
                    }
                    else if (method === "PATCH") {
                        const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 128 * 1024));
                        if (!Buffer.isBuffer(raw)) {
                            sendJson(res, raw.status, { error: raw.message });
                            return true;
                        }
                        let body;
                        try {
                            body = JSON.parse(raw.toString("utf8"));
                        }
                        catch {
                            throw new ProjectSettingsError("Invalid JSON body.");
                        }
                        sendJson(res, 200, { ...await patchProjectSettings(writer, key, body, options.modelFleet) });
                        try {
                            settingsChanged?.(key);
                        }
                        catch { /* A listener never fails the save. */ }
                    }
                    else {
                        res.setHeader("Allow", "GET, PATCH");
                        sendJson(res, 405, { error: "Method not allowed." });
                    }
                }
                catch (error) {
                    if (error instanceof ProjectSettingsError)
                        sendJson(res, 400, { error: error.message });
                    else {
                        log("[projects] settings unavailable: " + String(error));
                        sendJson(res, 503, { error: "Project settings are unavailable." });
                    }
                }
                return true;
            }
            // Starter documents: which files an add would write, and the starting answer for existing folders.
            if (path === "/projects/starter-docs") {
                if (!requireAuth(req, res))
                    return true;
                try {
                    if (method === "GET") {
                        req.resume();
                        sendJson(res, 200, { ...starterDocs.get() });
                    }
                    else if (method === "PUT") {
                        const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 4 * 1024));
                        if (!Buffer.isBuffer(raw)) {
                            sendJson(res, raw.status, { error: raw.message });
                            return true;
                        }
                        let body;
                        try {
                            body = JSON.parse(raw.toString("utf8"));
                        }
                        catch {
                            throw new StarterDocsError("Invalid JSON body.");
                        }
                        sendJson(res, 200, { ...starterDocs.set(body) });
                    }
                    else {
                        res.setHeader("Allow", "GET, PUT");
                        sendJson(res, 405, { error: "Method not allowed." });
                    }
                }
                catch (error) {
                    if (error instanceof StarterDocsError)
                        sendJson(res, 400, { error: error.message });
                    else {
                        log("[projects] starter documents setting unavailable: " + String(error));
                        sendJson(res, 503, { error: "The starter documents setting could not be saved." });
                    }
                }
                return true;
            }
            // The folder new projects are created in: one setting, read by the interface and used by scaffold and clone.
            if (path === "/projects/folder") {
                if (!requireAuth(req, res))
                    return true;
                try {
                    if (method === "GET") {
                        req.resume();
                        sendJson(res, 200, { ...projectsFolder.get() });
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
                            throw new ProjectsFolderError("Invalid JSON body.");
                        }
                        if (body === null || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "folder")) {
                            throw new ProjectsFolderError("Send { folder } with a full path, or null to use the default.");
                        }
                        sendJson(res, 200, { ...projectsFolder.set(body.folder) });
                    }
                    else {
                        res.setHeader("Allow", "GET, PUT");
                        sendJson(res, 405, { error: "Method not allowed." });
                    }
                }
                catch (error) {
                    if (error instanceof ProjectsFolderError)
                        sendJson(res, 400, { error: error.message });
                    else {
                        log("[projects] projects folder unavailable: " + String(error));
                        sendJson(res, 503, { error: "The projects folder setting could not be saved." });
                    }
                }
                return true;
            }
            if (method === "GET" && path === "/projects") {
                if (!requireAuth(req, res))
                    return true;
                await handleProjectsList(res);
                return true;
            }
            // The registry is read fresh from disk on every GET /projects, so a reload
            // has nothing to invalidate; it answers with the current rows.
            if (method === "POST" && path === "/projects/reload") {
                if (!requireAuth(req, res))
                    return true;
                req.resume();
                await handleProjectsList(res, true);
                return true;
            }
            return false;
        },
        async handleRuntime(req, res, method, path, pathWithSearch) {
            // Only session history is owned by the Runtime. Never forward an unknown registry mutation.
            if (!path.startsWith("/projects/") || path === "/projects/recent-sessions")
                return false;
            if (options.registryRouteDeps) {
                const handled = await handleRegistryRoute(req, res, { method, path, url: pathWithSearch }, { projectsFolder, starterDocs, ...options.registryRouteDeps });
                if (handled)
                    return true;
            }
            sendJson(res, 404, { error: "Not found" });
            return true;
        },
    };
}
//# sourceMappingURL=projects.js.map