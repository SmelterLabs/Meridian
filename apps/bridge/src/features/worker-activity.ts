import { type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { authorizeApiOrigin, authorizeBearer } from "../auth.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { createTermhostProxy } from "../termhost-proxy.js";
import { createWorkerActivityStore, sessionIdsFromList, validActivityId } from "../worker-activity.js";
import { createObserver, readTileScreen, startObservedLoop, type ScreenSession } from "../observed-activity.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

const MAX_WORKER_ACTIVITY_BODY_BYTES = 8 * 1024;

export function createWorkerActivity({ config, token, requireAuth, originInput, termhostOrigin }: FeatureContext, pmCredential: string | null, listLiveSessions: () => Promise<unknown>, termhostProxy: ReturnType<typeof createTermhostProxy>) {
  // Statuses persist across Bridge restarts (R-K); rows reload stale, never fresh.
  const workerActivity = createWorkerActivityStore(join(config.appDataDir, "worker-activity.json"));
  async function liveSessionIds(): Promise<Set<string> | null> {
    const sessions = await listLiveSessions();
    return sessions === null ? null : new Set(sessionIdsFromList(sessions));
  }
  const origin = termhostOrigin.replace(/\/+$/, "");
  const observer = createObserver({
    async listSessions(): Promise<readonly ScreenSession[] | null> {
      const raw = await listLiveSessions();
      if (!raw || typeof raw !== "object") return Array.isArray(raw) ? [] : null;
      const rows = Array.isArray(raw) ? raw : Array.isArray((raw as { sessions?: unknown }).sessions) ? (raw as { sessions: unknown[] }).sessions : null;
      if (!rows) return null;
      return rows.flatMap((row): ScreenSession[] => row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"
        ? [{ id: (row as { id: string }).id, alive: (row as { alive?: unknown }).alive !== false }] : []);
    },
    readScreen: (id) => readTileScreen(origin, token, id),
  });
  let observedLoop: ReturnType<typeof startObservedLoop> | null = null;
  // The sweep hits the runtime, so it starts only when a cockpit actually asks,
  // not at construction: tests build a server they never watch.
  const ensureObserved = (): void => {
    if (!observedLoop) observedLoop = startObservedLoop(observer, 1000);
  };
  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      if (path === "/worker-activity") {
        const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
        const cockpit = authorizeBearer(authorization, token);
        const pmAuthorized = !!pmCredential && authorizeBearer(`Bearer ${req.headers["x-meridian-pm-token"] ?? ""}`, pmCredential);
        const reportTokenRefusal = "A report token can only report ready, needs-input, or working on its own execution. It cannot begin, confirm, review, ack, or touch another row. Re-dispatch to mint a token for the current execution.";
        // Cockpit and anonymous callers keep requireAuth (401, then origin). A different
        // bearer may be a report token: origin is still required, and nothing else accepts it.
        if (method === "GET") {
          if (!authorization || cockpit) {
            if (!requireAuth(req, res)) return true;
            ensureObserved();
            sendJson(res, 200, { ...workerActivity.snapshot(), observed: observer.snapshot() });
            return true;
          }
          if (!authorizeApiOrigin(originInput(req))) {
            sendJson(res, 403, { error: "Forbidden" });
            return true;
          }
          sendJson(res, 401, { error: "A report token cannot read worker activity. It can only report ready, needs-input, or working on its own execution." });
          return true;
        }
        if (method !== "POST") {
          if (!requireAuth(req, res)) return true;
          res.setHeader("Allow", "GET, POST");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        if (!authorization) {
          sendJson(res, 401, { error: "Unauthorized" });
          return true;
        }
        if (!authorizeApiOrigin(originInput(req))) {
          sendJson(res, 403, { error: "Forbidden" });
          return true;
        }
        const raw = await readBodyBuffer(req, MAX_WORKER_ACTIVITY_BODY_BYTES);
        if (!Buffer.isBuffer(raw)) {
          sendJson(res, raw.status, { error: raw.message });
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString("utf8")) as unknown;
        } catch {
          sendJson(res, 400, { error: "Body must be JSON." });
          return true;
        }
        if (!parsed || typeof parsed !== "object") {
          sendJson(res, 400, { error: "Body must be an object." });
          return true;
        }
        const op = (parsed as { op?: unknown }).op;
        if (op === "begin") {
          if (!cockpit) {
            sendJson(res, 401, { error: "A report token cannot begin an execution. Begin requires the cockpit token and the PM credential." });
            return true;
          }
          if (!pmAuthorized) {
            sendJson(res, 403, { error: "Distinct PM credential required to begin an execution." });
            return true;
          }
          const sessionId = (parsed as { sessionId?: unknown }).sessionId;
          if (!validActivityId(sessionId)) {
            sendJson(res, 400, { error: "sessionId is not a bounded id." });
            return true;
          }
          const live = await liveSessionIds();
          if (live === null) {
            sendJson(res, 503, { error: "Live session list is unavailable." });
            return true;
          }
          if (!live.has(sessionId)) {
            sendJson(res, 409, { error: "Session is not live." });
            return true;
          }
          workerActivity.prune(live);
          const begun = workerActivity.begin(sessionId, parsed as import("../worker-activity.js").ActivityInput);
          sendJson(res, begun.status, begun.body);
          return true;
        }
        if (op === "report") {
          const kind = (parsed as { kind?: unknown }).kind;
          const workerReport = kind === "ready" || kind === "needs-input" || kind === "working";
          if (!cockpit && !workerReport) {
            sendJson(res, 403, { error: reportTokenRefusal });
            return true;
          }
          const live = await liveSessionIds();
          if (live === null) {
            sendJson(res, 503, { error: "Live session list is unavailable." });
            return true;
          }
          workerActivity.prune(live);
          const presented = cockpit ? undefined : (/^Bearer\s+(\S+)\s*$/i.exec(authorization)?.[1] ?? "");
          const reported = workerActivity.report(parsed as import("../worker-activity.js").ActivityInput,
            presented === undefined ? { pmAuthorized } : { pmAuthorized, reportToken: presented });
          sendJson(res, reported.status, reported.body);
          return true;
        }
        sendJson(res, 400, { error: "op must be begin or report." });
        return true;
      }
      return false;
    },
    workerActivity,
    stopObserved: () => observedLoop?.stop(),
    async handleRuntime(req: IncomingMessage, res: ServerResponse, method: string, path: string, pathWithSearch: string) {
      if (method === "POST" && (path === "/pty/send_submit" || path === "/pty/write")) {
        const body = await readBodyBuffer(req, config.maxBodyBytes);
        if (!Buffer.isBuffer(body)) {
          sendJson(res, body.status, { error: body.message });
          return true;
        }
        let input: { id?: unknown; data?: unknown; viewer?: unknown; activityNote?: unknown } = {};
        try { input = JSON.parse(body.toString("utf8")); } catch { /* Runtime owns payload validation. */ }
        const ordinaryNote = input?.viewer === "pm-automation" && input.activityNote === true;
        if (input && !ordinaryNote && validActivityId(input.id) && (path === "/pty/send_submit" || typeof input.data === "string" && /[\r\n]/.test(input.data))) {
          const row = workerActivity.snapshot().activities.find((activity) => activity.sessionId === input.id);
          // Another PM/user can authorize different work outside dispatch.py.
          // An unchanged task id is not attribution of that new instruction.
          if (row?.submission && ["ready", "reviewing", "unknown"].includes(row.kind ?? "")) {
            workerActivity.report({ sessionId: row.sessionId, taskId: row.taskId, executionId: row.executionId,
              revision: row.revision, kind: "unknown", reason: "Instruction submitted; execution attribution unverified" });
          }
        }
        await termhostProxy(req, res, pathWithSearch, body);
        return true;
      }
      return false;
    },
  };
}
