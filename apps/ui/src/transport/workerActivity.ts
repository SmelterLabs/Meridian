import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";
import { readyCompletedAt, type ActivityRows, type BridgeActivityRow, type WorkerActivitySnapshot } from "../mc/workerActivity";

export interface WorkerActivityClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
}

const KINDS = new Set(["ready", "needs-input", "working", "fixing", "reviewing", "unknown", "idle"]);
export interface SliceMetadata { id: string; title: string }
export type SliceActivityRow = BridgeActivityRow & { slice?: SliceMetadata | null };
function validSlice(value: unknown): value is SliceMetadata {
  if (!value || typeof value !== "object") return false;
  const slice = value as SliceMetadata;
  return typeof slice.id === "string" && slice.id.trim().length > 0 && slice.id.length <= 24 &&
    typeof slice.title === "string" && slice.title.trim().length > 0 && slice.title.length <= 200 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(slice.id + slice.title);
}
export interface ActivityFreshness {
  slice?: SliceMetadata | null;
  revision?: number;
  observedAt: string | null;
  freshness: "fresh" | "stale" | "unverified";
  ageMs: number | null;
}
type FreshRow = SliceActivityRow & { observation?: ActivityFreshness };
const unverifiedObservation: ActivityFreshness = { observedAt: null, freshness: "unverified", ageMs: null };
let observations = new Map<string, ActivityFreshness>();
const observationListeners = new Set<() => void>();
export const subscribeActivityFreshness = (listener: () => void) => {
  observationListeners.add(listener); return () => { observationListeners.delete(listener); };
};
export const getActivityFreshness = (executionId?: string) => observations.get(executionId ?? "") ?? unverifiedObservation;
export function invalidateActivityFreshness(): void {
  observations = new Map([...observations].map(([id, value]) => [id, { ...value, freshness: "unverified", ageMs: null }]));
  for (const listener of observationListeners) listener();
}
/** Called only after the poll's visibility/generation checks. Parsing is pure. */
export function publishActivityFreshness(rows: readonly BridgeActivityRow[]): void {
  const next = new Map(rows.slice(0, 64).filter((row) => row.executionId).map((row) =>
    [row.executionId!, (row as FreshRow).observation ?? unverifiedObservation]));
  for (const [id, value] of next) {
    const previous = observations.get(id);
    if (previous?.revision !== undefined && value.revision !== undefined && value.revision < previous.revision) next.set(id, previous);
  }
  for (const [id, previous] of observations) {
    if (next.size >= 64) break;
    if (!next.has(id)) next.set(id, { ...previous, freshness: "unverified", ageMs: null });
  }
  observations = next;
  for (const listener of observationListeners) listener();
}

