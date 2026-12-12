import { type IncomingMessage, type ServerResponse } from "node:http";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { INSIGHTS_ROUTE_TABLE } from "../insights/routes.js";
import { publicIngestReport, type IngestReport } from "../insights/ingest.js";
import { snapshotCollectorSources } from "../insights/collector-sources.js";
import { InsightsWorkerHost } from "../insights/worker-host.js";
import {
  PROJECT_REGISTRY_ERROR_CODE,
  ProjectRegistryUnavailableError,
  readProjectRegistryRows,
  type ProjectRegistryRow,
} from "../project-registry.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

export function createInsights({ options, config, log, requireAuth, isClosing }: FeatureContext) {
  const workerHost = new InsightsWorkerHost({
    appDataDir: config.appDataDir,
    ...(options.insightsWorkerEntry ? { entryPath: options.insightsWorkerEntry } : {}),
    ...(options.insightsWorkerCwd ? { cwd: options.insightsWorkerCwd } : {}),
    ...(options.insightsCollectTimeLimitMs !== undefined ? { timeLimitMs: options.insightsCollectTimeLimitMs } : {}),
    ...(options.insightsLockTimeoutMs !== undefined ? { lockTimeoutMs: options.insightsLockTimeoutMs } : {}),
    ...(options.insightsSynthetic !== undefined ? { synthetic: options.insightsSynthetic } : {}),
  });

  async function beginUsageCollect(): Promise<IngestReport> {
    if (isClosing()) return { partial: true, harnesses: [] };
    return workerHost.collect({
      sources: options.insightsSources ?? snapshotCollectorSources(options.accountBindings),
      worktrees: [],
    });
  }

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
    const answer = await workerHost.query({
      path,
      search: url.search,
      now: clock().toISOString(),
      currentProjectKey,
      projects: registeredProjects.map((project) => ({ key: project.key, folder: project.folder })),
      workers: [],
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
