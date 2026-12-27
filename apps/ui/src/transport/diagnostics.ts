import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

import type {
  DiagnosticsBuildEntry,
  DiagnosticsFreshness,
  DiagnosticsFreshnessState,
  DiagnosticsHealthEntry,
  DiagnosticsHealthState,
  DiagnosticsLastError,
  DiagnosticsLastErrorUnknown,
  DiagnosticsLifecycle,
  DiagnosticsOperations,
  DiagnosticsResponse,
  DiagnosticsUnsupportedEntry,
  TokenUsagePeriod,
  TokenUsageResponse,
  TokenUsageTotals,
  TaskDiskDriveInfo,
  TaskDiskProjectEntry,
  TaskDiskResponse,
  TaskDiskStatus,
  TaskSweepResponse,
  TaskSweepSkippedEntry,
} from "../../../../shared/contracts/diagnostics";

export type {
  DiagnosticsBuildEntry,
  DiagnosticsFreshness,
  DiagnosticsFreshnessState,
  DiagnosticsHealthEntry,
  DiagnosticsHealthState,
  DiagnosticsLastError,
  DiagnosticsLastErrorUnknown,
  DiagnosticsLifecycle,
  DiagnosticsResponse,
  DiagnosticsUnsupportedEntry,
  TokenUsagePeriod,
  TokenUsageResponse,
  TokenUsageTotals,
  TaskDiskDriveInfo,
  TaskDiskProjectEntry,
  TaskDiskResponse,
  TaskDiskStatus,
  TaskSweepResponse,
  TaskSweepSkippedEntry,
};

export type DiagnosticsClientErrorCode =
  | "connection_failed"
  | "invalid_response"
  | "request_failed";

export class DiagnosticsClientError extends Error {
  readonly name = "DiagnosticsClientError";

