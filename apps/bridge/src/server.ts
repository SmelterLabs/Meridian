import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable } from "node:stream";
import { authorizeApiOrigin, authorizeRequest, authorizeTokenBootstrap, fromThisComputer, isHttpsRequest, type RequestAdmission, type RequestAuthInput } from "./auth.js";
import { BrowserSessionStore, hasSessionCookie, sessionCookie, sessionLabel } from "./browser-sessions.js";
import { readBodyBuffer, sendJson } from "./http-util.js";
import { MAX_PROFILES_BODY_BYTES } from "./profiles-routes.js";
import { allowedMethodsFor, isTermhostProxyPath } from "./routes-table.js";
import type { AccountBindingRegistry } from "./account-auth.js";
import type { AccountManager } from "./account-types.js";
import { BUILD_IDENTITY, DEFAULT_ALLOWED_ORIGINS, SERVICE_NAME, SERVICE_VERSION, type BridgeConfig } from "./config.js";
import { ClaudeModelsLoader } from "./claude-models.js";
import { CodexModelsLoader } from "./codex-models.js";
import { type ModelFleet } from "./model-fleet.js";
import type { ModelsCatalog } from "./models-catalog.js";
import { type ProfilesStore } from "./profiles.js";
import { type RegistryRouteDeps } from "./registry-routes.js";
import { SignInCode, signInBucket } from "./sign-in-code.js";
import { createStaticUiHandler, isUiServed, resolveUiDir } from "./static-ui.js";
import { createTermhostProxy, resolveTermhostOrigin } from "./termhost-proxy.js";
import { createLiveStreamWsHandler, LIVE_STREAM_ROUTES, type LiveStreamWsHandler } from "./live-stream-ws.js";
import { createTermhostWsHandler, type TermhostWsHandler } from "./termhost-ws.js";
import { DAEMON_OWNER, WS_TICKET_TTL_MS, WsAccess } from "./ws-access.js";
import type { UsageRosterService } from "./usage/roster.js";
import { CliUpdatesManager, createProductionCliUpdatesManager, type CliUpdatesManagerDeps } from "./cli-updates.js";
import { CliUseRegistry } from "./cli-use.js";
import { detectInstalledClis } from "./cli-update-providers.js";
import type { FeatureContext } from "./features/context.js";
import { createCliUpdates } from "./features/cli-updates.js";
import { createTerminalLaunch } from "./features/terminal-launch.js";
import { createDiagnostics } from "./features/diagnostics.js";
import { DiagnosticErrors } from "./diagnostic-errors.js";
export { probeTcpPort } from "./features/diagnostics.js";
import { createAccounts } from "./features/accounts.js";
import { createBrowserSessionsFeature } from "./features/browser-sessions.js";
import { createProfiles } from "./features/profiles.js";
import { createLocalModelsFeature } from "./features/local-models.js";
import { createProjects } from "./features/projects.js";
import { createToolSettingsFeature } from "./features/tool-settings.js";
import { createClockSettingsFeature } from "./features/clock-settings.js";
import type { ClockSettingsStore } from "./clock-settings.js";
import type { ToolSettingsStore } from "./tool-settings.js";
import { createProjectChatFeature } from "./features/project-chat.js";
import { createReviewFeature } from "./features/review.js";
import { createPreviewFeature } from "./features/preview.js";
import { createVisualProofFeature } from "./features/visual-proof.js";
import { createDeployFeature } from "./features/deploy.js";
import { restartBlockerTotal, type RestartBlockers } from "./post-merge-deploy.js";
import { createAppUpdateFeature } from "./features/app-update.js";
import { createGitHubFeature } from "./features/github.js";
import { createNotificationsFeature } from "./features/notifications.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "./project-registry.js";
import { TaskWorktreeSweeper } from "./sessions/sweep.js";
import { findProcessesInFolder, runtimeFirstProcessSnapshot, snapshotRunningProcesses, type ProcessSnapshot } from "./sessions/worktree.js";
import { claimsNativePath, usesNamespaceFallback, type FeatureName } from "./features/routing.js";
import type { FeatureHandler } from "./features/context.js";
import { createLauncherRestart, launcherIsRunning, reportRestartOutcome, type LauncherStart } from "./launcher-restart.js";

