import { readBodyBuffer, sendJson } from "../http-util.js";
import { cloneGitHubRepo, defaultGitHubRunner, getGitHubStatus, GitHubError, inspectProjectRemote, linkProjectRemote, listGitHubRepos, } from "../github.js";
import { ProjectsFolderStore } from "../projects-folder.js";
import { projectsFolderOf, starterDocumentsFor } from "../registry-routes.js";
import { StarterDocsStore } from "../starter-docs.js";
const GET_PATHS = new Set(["/github/status", "/github/repos", "/github/remote"]);
/** `/github/*`: local-first GitHub CLI status, repository listing, clone-and-register, and remote linking. */
export function createGitHubFeature({ options, config, requireAuth }) {
    const runner = options.githubRunner ?? defaultGitHubRunner;
    const handle = async (req, res, { method, path, url }) => {
        if (!requireAuth(req, res))
            return true;
        const expected = GET_PATHS.has(path) ? "GET" : "POST";
        if (method !== expected) {
            res.setHeader("Allow", expected);
            sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
            return true;
        }
        let body = {};
        if (method === "POST") {
            const raw = await readBodyBuffer(req, 64 * 1024);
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
                case "/github/status": {
                    const status = await getGitHubStatus(runner);
                    sendJson(res, 200, { ...status });
                    return true;
                }
                case "/github/repos": {
                    const query = url.searchParams.get("q") ?? undefined;
                    const repos = await listGitHubRepos(runner, query);
                    sendJson(res, 200, { repos });
                    return true;
                }
                case "/github/clone": {
                    if (!options.registryRouteDeps) {
                        sendJson(res, 503, { error: "Project registry is unavailable.", code: "registry_unavailable" });
                        return true;
                    }
                    if (typeof body.repo !== "string" || !body.repo.trim()) {
                        sendJson(res, 400, { error: "repo is required.", code: "invalid_request" });
                        return true;
                    }
                    if (body.parentFolder !== undefined && typeof body.parentFolder !== "string") {
                        sendJson(res, 400, { error: "parentFolder must be a string.", code: "invalid_request" });
                        return true;
                    }
                    if (body.name !== undefined && typeof body.name !== "string") {
                        sendJson(res, 400, { error: "name must be a string.", code: "invalid_request" });
                        return true;
                    }
                    if (body.starterDocs !== undefined && typeof body.starterDocs !== "boolean") {
                        sendJson(res, 400, { error: "starterDocs must be true or false.", code: "invalid_request" });
                        return true;
                    }
                    const { writer, git, now } = options.registryRouteDeps;
                    const devRoot = projectsFolderOf({ projectsFolder: new ProjectsFolderStore(config.appDataDir), ...options.registryRouteDeps });
                    const project = await cloneGitHubRepo({
                        writer,
                        git,
                        runner,
                        now,
                        devRoot,
                        repo: body.repo,
                        parentFolder: typeof body.parentFolder === "string" ? body.parentFolder : undefined,
                        name: typeof body.name === "string" ? body.name : undefined,
                        // A clone is an existing repository: nothing is written into it unless the person asked.
                        starterDocuments: starterDocumentsFor({ starterDocs: new StarterDocsStore(config.appDataDir), ...options.registryRouteDeps }, body.starterDocs, false),
                    });
                    sendJson(res, 200, {
                        ...project,
                        order: project.order ?? null,
                    });
                    return true;
                }
                case "/github/remote": {
                    const folder = url.searchParams.get("folder") ?? "";
                    if (!folder.trim()) {
                        sendJson(res, 400, { error: "folder query parameter is required.", code: "invalid_request" });
                        return true;
                    }
                    const info = await inspectProjectRemote(folder, runner);
                    sendJson(res, 200, { ...info });
                    return true;
                }
                case "/github/link-remote": {
                    if (typeof body.folder !== "string" || !body.folder.trim()) {
                        sendJson(res, 400, { error: "folder is required.", code: "invalid_request" });
                        return true;
                    }
                    if (body.mode !== "create" && body.mode !== "link") {
                        sendJson(res, 400, { error: "mode must be 'create' or 'link'.", code: "invalid_request" });
                        return true;
                    }
                    if (body.visibility !== undefined && body.visibility !== "private" && body.visibility !== "public") {
                        sendJson(res, 400, { error: "visibility must be 'private' or 'public'.", code: "invalid_request" });
                        return true;
                    }
                    if (body.name !== undefined && typeof body.name !== "string") {
                        sendJson(res, 400, { error: "name must be a string.", code: "invalid_request" });
                        return true;
                    }
                    if (body.remoteUrl !== undefined && typeof body.remoteUrl !== "string") {
                        sendJson(res, 400, { error: "remoteUrl must be a string.", code: "invalid_request" });
                        return true;
                    }
                    if (body.push !== undefined && typeof body.push !== "boolean") {
                        sendJson(res, 400, { error: "push must be a boolean.", code: "invalid_request" });
                        return true;
                    }
                    const result = await linkProjectRemote({
                        folder: body.folder,
                        mode: body.mode,
                        visibility: body.visibility,
                        name: body.name,
                        remoteUrl: body.remoteUrl,
                        push: body.push,
                        runner,
                    });
                    sendJson(res, 200, { ...result });
                    return true;
                }
                default:
                    return false;
            }
        }
        catch (error) {
            if (error instanceof GitHubError) {
                sendJson(res, error.status, { error: error.message, code: error.code });
            }
            else {
                sendJson(res, 400, { error: error instanceof Error ? error.message : String(error), code: "github_error" });
            }
            return true;
        }
    };
    return { handle };
}
//# sourceMappingURL=github.js.map