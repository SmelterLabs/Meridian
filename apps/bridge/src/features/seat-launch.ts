import { type IncomingMessage, type ServerResponse } from "node:http";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { MalformedProfilesError } from "../profiles.js";
import { PROJECT_REGISTRY_ERROR_CODE, ProjectRegistryUnavailableError, readProjectRegistryRows } from "../project-registry.js";
import { ensureOpencodeTerminalConfig } from "../opencode-terminal-config.js";
import { injectAccountIntoPtyStart, PtyAccountResolutionError } from "../pty-start.js";
import {
  handleSeatLaunchPrefsRoute,
  SeatLaunchPrefsStore,
  SeatLaunchPrefsUnavailableError,
  SEAT_LAUNCH_PREFS_ERROR_CODE,
} from "../seat-launch-prefs.js";
import { createRuntimePtyStarter, handleSeatOpenRoute, type SeatOpenDeps } from "../seat-open.js";
import { createTermhostProxy, TERMHOST_CLIENT_HEADER_VALUE } from "../termhost-proxy.js";
import { CliUpdatesManager } from "../cli-updates.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

const MAX_PTY_START_BODY_BYTES = 256 * 1024;

export function createSeatLaunch({ options, config, termhostOrigin, token, log, requireAuth }: FeatureContext, cliUpdatesManager: CliUpdatesManager, termhostProxy: ReturnType<typeof createTermhostProxy>) {
  const seatLaunchPrefs = options.seatLaunchPrefs ?? SeatLaunchPrefsStore.inStateDir(config.appDataDir);
  const seatOpenDeps: SeatOpenDeps = {
    readRegistry: () => readProjectRegistryRows(options.registryPath),
    loadProfiles: async () => (await options.profilesStore.getDocument()).profiles,
    loadAccounts: () => options.accountManager.getAccounts(),
    loadAccountPolicy: () => options.accountManager.getPolicy(),
    loadPrefs: () => seatLaunchPrefs.prefs(),
    startPty:
      options.seatOpenStartPty ??
      createRuntimePtyStarter({
        termhostOrigin,
        token,
        guard: cliUpdatesManager,
        injectAccount: (body) =>
          injectAccountIntoPtyStart(body, { loadProfiles: () => options.profilesStore.tryLoad(), bindings: options.accountBindings, log }),
        accountRefusal: (error) =>
          error instanceof PtyAccountResolutionError ? { status: error.status, code: error.code, message: error.message } : null,
        clientHeader: TERMHOST_CLIENT_HEADER_VALUE,
      }),
  };
  /** A store /seats/open reads that cannot answer: 503 with its own code, never a guess. */
  const seatOpenUnavailable = (error: unknown): { status: number; code: string; message: string } | null => {
    if (error instanceof ProjectRegistryUnavailableError) return { status: 503, code: PROJECT_REGISTRY_ERROR_CODE, message: error.message };
    if (error instanceof SeatLaunchPrefsUnavailableError) return { status: 503, code: SEAT_LAUNCH_PREFS_ERROR_CODE, message: error.message };
    if (error instanceof MalformedProfilesError) return { status: 503, code: "profiles_unavailable", message: error.message };
    return null;
  };
  async function listLiveSessions(): Promise<unknown> {
    try {
      const res = await fetch(`${termhostOrigin}/pty/list_sessions`, {
        headers: {
          authorization: `Bearer ${token}`,
          "x-meridian-client": "cockpit",
        },
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }
  async function handlePtyStart(req: IncomingMessage, res: ServerResponse, pathWithSearch: string): Promise<void> {
    if (cliUpdatesManager.isUpdateRunning()) {
      sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
      return;
    }
    cliUpdatesManager.incrementInFlightStarts();
    let definitive = false;
    try {
      const body = await readBodyBuffer(req, MAX_PTY_START_BODY_BYTES);
      if (!Buffer.isBuffer(body)) {
        sendJson(res, body.status, { error: body.message });
        definitive = true;
        return;
      }
      let forwarded: Buffer;
      try {
        forwarded = await injectAccountIntoPtyStart(body, {
          loadProfiles: () => options.profilesStore.tryLoad(),
          bindings: options.accountBindings,
          log,
        });
      } catch (error) {
        if (error instanceof PtyAccountResolutionError) {
          sendJson(res, error.status, { error: error.message, code: error.code });
          definitive = true;
          return;
        }
        throw error;
      }
      await ensureOpencodeTerminalConfig(forwarded, { log });
      await termhostProxy(req, res, pathWithSearch, forwarded);
      if (res.statusCode >= 200 && res.statusCode < 500) {
        definitive = true;
      }
    } finally {
      cliUpdatesManager.decrementInFlightStarts();
      if (!definitive) {
        cliUpdatesManager.markUncertainStart();
      }
    }
  }

  async function handleOpencodeModels(req: IncomingMessage, res: ServerResponse, pathWithSearch: string): Promise<void> {
    if (cliUpdatesManager.isUpdateRunning()) {
      sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
      return;
    }
    cliUpdatesManager.incrementInFlightStarts();
    try {
      await termhostProxy(req, res, pathWithSearch);
    } finally {
      cliUpdatesManager.decrementInFlightStarts();
    }
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      // Bridge-native under the proxied /seats prefix (proxyDenied in routes-table.ts).
      if (path === "/seats/open" || path === "/seats/launch-prefs") {
        if (!requireAuth(req, res)) return true;
        if (path === "/seats/open") await handleSeatOpenRoute(req, res, method, seatOpenDeps, seatOpenUnavailable);
        else await handleSeatLaunchPrefsRoute(req, res, method, seatLaunchPrefs);
        return true;
      }
      return false;
    },
    seatOpenDeps,
    seatOpenUnavailable,
    listLiveSessions,
    async handleRuntime(req: IncomingMessage, res: ServerResponse, method: string, path: string, pathWithSearch: string) {
      if (method === "POST" && path === "/pty/start") {
        await handlePtyStart(req, res, pathWithSearch);
        return true;
      }
      if (path === "/opencode/models") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        await handleOpencodeModels(req, res, pathWithSearch);
        return true;
      }
      return false;
    },
  };
}