export interface BridgeServerOptions {
  readonly config: BridgeConfig;
  /** The daemon bearer token, already loaded. Never logged or echoed. */
  readonly token: string;
  readonly accountManager: AccountManager;
  readonly accountBindings?: AccountBindingRegistry;
  readonly refreshIdentities?: () => Promise<void>;
  readonly profilesStore: ProfilesStore;
  readonly usageRoster: UsageRosterService;
  readonly modelsCatalog: ModelsCatalog;
  readonly registryRouteDeps?: RegistryRouteDeps;
  /** Approval prompts and key passing (Settings → Permissions). Absent: no
   *  `/tools/settings` to change, and tools are started as before these were settings. */
  readonly toolSettings?: ToolSettingsStore;
  /** The extra time zones in the title bar. Absent: no `/clock/settings`, and the interface shows local time only. */
  readonly clockSettings?: ClockSettingsStore;
  readonly registryPath?: string;
  readonly uiDir?: string;
  readonly termhostOrigin?: string;
  readonly log?: (message: string) => void;
  /** Runtime WebSocket probe for GET /diagnostics; defaults to a bounded TCP connect. */
  readonly diagnosticsProbeRuntimeWs?: () => Promise<PortProbe>;
  readonly cliUpdatesManager?: CliUpdatesManager;
  readonly cliUpdatesDeps?: Partial<CliUpdatesManagerDeps>;
  readonly claudeModels?: ClaudeModelsLoader;
  readonly codexModels?: CodexModelsLoader;
  readonly modelFleet?: ModelFleet | null;
  /** Which models have been marked seen (`/models/new`). Absent: one is kept in the data folder. */
  readonly seenModels?: import("./seen-models.js").SeenModelsStore;
  /** Local model server detection for `/models/local`; tests inject one aimed at fake servers. */
  readonly localModels?: import("./local-models/service.js").LocalModelsService;
  /** The known local models; the Bridge passes the one its model fleet also reads. */
  readonly localModelCatalog?: import("./local-models/catalog.js").LocalModelCatalog;
  /** The runner of saved start and stop commands and the port check; tests pass fakes. */
  readonly localModelProcesses?: {
    readonly runCommand?: import("./local-models/processes.js").CommandRunner;
    readonly portInUse?: import("./local-models/processes.js").PortProbe;
  };
  /** How long a local model load may take and how often it is checked; tests shorten both. */
  readonly localModelTiming?: { readonly budgetMs?: number; readonly pollMs?: number };
  /** Fake CLI child for tests; production starts Claude, Codex, or Antigravity lazily. */
  readonly quickPlanRunner?: import("./bounded-spawn.js").ProcessRunner;
  readonly quickPlanAcpSpawn?: import("./project-chat/quick-planner.js").QuickPlanAcpSpawn;
  readonly projectChatSpawn?: import("./project-chat/cli-drivers.js").ChatSpawnFn;
  /** How much AI work runs at once and how many requests for it are taken in a minute. For tests; the
   *  defaults are the product's (`MAX_ACTIVE_TURNS`, `MAX_ACTIVE_REVIEWS`, `REQUESTS_PER_MINUTE`). */
  readonly workLimits?: { activeTurns?: number; activeReviews?: number; requestsPerMinute?: number } | undefined;
  /** How often a merge that waits for a pull request's checks is read again, and how long "no checks" must
   *  hold before it means none are configured. For tests; the defaults are the product's. */
  readonly automationTiming?: { recheckMs?: number; settleMs?: number; baseRecheckMs?: number } | undefined;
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
  /** Run the startup resume of tasks cut off by the last Bridge stop in tests when explicitly enabled. */
  readonly restartResumeOnStart?: boolean;
  /** Sends one push message; tests inject one instead of calling a browser maker's push service. */
  readonly sendPush?: import("./notifications/push.js").SendPush;
  readonly notificationTiming?: Partial<import("./notifications/service.js").NotificationTiming> | undefined;
  /** Watch for tasks that need the person in tests when explicitly enabled. */
  readonly notificationsOnStart?: boolean;
  /** What the service launcher told this process when it started it (`takeLauncherStart`). */
  readonly launcherStart?: LauncherStart;
  /** Ends the process for a restart through the launcher. Without it every restart uses the script. */
  readonly exitForRestart?: (code: number) => void;
  /** Preview process hooks; tests inject fakes instead of starting a real dev server. */
  readonly previewDeps?: import("./project-chat/preview.js").PreviewRunnerDeps;
  /** Test seam for visual proof: the clock its screenshots are stamped with. */
  readonly visualProofDeps?: { readonly now?: () => Date };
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
  /** The browsers that are signed in. */
  readonly browserSessions: BrowserSessionStore;
  close(): Promise<void>;
}

