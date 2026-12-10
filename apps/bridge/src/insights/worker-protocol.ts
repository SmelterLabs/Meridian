import type { CollectorSource } from "./collector-sources.js";
import type { RegisteredSeatWorktree } from "./collectors/types.js";
import type { OwnedLockAttestation } from "./facts.js";
import type { IngestReport } from "./ingest.js";

/** Structured commands only. No callbacks, paths from the HTTP body, or environment dumps. */
export type InsightsSynthetic =
  | { readonly mode: "block"; readonly durationMs: number }
  | { readonly mode: "hold-lock" }
  | { readonly mode: "crash-during-append" }
  | { readonly mode: "crash-during-checkpoint" }
  | { readonly mode: "malformed-reply" }
  | { readonly mode: "late-result" }
  | { readonly mode: "seed" };

export interface WorkerProjectRef {
  readonly key: string;
  readonly folder: string;
}

export interface WorkerSeatRef {
  readonly projectKey: string;
  readonly id: string;
  readonly number: number | null;
}

export interface WorkerCollectCommand {
  readonly op: "collect";
  readonly id: string;
  readonly generation: number;
  readonly deadlineMs: number;
  readonly sources: readonly CollectorSource[];
  readonly worktrees: readonly RegisteredSeatWorktree[];
  readonly recover: OwnedLockAttestation | null;
  readonly synthetic: InsightsSynthetic | null;
  readonly lockTimeoutMs: number;
}

export interface WorkerQueryCommand {
  readonly op: "query";
  readonly id: string;
  readonly generation: number;
  readonly path: string;
  readonly search: string;
  readonly now: string;
  readonly currentProjectKey: string;
  readonly projects: readonly WorkerProjectRef[];
  readonly workers: readonly WorkerSeatRef[];
  readonly lockTimeoutMs: number;
}

export interface WorkerShutdownCommand {
  readonly op: "shutdown";
  readonly id: string;
  readonly generation: number;
}

export type WorkerCommand = WorkerCollectCommand | WorkerQueryCommand | WorkerShutdownCommand;

export const MAX_IPC_LINE_CHARS = 1_500_000;
export const MAX_QUERY_SEARCH_CHARS = 2_048;
export const MAX_WORKER_SOURCES = 32;

const INSIGHTS_PATHS = new Set([
  "/insights/overview",
  "/insights/models",
  "/insights/work",
  "/insights/usage",
  "/insights/quality",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSynthetic(value: unknown): value is InsightsSynthetic {
  if (!isRecord(value) || typeof value.mode !== "string") return false;
  if (value.mode === "block") {
    return typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs >= 0 && value.durationMs <= 120_000;
  }
  return value.mode === "hold-lock"
    || value.mode === "crash-during-append"
    || value.mode === "crash-during-checkpoint"
    || value.mode === "malformed-reply"
    || value.mode === "late-result"
    || value.mode === "seed";
}

export function parseWorkerCommand(line: string): WorkerCommand | null {
  if (line.length === 0 || line.length > MAX_IPC_LINE_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length < 1 || value.id.length > 64) return null;
  if (typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1) return null;
  if (value.op === "shutdown") {
    return { op: "shutdown", id: value.id, generation: value.generation };
  }
  const lockTimeoutMs = value.lockTimeoutMs;
  if (typeof lockTimeoutMs !== "number" || !Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 30_000) {
    return null;
  }
  if (value.op === "query") {
    if (typeof value.path !== "string" || !INSIGHTS_PATHS.has(value.path)) return null;
    if (typeof value.search !== "string" || value.search.length > MAX_QUERY_SEARCH_CHARS) return null;
    if (typeof value.now !== "string" || value.now.length > 64) return null;
    if (typeof value.currentProjectKey !== "string" || value.currentProjectKey.length > 256) return null;
    if (!Array.isArray(value.projects) || value.projects.length > 64) return null;
    if (!Array.isArray(value.workers) || value.workers.length > 256) return null;
    return value as unknown as WorkerQueryCommand;
  }
  if (value.op === "collect") {
    if (typeof value.deadlineMs !== "number" || !Number.isFinite(value.deadlineMs)) return null;
    if (!Array.isArray(value.sources) || value.sources.length > MAX_WORKER_SOURCES) return null;
    if (!Array.isArray(value.worktrees) || value.worktrees.length > 256) return null;
    if (value.synthetic !== null && !isSynthetic(value.synthetic)) return null;
    return value as unknown as WorkerCollectCommand;
  }
  return null;
}

export function boundedIngestReport(value: unknown): IngestReport | null {
  if (!isRecord(value) || !Array.isArray(value.harnesses) || value.harnesses.length > 8) return null;
  return value as unknown as IngestReport;
}
