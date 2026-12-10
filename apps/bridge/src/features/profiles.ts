import { type IncomingMessage, type ServerResponse } from "node:http";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { CodexModelsLoader } from "../codex-models.js";
import { ModelChangeApplyError, ModelChangesPartialWriteError } from "../model-defaults-apply.js";
import { MODEL_DEFAULTS_BASELINE, policyViewFromProfiles } from "../model-defaults-policy.js";
import { createModelFleet, validateModelDefaultsBody, type ModelFleet } from "../model-fleet.js";
import { createModelInventoryService } from "../model-inventory.js";
import { handleProfilesRoute } from "../profiles-routes.js";
import { readLiveHarnessModels } from "../live-harness-models.js";
import { MalformedProfilesError } from "../profiles.js";
import { PROJECT_REGISTRY_ERROR_CODE } from "../project-registry.js";
import { RegistryWriter } from "../registry-writer.js";
import { CliUpdatesManager, validateRefreshBody } from "../cli-updates.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

export function createProfiles({ options, config, log, requireAuth, isClosing }: FeatureContext, cliUpdatesManager: CliUpdatesManager) {
  const codexModels =
    options.codexModels ??
    new CodexModelsLoader({
      accountManager: options.accountManager,
      ...(options.accountBindings ? { accountBindings: options.accountBindings } : {}),
      log,
    });
  const modelFleet: ModelFleet | null = (() => {
    if (options.modelFleet !== undefined) return options.modelFleet;
    const registryWriter =
      options.registryRouteDeps?.writer ??
      (options.registryPath ? new RegistryWriter(options.registryPath) : null);
    if (!registryWriter) return null;
    const inventory = createModelInventoryService({
      appDataDir: config.appDataDir,
      codexModels,
    });
    return createModelFleet({
      appDataDir: config.appDataDir,
      inventory,
      profilesStore: options.profilesStore,
      registryWriter,
    });
  })();

  let postUpdateRefreshInFlight: Promise<void> | null = null;
  const unsubscribeRunComplete = modelFleet
    ? cliUpdatesManager.onRunComplete(() => {
        if (isClosing()) return;
        const fleet = modelFleet;
        const run = Promise.resolve()
          .then(() => fleet.refresh())
          .then(
            () => undefined,
            (error: unknown) => {
              log(`[bridge] post-update model inventory refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            },
          )
          .finally(() => {
            if (postUpdateRefreshInFlight === run) {
              postUpdateRefreshInFlight = null;
            }
          });
        postUpdateRefreshInFlight = run;
      })
    : undefined;

  /** Admission signals for this request; X-Forwarded-* is deliberately not read. */
  function sendModelFleetError(res: ServerResponse, error: unknown): void {
    if (error instanceof ModelChangeApplyError) {
      sendJson(res, 400, { error: error.message, code: error.code });
      return;
    }
    if (error instanceof ModelChangesPartialWriteError) {
      sendJson(res, 500, {
        error: error.message,
        code: "model_changes_partial_write",
        store: error.store,
      });
      return;
    }
    if (error instanceof MalformedProfilesError) {
      sendJson(res, 500, { error: error.message });
      return;
    }
    log(`[bridge] model fleet request failed: ${error instanceof Error ? error.message : String(error)}`);
    sendJson(res, 500, { error: "Model fleet request failed.", code: "model_fleet_error" });
  }

  async function readModelFleetJsonBody(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{ ok: true; value: unknown } | { ok: false }> {
    const raw = await readBodyBuffer(req, 4096);
    if (!Buffer.isBuffer(raw)) {
      sendJson(res, raw.status, {
        error: raw.message,
        code: raw.status === 413 ? "payload_too_large" : "bad_request",
      });
      return { ok: false };
    }
    try {
      return { ok: true, value: JSON.parse(raw.toString("utf8")) as unknown };
    } catch {
      sendJson(res, 400, { error: "Malformed JSON body.", code: "bad_request" });
      return { ok: false };
    }
  }

  async function handleModelsPolicy(req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
    if (method === "GET") {
      let doc;
      try {
        doc = await options.profilesStore.getDocument();
      } catch (err) {
        if (err instanceof MalformedProfilesError) {
          sendJson(res, 500, { error: err.message });
          return;
        }
        throw err;
      }
      const derived = policyViewFromProfiles(doc.profiles);
      sendJson(res, 200, {
        state: "active",
        revision: doc.revision,
        harnesses: derived.harnesses,
        baseline: MODEL_DEFAULTS_BASELINE,
      });
      return;
    }
    if (method !== "PUT") {
      res.setHeader("Allow", "GET, PUT");
      sendJson(res, 405, { error: "Method not allowed." });
      return;
    }
    // The policy is a view over the profile document; edits go through PUT /profiles.
    req.resume();
    sendJson(res, 409, { error: "policy is derived from profiles; PUT /profiles" });
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path, url }: FeatureRoute): Promise<boolean> {
      if (path === "/models/policy") {
        if (!requireAuth(req, res)) return true;
        await handleModelsPolicy(req, res, method);
        return true;
      }

      if (path === "/models/catalog") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        if (cliUpdatesManager.isUpdateRunning()) {
          sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
          return true;
        }
        cliUpdatesManager.incrementInFlightStarts();
        try {
          const catalog = await options.modelsCatalog.getCatalog({
            refresh: url.searchParams.get("refresh") === "1",
          });
          sendJson(res, 200, catalog as unknown as Record<string, unknown>);
        } finally {
          cliUpdatesManager.decrementInFlightStarts();
        }
        return true;
      }

      if (path === "/models/codex") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        const result = await codexModels.load();
        sendJson(res, result.status, result.body as unknown as Record<string, unknown>);
        return true;
      }

      if (path === "/models/inventory") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        if (!modelFleet) {
          sendJson(res, 503, {
            error: "Project registry path is not configured.",
            code: PROJECT_REGISTRY_ERROR_CODE,
            failure: "no-registry-path",
          });
          return true;
        }
        try {
          const snapshot = await modelFleet.snapshot();
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error) {
          sendModelFleetError(res, error);
        }
        return true;
      }

      if (path === "/models/inventory/refresh") {
        if (!requireAuth(req, res)) return true;
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        if (!modelFleet) {
          sendJson(res, 503, {
            error: "Project registry path is not configured.",
            code: PROJECT_REGISTRY_ERROR_CODE,
            failure: "no-registry-path",
          });
          return true;
        }
        const parsed = await readModelFleetJsonBody(req, res);
        if (!parsed.ok) return true;
        const validation = validateRefreshBody(parsed.value);
        if (!validation.ok) {
          sendJson(res, 400, { error: validation.error ?? "Invalid request body.", code: "bad_request" });
          return true;
        }
        if (cliUpdatesManager.isUpdateRunning()) {
          sendJson(res, 409, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
          return true;
        }
        try {
          const snapshot = await modelFleet.refresh();
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error) {
          sendModelFleetError(res, error);
        }
        return true;
      }

      if (path === "/models/defaults") {
        if (!requireAuth(req, res)) return true;
        if (method !== "PUT") {
          res.setHeader("Allow", "PUT");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        if (!modelFleet) {
          sendJson(res, 503, {
            error: "Project registry path is not configured.",
            code: PROJECT_REGISTRY_ERROR_CODE,
            failure: "no-registry-path",
          });
          return true;
        }
        const parsed = await readModelFleetJsonBody(req, res);
        if (!parsed.ok) return true;
        const validation = validateModelDefaultsBody(parsed.value);
        if (!validation.ok) {
          sendJson(res, 400, { error: validation.error, code: "bad_request" });
          return true;
        }
        if (cliUpdatesManager.isUpdateRunning()) {
          sendJson(res, 409, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
          return true;
        }
        try {
          const snapshot = await modelFleet.setDefault(validation.input);
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error) {
          sendModelFleetError(res, error);
        }
        return true;
      }

      if (path === "/profiles") {
        if (!requireAuth(req, res)) return true;
        if (await handleProfilesRoute(req, res, { method, path }, options.profilesStore, readLiveHarnessModels)) return true;
      }
      return false;
    },
    stop() {
      unsubscribeRunComplete?.();
      return postUpdateRefreshInFlight ?? Promise.resolve();
    },
  };
}