  constructor(
    message: string,
    readonly code: DiagnosticsClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface DiagnosticsClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
  /** Give the read up after this long: for a read repeated on a timer (`PERIODIC_READ_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
}

const CONNECTION_FAILED_MESSAGE = "Couldn't reach the diagnostics service. Try again.";
const INVALID_RESPONSE_MESSAGE =
  "The diagnostics service returned an invalid response. Try again.";

const HEALTH_STATES: readonly DiagnosticsHealthState[] = [
  "ok",
  "unreachable",
  "mismatch",
  "unknown",
];

const FRESHNESS_STATES: readonly DiagnosticsFreshnessState[] = ["ok", "stale", "unknown"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNonNegativeIntOrNull(value: unknown): value is number | null {
  return (
    value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

function normalizeBuildEntry(value: unknown): DiagnosticsBuildEntry | null {
  if (!isRecord(value)) return null;
  if (!isNullableString(value.version)) return null;
  if (!isNullableString(value.sha)) return null;
  if (!isNullableString(value.date)) return null;
  if (!(value.dirty === null || typeof value.dirty === "boolean")) return null;
  if (value.source !== "stamped" && value.source !== "unstamped" && value.source !== "invalid") return null;
  return {
    version: value.version,
    sha: value.sha,
    date: value.date,
    dirty: value.dirty,
    source: value.source,
  };
}

function normalizeHealthEntry(value: unknown): DiagnosticsHealthEntry | null {
  if (!isRecord(value)) return null;
  if (!HEALTH_STATES.some((state) => state === value.state)) return null;
  if (!isNullableString(value.checkedAt)) return null;
  if (!isNullableString(value.detail)) return null;
  return {
    state: value.state as DiagnosticsHealthState,
    checkedAt: value.checkedAt,
    detail: value.detail,
  };
}

function normalizeLastError(
  value: unknown,
): DiagnosticsLastError | DiagnosticsLastErrorUnknown | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if ("state" in value) {
    if (value.state !== "unknown" || typeof value.reason !== "string") return undefined;
    return { state: "unknown", reason: value.reason };
  }
  if (
    typeof value.at !== "string" ||
    typeof value.kind !== "string" ||
    typeof value.message !== "string"
  ) {
    return undefined;
  }
  return { at: value.at, kind: value.kind, message: value.message };
}

function normalizeOperations(value: unknown): DiagnosticsOperations | null {
  if (!isRecord(value)) return null;
  const { terminals, previews, recentErrors, bridgeSource } = value;
  if (!(terminals === null || Array.isArray(terminals) && terminals.every((row) =>
    isRecord(row) && typeof row.id === "string" && typeof row.harness === "string"))) return null;
  if (!Array.isArray(previews) || !previews.every((row) =>
    isRecord(row) && typeof row.project === "string" && typeof row.session === "string" &&
    typeof row.port === "number" && Number.isInteger(row.port) && row.port > 0 && row.port <= 65535 &&
    isNonNegativeIntOrNull(row.pid))) return null;
  if (!Array.isArray(recentErrors) || !recentErrors.every((row) => {
    const error = normalizeLastError(row);
    return error && !("state" in error) && Number.isFinite(Date.parse(error.at));
  })) return null;
  if (bridgeSource !== null && !(isRecord(bridgeSource) &&
    typeof bridgeSource.ui === "string" && typeof bridgeSource.bridge === "string")) return null;
  return {
    terminals: terminals?.map(({ id, harness }) => ({ id, harness })) ?? null,
    previews: previews.map(({ project, session, port, pid }) => ({ project, session, port, pid })),
    recentErrors: recentErrors.slice(0, 10).map(({ at, kind, message }) => ({ at, kind, message })),
    bridgeSource: bridgeSource as DiagnosticsOperations["bridgeSource"],
  };
}

/**
 * Validate an unknown JSON body as a diagnostics response. Anything that
 * is not the contract shape is an invalid response, never a partial guess.
 */
export function parseDiagnosticsResponse(body: unknown): DiagnosticsResponse {
  const invalid = (): DiagnosticsClientError =>
    new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  if (!isRecord(body)) throw invalid();
  if (body.schema !== "meridian-diagnostics/v1") throw invalid();
  if (!isRecord(body.build)) throw invalid();
  const ui = normalizeBuildEntry(body.build.ui);
  const bridge = normalizeBuildEntry(body.build.bridge);
  const runtime = normalizeBuildEntry(body.build.runtime);
  if (!ui || !bridge || !runtime) throw invalid();
  if (!isRecord(body.health)) throw invalid();
  const bridgeHttp = normalizeHealthEntry(body.health.bridgeHttp);
  const runtimeHttp = normalizeHealthEntry(body.health.runtimeHttp);
  const runtimeWs = normalizeHealthEntry(body.health.runtimeWs);
  if (!bridgeHttp || !runtimeHttp || !runtimeWs) throw invalid();
  const freshness = isRecord(body.freshness) ? body.freshness : null;
  if (
    !freshness ||
    !isNullableString(freshness.lastActivityRefreshAt) ||
    !FRESHNESS_STATES.some((state) => state === freshness.state)
  ) {
    throw invalid();
  }
  if (
    !isRecord(body.lifecycle) ||
    !isNonNegativeIntOrNull(body.lifecycle.replayResyncCount) ||
    !isNullableString(body.lifecycle.lastResyncAt) ||
    !("lastError" in body.lifecycle)
  ) {
    throw invalid();
  }
  const lastError = normalizeLastError(body.lifecycle.lastError);
  if (lastError === undefined) throw invalid();
  if (!Array.isArray(body.unsupported)) throw invalid();
  const unsupported: DiagnosticsUnsupportedEntry[] = [];
  for (const entry of body.unsupported) {
    if (!isRecord(entry) || typeof entry.source !== "string" || typeof entry.reason !== "string") {
      throw invalid();
    }
    unsupported.push({ source: entry.source, reason: entry.reason });
  }
  if (typeof body.generatedAt !== "string" || body.generatedAt.length === 0) throw invalid();
  const operations = body.operations === undefined ? undefined : normalizeOperations(body.operations);
  if (operations === null) throw invalid();
  return {
    schema: "meridian-diagnostics/v1",
    ...(operations ? { operations } : {}),
    build: { ui, bridge, runtime },
    health: { bridgeHttp, runtimeHttp, runtimeWs },
    freshness: {
      lastActivityRefreshAt: freshness.lastActivityRefreshAt as string | null,
      state: freshness.state as DiagnosticsFreshnessState,
    },
    lifecycle: {
      replayResyncCount: body.lifecycle.replayResyncCount as number | null,
      lastResyncAt: body.lifecycle.lastResyncAt as string | null,
      lastError,
    },
    unsupported,
    generatedAt: body.generatedAt,
  };
}

async function readReport(path: string, options: DiagnosticsClientOptions): Promise<unknown> {
  const url = `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}/diagnostics${path}`;
  let res: Response;
  try {
    res = await requestBridge(url, {
      method: "GET",
      signal: options.signal,
    }, options);
  } catch (error) {
    if (error instanceof HttpTransportError) {
      const message = error.message;
      throw new DiagnosticsClientError(message, "request_failed", error.status);
    }
    throw new DiagnosticsClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }

  try {
    return await res.json();
  } catch {
    throw new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
}

/** Read the local diagnostics report or the Bridge's separate sanitized export. */
export async function getDiagnostics(
  options: DiagnosticsClientOptions & { readonly sanitized?: boolean },
): Promise<DiagnosticsResponse> {
  const report = parseDiagnosticsResponse(await readReport(options.sanitized ? "?export=1" : "", options));
  if (options.sanitized && report.operations) {
    throw new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  }
  return report;
}

/** Human-readable byte formatter (binary IEC units with 1024 base, e.g., `18.4 GB`). */
export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** Extracts a concise drive label from a filesystem path (e.g., `C:` on Windows, `/` on POSIX). */
export function formatDriveLabel(drivePath: string | null | undefined): string | null {
  if (typeof drivePath !== "string") return null;
  const trimmed = drivePath.trim();
  if (!trimmed) return null;
  const winDrive = /^([a-zA-Z]:)/.exec(trimmed);
  if (winDrive?.[1]) return winDrive[1].toUpperCase();
  const unc = /^(\\\\[^\\]+\\[^\\]+)/.exec(trimmed);
  if (unc?.[1]) return unc[1];
  if (trimmed.startsWith("/")) return "/";
  return null;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseTaskDiskResponse(body: unknown): TaskDiskResponse {
  const invalid = (): DiagnosticsClientError =>
    new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  if (!isRecord(body)) throw invalid();
  if (typeof body.taskHome !== "string") throw invalid();
  if (!Array.isArray(body.projects)) throw invalid();
  const projects: TaskDiskProjectEntry[] = [];
  for (const item of body.projects) {
    if (
      !isRecord(item) ||
      typeof item.projectKey !== "string" ||
      !isNonNegativeNumber(item.copyCount) ||
      !isNonNegativeNumber(item.bytes)
    ) {
      throw invalid();
    }
    projects.push({
      projectKey: item.projectKey,
      copyCount: Math.floor(item.copyCount),
      bytes: item.bytes,
    });
  }
  if (!isNonNegativeNumber(body.totalTaskBytes) || !isNonNegativeNumber(body.totalCopies)) {
    throw invalid();
  }
  let drive: TaskDiskDriveInfo | null = null;
  if (body.drive !== null) {
    if (
      !isRecord(body.drive) ||
      typeof body.drive.path !== "string" ||
      !isNonNegativeNumber(body.drive.totalBytes) ||
      !isNonNegativeNumber(body.drive.freeBytes) ||
      !isNonNegativeNumber(body.drive.usedBytes) ||
      !isNonNegativeNumber(body.drive.usedPercent)
    ) {
      throw invalid();
    }
    drive = {
      path: body.drive.path,
      totalBytes: body.drive.totalBytes,
      freeBytes: body.drive.freeBytes,
      usedBytes: body.drive.usedBytes,
      usedPercent: body.drive.usedPercent,
    };
  }
  if (
    typeof body.warning !== "boolean" ||
    !isNonNegativeNumber(body.warningThresholdBytes) ||
    typeof body.measuredAt !== "string" ||
    !(body.projectsMeasuredAt === undefined || body.projectsMeasuredAt === null || typeof body.projectsMeasuredAt === "string") ||
    typeof body.refreshing !== "boolean"
  ) {
    throw invalid();
  }
  return {
    taskHome: body.taskHome,
    projects,
    totalTaskBytes: body.totalTaskBytes,
    totalCopies: Math.floor(body.totalCopies),
    drive,
    warning: body.warning,
    warningThresholdBytes: body.warningThresholdBytes,
    measuredAt: body.measuredAt,
    projectsMeasuredAt: typeof body.projectsMeasuredAt === "string" ? body.projectsMeasuredAt : null,
    refreshing: body.refreshing,
  };
}

/** Fired on `window` after a sweep completes so the cockpit warning banner and panels refresh immediately. */
export const TASK_DISK_CHANGED_EVENT = "meridian:task-disk-changed";

export interface TaskDiskChangedDetail {
  readonly disk?: TaskDiskResponse;
}

export function notifyTaskDiskChanged(disk?: TaskDiskResponse): void {
  if (typeof window !== "undefined") {
    const detail: TaskDiskChangedDetail | undefined = disk ? { disk } : undefined;
    window.dispatchEvent(new CustomEvent<TaskDiskChangedDetail | undefined>(TASK_DISK_CHANGED_EVENT, { detail }));
  }
}

export async function getTaskDisk(
  options: DiagnosticsClientOptions & { readonly refresh?: boolean; readonly driveOnly?: boolean } = {},
): Promise<TaskDiskResponse> {
  const query: string[] = [];
  if (options.driveOnly) query.push("driveOnly=1");
  if (options.refresh) query.push("refresh=1");
  return parseTaskDiskResponse(await readReport(`/task-disk${query.length ? `?${query.join("&")}` : ""}`, options));
}

function tokenTotals(row: unknown): row is TokenUsageTotals {
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return isRecord(row) && count(row.turns) && count(row.total) &&
    [row.input, row.output, row.cached].every((v) => v === null || count(v));
}

export async function getTokenUsage(period: TokenUsagePeriod, options: DiagnosticsClientOptions = {}): Promise<TokenUsageResponse> {
  const body = await readReport(`/token-usage?period=${period}`, options);
  if (!isRecord(body) || body.period !== period || !isNullableString(body.since) || typeof body.asOf !== "string" ||
      typeof body.incomplete !== "boolean" || !tokenTotals(body.totals) ||
      !Array.isArray(body.byModel) || !body.byModel.every((row) =>
        isRecord(row) && typeof row.provider === "string" && typeof row.model === "string" && tokenTotals(row)) ||
      !Array.isArray(body.byProject) || !body.byProject.every((row) =>
        isRecord(row) && typeof row.project === "string" && tokenTotals(row))) {
    throw new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  }
  return {
    period, since: body.since, asOf: body.asOf, incomplete: body.incomplete,
    totals: body.totals, byModel: body.byModel, byProject: body.byProject,
  };
}

export function parseTaskSweepResponse(body: unknown): TaskSweepResponse {
  const invalid = (): DiagnosticsClientError =>
    new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  if (
    !isRecord(body) ||
    body.ok !== true ||
    !isNonNegativeNumber(body.sweptTasks) ||
    !isNonNegativeNumber(body.prunedDirs) ||
    !isNonNegativeNumber(body.reclaimedBytes) ||
    !isNonNegativeNumber(body.skippedInUse) ||
    !isNonNegativeNumber(body.skippedActive) ||
    !Array.isArray(body.errors) ||
    !body.errors.every((item) => typeof item === "string")
  ) {
    throw invalid();
  }
  let removedCount = 0;
  if (body.removedCount !== undefined) {
    if (!isNonNegativeNumber(body.removedCount)) throw invalid();
    removedCount = Math.floor(body.removedCount);
  }
  let prunedCount = Math.floor(body.prunedDirs);
  if (body.prunedCount !== undefined) {
    if (!isNonNegativeNumber(body.prunedCount)) throw invalid();
    prunedCount = Math.floor(body.prunedCount);
  }
  let freedBytes = body.reclaimedBytes;
  if (body.freedBytes !== undefined) {
    if (!isNonNegativeNumber(body.freedBytes)) throw invalid();
    freedBytes = body.freedBytes;
  }
  const skipped: TaskSweepSkippedEntry[] = [];
  if (body.skipped !== undefined) {
    if (!Array.isArray(body.skipped)) throw invalid();
    for (const item of body.skipped) {
      if (!isRecord(item) || typeof item.folder !== "string" || typeof item.reason !== "string") {
        throw invalid();
      }
      skipped.push({
        folder: item.folder,
        reason: item.reason,
        ...(typeof item.project === "string" ? { project: item.project } : {}),
        ...(typeof item.session === "string" ? { session: item.session } : {}),
        ...(typeof item.branch === "string" ? { branch: item.branch } : {}),
      });
    }
  }
  let disk: TaskDiskResponse | undefined;
  if (body.disk !== undefined && body.disk !== null) {
    disk = parseTaskDiskResponse(body.disk);
  }
  return {
    ok: true,
    removedCount,
    prunedCount,
    freedBytes,
    skipped,
    ...(disk ? { disk } : {}),
    sweptTasks: Math.floor(body.sweptTasks),
    prunedDirs: Math.floor(body.prunedDirs),
    reclaimedBytes: body.reclaimedBytes,
    skippedInUse: Math.floor(body.skippedInUse),
    skippedActive: Math.floor(body.skippedActive),
    errors: body.errors as string[],
  };
}

export async function sweepTasks(
  options: DiagnosticsClientOptions & { readonly project?: string } = {},
): Promise<TaskSweepResponse> {
  const base = resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "");
  const url = `${base}/diagnostics/sweep-tasks`;
  const init: RequestInit = options.project
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: options.project }),
        signal: options.signal,
      }
    : { method: "POST", signal: options.signal };
  let res: Response;
  try {
    res = await requestBridge(url, init, options);
  } catch (error) {
    if (error instanceof HttpTransportError) {
      throw new DiagnosticsClientError(error.message, "request_failed", error.status);
    }
    throw new DiagnosticsClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new DiagnosticsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
  return parseTaskSweepResponse(body);
}
