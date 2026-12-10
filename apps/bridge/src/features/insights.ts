import { type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { INSIGHTS_ROUTE_TABLE, type InsightsWorkerRef } from "../insights/routes.js";
import { publicIngestReport, type IngestReport } from "../insights/ingest.js";
import type { RegisteredSeatWorktree } from "../insights/collectors/types.js";
import { snapshotCollectorSources } from "../insights/collector-sources.js";
import { InsightsWorkerHost } from "../insights/worker-host.js";
import {
  PROJECT_REGISTRY_ERROR_CODE,
  ProjectRegistryUnavailableError,
  readProjectRegistryRows,
  type ProjectRegistryRow,
} from "../project-registry.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

const MAX_REGISTERED_WORKTREES = 256;
const MAX_PROJECT_KEY_CHARS = 256;
const MAX_SEAT_ID_CHARS = 128;
const MAX_WORKTREE_FOLDER_CHARS = 4_096;
const MAX_HARNESS_CHARS = 64;

function boundedRegistryString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return null;
  return value;
}

/** One seat per registry worker. Drops relative paths, blanks, and over-long fields. */
function registeredWorktreesFromRows(rows: readonly ProjectRegistryRow[]): RegisteredSeatWorktree[] {
  const worktrees: RegisteredSeatWorktree[] = [];
  for (const row of rows) {
    const projectKey = boundedRegistryString(row.key, MAX_PROJECT_KEY_CHARS);
    const workers = row.workers;
    if (!projectKey || !Array.isArray(workers)) continue;
    for (const worker of workers) {
      if (worktrees.length >= MAX_REGISTERED_WORKTREES) return worktrees;
      if (worker === null || typeof worker !== "object" || Array.isArray(worker)) continue;
      const seat = worker as Record<string, unknown>;
      const seatId = boundedRegistryString(seat.id, MAX_SEAT_ID_CHARS);
      const folder = boundedRegistryString(seat.folder, MAX_WORKTREE_FOLDER_CHARS);
      const harness = boundedRegistryString(seat.harness, MAX_HARNESS_CHARS);
      if (!seatId || !folder || !harness || !isAbsolute(folder)) continue;
      worktrees.push({ projectKey, seatId, folder, harness });
    }
  }
  return worktrees;
}

