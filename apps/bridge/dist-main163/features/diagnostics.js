import { connect as connectTcp } from "node:net";
import { join } from "node:path";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { BUILD_IDENTITY, SERVICE_VERSION } from "../config.js";
import { buildDiagnostics, sanitizeForExport, } from "../diagnostics.js";
import { TaskDiskMonitor } from "../task-disk.js";
import { isTokenPeriod, readTokenUsage } from "../usage/tokens.js";
import { fetchLiveRuntimeSessions } from "../cli-updates.js";
import { DEFAULT_DAEMON_WS_PORT } from "../termhost-ws.js";
const DIAGNOSTICS_PROBE_TIMEOUT_MS = 2_000;
/** Accept a TCP connection on host:port within `timeoutMs`, then close it. */
export function probeTcpPort(host, port, timeoutMs) {
    return new Promise((resolve) => {
        const socket = connectTcp({ host, port });
        const finish = (probe) => {
            socket.removeAllListeners();
            socket.on("error", () => { });
            socket.destroy();
            resolve(probe);
        };
        socket.setTimeout(timeoutMs, () => finish({ state: "unreachable", detail: `no connection within ${timeoutMs} ms` }));
        socket.once("connect", () => finish({ state: "ok", detail: "accepted a TCP connection" }));
        socket.once("error", (error) => finish({ state: "unreachable", detail: error.code ?? "connection failed" }));
    });
}
/** A stamp string that is present and not the "unstamped" sentinel, else null. */
function stampOrNull(value) {
    return typeof value === "string" && value.trim() && value.trim() !== "unstamped" ? value.trim() : null;
}
export function createDiagnostics({ config, options, log, termhostOrigin, token, requireAuth }, sweepIdleTasks, sweepReconcileTasks, activity) {
    const taskDiskMonitor = options.taskDiskMonitor ?? new TaskDiskMonitor({
        taskHome: config.taskHome ?? join(config.appDataDir, "tasks"),
    });
    let sweepActive = false;
    const probeRuntimeWs = options.diagnosticsProbeRuntimeWs ??
        (() => probeTcpPort(new URL(termhostOrigin).hostname, DEFAULT_DAEMON_WS_PORT, DIAGNOSTICS_PROBE_TIMEOUT_MS));
    async function probeRuntimeHttp() {
        const checkedAt = new Date().toISOString();
        try {
            const res = await fetch(`${termhostOrigin}/health`, { signal: AbortSignal.timeout(DIAGNOSTICS_PROBE_TIMEOUT_MS) });
            if (!res.ok)
                return { health: { state: "unreachable", checkedAt, detail: `HTTP ${res.status}` }, build: null };
            const body = (await res.json());
            if (!body || typeof body !== "object" || body.service !== "meridian-runtime") {
                return { health: { state: "mismatch", checkedAt, detail: "answered, but not as meridian-runtime" }, build: null };
            }
            return {
                health: { state: "ok", checkedAt, detail: null },
                build: {
                    version: stampOrNull(body.version),
                    sha: stampOrNull(body.buildSha),
                    date: stampOrNull(body.buildDate),
                    dirty: typeof body.dirty === "boolean" ? body.dirty : null,
                },
            };
        }
        catch (error) {
            const detail = error instanceof Error && error.name === "TimeoutError" ? `no answer within ${DIAGNOSTICS_PROBE_TIMEOUT_MS} ms` : "connection failed";
            return { health: { state: "unreachable", checkedAt, detail }, build: null };
        }
    }
    /** Inputs from sources the Bridge really has; every gap is named in `unsupported`. */
    async function collectDiagnosticsInputs() {
        const [runtimeHttp, runtimeWs] = await Promise.all([probeRuntimeHttp(), probeRuntimeWs()]);
        const unsupported = [
            {
                source: "build.ui",
                reason: "the UI stamp is compiled into the browser bundle; the Bridge cannot read it (compare the ui sha in the title bar)",
            },
            { source: "lifecycle", reason: "replay resyncs happen in the browser transport and are not reported to the Bridge" },
        ];
        unsupported.push({ source: "freshness", reason: "activity refresh times are unavailable" });
        const wsCheckedAt = new Date().toISOString();
        return {
            build: {
                ui: null,
                bridge: {
                    version: SERVICE_VERSION,
                    sha: stampOrNull(BUILD_IDENTITY.buildSha),
                    date: stampOrNull(BUILD_IDENTITY.buildDate),
                    dirty: typeof BUILD_IDENTITY.dirty === "boolean" ? BUILD_IDENTITY.dirty : null,
                },
                runtime: runtimeHttp.build,
            },
            health: {
                bridgeHttp: { state: "ok", checkedAt: new Date().toISOString(), detail: "answered this request" },
                runtimeHttp: runtimeHttp.health,
                runtimeWs: { state: runtimeWs.state, checkedAt: wsCheckedAt, detail: runtimeWs.detail },
            },
            freshness: { lastActivityRefreshAt: null, state: "unknown" },
            // replayResyncCount and lastError are deliberately absent: not tracked here.
            lifecycle: {},
            unsupported,
        };
    }
    return {
        invalidateTaskDisk() {
            taskDiskMonitor.invalidate();
        },
        async handle(req, res, { method, path, url }) {
            if (path === "/diagnostics/token-usage") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed." });
                    return true;
                }
                const period = url.searchParams.get("period") ?? "today";
                if (!isTokenPeriod(period) || url.searchParams.size > 1 ||
                    (url.searchParams.size && !url.searchParams.has("period"))) {
                    sendJson(res, 400, { error: "Choose one period (today, 7d, 30d or all)." });
                    return true;
                }
                try {
                    const report = await readTokenUsage(config.appDataDir, period);
                    sendJson(res, 200, { ...report });
                }
                catch {
                    sendJson(res, 500, { error: "Could not read recorded token usage." });
                }
                return true;
            }
            if (path === "/diagnostics/task-disk") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed." });
                    return true;
                }
                const params = [...url.searchParams.keys()];
                const forceRefresh = url.searchParams.get("refresh") === "1";
                const driveOnly = url.searchParams.get("driveOnly") === "1";
                const allowed = new Set(["refresh", "driveOnly"]);
                if (params.some((name) => !allowed.has(name)) ||
                    url.searchParams.getAll("refresh").length > 1 ||
                    url.searchParams.getAll("driveOnly").length > 1 ||
                    (url.searchParams.has("refresh") && !forceRefresh) ||
                    (url.searchParams.has("driveOnly") && !driveOnly)) {
                    sendJson(res, 400, { error: "Only refresh=1 and driveOnly=1 are accepted." });
                    return true;
                }
                try {
                    const snapshot = await taskDiskMonitor.getSnapshot({ force: forceRefresh, driveOnly });
                    sendJson(res, 200, snapshot);
                }
                catch (error) {
                    log(`[bridge] task-disk scan failed: ${error instanceof Error ? error.message : String(error)}`);
                    sendJson(res, 500, { error: "Could not read task disk usage." });
                }
                return true;
            }
            if (path === "/diagnostics/sweep-tasks") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "POST") {
                    res.setHeader("Allow", "POST");
                    sendJson(res, 405, { error: "Method not allowed." });
                    return true;
                }
                if (sweepActive) {
                    sendJson(res, 429, { error: "A task sweep is already running.", code: "task_sweep_busy" });
                    return true;
                }
                // Acquire the busy guard synchronously before the first await so concurrent requests cannot race.
                sweepActive = true;
                try {
                    let projectFilter;
                    const rawBody = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 4096));
                    if (!Buffer.isBuffer(rawBody)) {
                        sendJson(res, rawBody.status, { error: rawBody.message });
                        return true;
                    }
                    const trimmed = rawBody.toString("utf8").trim();
                    if (trimmed.length > 0) {
                        try {
                            const parsed = JSON.parse(trimmed);
                            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                                sendJson(res, 400, { error: "Expected a JSON object." });
                                return true;
                            }
                            const proj = parsed.project;
                            if (proj !== undefined) {
                                if (typeof proj !== "string" || !proj.trim() || proj.length > 256) {
                                    sendJson(res, 400, { error: "project must be a non-empty string." });
                                    return true;
                                }
                                projectFilter = proj.trim();
                            }
                        }
                        catch {
                            sendJson(res, 400, { error: "Invalid JSON body." });
                            return true;
                        }
                    }
                    const driveBefore = await taskDiskMonitor.readDriveInfo();
                    const prevTaskBytes = taskDiskMonitor.getFreshCachedTotalTaskBytes();
                    const result = sweepIdleTasks
                        ? await sweepIdleTasks(projectFilter)
                        : { sweptTasks: 0, prunedDirs: 0, reclaimedBytes: 0, skippedInUse: 0, skippedActive: 0, errors: [] };
                    const reconciliation = !projectFilter && sweepReconcileTasks
                        ? await sweepReconcileTasks()
                        : undefined;
                    const removedCount = reconciliation ? reconciliation.cleaned.length : 0;
                    const prunedCount = result.prunedDirs;
                    const cleanedAny = removedCount > 0 || prunedCount > 0;
                    taskDiskMonitor.invalidate();
                    let disk;
                    try {
                        disk = await taskDiskMonitor.getSnapshot({ force: true, awaitScan: true });
                    }
                    catch {
                        // Fall back to drive-only if a directory walk fails; sweep result still succeeds.
                        disk = await taskDiskMonitor.getSnapshot({ driveOnly: true }).catch(() => undefined);
                    }
                    const driveAfter = disk?.drive ?? (await taskDiskMonitor.readDriveInfo());
                    const driveDelta = driveBefore && driveAfter
                        ? Math.max(0, driveAfter.freeBytes - driveBefore.freeBytes)
                        : 0;
                    const taskDelta = prevTaskBytes !== null && disk && disk.projectsMeasuredAt !== null
                        ? Math.max(0, prevTaskBytes - disk.totalTaskBytes)
                        : 0;
                    const freedBytes = cleanedAny
                        ? (result.reclaimedBytes > 0 ? result.reclaimedBytes : (driveDelta > 0 ? driveDelta : taskDelta))
                        : 0;
                    const skipped = (reconciliation?.skipped ?? []).map((item) => ({
                        folder: item.folder,
                        reason: item.reason,
                        project: item.project,
                        ...(item.session ? { session: item.session } : {}),
                        ...(item.branch ? { branch: item.branch } : {}),
                    }));
                    const body = {
                        ok: true,
                        removedCount,
                        prunedCount,
                        freedBytes,
                        skipped,
                        ...(disk ? { disk } : {}),
                        ...result,
                        reclaimedBytes: freedBytes,
                        ...(reconciliation ? { reconciliation } : {}),
                    };
                    sendJson(res, 200, body);
                }
                catch (error) {
                    log(`[bridge] sweep-tasks failed: ${error instanceof Error ? error.message : String(error)}`);
                    sendJson(res, 500, { error: "Task sweep failed." });
                }
                finally {
                    sweepActive = false;
                }
                return true;
            }
            if (path === "/diagnostics") {
                if (!requireAuth(req, res))
                    return true;
                if (method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed." });
                    return true;
                }
                // The plain response is for the local view (full Bridge-authored text);
                // `?export=1` is the sanitized, metadata-only copy for sharing.
                const params = [...url.searchParams.keys()];
                const wantsExport = url.searchParams.get("export") === "1";
                if (params.some((name) => name !== "export") || url.searchParams.getAll("export").length > 1 || (params.length > 0 && !wantsExport)) {
                    sendJson(res, 400, { error: "Only export=1 is accepted." });
                    return true;
                }
                const inputs = await collectDiagnosticsInputs();
                if (wantsExport || !activity) {
                    const diagnostics = buildDiagnostics(inputs);
                    sendJson(res, 200, { ...(wantsExport ? sanitizeForExport(diagnostics) : diagnostics) });
                    return true;
                }
                const [terminals, previews] = await Promise.all([
                    inputs.health?.runtimeHttp?.state === "ok"
                        ? fetchLiveRuntimeSessions(termhostOrigin, token, fetch, DIAGNOSTICS_PROBE_TIMEOUT_MS)
                        : null,
                    activity.runningServers(),
                ]);
                const diagnostics = buildDiagnostics(inputs);
                activity.errors.checkRuntime(diagnostics.health, terminals === null);
                const ui = stampOrNull(BUILD_IDENTITY.uiSourceSha);
                const bridge = stampOrNull(BUILD_IDENTITY.bridgeSourceSha);
                const operations = {
                    terminals,
                    previews,
                    recentErrors: activity.errors.snapshot(),
                    bridgeSource: ui && bridge ? { ui, bridge } : null,
                };
                sendJson(res, 200, { ...diagnostics, operations });
                return true;
            }
            return false;
        },
    };
}
//# sourceMappingURL=diagnostics.js.map