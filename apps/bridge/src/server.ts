import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { authorizeApiOrigin, authorizeBearer, authorizeTokenBootstrap, type RequestOriginInput } from "./auth.js";
import { readBodyBuffer, sendJson } from "./http-util.js";
import { allowedMethodsFor, isTermhostProxyPath } from "./routes-table.js";
import type { AccountBindingRegistry } from "./account-auth.js";
import type { AccountManager } from "./account-types.js";
import { BUILD_IDENTITY, DEFAULT_ALLOWED_ORIGINS, SERVICE_NAME, SERVICE_VERSION, type BridgeConfig } from "./config.js";
import { CodexModelsLoader } from "./codex-models.js";
import { type ModelFleet } from "./model-fleet.js";
import type { ModelsCatalog } from "./models-catalog.js";
import { type CollectorSource } from "./insights/collector-sources.js";
import type { InsightsSynthetic } from "./insights/worker-protocol.js";
import { type ProfilesStore } from "./profiles.js";
import { createBoundedGitRunner, type ProjectOverlapsGit } from "./project-overlaps.js";
import { type SeatChangesDeps } from "./seat-changes.js";
import { SeatLaunchPrefsStore } from "./seat-launch-prefs.js";
import { type SeatOpenDeps } from "./seat-open.js";
import { type RegistryRouteDeps } from "./registry-routes.js";
import { createStaticUiHandler, isUiServed, resolveUiDir } from "./static-ui.js";
import { createTermhostProxy, resolveTermhostOrigin } from "./termhost-proxy.js";
import { createTermhostWsHandler, type TermhostWsHandler } from "./termhost-ws.js";
import type { UsageRosterService } from "./usage/roster.js";
import { CliUpdatesManager, createProductionCliUpdatesManager, type CliUpdatesManagerDeps } from "./cli-updates.js";
import { detectInstalledClis } from "./cli-update-providers.js";
import type { FeatureContext } from "./features/context.js";
import { createCliUpdates } from "./features/cli-updates.js";
import { createWorkerActivity } from "./features/worker-activity.js";
import { createSeatLaunch } from "./features/seat-launch.js";
import { createSeatRestoreFeature } from "./features/seat-restore.js";
import { createSeatDiagnostics } from "./features/seat-diagnostics.js";
export { encodeProjectOverlapsHttp, PROJECT_OVERLAPS_HTTP_RESPONSE_MAX_BYTES, probeTcpPort, seatChangesErrorResponse } from "./features/seat-diagnostics.js";
import { createInsights } from "./features/insights.js";
import { createAccounts } from "./features/accounts.js";
import { createProfiles } from "./features/profiles.js";
import { createProjects } from "./features/projects.js";
import { createProjectChatFeature } from "./features/project-chat.js";
import { createReviewFeature } from "./features/review.js";
import { createDeployFeature } from "./features/deploy.js";
import { createAppUpdateFeature } from "./features/app-update.js";
import { createGitHubFeature } from "./features/github.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "./project-registry.js";
import { TaskWorktreeSweeper } from "./sessions/sweep.js";
import { claimsNativePath, usesNamespaceFallback, type FeatureName } from "./features/routing.js";
import type { FeatureHandler } from "./features/context.js";

