import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { defaultProjectRegistryPath, projectPreviewCommand, readProjectRegistryRows } from "../project-registry.js";
import { MAIN_SESSION, ProjectChatError } from "../project-chat.js";
import { fields, limitedString } from "../project-chat/acp.js";
import { PreviewRunner, resolvePreviewCommand } from "../project-chat/preview.js";
import { allowedMethodsFor } from "../routes-table.js";
/**
 * `/project-chat/preview/*`: a person starts and stops a task's live web-app
 * preview. The Bridge never starts one itself; it only ends them, when the
 * task is closed, when its pull request merges, and when the Bridge shuts down.
 */
export function createPreviewFeature({ config, options, requireAuth, isClosing, log }, chat) {
    const runner = new PreviewRunner({ log, ...options.previewDeps });
    const registryPath = options.registryPath ?? defaultProjectRegistryPath();
    const previewKey = (projectKey, sessionId) => `${projectKey}\u0000${sessionId}`;
    chat.setTaskPreviewStopper(async (projectKey, sessionId, reason) => {
        await runner.stop(previewKey(projectKey, sessionId), reason);
    });
    const handle = async (req, res, { path, method, url }) => {
        if (!requireAuth(req, res))
            return true;
        const allowed = allowedMethodsFor(path);
        if (method !== allowed) {
            res.setHeader("Allow", allowed);
            sendJson(res, 405, { error: "Method not allowed." });
            return true;
        }
        try {
            let body;
            if (method === "POST") {
                const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 8192));
                if (!Buffer.isBuffer(raw))
                    throw new ProjectChatError(raw.status, raw.message);
                try {
                    body = fields(JSON.parse(raw.toString("utf8")));
                }
                catch {
                    throw new ProjectChatError(400, "Invalid JSON body.");
                }
                if (!body)
                    throw new ProjectChatError(400, "Expected a JSON object.");
            }
            const projectKey = body ? body.project : url.searchParams.get("project");
            const sessionId = body ? body.session : url.searchParams.get("session");
            if (!limitedString(projectKey, 256))
                throw new ProjectChatError(400, "A project registry key is required.");
            if (!limitedString(sessionId, 64) || sessionId === MAIN_SESSION) {
                throw new ProjectChatError(400, "A valid task session id is required.");
            }
            const rows = await readProjectRegistryRows(registryPath).catch(() => {
                throw new ProjectChatError(503, "Project registry is unavailable.");
            });
            const matches = rows.filter((row) => row.key === projectKey);
            const projectFolder = matches[0]?.folder;
            if (matches.length !== 1 || typeof projectFolder !== "string" || !isAbsolute(projectFolder) || projectFolder.includes("\0")) {
                throw new ProjectChatError(400, "Unknown project registry key.");
            }
            if (isClosing() || res.destroyed)
                throw new ProjectChatError(503, "Preview is unavailable.");
            const key = previewKey(projectKey, sessionId);
            if (path === "/project-chat/preview/status") {
                sendJson(res, 200, { ok: true, ...runner.status(key) });
                return true;
            }
            if (path === "/project-chat/preview/stop") {
                sendJson(res, 200, { ok: true, ...await runner.stop(key, "stop") });
                return true;
            }
            if (path === "/project-chat/preview/start") {
                const folder = chat.taskPreviewFolder(projectKey, sessionId);
                if (!existsSync(folder))
                    throw new ProjectChatError(409, "The task's copy cannot be reached right now.");
                const resolved = resolvePreviewCommand(projectPreviewCommand(matches[0]), folder);
                if (!resolved) {
                    throw new ProjectChatError(409, "No preview command. Set one for this project in Settings → Projects, or add a dev, start or preview script to its package.json.");
                }
                sendJson(res, 200, { ok: true, ...await runner.start(key, { cwd: folder, ...resolved }) });
                return true;
            }
            throw new ProjectChatError(404, "Not found.");
        }
        catch (error) {
            if (error instanceof ProjectChatError) {
                sendJson(res, error.status, { ...error.detail, error: error.message });
            }
            else {
                log(`[preview] request failed: ${error instanceof Error ? error.message : String(error)}`);
                sendJson(res, 500, { error: "Preview request failed." });
            }
        }
        return true;
    };
    return {
        handle,
        runner,
        runningServers: async () => (await runner.runningServers()).map(({ key, ...server }) => {
            const [project, session] = key.split("\u0000");
            return { project: project, session: session, ...server };
        }),
        stop: () => runner.dispose(),
    };
}
//# sourceMappingURL=preview.js.map