import { validatePreviewCommand } from "./project-chat/preview.js";
import { deleteProject, scaffoldProject, setProjectOrder, setProjectPinned, setProjectPreviewCommand, touchProject, } from "./projects.js";
import { PROJECT_MUTATION_PATHS } from "./routes-table.js";
import { builtInStarterDocuments, starterDocsChoice } from "./starter-docs.js";
import { readBodyBuffer, sendJson } from "./http-util.js";
/**
 * The starter documents one add writes: none unless the person's choice (the request's own answer,
 * else new projects yes and existing folders by the saved setting) says to.
 */
export function starterDocumentsFor(deps, requested, newProject) {
    if (!starterDocsChoice(requested, newProject, deps.starterDocs))
        return [];
    return deps.starterDocs?.documents() ?? builtInStarterDocuments();
}
/** The folder new projects are created in for these routes, or undefined when none can be found. */
export function projectsFolderOf(deps) {
    if (deps.devRoot)
        return deps.devRoot;
    try {
        return deps.projectsFolder?.get().folder;
    }
    catch {
        return undefined;
    }
}
export async function handleRegistryRoute(req, res, route, deps) {
    if (PROJECT_MUTATIONS.has(route.path)) {
        await handleProjectMutation(req, res, route, deps);
        return true;
    }
    return false;
}
const PROJECT_MUTATIONS = new Set(PROJECT_MUTATION_PATHS);
async function handleProjectMutation(req, res, route, deps) {
    if (route.method !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed." });
        return;
    }
    const raw = await readBodyBuffer(req, 1024 * 1024);
    if (!Buffer.isBuffer(raw)) {
        sendJson(res, raw.status, { error: raw.message });
        return;
    }
    let payload;
    try {
        payload = JSON.parse(raw.toString("utf8"));
    }
    catch { /* handled below */ }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        sendJson(res, 400, { error: "bad json" });
        return;
    }
    const { folder, name, order, pinned, create_folder, delete_files, preview_command, create_github_repo, createGithubRepo, github_visibility, githubVisibility, starter_docs, starterDocs, } = payload;
    const { writer, git, now } = deps;
    try {
        switch (route.path) {
            case "/projects/order":
                if (!Array.isArray(order) || !order.every((value) => typeof value === "string"))
                    throw new Error("bad json");
                await setProjectOrder(writer, order);
                break;
            case "/projects/scaffold": {
                if (typeof folder !== "string" || typeof name !== "string" || typeof create_folder !== "boolean")
                    throw new Error("bad json");
                if (create_github_repo !== undefined && typeof create_github_repo !== "boolean")
                    throw new Error("bad json");
                if (createGithubRepo !== undefined && typeof createGithubRepo !== "boolean")
                    throw new Error("bad json");
                const rawVisibility = github_visibility ?? githubVisibility;
                if (rawVisibility !== undefined && rawVisibility !== "private" && rawVisibility !== "public") {
                    throw new Error("bad json");
                }
                const wantStarterDocs = starter_docs ?? starterDocs;
                if (wantStarterDocs !== undefined && typeof wantStarterDocs !== "boolean")
                    throw new Error("bad json");
                const wantGithubRepo = create_github_repo === true || createGithubRepo === true;
                const project = await scaffoldProject(writer, name, folder, create_folder, git, now, projectsFolderOf(deps), {
                    createGithubRepo: wantGithubRepo,
                    starterDocuments: starterDocumentsFor(deps, wantStarterDocs, create_folder),
                    ...(rawVisibility ? { githubVisibility: rawVisibility } : {}),
                    ...(deps.gh ? { gh: deps.gh } : {}),
                });
                sendJson(res, 200, {
                    ...project,
                    order: project.order ?? null,
                });
                return;
            }
            case "/projects/pinned":
                if (typeof folder !== "string" || typeof pinned !== "boolean")
                    throw new Error("bad json");
                await setProjectPinned(writer, folder, pinned);
                break;
            case "/projects/delete":
                if (typeof folder !== "string" || typeof delete_files !== "boolean")
                    throw new Error("bad json");
                await deleteProject(writer, folder, delete_files, git, now);
                break;
            case "/projects/preview-command": {
                if (typeof folder !== "string")
                    throw new Error("bad json");
                const checked = validatePreviewCommand(preview_command);
                if (!checked.ok)
                    throw new Error(checked.error);
                await setProjectPreviewCommand(writer, folder, checked.command);
                break;
            }
            case "/projects/touch":
                if (typeof folder !== "string")
                    throw new Error("bad json");
                await touchProject(writer, folder, now);
                break;
        }
        sendJson(res, 200, { ok: true });
    }
    catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
}
//# sourceMappingURL=registry-routes.js.map