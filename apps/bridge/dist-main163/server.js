import { createServer } from "node:http";
import { Readable } from "node:stream";
import { authorizeApiOrigin, authorizeBearer, authorizeTokenBootstrap } from "./auth.js";
import { readBodyBuffer, sendJson } from "./http-util.js";
import { MAX_PROFILES_BODY_BYTES } from "./profiles-routes.js";
import { allowedMethodsFor, isTermhostProxyPath } from "./routes-table.js";
import { BUILD_IDENTITY, DEFAULT_ALLOWED_ORIGINS, SERVICE_NAME, SERVICE_VERSION } from "./config.js";
import { SignInCode } from "./sign-in-code.js";
import { createStaticUiHandler, isUiServed, resolveUiDir } from "./static-ui.js";
import { createTermhostProxy, resolveTermhostOrigin } from "./termhost-proxy.js";
import { createLiveStreamWsHandler } from "./live-stream-ws.js";
import { createTermhostWsHandler } from "./termhost-ws.js";
import { CliUpdatesManager, createProductionCliUpdatesManager } from "./cli-updates.js";
import { CliUseRegistry } from "./cli-use.js";
import { detectInstalledClis } from "./cli-update-providers.js";
import { createCliUpdates } from "./features/cli-updates.js";
import { createTerminalLaunch } from "./features/terminal-launch.js";
import { createDiagnostics } from "./features/diagnostics.js";
import { DiagnosticErrors } from "./diagnostic-errors.js";
export { probeTcpPort } from "./features/diagnostics.js";
import { createAccounts } from "./features/accounts.js";
import { createProfiles } from "./features/profiles.js";
import { createLocalModelsFeature } from "./features/local-models.js";
import { createProjects } from "./features/projects.js";
import { createToolSettingsFeature } from "./features/tool-settings.js";
import { createClockSettingsFeature } from "./features/clock-settings.js";
import { createProjectChatFeature } from "./features/project-chat.js";
import { createReviewFeature } from "./features/review.js";
import { createPreviewFeature } from "./features/preview.js";
import { createVisualProofFeature } from "./features/visual-proof.js";
import { createDeployFeature } from "./features/deploy.js";
import { restartBlockerTotal } from "./post-merge-deploy.js";
import { createAppUpdateFeature } from "./features/app-update.js";
import { createGitHubFeature } from "./features/github.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "./project-registry.js";
import { TaskWorktreeSweeper } from "./sessions/sweep.js";
import { findProcessesInFolder, runtimeFirstProcessSnapshot, snapshotRunningProcesses } from "./sessions/worktree.js";
import { claimsNativePath, usesNamespaceFallback } from "./features/routing.js";
import { createLauncherRestart, launcherIsRunning, reportRestartOutcome } from "./launcher-restart.js";
export { readBodyBuffer };
/** Strip a trailing slash for route matching (`/profiles/` → `/profiles`). */
export function normalizeRoutePath(pathname) {
    if (pathname.length > 1 && pathname.endsWith("/")) {
        return pathname.slice(0, -1);
    }
    return pathname;
}
export function createBridgeServer(options) {
    const { config, token } = options;
    const log = options.log ?? ((message) => console.log(message));
    const uiDir = options.uiDir ?? resolveUiDir();
    const staticUi = createStaticUiHandler(uiDir);
    const termhostOrigin = options.termhostOrigin ?? resolveTermhostOrigin();
    const termhostProxy = createTermhostProxy({ origin: termhostOrigin, token });
    const errors = new DiagnosticErrors();
    // Every check that a task's copy is not in use reads the process list the same way: from the Runtime, which
    // lists natively, and from the system's own slower query when the Runtime's answer cannot be used.
    const processSnapshot = process.platform === "win32"
        ? runtimeFirstProcessSnapshot({ origin: termhostOrigin, token }, { log })
        : snapshotRunningProcesses;
    const context = {
        options: {
            ...options,
            projectChatSpawn: errors.watchLaunches(options.projectChatSpawn),
            findProcessesInFolder: options.findProcessesInFolder ?? ((folder) => findProcessesInFolder(folder, undefined, processSnapshot)),
        },
        config, token, termhostOrigin, log, requireAuth, isClosing: () => closing, cliUse: new CliUseRegistry(),
    };
    const cliUpdates = createCliUpdates(context);
    const { cliUpdatesManager } = cliUpdates;
    const terminalLaunch = createTerminalLaunch(context, cliUpdatesManager, termhostProxy, async (folderConfig) => (await localModels.sessionCatalog?.opencodeProviders(folderConfig)) ?? {});
    const diagnostics = createDiagnostics(context, (projectKey) => projectChat.chat.sweepIdleTaskCaches(projectKey), () => taskSweeper.sweepNow(), { errors, runningServers: () => preview.runningServers() });
    /** Set synchronously by close(). Delayed continuations must never reopen resources. */
    let closing = false;
    const accounts = createAccounts(context, cliUpdatesManager, (previous, next) => projectChat.onAccountPolicyChanged(previous, next));
    const profiles = createProfiles(context, cliUpdatesManager);
    const localModels = createLocalModelsFeature(context, cliUpdatesManager);
    const projects = createProjects(context);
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
    const restartBlockers = () => ({ ...projectChat.restartBlockers, reviews: review.activeRuns });
    const deploy = createDeployFeature(context, {
        chatTurns: activeWork,
        restartBlockers,
        prepareRestart: () => projectChat.chat.markWorkForRestart(),
        launcherRestart: () => {
            if (!restartThroughLauncher || !launcherIsRunning(launcherStart?.lockFile ?? null))
                return false;
            restartThroughLauncher();
            return true;
        },
    });
    const appUpdate = createAppUpdateFeature(context, () => ({ chatTurns: projectChat.activeTurns, reviews: review.activeRuns }), deploy.onLanded);
    const github = createGitHubFeature(context);
    const projectChat = createProjectChatFeature(context, deploy.onLanded, deploy.onChatIdle, () => diagnostics.invalidateTaskDisk(), 
    // Meridian's own checkout is never pulled by a landing: the merge is offered by the updater.
    {
        is: (folder) => appUpdate.updater.isServedRepo(folder),
        onMerged: () => { void appUpdate.updater.check().catch(() => undefined); },
    }, localModels.gate, localModels.sessionCatalog, processSnapshot, accounts.retryPrimary);
    // Each phase of a model being loaded, swapped or unloaded goes to the chat streams that asked for it.
    localModels.lifecycle.subscribe((progress) => projectChat.chat.broadcastLocalModel(progress));
    const review = createReviewFeature(context, projectChat.chat, deploy.onChatIdle, localModels.gate);
    // A project's settings or automation overrides changed: its task list and tasks are looked at again.
    projects.onSettingsChanged((projectKey) => {
        projectChat.chat.listChanged(projectKey);
        review.automation.notifyAll(projectKey);
    });
    const preview = createPreviewFeature(context, projectChat.chat);
    const visualProof = createVisualProofFeature(context, projectChat.chat, review);
    const sweepRegistryPath = options.registryPath ?? defaultProjectRegistryPath();
    const taskSweeper = new TaskWorktreeSweeper({
        projectChat: projectChat.chat,
        findProcessesInFolder: options.findProcessesInFolder,
        snapshotProcesses: processSnapshot,
        listProjects: async () => {
            const rows = await readProjectRegistryRows(sweepRegistryPath);
            return rows
                .filter((row) => typeof row.key === "string" && row.key.length > 0 && typeof row.folder === "string" && row.folder.length > 0)
                .map((row) => ({ key: row.key, folder: row.folder }));
        },
        log,
    });
    function originInput(req) {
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
    const signIn = new SignInCode(config.appDataDir);
    function requireAuth(req, res) {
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
    function applyCors(req, res) {
        const origin = req.headers.origin;
        if (typeof origin !== "string")
            return false;
        if (!DEFAULT_ALLOWED_ORIGINS.some((allowed) => allowed === origin))
            return false;
        res.setHeader("Access-Control-Allow-Origin", origin);
        // The task list's validator: a page on another loopback origin must be able to read it and send it back.
        res.setHeader("Access-Control-Expose-Headers", "ETag");
        return true;
    }
    const features = [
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
        ["diagnostics", diagnostics.handle],
        ["cliUpdates", cliUpdates.handle],
    ];
    async function route(req, res) {
        const method = (req.method ?? "GET").toUpperCase();
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const path = normalizeRoutePath(url.pathname);
        res.once("finish", () => {
            if (res.statusCode >= 500)
                errors.requestFailed(path, res.statusCode);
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
            const known = req.headers.authorization !== undefined;
            if (known && !requireAuth(req, res))
                return;
            if (!authorizeApiOrigin(originInput(req))) {
                sendJson(res, 403, { error: "Forbidden" });
                return;
            }
            const about = { service: SERVICE_NAME, version: SERVICE_VERSION, ready: true };
            if (!known) {
                sendJson(res, 200, about);
                return;
            }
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
            if (!requireAuth(req, res))
                return;
            const body = await readBodyBuffer(req, path === "/profiles" ? MAX_PROFILES_BODY_BYTES : config.maxBodyBytes);
            if (!Buffer.isBuffer(body)) {
                sendJson(res, body.status, { error: body.message });
                return;
            }
            const replay = Readable.from([body]);
            Object.assign(replay, { headers: req.headers, method: req.method, url: req.url, socket: req.socket });
            req = replay;
        }
        if ((method === "GET" && path === "/token-bootstrap") || (method === "POST" && path === "/sign-in")) {
            const secFetchSiteRaw = req.headers["sec-fetch-site"];
            const allowed = authorizeTokenBootstrap({
                ...originInput(req),
                secFetchSite: Array.isArray(secFetchSiteRaw) ? secFetchSiteRaw[0] : secFetchSiteRaw,
            });
            if (!allowed) {
                sendJson(res, 403, { error: "Forbidden" });
                return;
            }
            if (path === "/token-bootstrap") {
                // The page asks this first. Its headers are no proof of who it is, so the answer is how to sign in.
                sendJson(res, 401, { error: "Sign in with the code from this computer.", signIn: true });
                return;
            }
            const body = await readBodyBuffer(req, 1024);
            if (!Buffer.isBuffer(body)) {
                sendJson(res, body.status, { error: body.message });
                return;
            }
            let code = "";
            try {
                code = String(JSON.parse(body.toString("utf8"))?.code ?? "");
            }
            catch { /* wrong, below */ }
            const answer = signIn.use(code);
            if (answer === "ok")
                sendJson(res, 200, { token });
            else if (answer === "wait")
                sendJson(res, 429, { error: "Too many wrong codes. Wait a minute and try again." });
            else
                sendJson(res, 403, { error: "That code is not right. Each code works once, so look it up again." });
            return;
        }
        if (method === "GET" && path === "/sign-in/code") {
            if (!requireAuth(req, res))
                return;
            sendJson(res, 200, { code: signIn.current() });
            return;
        }
        for (const [feature, handle] of features) {
            if ((claimsNativePath(feature, path) || usesNamespaceFallback(feature, path)) &&
                await handle(req, res, featureRoute))
                return;
        }
        if (isTermhostProxyPath(path)) {
            if (!requireAuth(req, res))
                return;
            // The runtime's contract is verbatim: raw pathname plus the original query.
            const pathWithSearch = `${url.pathname}${url.search}`;
            if (await projects.handleRuntime(req, res, method, path, pathWithSearch))
                return;
            if (await terminalLaunch.handleRuntime(req, res, method, path, pathWithSearch))
                return;
            await termhostProxy(req, res, pathWithSearch);
            return;
        }
        if (method === "GET") {
            const handled = await staticUi(res, path);
            if (handled)
                return;
        }
        sendJson(res, 404, { error: "Not found" });
    }
    const serve = (req, res) => {
        route(req, res).catch((error) => {
            log(`[bridge] request failed: ${error instanceof Error ? error.message : String(error)}`);
            if (res.headersSent || res.writableEnded) {
                try {
                    res.end();
                }
                catch {
                    res.destroy();
                }
                return;
            }
            sendJson(res, 500, { error: "Internal error" });
        });
    };
    const server = createServer(serve);
    // The two live streams may also be carried over a WebSocket, served by the same router as a plain GET.
    const liveStreamWs = createLiveStreamWsHandler(server, {
        token,
        servedOrigin: config.servedOrigin,
        serve,
    });
    const wsHandler = createTermhostWsHandler(server, {
        token,
        daemonOrigin: `http://${new URL(termhostOrigin).hostname}:8850`,
        originHeader: termhostOrigin,
        servedOrigin: config.servedOrigin,
    });
    if (options.taskSweepOnStart === true || !process.env.VITEST) {
        server.once("listening", () => taskSweeper.start());
    }
    if (options.restartResumeOnStart === true || !process.env.VITEST) {
        // Tasks the last stop cut off start again a moment after the Bridge can be reached.
        server.once("listening", () => projectChat.chat.scheduleRestartResume());
    }
    if (launcherStart && launcherStart.restartAttempt > 0) {
        // Started by the launcher after this Bridge's predecessor asked for a restart: say so in the restart log.
        server.once("listening", () => reportRestartOutcome(launcherStart, { pid: process.pid, version: SERVICE_VERSION }, {
            failed: (message) => deploy.deploy.restartFailed(message),
        }));
    }
    function closeBridge() {
        closing = true;
        const stopPostUpdateRefresh = profiles.stop();
        wsHandler.dispose();
        liveStreamWs.dispose();
        const stopUpdater = cliUpdates.stop();
        const stopTaskSweeper = taskSweeper.dispose();
        localModels.stop();
        return Promise.all([stopUpdater, stopPostUpdateRefresh, stopTaskSweeper, review.stop(), preview.stop(), projectChat.stop()]).then(() => new Promise((resolve, reject) => {
            server.closeAllConnections();
            server.close((error) => (error ? reject(error) : resolve()));
        }));
    }
    return { server, uiDir, cliUpdatesManager, close: closeBridge };
}
export { detectInstalledClis, CliUpdatesManager, createProductionCliUpdatesManager, };
//# sourceMappingURL=server.js.map