/** Drop malformed rows. A ready row with no evidence is not a report. */
export function parseActivitySnapshot(body: unknown): ActivityRows {
  if (!body || typeof body !== "object") return [];
  const activities = (body as { activities?: unknown }).activities;
  if (!Array.isArray(activities)) return [];
  const rows: ActivityRows = [];
  const meta = body as { epoch?: unknown; revision?: unknown };
  if (typeof meta.epoch === "string" && Number.isSafeInteger(meta.revision)) {
    Object.defineProperties(rows, { epoch: { value: meta.epoch }, snapshotRevision: { value: meta.revision } });
  }
  for (const raw of activities) {
    if (rows.length >= 64) break;
    if (!raw || typeof raw !== "object") continue;
    const sessionId = (raw as { sessionId?: unknown }).sessionId;
    const taskId = (raw as { taskId?: unknown }).taskId;
    const kindRaw = (raw as { kind?: unknown }).kind;
    const evidenceRaw = (raw as { evidence?: unknown }).evidence;
    const detail = raw as Partial<BridgeActivityRow> & { at?: string };
    const extra: Partial<SliceActivityRow> = {};
    if ("slice" in raw) extra.slice = validSlice((raw as SliceActivityRow).slice) ? { ...(raw as SliceActivityRow).slice! } : null;
    if (typeof detail.executionId === "string" && detail.executionId.length <= 80) extra.executionId = detail.executionId;
    if (Number.isSafeInteger(detail.revision) && detail.revision! >= 0) extra.revision = detail.revision;
    if (typeof detail.reason === "string" && detail.reason.length <= 280) extra.reason = detail.reason;
    if (detail.confidence === "pm-confirmed" || detail.confidence === "unverified") extra.confidence = detail.confidence;
    if (detail.submission && typeof detail.submission.evidence === "string" && detail.submission.evidence.length <= 280 &&
        readyCompletedAt(detail.submission.at) && typeof detail.submission.executionId === "string") extra.submission = detail.submission;
    if (detail.handoff && typeof detail.handoff.evidence === "string" && detail.handoff.evidence.length <= 280 && readyCompletedAt(detail.handoff.at)) extra.handoff = detail.handoff;
    if (Array.isArray(detail.history)) extra.history = detail.history.slice(-8).filter((item) =>
      item && typeof item.taskId === "string" && typeof item.executionId === "string" && typeof item.evidence === "string" && item.evidence.length <= 280 && !!readyCompletedAt(item.at));
    if (typeof sessionId !== "string" || !sessionId) continue;
    if (typeof taskId !== "string" || !taskId) continue;
    if (kindRaw === null) {
      rows.push({ sessionId, taskId, kind: null, evidence: null, ...extra });
      continue;
    }
    if (typeof kindRaw !== "string" || !KINDS.has(kindRaw)) continue;
    const kind = kindRaw as BridgeActivityRow["kind"];
    if (kind === "ready") {
      if (typeof evidenceRaw !== "string" || !evidenceRaw.trim()) continue;
      const completedAt = readyCompletedAt((raw as { at?: unknown }).at);
      rows.push({
        sessionId,
        taskId,
        kind,
        evidence: evidenceRaw.trim(),
        ...(completedAt ? { completedAt } : {}),
        ...(extra.executionId && completedAt ? { reportedAt: completedAt } : {}),
        ...extra,
      });
      continue;
    }
    const reportedAt = readyCompletedAt((raw as { at?: unknown }).at);
    rows.push({ sessionId, taskId, kind, evidence: null, ...(reportedAt ? { reportedAt } : {}), ...extra });
  }
  // Keep the observation metadata separate from the task reducer's contract.
  const clock = readyCompletedAt((body as { bridgeTime?: unknown }).bridgeTime);
  for (const row of rows) {
    const raw = activities.find((item) => item && item.sessionId === row.sessionId);
    const observedAt = readyCompletedAt(raw?.observedAt);
    const ageMs = clock && observedAt ? Date.parse(clock) - Date.parse(observedAt) : null;
    const freshness = ageMs !== null && ageMs >= 0 && ["fresh", "stale"].includes(raw?.freshness) ? raw.freshness : "unverified";
    Object.defineProperty(row, "observation", { value: { observedAt, freshness, ageMs: ageMs !== null && ageMs >= 0 ? ageMs : null,
      ...(row.revision !== undefined ? { revision: row.revision } : {}),
      ...((row as SliceActivityRow).slice !== undefined ? { slice: (row as SliceActivityRow).slice } : {}) } });
  }
  return rows;
}

export async function getWorkerActivitySnapshot(
  options: WorkerActivityClientOptions = {},
): Promise<BridgeActivityRow[]> {
  const base = resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "");
  const res = await requestBridge(`${base}/worker-activity`, {
    method: "GET", signal: AbortSignal.timeout(8000),
  }, options).catch((error: unknown) => {
    if (error instanceof HttpTransportError) throw new Error(`Bridge HTTP ${error.status}`);
    throw error;
  });
  const body = await res.json();
  if (!body || !Array.isArray(body.activities)) throw new Error("Malformed activity snapshot");
  const rows = parseActivitySnapshot(body);
  // The terminal observation rides along; the poll publishes it separately from the reported rows.
  Object.defineProperty(rows, "observed", { value: (body as { observed?: unknown }).observed });
  return rows;
}

/** Best-effort uncertainty report. Caller preserves local Unknown on failure. */
export async function reportWorkerActivityConflict(sessionId: string, state: WorkerActivitySnapshot, options: WorkerActivityClientOptions = {}): Promise<void> {
  if (!state.taskId || !state.executionId || state.revision === undefined) throw new Error("Current execution unavailable");
  const base = resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "");
  await requestBridge(`${base}/worker-activity`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ op: "report", sessionId, taskId: state.taskId, executionId: state.executionId,
      revision: state.revision, kind: "unknown", reason: state.reason }),
  }, options).catch((error: unknown) => {
    if (error instanceof HttpTransportError) throw new Error(`Activity conflict report failed: HTTP ${error.status}`);
    throw error;
  });
}