export interface BridgeServerOptions {
  readonly config: BridgeConfig;
  /** The daemon bearer token, already loaded. Never logged or echoed. */
  readonly token: string;
  /** Separate PM-only credential; never bootstrapped or forwarded to Runtime. */
  readonly pmToken?: string;
  readonly accountManager: AccountManager;
  readonly accountBindings?: AccountBindingRegistry;
  readonly refreshIdentities?: () => Promise<void>;
  readonly profilesStore: ProfilesStore;
  readonly usageRoster: UsageRosterService;
  readonly modelsCatalog: ModelsCatalog;
  readonly registryRouteDeps?: RegistryRouteDeps;
  readonly registryPath?: string;
  readonly uiDir?: string;
  readonly termhostOrigin?: string;
  readonly log?: (message: string) => void;
  /**
   * Git runner for GET /seat-changes. Defaults to the worker-setup runner
   * (`registryRouteDeps.setupDeps.git`: execFile, argument arrays, no shell).
   */
  readonly seatChangesGit?: SeatChangesDeps["git"];
  /**
   * Git runner for GET /project-overlaps. Defaults to the accepted bounded
   * runner (async execFile, argument arrays, no shell, timeout, output cap,
   * abort signal). Tests pass a fixture runner.
   */
  readonly projectOverlapsGit?: ProjectOverlapsGit;
  /** Runtime WebSocket probe for GET /diagnostics; defaults to a bounded TCP connect. */
  readonly diagnosticsProbeRuntimeWs?: () => Promise<PortProbe>;
  /** Optional clock for GET /insights routes; defaults to `() => new Date()`. */
  readonly insightsClock?: () => Date;
  /** Optional project key override for GET /insights routes. */
  readonly currentProjectKey?: string;
  /** Run one background collect after listen. Vitest skips that unless this is set. */
  readonly insightsCollectOnStart?: boolean;
  readonly insightsWorkerEntry?: string;
  readonly insightsWorkerCwd?: string;
  readonly insightsSynthetic?: InsightsSynthetic | null;
  readonly insightsCollectTimeLimitMs?: number;
  readonly insightsLockTimeoutMs?: number;
  /** Fixture sources. Production snapshots account bindings instead. */
  readonly insightsSources?: readonly CollectorSource[];
  readonly cliUpdatesManager?: CliUpdatesManager;
  readonly cliUpdatesDeps?: Partial<CliUpdatesManagerDeps>;
  readonly codexModels?: CodexModelsLoader;
  readonly modelFleet?: ModelFleet | null;
  /** `seat-launch-prefs.json`; defaults to the file in `config.appDataDir`. */
  readonly seatLaunchPrefs?: SeatLaunchPrefsStore;
  /** Server-side registered start for POST /seats/open; defaults to the Runtime. */
  readonly seatOpenStartPty?: SeatOpenDeps["startPty"];
  /** Fake CLI child for tests; production starts Claude, Codex, or Antigravity lazily. */
  readonly projectChatSpawn?: import("./project-chat/cli-drivers.js").ChatSpawnFn;
  /** Post-merge build tracker for `/deploy/*`; tests inject one with fake runners. */
  readonly postMergeDeploy?: import("./post-merge-deploy.js").PostMergeDeploy;
  /** Meridian self-updater for `/app-update/*`; tests inject one with fake runners. */
  readonly appUpdater?: import("./app-updater.js").AppUpdater;
  /** Command runner for `/github/*`; tests inject a mock runner instead of invoking real gh/git. */
  readonly githubRunner?: import("./github.js").GitHubCommandRunner;
  /** OS process check before removing a task worktree; tests inject a stub instead of spawning PowerShell. */
  readonly findProcessesInFolder?: import("./sessions/worktree.js").ProcessFinder;
  /** Run startup/periodic task worktree reconciliation sweep in tests when explicitly enabled. */
  readonly taskSweepOnStart?: boolean;
  /** Optional task-disk monitor override for `/diagnostics/task-disk` (tests). */
  readonly taskDiskMonitor?: import("./task-disk.js").TaskDiskMonitor;
}

/** One reachability reading: `ok` means a connection was accepted, nothing more. */
export interface PortProbe {
  readonly state: "ok" | "unreachable";
  readonly detail: string | null;
}

export interface BridgeServer {
  readonly server: Server;
  readonly uiDir: string;
  readonly cliUpdatesManager: CliUpdatesManager;
  close(): Promise<void>;
  insightsWorkerPid(): number | null;
  insightsWorkerPhase(): string;
  insightsCollectAdmissions(): number;
}

export { readBodyBuffer };

