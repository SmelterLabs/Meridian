import { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { CliUpdatesManager, createProductionCliUpdatesManager, validateRefreshBody, validateRunBody } from "../cli-updates.js";
import { resolveDetectorDeps } from "../cli-update-providers.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

export function createCliUpdates({ options, termhostOrigin, token, requireAuth }: FeatureContext) {
  const cliUpdatesManager =
    options.cliUpdatesManager ??
    (options.cliUpdatesDeps
      ? new CliUpdatesManager({
          ...resolveDetectorDeps(options.cliUpdatesDeps),
          termhostOrigin,
          token,
          ...options.cliUpdatesDeps,
        })
      : createProductionCliUpdatesManager({
          termhostOrigin,
          token,
          nodePath: process.execPath,
        }));
  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      if (path === "/cli-updates") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        try {
          const snapshot = await cliUpdatesManager.getSnapshot();
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error: unknown) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code === "cli_update_in_progress") {
            sendJson(res, 409, { error: "CLI update is in progress.", code });
          } else if (code === "shutting_down") {
            sendJson(res, 503, { error: "Server is shutting down.", code });
          } else {
            sendJson(res, 500, { error: "CLI inventory unavailable.", code: "cli_updates_error" });
          }
        }
        return true;
      }

      if (path === "/cli-updates/refresh") {
        if (!requireAuth(req, res)) return true;
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        const raw = await readBodyBuffer(req, 4096);
        if (!Buffer.isBuffer(raw)) {
          sendJson(res, raw.status, {
            error: raw.message,
            code: raw.status === 413 ? "payload_too_large" : "invalid_request",
          });
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "Malformed JSON body.", code: "invalid_json" });
          return true;
        }
        const validation = validateRefreshBody(parsed);
        if (!validation.ok) {
          sendJson(res, validation.status, { error: validation.error!, code: validation.code! });
          return true;
        }
        try {
          const snapshot = await cliUpdatesManager.refresh();
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error: unknown) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code === "cli_update_in_progress") {
            sendJson(res, 409, { error: "CLI update is in progress.", code });
          } else if (code === "shutting_down") {
            sendJson(res, 503, { error: "Server is shutting down.", code });
          } else {
            sendJson(res, 500, { error: "CLI inventory unavailable.", code: "cli_updates_error" });
          }
        }
        return true;
      }

      if (path === "/cli-updates/run") {
        if (!requireAuth(req, res)) return true;
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        const raw = await readBodyBuffer(req, 4096);
        if (!Buffer.isBuffer(raw)) {
          sendJson(res, raw.status, {
            error: raw.message,
            code: raw.status === 413 ? "payload_too_large" : "invalid_request",
          });
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "Malformed JSON body.", code: "invalid_json" });
          return true;
        }
        const validation = validateRunBody(parsed);
        if (!validation.ok) {
          sendJson(res, validation.status, { error: validation.error!, code: validation.code! });
          return true;
        }
        const runResult = cliUpdatesManager.startUpdate(validation.ids);
        if (!runResult.ok) {
          sendJson(res, runResult.status, { error: runResult.error!, code: runResult.code! });
          return true;
        }
        sendJson(res, 202, runResult.snapshot as unknown as Record<string, unknown>);
        return true;
      }
      return false;
    },
    cliUpdatesManager,
    stop: () => cliUpdatesManager.close(),
  };
}
