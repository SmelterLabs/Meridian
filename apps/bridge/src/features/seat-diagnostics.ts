import { type IncomingMessage, type ServerResponse } from "node:http";
import { connect as connectTcp } from "node:net";
import { join } from "node:path";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { BUILD_IDENTITY, SERVICE_VERSION } from "../config.js";
import {
  buildDiagnostics,
  sanitizeForExport,
  type DiagnosticsBuildInput,
  type DiagnosticsHealthInput,
  type DiagnosticsInputs,
} from "../diagnostics.js";
import { handleProjectOverlapsRequest, type ProjectOverlapsGit, type ProjectOverlapsResponse } from "../project-overlaps.js";
import { getSeatChanges, SeatChangesError } from "../seat-changes.js";
import { TaskDiskMonitor } from "../task-disk.js";
import { DEFAULT_DAEMON_WS_PORT } from "../termhost-ws.js";
import { createWorkerActivityStore } from "../worker-activity.js";
import type { TaskSweepReport } from "../sessions/sweep.js";
import type { FeatureContext, FeatureRoute } from "./context.js";
import type { PortProbe } from "../server.js";
import type { TaskDiskResponse, TaskSweepResponse, TaskSweepSkippedEntry } from "../../../../shared/contracts/diagnostics.js";

export interface IdleCacheSweepResult {
  readonly sweptTasks: number;
  readonly prunedDirs: number;
  readonly reclaimedBytes: number;
  readonly skippedInUse: number;
  readonly skippedActive: number;
  readonly errors: readonly string[];
}

/**
 * Fixed defensive ceiling for a serialized GET /project-overlaps body. An
 * ordinary ASCII response is far below this: at most 300 overlaps of a
 * 1,024-char path shared by at most 32 seats with 128-char ids (about
 * 1.6 MB), plus 32 seats of bounded metadata (tens of KB) and fixed notes.
 * JSON escaping of non-ASCII content can legitimately approach ~9 MB after
 * the base-ref cap, which this ceiling refuses with an honest bounded error
 * instead of truncating or fabricating fields.
 */
export const PROJECT_OVERLAPS_HTTP_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

export function encodeProjectOverlapsHttp(result: {
  status: number;
  body: ProjectOverlapsResponse | { error: string; code: string };
}): { status: number; payload: string } {
  const payload = JSON.stringify(result.body);
  if (Buffer.byteLength(payload, "utf8") > PROJECT_OVERLAPS_HTTP_RESPONSE_MAX_BYTES) {
    return {
      status: 503,
      payload: JSON.stringify({
        error: "Project overlap response exceeded its size bound.",
        code: "project_overlaps_output_limit",
      }),
    };
  }
  return { status: result.status, payload };
}

function sendPayload(res: ServerResponse, status: number, payload: string): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
const SEAT_CHANGES_ERROR_TEXT_CAP = 500;
const DIAGNOSTICS_PROBE_TIMEOUT_MS = 2_000;

const SEAT_CHANGES_ERROR_STATUS: Record<SeatChangesError["code"], number> = {
  seat_changes_unknown_folder: 404,
  seat_changes_bad_path: 400,
  seat_changes_base_unavailable: 409,
  seat_changes_no_head: 409,
  seat_changes_git_failed: 500,
  seat_changes_registry_unavailable: 503,
};

/** The module's typed failures as bounded JSON; anything else is an opaque 500. */
export function seatChangesErrorResponse(error: unknown): { status: number; body: { error: string; code: string } } {
  if (error instanceof SeatChangesError) {
    return {
      status: SEAT_CHANGES_ERROR_STATUS[error.code] ?? 500,
      body: { error: error.message.slice(0, SEAT_CHANGES_ERROR_TEXT_CAP), code: error.code },
    };
  }
  return { status: 500, body: { error: "Seat changes failed.", code: "seat_changes_failed" } };
}
/** Accept a TCP connection on host:port within `timeoutMs`, then close it. */
export function probeTcpPort(host: string, port: number, timeoutMs: number): Promise<PortProbe> {
  return new Promise((resolve) => {
    const socket = connectTcp({ host, port });
    const finish = (probe: PortProbe): void => {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      resolve(probe);
    };
    socket.setTimeout(timeoutMs, () => finish({ state: "unreachable", detail: `no connection within ${timeoutMs} ms` }));
    socket.once("connect", () => finish({ state: "ok", detail: "accepted a TCP connection" }));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish({ state: "unreachable", detail: error.code ?? "connection failed" }));
  });
}

