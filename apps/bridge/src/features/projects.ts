import { type IncomingMessage, type ServerResponse } from "node:http";
import { sendJson } from "../http-util.js";
import {
  PROJECT_REGISTRY_ERROR_CODE,
  ProjectRegistryUnavailableError,
  readProjectRegistryRows,
  toDaemonProjectRow,
} from "../project-registry.js";
import { handleRegistryRoute } from "../registry-routes.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

export function createProjects({ options, requireAuth }: FeatureContext) {
  async function handleProjectsList(res: ServerResponse, asReload = false): Promise<void> {
    let rows;
    try {
      rows = await readProjectRegistryRows(options.registryPath);
    } catch (error) {
      if (!(error instanceof ProjectRegistryUnavailableError)) throw error;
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

  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      if (method === "GET" && path === "/projects") {
        if (!requireAuth(req, res)) return true;
        await handleProjectsList(res);
        return true;
      }

      // The registry is read fresh from disk on every GET /projects, so a reload
      // has nothing to invalidate; it answers with the current rows.
      if (method === "POST" && path === "/projects/reload") {
        if (!requireAuth(req, res)) return true;
        req.resume();
        await handleProjectsList(res, true);
        return true;
      }
      return false;
    },
    async handleRuntime(req: IncomingMessage, res: ServerResponse, method: string, path: string, pathWithSearch: string) {
      // Only session history is owned by the Runtime. Never forward an unknown registry mutation.
      if (!path.startsWith("/projects/") || path === "/projects/recent-sessions") return false;
      if (options.registryRouteDeps) {
        const handled = await handleRegistryRoute(
          req,
          res,
          { method, path, url: pathWithSearch },
          options.registryRouteDeps,
        );
        if (handled) return true;
      }
      sendJson(res, 404, { error: "Not found" });
      return true;
    },
  };
}
