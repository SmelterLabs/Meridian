import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { sendJson } from "../http-util.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "../project-registry.js";
import { MAIN_SESSION, ProjectChatError } from "../project-chat.js";
import { limitedString } from "../project-chat/acp.js";
import { VisualProofStore } from "../project-chat/visual-proof.js";
import { allowedMethodsFor } from "../routes-table.js";
/**
 * `/project-chat/visual-proof*`: screenshots of a task's UI work, taken by the
 * task's own session and saved to the task's drop folder.
 *
 * The Bridge runs nothing to get them. When a task's turn is over and its work
 * is committed, whatever the session dropped is taken in and stamped with the
 * commit the task is on. It gates nothing: a task without screenshots has every
 * button as it was.
 */
export function createVisualProofFeature({ config, options, requireAuth, isClosing, log }, chat, review) {
    const store = new VisualProofStore(config.appDataDir, { log, ...options.visualProofDeps });
    const registryPath = options.registryPath ?? defaultProjectRegistryPath();
    async function requireProject(projectKey) {
        const rows = await readProjectRegistryRows(registryPath).catch(() => {
            throw new ProjectChatError(503, "Project registry is unavailable.");
        });
        const matches = rows.filter((row) => row.key === projectKey);
        const folder = matches[0]?.folder;
        if (matches.length !== 1 || typeof folder !== "string" || !isAbsolute(folder) || folder.includes("\0")) {
            throw new ProjectChatError(400, "Unknown project registry key.");
        }
    }
    /**
     * Takes in what the task's session dropped, then reports what is kept. `turnOver` is the call made
     * as a turn ends. Any other call leaves the drop folder alone while the task is working: a file may
     * be half written, and the commit the turn ends on is not made yet.
     */
    async function sync(projectKey, sessionId, turnOver) {
        const inputs = await review.runner.visualProofInputs(projectKey, sessionId);
        if (!inputs)
            throw new ProjectChatError(404, "No such task.");
        if (inputs.headSha && !inputs.landed && (turnOver || !inputs.running) && store.hasDropped(projectKey, sessionId)) {
            store.ingest(projectKey, sessionId, inputs.headSha);
        }
        const stored = store.read(projectKey, sessionId);
        return {
            capture: stored
                ? { ...stored, stale: inputs.headSha !== null && inputs.headSha !== stored.commitSha }
                : null,
        };
    }
    chat.setTaskTurnSettledHandler((projectKey, sessionId) => {
        if (isClosing())
            return;
        void sync(projectKey, sessionId, true).catch((error) => {
            log(`[visual-proof] screenshots not taken in after the turn: ${error instanceof Error ? error.message : String(error)}`);
        });
    });
    chat.setTaskClosedProofCleanup((projectKey, sessionId) => store.remove(projectKey, sessionId));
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
            const projectKey = url.searchParams.get("project");
            const sessionId = url.searchParams.get("session");
            if (!limitedString(projectKey, 256))
                throw new ProjectChatError(400, "A project registry key is required.");
            if (!limitedString(sessionId, 64) || sessionId === MAIN_SESSION) {
                throw new ProjectChatError(400, "A valid task session id is required.");
            }
            if (isClosing() || res.destroyed)
                throw new ProjectChatError(503, "Visual proof is unavailable.");
            await requireProject(projectKey);
            if (path === "/project-chat/visual-proof") {
                sendJson(res, 200, { ok: true, ...await sync(projectKey, sessionId, false) });
                return true;
            }
            if (path === "/project-chat/visual-proof/image") {
                const name = url.searchParams.get("name");
                const file = typeof name === "string" ? store.imagePath(projectKey, sessionId, name) : null;
                if (!file)
                    throw new ProjectChatError(404, "No such screenshot.");
                const data = await readFile(file).catch(() => {
                    throw new ProjectChatError(404, "No such screenshot.");
                });
                res.writeHead(200, {
                    "Content-Type": "image/png",
                    "Content-Length": data.length,
                    "Cache-Control": "private, no-store",
                    "X-Content-Type-Options": "nosniff",
                });
                res.end(data);
                return true;
            }
            throw new ProjectChatError(404, "Not found.");
        }
        catch (error) {
            if (error instanceof ProjectChatError) {
                sendJson(res, error.status, { ...error.detail, error: error.message });
            }
            else {
                log(`[visual-proof] request failed: ${error instanceof Error ? error.message : String(error)}`);
                sendJson(res, 500, { error: "Visual proof request failed." });
            }
        }
        return true;
    };
    return { handle, store };
}
//# sourceMappingURL=visual-proof.js.map