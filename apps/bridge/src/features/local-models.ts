/**
 * Model servers on the user's own computer:
 * `GET /models/local` (the runtimes found, with their models),
 * `PUT /models/local/endpoints` (the servers the user added), and the routes
 * that load, swap and unload a model: `POST /models/local/plan`, `/apply` and
 * `/cancel`, `GET /models/local/operations`, and `GET`/`PUT /models/local/settings`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { FileInUseError } from "../atomic-file.js";
import type { CliUpdatesManager } from "../cli-updates.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { LocalEndpointsInputError, LocalEndpointsUnreadableError } from "../local-models/endpoints.js";
import { LocalModelLifecycle, LocalModelLifecycleError } from "../local-models/lifecycle.js";
import { LocalModelsService } from "../local-models/service.js";
import { LocalModelSettingsInputError, LocalModelSettingsStore, LocalModelSettingsUnreadableError } from "../local-models/settings.js";
import { fromThisComputer } from "../auth.js";
import { isLoopbackUrl } from "../local-models/address.js";
import { LocalModelCatalog } from "../local-models/catalog.js";
import { LocalModelCommandInputError, LocalModelCommandsUnreadableError, parseCommandFields } from "../local-models/commands.js";
import type { LocalModelCommands } from "../../../../shared/contracts/local-models.js";
import type { LocalTurnGate } from "../local-models/turn-gate.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

const MAX_ENDPOINTS_BODY_BYTES = 64 * 1024;

export function createLocalModelsFeature(
  { options, config, log, requireAuth }: FeatureContext,
  cliUpdatesManager: CliUpdatesManager,
) {
  const service = options.localModels ?? new LocalModelsService({ appDataDir: config.appDataDir, log });
  const lifecycle = new LocalModelLifecycle({
    service,
    settings: new LocalModelSettingsStore(config.appDataDir),
    commands: service.commands,
    ...options.localModelTiming,
    ...options.localModelProcesses,
  });

  async function commandsView(req: IncomingMessage): Promise<LocalModelCommands> {
    return { editable: fromThisComputer(req), commands: await service.commands.saved() };
  }

  /** Saves or removes one model's commands, after checking the server it is for. */
  async function saveCommand(req: IncomingMessage, body: unknown): Promise<LocalModelCommands> {
    const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const unknown = record ? Object.keys(record).find((key) => !["endpointId", "model", "command"].includes(key)) : undefined;
    if (!record || unknown !== undefined || typeof record.endpointId !== "string" || typeof record.model !== "string" ||
      record.model.trim() === "" || record.model.length > 512 || /[\u0000-\u001f\u007f]/.test(record.model) ||
      record.command === undefined) {
      throw new LocalModelCommandInputError('The body must be { "endpointId", "model", "command" }, with "command": null to remove one.');
    }
    const row = (await service.rows()).find((candidate) => candidate.id === record.endpointId);
    if (!row) throw new LocalModelCommandInputError("There is no such model server.");
    const fields = record.command === null ? null : parseCommandFields(record.command);
    if (fields) {
      // A program started here serves on this computer: a server on another computer cannot be one.
      if (!isLoopbackUrl(new URL(row.baseUrl))) {
        throw new LocalModelCommandInputError(`${row.name} is on another computer. Start and stop commands are for servers on this one.`);
      }
      const runtime = (await service.snapshot()).runtimes.find((candidate) => candidate.id === row.id);
      if (runtime?.status === "running" && runtime.capabilities.canLoad) {
        throw new LocalModelCommandInputError(`${runtime.name} loads and unloads models itself; it needs no commands.`);
      }
    }
    await service.commands.set(row.id, record.model.trim(), fields);
    service.invalidate();
    log(`[bridge] start and stop commands for a local model were ${fields ? "saved" : "removed"}`);
    return commandsView(req);
  }
  const catalog = options.localModelCatalog ?? new LocalModelCatalog({ service, appDataDir: config.appDataDir, log });
  /**
   * What every turn on a local model passes through before its CLI is asked
   * anything. The catalogue matches the model to its server even while that
   * server is off, so the turn is told to start it instead of failing in the CLI.
   */
  const gate: LocalTurnGate = { lifecycle, resolve: (modelId) => catalog.resolve(modelId) };

  /** The JSON body of a small request, or null once the refusal has been sent. */
  async function readJson(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | null> {
    const raw = await readBodyBuffer(req, MAX_ENDPOINTS_BODY_BYTES);
    if (!Buffer.isBuffer(raw)) {
      sendJson(res, raw.status, { error: raw.message, code: raw.status === 413 ? "payload_too_large" : "bad_request" });
      return null;
    }
    try {
      return { body: JSON.parse(raw.toString("utf8")) as unknown };
    } catch {
      sendJson(res, 400, { error: "Malformed JSON body.", code: "bad_request" });
      return null;
    }
  }

  /** Answers with what the engine resolved to, or with its refusal in the user's words. */
  async function answer(res: ServerResponse, work: () => Promise<unknown>): Promise<void> {
    try {
      sendJson(res, 200, await work() as Record<string, unknown>);
    } catch (error) {
      if (error instanceof LocalModelLifecycleError) {
        sendJson(res, error.status, { error: error.message, code: error.code, ...error.detail });
      } else if (error instanceof LocalModelSettingsInputError || error instanceof LocalModelCommandInputError) {
        sendJson(res, 400, { error: error.message, code: "bad_request" });
      } else if (error instanceof FileInUseError) {
        sendJson(res, 503, { error: error.message, code: "file_in_use" });
      } else if (error instanceof LocalModelCommandsUnreadableError) {
        sendJson(res, 503, { error: error.message, code: "commands_unreadable" });
      } else if (error instanceof LocalModelSettingsUnreadableError) {
        sendJson(res, 503, { error: error.message, code: "settings_unreadable" });
      } else {
        log(`[bridge] local model request failed: ${error instanceof Error ? error.message : String(error)}`);
        sendJson(res, 500, { error: "The model server could not be changed.", code: "local_models_error" });
      }
    }
  }

  /** The same rule as `/models/catalog`: model routes answer 503 while CLIs are being updated. */
  function refusedDuringCliUpdate(res: ServerResponse): boolean {
    if (!cliUpdatesManager.holdsStarts()) return false;
    sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
    return true;
  }

  function methodNotAllowed(res: ServerResponse, allow: string): void {
    res.setHeader("Allow", allow);
    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
  }

  /**
   * The catalogue sessions read: the chat's model list and the providers OpenCode is started with. Only a
   * Bridge that was given its detection service has one. A Bridge composed without it (a test server) asks
   * no port for a chat that has nothing to do with local models.
   */
  const sessionCatalog = options.localModelCatalog ?? (options.localModels ? catalog : undefined);

  return {
    service,
    catalog,
    sessionCatalog,
    lifecycle,
    gate,
    stop: () => lifecycle.dispose(),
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
        // Where the Bridge sends requests, and which variable of this computer goes with them, is set only from
        // the computer it runs on.
        if (!fromThisComputer(req)) {
          req.resume();
          sendJson(res, 403, {
            error: "Model servers can be added, changed or removed only from a browser on the computer Meridian runs on.",
            code: "endpoints_local_only",
          });
          return true;
        }
        const parsed = await readJson(req, res);
        if (!parsed) return true;
        const { body } = parsed;
        if (refusedDuringCliUpdate(res)) return true;
        try {
          const snapshot = await service.replaceEndpoints(body);
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error) {
          if (error instanceof LocalEndpointsInputError) {
            sendJson(res, 400, { error: error.message, code: "bad_request" });
          } else if (error instanceof LocalEndpointsUnreadableError) {
            sendJson(res, 503, { error: error.message, code: "endpoints_unreadable" });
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

      if (path === "/models/local/operations") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          methodNotAllowed(res, "GET");
          return true;
        }
        await answer(res, () => lifecycle.status());
        return true;
      }

      if (path === "/models/local/settings") {
        if (!requireAuth(req, res)) return true;
        if (method === "GET") {
          await answer(res, () => lifecycle.savedSettings());
          return true;
        }
        if (method !== "PUT") {
          methodNotAllowed(res, "GET, PUT");
          return true;
        }
        const parsed = await readJson(req, res);
        if (parsed) await answer(res, () => lifecycle.saveSettings(parsed.body));
        return true;
      }

      if (path === "/models/local/commands") {
        if (!requireAuth(req, res)) return true;
        if (method === "GET") {
          await answer(res, () => commandsView(req));
          return true;
        }
        if (method !== "PUT") {
          methodNotAllowed(res, "GET, PUT");
          return true;
        }
        // Which programs the Bridge runs is set only from the computer it runs on. A browser on another device
        // may start and stop a model whose commands are saved, but never say what is executed.
        if (!fromThisComputer(req)) {
          req.resume();
          sendJson(res, 403, {
            error: "Start and stop commands can be changed only from a browser on the computer Meridian runs on.",
            code: "commands_local_only",
          });
          return true;
        }
        const parsed = await readJson(req, res);
        if (parsed) await answer(res, () => saveCommand(req, parsed.body));
        return true;
      }

      if (path === "/models/local/plan" || path === "/models/local/apply" || path === "/models/local/cancel") {
        if (!requireAuth(req, res)) return true;
        if (method !== "POST") {
          methodNotAllowed(res, "POST");
          return true;
        }
        const parsed = await readJson(req, res);
        if (!parsed) return true;
        if (path === "/models/local/cancel") {
          const endpointId = (parsed.body as { endpointId?: unknown } | null)?.endpointId;
          if (typeof endpointId !== "string") sendJson(res, 400, { error: "Cancel needs an endpointId.", code: "bad_request" });
          else sendJson(res, 200, { cancelled: lifecycle.cancel(endpointId) });
          return true;
        }
        // The same rule as the model list: nothing is asked of a model server while CLIs are being updated.
        if (refusedDuringCliUpdate(res)) return true;
        await answer(res, () => (path === "/models/local/plan" ? lifecycle.plan(parsed.body) : lifecycle.apply(parsed.body)));
        return true;
      }
      return false;
    },
  };
}
