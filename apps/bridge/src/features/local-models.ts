/**
 * Model servers on the user's own computer:
 * `GET /models/local` (the runtimes found, with their models) and
 * `PUT /models/local/endpoints` (the servers the user added).
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { FileInUseError } from "../atomic-file.js";
import type { CliUpdatesManager } from "../cli-updates.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { LocalEndpointsInputError } from "../local-models/endpoints.js";
import { LocalModelsService } from "../local-models/service.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

const MAX_ENDPOINTS_BODY_BYTES = 64 * 1024;

export function createLocalModelsFeature(
  { options, config, log, requireAuth }: FeatureContext,
  cliUpdatesManager: CliUpdatesManager,
) {
  const service = options.localModels ?? new LocalModelsService({ appDataDir: config.appDataDir, log });

  /** The same rule as `/models/catalog`: model routes answer 503 while CLIs are being updated. */
  function refusedDuringCliUpdate(res: ServerResponse): boolean {
    if (!cliUpdatesManager.isUpdateRunning()) return false;
    sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
    return true;
  }

  function methodNotAllowed(res: ServerResponse, allow: string): void {
    res.setHeader("Allow", allow);
    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
  }

  return {
    service,
    async handle(req: IncomingMessage, res: ServerResponse, { method, path, url }: FeatureRoute): Promise<boolean> {
      if (path === "/models/local") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          methodNotAllowed(res, "GET");
          return true;
        }
        if (refusedDuringCliUpdate(res)) return true;
        const snapshot = await service.snapshot({ refresh: url.searchParams.get("refresh") === "1" });
        sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        return true;
      }

      if (path === "/models/local/endpoints") {
        if (!requireAuth(req, res)) return true;
        if (method !== "PUT") {
          methodNotAllowed(res, "PUT");
          return true;
        }
        const raw = await readBodyBuffer(req, MAX_ENDPOINTS_BODY_BYTES);
        if (!Buffer.isBuffer(raw)) {
          sendJson(res, raw.status, { error: raw.message, code: raw.status === 413 ? "payload_too_large" : "bad_request" });
          return true;
        }
        let body: unknown;
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "Malformed JSON body.", code: "bad_request" });
          return true;
        }
        if (refusedDuringCliUpdate(res)) return true;
        try {
          const snapshot = await service.replaceEndpoints(body);
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error) {
          if (error instanceof LocalEndpointsInputError) {
            sendJson(res, 400, { error: error.message, code: "bad_request" });
          } else if (error instanceof FileInUseError) {
            sendJson(res, 503, { error: error.message, code: "file_in_use" });
          } else {
            // The message may carry a path; the body never does, so neither reaches the client.
            log(`[bridge] local endpoints were not saved: ${error instanceof Error ? error.message : String(error)}`);
            sendJson(res, 500, { error: "The endpoints could not be saved.", code: "local_endpoints_error" });
          }
        }
        return true;
      }
      return false;
    },
  };
}