function registryWorkersFromRows(rows: readonly ProjectRegistryRow[]): InsightsWorkerRef[] {
  const workers: InsightsWorkerRef[] = [];
  for (const row of rows) {
    const projectKey = boundedRegistryString(row.key, MAX_PROJECT_KEY_CHARS);
    if (!projectKey || !Array.isArray(row.workers)) continue;
    for (const worker of row.workers) {
      if (workers.length >= MAX_REGISTERED_WORKTREES) return workers;
      if (worker === null || typeof worker !== "object" || Array.isArray(worker)) continue;
      const seat = worker as Record<string, unknown>;
      const id = boundedRegistryString(seat.id, MAX_SEAT_ID_CHARS);
      if (!id) continue;
      const rawNumber = seat.number;
      const number = typeof rawNumber === "number" && Number.isSafeInteger(rawNumber) && rawNumber > 0 && rawNumber <= 9999
        ? rawNumber
        : null;
      workers.push({ projectKey, id, number });
    }
  }
  return workers;
}
export function createInsights({ options, config, log, requireAuth, isClosing }: FeatureContext) {
  const workerHost = new InsightsWorkerHost({
    appDataDir: config.appDataDir,
    ...(options.insightsWorkerEntry ? { entryPath: options.insightsWorkerEntry } : {}),
    ...(options.insightsWorkerCwd ? { cwd: options.insightsWorkerCwd } : {}),
    ...(options.insightsCollectTimeLimitMs !== undefined ? { timeLimitMs: options.insightsCollectTimeLimitMs } : {}),
    ...(options.insightsLockTimeoutMs !== undefined ? { lockTimeoutMs: options.insightsLockTimeoutMs } : {}),
    ...(options.insightsSynthetic !== undefined ? { synthetic: options.insightsSynthetic } : {}),
  });

  function beginUsageCollect(): Promise<IngestReport> {
    return loadRegisteredWorktrees().then((registeredWorktrees) => {
      if (isClosing()) return { partial: true, harnesses: [] };
      return workerHost.collect({
        sources: options.insightsSources ?? snapshotCollectorSources(options.accountBindings),
        worktrees: registeredWorktrees,
      });
    });
  }

  /** Seat folders from the project registry only. Request bodies cannot add paths. */
  function loadRegisteredWorktrees(): Promise<readonly RegisteredSeatWorktree[]> {
    return Promise.resolve()
      .then(() => readProjectRegistryRows(options.registryPath))
      .then((rows) => registeredWorktreesFromRows(rows))
      .catch(() => []);
  }

  /** Runtime /health on the origin the Bridge proxies to: reachability, identity and build stamp. */
  async function handleInsights(res: ServerResponse, path: string, url: URL): Promise<void> {
    const isInsights = INSIGHTS_ROUTE_TABLE.some((entry) => entry.path === path);
    if (!isInsights) {
      sendJson(res, 404, { error: "unknown insights route" });
      return;
    }

    let rows: ProjectRegistryRow[];
    try {
      rows = await readProjectRegistryRows(options.registryPath);
    } catch (error) {
      if (error instanceof ProjectRegistryUnavailableError) {
        sendJson(res, 503, {
          error: "project registry unavailable",
          code: PROJECT_REGISTRY_ERROR_CODE,
          failure: error.failure,
        });
        return;
      }
      sendJson(res, 503, { error: "project registry unavailable", code: PROJECT_REGISTRY_ERROR_CODE });
      return;
    }

    if (isClosing()) return;

    const registeredProjects = rows.filter(
      (r): r is { key: string; folder: string } & ProjectRegistryRow =>
        typeof r.key === "string" && r.key.length > 0 && typeof r.folder === "string" && r.folder.length > 0,
    );
    const registeredProjectKeys = registeredProjects.map((p) => p.key);

    const currentProjectKey =
      options.currentProjectKey ??
      (registeredProjectKeys.includes("meridian") ? "meridian" : (registeredProjectKeys[0] ?? ""));

    const clock = options.insightsClock ?? (() => new Date());
    const workerRefs = registryWorkersFromRows(rows);
    const answer = await workerHost.query({
      path,
      search: url.search,
      now: clock().toISOString(),
      currentProjectKey,
      projects: registeredProjects.map((project) => ({ key: project.key, folder: project.folder })),
      workers: workerRefs,
    });
    sendJson(res, answer.status, answer.body);
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path, url }: FeatureRoute): Promise<boolean> {
      if (path === "/insights/collect") {
        if (!requireAuth(req, res)) return true;
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        const body = await readBodyBuffer(req, 1024);
        if (!Buffer.isBuffer(body)) {
          sendJson(res, body.status, { error: body.message });
          return true;
        }
        try {
          const report = publicIngestReport(await beginUsageCollect());
          sendJson(res, 200, {
            partial: report.partial,
            harnesses: report.harnesses.map((row) => ({
              harness: row.harness,
              state: row.state,
              reason: row.reason,
              appended: row.appended,
              skipped: row.skipped,
            })),
          } as unknown as Record<string, unknown>);
        } catch {
          sendJson(res, 500, { error: "Usage collect failed.", code: "usage_collect_failed" });
        }
        return true;
      }

      if (path === "/insights" || path.startsWith("/insights/")) {
        if (!requireAuth(req, res)) return true;
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        await handleInsights(res, path, url);
        return true;
      }
      return false;
    },
    pid: () => workerHost.pid(),
    phase: () => workerHost.phase(),
    admissions: () => workerHost.admissions(),
    stop: () => workerHost.shutdown(),
    start: async () => {
      await Promise.resolve().then(() => beginUsageCollect()).catch(() => {
        log("[bridge] usage collect failed");
      });
    },
  };
}