/** Strip a trailing slash for route matching (`/profiles/` → `/profiles`). */
export function normalizeRoutePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export function createBridgeServer(options: BridgeServerOptions): BridgeServer {
  const { config, token } = options;
  let pmToken = options.pmToken;
  if (pmToken === undefined) {
    try { pmToken = readFileSync(join(config.appDataDir, "pm-token"), "utf8").trim(); } catch { /* Unprovisioned: confirmation fails closed. */ }
  }
  const pmCredential = pmToken && pmToken !== token ? pmToken : null;
  const log = options.log ?? ((message: string) => console.log(message));
  const uiDir = options.uiDir ?? resolveUiDir();
  const staticUi = createStaticUiHandler(uiDir);
  const termhostOrigin = options.termhostOrigin ?? resolveTermhostOrigin();
  const termhostProxy = createTermhostProxy({ origin: termhostOrigin, token });
  const context: FeatureContext = {
    options, config, token, termhostOrigin, log, requireAuth, originInput, isClosing: () => closing,
  };
  const cliUpdates = createCliUpdates(context);
  const { cliUpdatesManager } = cliUpdates;
  const activity = createWorkerActivity(context, pmCredential, () => listLiveSessions(), termhostProxy);
  const { workerActivity, stopObserved } = activity;
  const seatLaunch = createSeatLaunch(context, cliUpdatesManager, termhostProxy);
  const { seatOpenDeps, seatOpenUnavailable, listLiveSessions } = seatLaunch;
  const projectOverlapsGit = options.projectOverlapsGit ?? createBoundedGitRunner();
  const seatRestore = createSeatRestoreFeature(context, seatOpenDeps);
  const seatDiagnostics = createSeatDiagnostics(
    context,
    projectOverlapsGit,
    workerActivity,
    (projectKey) => projectChat.chat.sweepIdleTaskCaches(projectKey),
    () => taskSweeper.sweepNow(),
  );
  const insights = createInsights(context);
  /** Set synchronously by close(). Delayed continuations must never reopen the worker. */
  let closing = false;

  const accounts = createAccounts(context, cliUpdatesManager, (previous, next) =>
    projectChat.onAccountPolicyChanged(previous, next),
  );
  const profiles = createProfiles(context, cliUpdatesManager);
  const projects = createProjects(context);
  const activeWork = () => projectChat.activeTurns + review.activeRuns;
  const deploy = createDeployFeature(context, activeWork);
  const appUpdate = createAppUpdateFeature(
    context,
    () => ({ chatTurns: projectChat.activeTurns, reviews: review.activeRuns }),
    deploy.onLanded,
  );
  const github = createGitHubFeature(context);
  const projectChat = createProjectChatFeature(
    context,
    deploy.onLanded,
    deploy.onChatIdle,
    () => seatDiagnostics.invalidateTaskDisk(),
  );
  const review = createReviewFeature(context, projectChat.chat, deploy.onChatIdle);
  const sweepRegistryPath = options.registryPath ?? defaultProjectRegistryPath();
  const taskSweeper = new TaskWorktreeSweeper({
    projectChat: projectChat.chat,
    findProcessesInFolder: options.findProcessesInFolder,
    listProjects: async () => {
      const rows = await readProjectRegistryRows(sweepRegistryPath);
      return rows
        .filter((row): row is { key: string; folder: string } =>
          typeof row.key === "string" && row.key.length > 0 && typeof row.folder === "string" && row.folder.length > 0,
        )
        .map((row) => ({ key: row.key, folder: row.folder }));
    },
    log,
  });

  function originInput(req: IncomingMessage): RequestOriginInput {
    return {
      peerAddress: req.socket.remoteAddress,
      host: req.headers.host,
      origin: req.headers.origin,
      headerNames: Object.keys(req.headers),
      allowedOrigins: DEFAULT_ALLOWED_ORIGINS,
      servedOrigin: config.servedOrigin,
    };
  }

  /**
   * Every bearer route: the token first (401), then the same origin admission
   * (403) — the direct loopback cockpit or the configured served origin.
   */
  function requireAuth(req: IncomingMessage, res: ServerResponse): boolean {
    if (!authorizeBearer(req.headers.authorization, token)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return false;
    }
    if (!authorizeApiOrigin(originInput(req))) {
      sendJson(res, 403, { error: "Forbidden" });
      return false;
    }
    return true;
  }

  /** The settings dialog may be served from a different loopback origin (vite dev). */
  function applyCors(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== "string") return false;
    if (!DEFAULT_ALLOWED_ORIGINS.some((allowed) => allowed === origin)) return false;
    res.setHeader("Access-Control-Allow-Origin", origin);
    return true;
  }

  const features: ReadonlyArray<readonly [FeatureName, FeatureHandler]> = [
    ["accounts", accounts.handle],
    ["profiles", profiles.handle],
    ["accounts", accounts.handleUsage],
    ["projects", projects.handle],
    ["projectChat", projectChat.handle],
    ["review", review.handle],
    ["deploy", deploy.handle],
    ["appUpdate", appUpdate.handle],
    ["github", github.handle],
    ["activity", activity.handle],
    ["seatDiagnostics", seatDiagnostics.handle],
    ["insights", insights.handle],
    ["seatDiagnostics", seatDiagnostics.handleOverlaps],
    ["cliUpdates", cliUpdates.handle],
    ["seatLaunch", seatLaunch.handle],
    ["seatRestore", seatRestore.handle],
  ];

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = normalizeRoutePath(url.pathname);
    const corsAllowed = applyCors(req, res);
    const featureRoute = { method, path, url };

    if (method === "OPTIONS") {
      if (corsAllowed) {
        res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
        res.setHeader("Access-Control-Allow-Methods", allowedMethodsFor(path));
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && path === "/health") {
      sendJson(res, 200, {
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        ...BUILD_IDENTITY,
        ready: true,
        chatTurns: activeWork(),
        ui: { served: isUiServed(uiDir), dir: uiDir },
        runtime: termhostOrigin,
      });
      return;
    }

    // Existing JSON handlers consume a replay of this bounded buffer. This
    // ingress reader owns size rejection for ordinary JSON and worker reports.
    if ((method === "POST" || method === "PUT") && (path === "/profiles" || path.startsWith("/accounts/") || path.startsWith("/projects/workers/") || path === "/projects/seat-eligibility")) {
      if (!requireAuth(req, res)) return;
      const body = await readBodyBuffer(req, config.maxBodyBytes);
      if (!Buffer.isBuffer(body)) { sendJson(res, body.status, { error: body.message }); return; }
      const replay = Readable.from([body]);
      Object.assign(replay, { headers: req.headers, method: req.method, url: req.url, socket: req.socket });
      req = replay as IncomingMessage;
    }

    if (method === "GET" && path === "/token-bootstrap") {
      const secFetchSiteRaw = req.headers["sec-fetch-site"];
      const allowed = authorizeTokenBootstrap({
        ...originInput(req),
        secFetchSite: Array.isArray(secFetchSiteRaw) ? secFetchSiteRaw[0] : secFetchSiteRaw,
      });
      if (!allowed) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }
      sendJson(res, 200, { token });
      return;
    }

    for (const [feature, handle] of features) {
      if ((claimsNativePath(feature, path) || usesNamespaceFallback(feature, path)) &&
          await handle(req, res, featureRoute)) return;
    }

    if (isTermhostProxyPath(path)) {
      if (!requireAuth(req, res)) return;
      // The runtime's contract is verbatim: raw pathname plus the original query.
      const pathWithSearch = `${url.pathname}${url.search}`;
      if (await projects.handleRuntime(req, res, method, path, pathWithSearch)) return;
      if (await seatLaunch.handleRuntime(req, res, method, path, pathWithSearch)) return;
      if (await activity.handleRuntime(req, res, method, path, pathWithSearch)) return;
      await termhostProxy(req, res, pathWithSearch);
      return;
    }

    if (method === "GET") {
      const handled = await staticUi(res, path);
      if (handled) return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      log(`[bridge] request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (res.headersSent || res.writableEnded) {
        try {
          res.end();
        } catch {
          res.destroy();
        }
        return;
      }
      sendJson(res, 500, { error: "Internal error" });
    });
  });

  const wsHandler: TermhostWsHandler = createTermhostWsHandler(server, {
    token,
    daemonOrigin: `http://${new URL(termhostOrigin).hostname}:8850`,
    originHeader: termhostOrigin,
    servedOrigin: config.servedOrigin,
  });

  if (options.insightsCollectOnStart === true || !process.env.VITEST) {
    server.once("listening", () => {
      // One shot after listen. Not a polling timer; the sync collector reads must not block readiness.
      setImmediate(() => {
        void insights.start();
      });
    });
  }
  if (!process.env.VITEST) server.once("listening", seatRestore.start);
  if (options.taskSweepOnStart === true || !process.env.VITEST) {
    server.once("listening", () => taskSweeper.start());
  }

  return {
    server,
    uiDir,
    cliUpdatesManager,
    insightsWorkerPid(): number | null {
      return insights.pid();
    },
    insightsWorkerPhase(): string {
      return insights.phase();
    },
    insightsCollectAdmissions(): number {
      return insights.admissions();
    },
    close(): Promise<void> {
      closing = true;
      stopObserved();
      const stopPostUpdateRefresh = profiles.stop();
      wsHandler.dispose();
      const stopWorker = insights.stop();
      const stopUpdater = cliUpdates.stop();
      const stopSeatRestore = seatRestore.stop();
      const stopTaskSweeper = taskSweeper.dispose();
      return Promise.all([stopWorker, stopUpdater, stopPostUpdateRefresh, stopSeatRestore, stopTaskSweeper, review.stop(), projectChat.stop()]).then(() => new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }));
    },
  };
}

export {
  detectInstalledClis,
  CliUpdatesManager,
  createProductionCliUpdatesManager,
};