export { readBodyBuffer };

/** How long a client may take to send a request's headers. The Runtime gives as long. */
const HEADERS_TIMEOUT_MS = 30_000;

/** Strip a trailing slash for route matching (`/profiles/` → `/profiles`). */
export function normalizeRoutePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export function createBridgeServer(options: BridgeServerOptions): BridgeServer {
  const { config, token } = options;
  const log = options.log ?? ((message: string) => console.log(message));
  const uiDir = options.uiDir ?? resolveUiDir();
  const staticUi = createStaticUiHandler(uiDir);
  const termhostOrigin = options.termhostOrigin ?? resolveTermhostOrigin();
  const wsAccess = new WsAccess({ servedOrigin: config.servedOrigin });
  const browserSessions = new BrowserSessionStore(config.appDataDir, { log, onEnded: (id) => wsAccess.endSession(id) });
  const admission = (req: IncomingMessage) => authorizeRequest(requestInput(req), token, browserSessions);
  const termhostProxy = createTermhostProxy({ origin: termhostOrigin, token, authorize: (req) => admission(req).ok });
  const errors = new DiagnosticErrors();
  // Every check that a task's copy is not in use reads the process list the same way: from the Runtime, which
  // lists natively, and from the system's own slower query when the Runtime's answer cannot be used.
  const processSnapshot: ProcessSnapshot = process.platform === "win32"
    ? runtimeFirstProcessSnapshot({ origin: termhostOrigin, token }, { log })
    : snapshotRunningProcesses;
  const context: FeatureContext = {
    options: {
      ...options,
      projectChatSpawn: errors.watchLaunches(options.projectChatSpawn),
      findProcessesInFolder: options.findProcessesInFolder ?? ((folder) => findProcessesInFolder(folder, undefined, processSnapshot)),
    },
    config, token, termhostOrigin, log, requireAuth, isClosing: () => closing, cliUse: new CliUseRegistry(),
  };
  const cliUpdates = createCliUpdates(context);
  const { cliUpdatesManager } = cliUpdates;
  const terminalLaunch = createTerminalLaunch(context, cliUpdatesManager, termhostProxy,
    async (folderConfig) => (await localModels.sessionCatalog?.opencodeProviders(folderConfig)) ?? {});
  const diagnostics = createDiagnostics(
    context,
    (projectKey) => projectChat.chat.sweepIdleTaskCaches(projectKey),
    () => taskSweeper.sweepNow(),
    { errors, runningServers: () => preview.runningServers() },
  );
  /** Set synchronously by close(). Delayed continuations must never reopen resources. */
  let closing = false;

  const accounts = createAccounts(context, cliUpdatesManager, (previous, next) =>
    projectChat.onAccountPolicyChanged(previous, next),
  );
  const profiles = createProfiles(context, cliUpdatesManager);
  const localModels = createLocalModelsFeature(context, cliUpdatesManager);
  const projects = createProjects(context, termhostProxy);
  const toolSettings = createToolSettingsFeature(context);
  const clockSettings = createClockSettingsFeature(context);
  const { launcherStart, exitForRestart } = options;
  /** Closes the Bridge and exits with the code its launcher starts it again on; null when nothing can end the process. */
  const restartThroughLauncher = exitForRestart
    ? createLauncherRestart({
      close: closeBridge,
      stopRemainingClis: () => projectChat.chat.stopRemainingClis(),
      exit: exitForRestart,
      log,
    })
    : null;
  const activeWork = () => projectChat.activeTurns + review.activeRuns;
  /** What a Bridge restart waits for: only the work that would not resume by itself afterwards. */
  const restartBlockers = (): RestartBlockers => ({ ...projectChat.restartBlockers, reviews: review.activeRuns });
  const deploy = createDeployFeature(context, {
    chatTurns: activeWork,
    restartBlockers,
    prepareRestart: () => projectChat.chat.markWorkForRestart(),
    launcherRestart: () => {
      if (!restartThroughLauncher || !launcherIsRunning(launcherStart?.lockFile ?? null)) return false;
      restartThroughLauncher();
      return true;
    },
  });
  const appUpdate = createAppUpdateFeature(
    context,
    () => ({ chatTurns: projectChat.activeTurns, reviews: review.activeRuns }),
    deploy.onLanded,
    () => deploy.deploy.busy,
  );
  deploy.deploy.onApplied((sha) => {
    appUpdate.updater.recordApplied(sha);
    if (!closing) void appUpdate.updater.check().catch(() => undefined);
  });
  const github = createGitHubFeature(context);
  const projectChat = createProjectChatFeature(
    context,
    deploy.onLanded,
    deploy.onChatIdle,
    () => diagnostics.invalidateTaskDisk(),
    // Meridian's own checkout is never pulled by a landing: the merge is offered by the updater.
    {
      is: (folder) => appUpdate.updater.isServedRepo(folder),
      onMerged: () => { void appUpdate.updater.check().catch(() => undefined); },
    },
    localModels.gate,
    localModels.sessionCatalog,
    processSnapshot,
    accounts.retryPrimary,
  );
  // Each phase of a model being loaded, swapped or unloaded goes to the chat streams that asked for it.
  localModels.lifecycle.subscribe((progress) => projectChat.chat.broadcastLocalModel(progress));
  const review = createReviewFeature(context, projectChat.chat, deploy.onChatIdle, localModels.gate);
  // A project's settings or automation overrides changed: its task list and tasks are looked at again.
  projects.onSettingsChanged((projectKey) => {
    projectChat.chat.listChanged(projectKey);
    review.automation.notifyAll(projectKey, true);
  });
  const preview = createPreviewFeature(context, projectChat.chat);
  const notifications = createNotificationsFeature(context, projectChat.listedSessions);
  projectChat.chat.setListWatcher((project) => notifications.service.changed(project));
  const visualProof = createVisualProofFeature(context, projectChat.chat, review);
  const sweepRegistryPath = options.registryPath ?? defaultProjectRegistryPath();
  const taskSweeper = new TaskWorktreeSweeper({
    projectChat: projectChat.chat,
    findProcessesInFolder: options.findProcessesInFolder,
    snapshotProcesses: processSnapshot,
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

  function requestInput(req: IncomingMessage): RequestAuthInput {
    const secFetchSite = req.headers["sec-fetch-site"];
    return {
      authorization: req.headers.authorization,
      cookie: req.headers.cookie,
      secFetchSite: Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite,
      peerAddress: req.socket.remoteAddress,
      host: req.headers.host,
      origin: req.headers.origin,
      headerNames: Object.keys(req.headers),
      allowedOrigins: DEFAULT_ALLOWED_ORIGINS,
      servedOrigin: config.servedOrigin,
    };
  }

  const signIn = new SignInCode(config.appDataDir, Date.now, log);

  /**
   * Every route that is not open to all: a browser session or the daemon token first (401), then the same
   * origin admission (403) — the direct loopback cockpit or the configured served origin.
   */
  function admit(req: IncomingMessage, res: ServerResponse): RequestAdmission {
    const answer = admission(req);
    if (!answer.ok) sendJson(res, answer.status, { error: answer.status === 401 ? "Unauthorized" : "Forbidden" });
    return answer;
  }
  function requireAuth(req: IncomingMessage, res: ServerResponse): boolean {
    return admit(req, res).ok;
  }

  const isHttps = (req: IncomingMessage) => isHttpsRequest(requestInput(req));
  const sessionRoutes = createBrowserSessionsFeature(context, browserSessions, admit, isHttps);

  /** The settings dialog may be served from a different loopback origin (vite dev). */
  function applyCors(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== "string") return false;
    if (!DEFAULT_ALLOWED_ORIGINS.some((allowed) => allowed === origin)) return false;
    res.setHeader("Access-Control-Allow-Origin", origin);
    // The task list's validator: a page on another loopback origin must be able to read it and send it back.
    res.setHeader("Access-Control-Expose-Headers", "ETag");
    return true;
  }

  const features: ReadonlyArray<readonly [FeatureName, FeatureHandler]> = [
    ["browserSessions", sessionRoutes.handle],
    ["accounts", accounts.handle],
    ["profiles", profiles.handle],
    ["localModels", localModels.handle],
    ["accounts", accounts.handleUsage],
    ["projects", projects.handle],
    ["toolSettings", toolSettings.handle],
    ["clockSettings", clockSettings.handle],
    ["projectChat", projectChat.handle],
    ["review", review.handle],
    ["preview", preview.handle],
    ["visualProof", visualProof.handle],
    ["deploy", deploy.handle],
    ["appUpdate", appUpdate.handle],
    ["github", github.handle],
    ["notifications", notifications.handle],
    ["diagnostics", diagnostics.handle],
    ["cliUpdates", cliUpdates.handle],
  ];

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = normalizeRoutePath(url.pathname);
    res.once("finish", () => {
      if (res.statusCode >= 500) errors.requestFailed(path, res.statusCode);
    });
    const corsAllowed = applyCors(req, res);
    const featureRoute = { method, path, url };

    if (method === "OPTIONS") {
      if (corsAllowed) {
        res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, if-none-match");
        res.setHeader("Access-Control-Allow-Methods", allowedMethodsFor(path));
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && path === "/health") {
      // Anybody who can reach the port may ask whether the Bridge is up. Where it is installed, which build it
      // is and what it is doing are for the cockpit, which signs in to ask.
      // A page whose session has ended still sends its cookie, and learns from the 401 that it has to sign in.
      const known = req.headers.authorization !== undefined || hasSessionCookie(req.headers.cookie);
      if (known && !requireAuth(req, res)) return;
      if (!authorizeApiOrigin(requestInput(req))) { sendJson(res, 403, { error: "Forbidden" }); return; }
      const about = { service: SERVICE_NAME, version: SERVICE_VERSION, ready: true };
      if (!known) { sendJson(res, 200, about); return; }
      sendJson(res, 200, {
        ...about,
        ...BUILD_IDENTITY,
        chatTurns: activeWork(),
        restartBlocking: restartBlockerTotal(restartBlockers()),
        ui: { served: isUiServed(uiDir), dir: uiDir },
        runtime: termhostOrigin,
      });
      return;
    }

    // Existing JSON handlers consume a replay of this bounded buffer. Each is bounded by its own limit: a
    // profiles document may be larger than the general limit the account routes keep.
    if ((method === "POST" || method === "PUT") && (path === "/profiles" || path.startsWith("/accounts/"))) {
      if (!requireAuth(req, res)) return;
      const body = await readBodyBuffer(req, path === "/profiles" ? MAX_PROFILES_BODY_BYTES : config.maxBodyBytes);
      if (!Buffer.isBuffer(body)) { sendJson(res, body.status, { error: body.message }); return; }
      const replay = Readable.from([body]);
      Object.assign(replay, { headers: req.headers, method: req.method, url: req.url, socket: req.socket });
      req = replay as IncomingMessage;
    }

    if ((method === "GET" && path === "/token-bootstrap") || (method === "POST" && path === "/sign-in")) {
      if (!authorizeTokenBootstrap(requestInput(req))) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }
      if (path === "/token-bootstrap") {
        // Asked by pages from before browser sessions. Their headers are no proof of who they are, so the answer is to sign in.
        sendJson(res, 401, { error: "Sign in with the code from this computer.", signIn: true });
        return;
      }
      const bucket = signInBucket(req);
      const body = await readBodyBuffer(req, 1024);
      if (!Buffer.isBuffer(body)) { sendJson(res, body.status, { error: body.message }); return; }
      let code = "";
      try { code = String((JSON.parse(body.toString("utf8")) as { code?: unknown } | null)?.code ?? ""); } catch { /* wrong, below */ }
      const answer = signIn.claim(code, bucket);
      if (answer.status === "ok") {
        const label = sessionLabel(req.headers["user-agent"], fromThisComputer(req));
        try {
          const { session, cookieValue } = await browserSessions.create(label, browserSessions.find(req.headers.cookie));
          answer.commit();
          res.setHeader("Set-Cookie", sessionCookie(cookieValue, isHttps(req)));
          sendJson(res, 200, { ok: true, session: { id: session.id, label: session.label, createdAt: session.createdAt } });
        } catch (error) {
          answer.release();
          const detail = error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : "save failed";
          log(`[bridge] sign-in session could not be saved (${detail}); keeping the current sign-in code.`);
          sendJson(res, 503, { error: "Could not save the sign-in session. Try again in a moment." });
        }
      } else if (answer.status === "wait") sendJson(res, 429, { error: "Too many wrong codes. Wait a minute and try again." });
      else sendJson(res, 403, { error: "That code is not right. Each code works once, so look it up again." });
      return;
    }

    if (method === "GET" && path === "/sign-in/code") {
      if (!requireAuth(req, res)) return;
      sendJson(res, 200, { code: signIn.current() });
      return;
    }

    if (method === "POST" && path === "/ws-ticket") {
      const who = admit(req, res);
      if (!who.ok) return;
      sendJson(res, 200, { ticket: wsAccess.mint(who.sessionId ?? DAEMON_OWNER), expiresInMs: WS_TICKET_TTL_MS });
      return;
    }

    if (LIVE_STREAM_ROUTES.includes(path)) {
      // Read over HTTP, a live stream outlasts the check at its start just as a socket does, so it ends with the
      // session too. One that came over a socket carries the daemon token, and its socket is held already.
      const who = admission(req);
      if (who.ok && who.sessionId !== null) wsAccess.hold(who.sessionId, res, () => res.destroy());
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
      if (await terminalLaunch.handleRuntime(req, res, method, path, pathWithSearch)) return;
      await termhostProxy(req, res, pathWithSearch);
      return;
    }

    if (method === "GET") {
      const handled = await staticUi(res, path, req.headers);
      if (handled) return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  const serve = (req: IncomingMessage, res: ServerResponse): void => {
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
  };
  const server = createServer(serve);
  // Only for a request whose headers have not all come. Once they have, a live stream or an open folder dialog
  // may take as long as it needs.
  server.headersTimeout = HEADERS_TIMEOUT_MS;

  // The two live streams may also be carried over a WebSocket, served by the same router as a plain GET.
  const liveStreamWs: LiveStreamWsHandler = createLiveStreamWsHandler(server, {
    access: wsAccess,
    token,
    serve,
  });

  const wsHandler: TermhostWsHandler = createTermhostWsHandler(server, {
    access: wsAccess,
    token,
    daemonOrigin: `http://${new URL(termhostOrigin).hostname}:8850`,
    originHeader: termhostOrigin,
  });

  if (options.taskSweepOnStart === true || !process.env.VITEST) {
    server.once("listening", () => taskSweeper.start());
  }
  if (options.restartResumeOnStart === true || !process.env.VITEST) {
    // Tasks the last stop cut off start again a moment after the Bridge can be reached.
    server.once("listening", () => projectChat.chat.scheduleRestartResume());
  }

  if (options.notificationsOnStart === true || !process.env.VITEST) {
    server.once("listening", () => notifications.service.start());
  }

  if (launcherStart && launcherStart.restartAttempt > 0) {
    // Started by the launcher after this Bridge's predecessor asked for a restart: say so in the restart log.
    server.once("listening", () => reportRestartOutcome(launcherStart, { pid: process.pid, version: SERVICE_VERSION }, {
      failed: (message) => deploy.deploy.restartFailed(message),
    }));
  }

  function closeBridge(): Promise<void> {
    closing = true;
    const stopPostUpdateRefresh = profiles.stop();
    wsHandler.dispose();
    liveStreamWs.dispose();
    const stopUpdater = cliUpdates.stop();
    const stopTaskSweeper = taskSweeper.dispose();
    localModels.stop();
    notifications.service.stop();
    return Promise.all([stopUpdater, stopPostUpdateRefresh, stopTaskSweeper, review.stop(), preview.stop(), projectChat.stop(), browserSessions.close()]).then(() => new Promise((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }));
  }

  return { server, uiDir, cliUpdatesManager, browserSessions, close: closeBridge };
}

export {
  detectInstalledClis,
  CliUpdatesManager,
  createProductionCliUpdatesManager,
};