/** A stamp string that is present and not the "unstamped" sentinel, else null. */
function stampOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.trim() !== "unstamped" ? value.trim() : null;
}
export function createSeatDiagnostics(
  { config, options, log, termhostOrigin, requireAuth }: FeatureContext,
  projectOverlapsGit: ProjectOverlapsGit,
  workerActivity: ReturnType<typeof createWorkerActivityStore>,
  sweepIdleTasks?: (projectKey?: string) => Promise<IdleCacheSweepResult>,
  sweepReconcileTasks?: () => Promise<TaskSweepReport>,
) {
  const seatChangesGit = options.seatChangesGit ?? options.registryRouteDeps?.setupDeps.git;
  const taskDiskMonitor = options.taskDiskMonitor ?? new TaskDiskMonitor({
    taskHome: config.taskHome ?? join(config.appDataDir, "tasks"),
  });
  let sweepActive = false;
  /** At most one overlap scan per Bridge; a second request gets 429 and never waits. */
  let projectOverlapsScanActive = false;
  const probeRuntimeWs =
    options.diagnosticsProbeRuntimeWs ??
    (() => probeTcpPort(new URL(termhostOrigin).hostname, DEFAULT_DAEMON_WS_PORT, DIAGNOSTICS_PROBE_TIMEOUT_MS));

  async function probeRuntimeHttp(): Promise<{ health: DiagnosticsHealthInput; build: DiagnosticsBuildInput | null }> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await fetch(`${termhostOrigin}/health`, { signal: AbortSignal.timeout(DIAGNOSTICS_PROBE_TIMEOUT_MS) });
      if (!res.ok) return { health: { state: "unreachable", checkedAt, detail: `HTTP ${res.status}` }, build: null };
      const body = (await res.json()) as Record<string, unknown> | null;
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
    } catch (error) {
      const detail = error instanceof Error && error.name === "TimeoutError" ? `no answer within ${DIAGNOSTICS_PROBE_TIMEOUT_MS} ms` : "connection failed";
      return { health: { state: "unreachable", checkedAt, detail }, build: null };
    }
  }

  /** Inputs from sources the Bridge really has; every gap is named in `unsupported`. */
  async function collectDiagnosticsInputs(): Promise<DiagnosticsInputs> {
    const [runtimeHttp, runtimeWs] = await Promise.all([probeRuntimeHttp(), probeRuntimeWs()]);
    const unsupported: Array<{ source: string; reason: string }> = [
      {
        source: "build.ui",
        reason: "the UI stamp is compiled into the browser bundle; the Bridge cannot read it (compare the ui sha in the title bar)",
      },
      { source: "lifecycle", reason: "replay resyncs happen in the browser transport and are not reported to the Bridge" },
    ];
    const activities = workerActivity.snapshot().activities;
    const latest = activities
      .map((row) => row.observedAt ?? row.at)
      .filter((at) => Number.isFinite(Date.parse(at)))
      .sort()
      .at(-1);
    let freshness: DiagnosticsInputs["freshness"];
    if (latest === undefined) {
      freshness = { lastActivityRefreshAt: null, state: "unknown" };
      unsupported.push({ source: "freshness", reason: "no worker activity recorded since the Bridge started" });
    } else {
      const row = activities.find((candidate) => (candidate.observedAt ?? candidate.at) === latest);
      freshness = {
        lastActivityRefreshAt: latest,
        state: row?.freshness === "fresh" ? "ok" : row?.freshness === "stale" ? "stale" : "unknown",
      };
      if (freshness.state === "unknown") {
        unsupported.push({ source: "freshness", reason: "latest activity observation has an unverifiable age" });
      }
    }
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
      freshness,
      // replayResyncCount and lastError are deliberately absent: not tracked here.
      lifecycle: {},
      unsupported,
    };
  }

  async function handleSeatChanges(res: ServerResponse, url: URL): Promise<void> {
    const params = [...url.searchParams.keys()];
    const folders = url.searchParams.getAll("folder");
    const paths = url.searchParams.getAll("path");
    const badRequest = (error: string): void => sendJson(res, 400, { error, code: "seat_changes_bad_request" });
    if (params.some((name) => name !== "folder" && name !== "path")) {
      badRequest("Only folder and path are accepted; the base is resolved by the Bridge.");
      return;
    }
    if (folders.length !== 1 || !folders[0]) {
      badRequest("Exactly one non-empty folder is required.");
      return;
    }
    if (paths.length > 1) {
      badRequest("At most one path is accepted.");
      return;
    }
    if (!seatChangesGit) {
      sendJson(res, 503, { error: "Seat changes are unavailable: no git runner is configured.", code: "seat_changes_unavailable" });
      return;
    }
    try {
      const selectedPath = paths[0];
      const response = await getSeatChanges(folders[0], options.registryPath, { git: seatChangesGit }, selectedPath !== undefined ? { path: selectedPath } : {});
      sendJson(res, 200, response as unknown as Record<string, unknown>);
    } catch (error) {
      const answer = seatChangesErrorResponse(error);
      if (!(error instanceof SeatChangesError)) {
        log(`[bridge] seat-changes failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      sendJson(res, answer.status, answer.body);
    }
  }

  async function handleProjectOverlaps(res: ServerResponse, url: URL): Promise<void> {
    if (projectOverlapsScanActive) {
      sendJson(res, 429, { error: "Another project overlap scan is running.", code: "project_overlaps_busy" });
      return;
    }
    projectOverlapsScanActive = true;
    const controller = new AbortController();
    let settled = false;
    // res close fires both on premature disconnect and after a normal end.
    // The settled flag plus listener removal keeps a completed GET from ever
    // aborting; only a disconnect mid-scan cancels the runner.
    const onClose = (): void => {
      if (!settled) controller.abort();
    };
    res.once("close", onClose);
    // Track this request's actual runner promises: awaiting the scan is not
    // proof the underlying work settled (the module races abort against it),
    // so the slot stays held until every tracked promise settles.
    const inFlight = new Set<Promise<void>>();
    const trackingGit: ProjectOverlapsGit = (args, cwd, limits) => {
      const outcome = projectOverlapsGit(args, cwd, limits);
      const tracked: Promise<void> = Promise.resolve(outcome).then(
        () => { inFlight.delete(tracked); },
        () => { inFlight.delete(tracked); },
      );
      inFlight.add(tracked);
      return outcome;
    };
    try {
      const result = await handleProjectOverlapsRequest(url, options.registryPath, trackingGit, { signal: controller.signal });
      settled = true;
      if (res.destroyed || res.writableEnded) return;
      const encoded = encodeProjectOverlapsHttp(result);
      sendPayload(res, encoded.status, encoded.payload);
    } catch {
      settled = true;
      log("[bridge] project-overlaps scan failed");
      if (!res.destroyed && !res.writableEnded) {
        sendJson(res, 500, { error: "Project overlap scan failed.", code: "project_overlaps_failed" });
      }
    } finally {
      settled = true;
      res.off("close", onClose);
      await Promise.all([...inFlight]);
      projectOverlapsScanActive = false;
    }
  }

  return {
    invalidateTaskDisk(): void {
      taskDiskMonitor.invalidate();
    },
    async handle(req: IncomingMessage, res: ServerResponse, { method, path, url }: FeatureRoute): Promise<boolean> {
      if (path === "/diagnostics/task-disk") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        const params = [...url.searchParams.keys()];
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const driveOnly = url.searchParams.get("driveOnly") === "1";
        const allowed = new Set(["refresh", "driveOnly"]);
        if (
          params.some((name) => !allowed.has(name)) ||
          url.searchParams.getAll("refresh").length > 1 ||
          url.searchParams.getAll("driveOnly").length > 1 ||
          (url.searchParams.has("refresh") && !forceRefresh) ||
          (url.searchParams.has("driveOnly") && !driveOnly)
        ) {
          sendJson(res, 400, { error: "Only refresh=1 and driveOnly=1 are accepted." });
          return true;
        }
        try {
          const snapshot = await taskDiskMonitor.getSnapshot({ force: forceRefresh, driveOnly });
          sendJson(res, 200, snapshot as unknown as Record<string, unknown>);
        } catch (error) {
          log(`[bridge] task-disk scan failed: ${error instanceof Error ? error.message : String(error)}`);
          sendJson(res, 500, { error: "Could not read task disk usage." });
        }
        return true;
      }
      if (path === "/diagnostics/sweep-tasks") {
        if (!requireAuth(req, res)) return true;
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
          let projectFilter: string | undefined;
          const rawBody = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 4096));
          if (!Buffer.isBuffer(rawBody)) {
            sendJson(res, rawBody.status, { error: rawBody.message });
            return true;
          }
          const trimmed = rawBody.toString("utf8").trim();
          if (trimmed.length > 0) {
            try {
              const parsed = JSON.parse(trimmed) as unknown;
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                sendJson(res, 400, { error: "Expected a JSON object." });
                return true;
              }
              const proj = (parsed as Record<string, unknown>).project;
              if (proj !== undefined) {
                if (typeof proj !== "string" || !proj.trim() || proj.length > 256) {
                  sendJson(res, 400, { error: "project must be a non-empty string." });
                  return true;
                }
                projectFilter = proj.trim();
              }
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body." });
              return true;
            }
          }
          const priorSnapshot = await taskDiskMonitor.getSnapshot({ driveOnly: true }).catch(() => null);
          const driveBefore = priorSnapshot?.drive ?? (await taskDiskMonitor.readDriveInfo());
          const prevTaskBytes = priorSnapshot && priorSnapshot.projectsMeasuredAt !== null
            ? priorSnapshot.totalTaskBytes
            : null;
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
          let disk: TaskDiskResponse | undefined;
          try {
            disk = await taskDiskMonitor.getSnapshot({ force: true, awaitScan: true });
          } catch {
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
          const skipped: TaskSweepSkippedEntry[] = (reconciliation?.skipped ?? []).map((item) => ({
            folder: item.folder,
            reason: item.reason,
            project: item.project,
            ...(item.session ? { session: item.session } : {}),
            ...(item.branch ? { branch: item.branch } : {}),
          }));
          const body: TaskSweepResponse & { reconciliation?: TaskSweepReport } = {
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
          sendJson(res, 200, body as unknown as Record<string, unknown>);
        } catch (error) {
          log(`[bridge] sweep-tasks failed: ${error instanceof Error ? error.message : String(error)}`);
          sendJson(res, 500, { error: "Task sweep failed." });
        } finally {
          sweepActive = false;
        }
        return true;
      }
      if (path === "/seat-changes" || path === "/diagnostics") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        if (path === "/seat-changes") {
          await handleSeatChanges(res, url);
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
        const diagnostics = buildDiagnostics(await collectDiagnosticsInputs());
        sendJson(res, 200, (wantsExport ? sanitizeForExport(diagnostics) : diagnostics) as unknown as Record<string, unknown>);
        return true;
      }
      return false;
    },
    async handleOverlaps(req: IncomingMessage, res: ServerResponse, { method, path, url }: FeatureRoute): Promise<boolean> {
      if (path === "/project-overlaps") {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
          return true;
        }
        await handleProjectOverlaps(res, url);
        return true;
      }
      return false;
    },
  };
}
