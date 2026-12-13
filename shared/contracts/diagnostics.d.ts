/** One side's build identity. Missing identity nulls its fields and marks the side unstamped. */
export interface DiagnosticsBuildEntry {
  readonly version: string | null;
  readonly sha: string | null;
  readonly date: string | null;
  readonly dirty: boolean | null;
  readonly source: "stamped" | "unstamped" | "invalid";
}

export type DiagnosticsHealthState = "ok" | "unreachable" | "mismatch" | "unknown";

/** One endpoint probe reading. An unreadable probe is `unknown`, never a guess. */
export interface DiagnosticsHealthEntry {
  readonly state: DiagnosticsHealthState;
  readonly checkedAt: string | null;
  readonly detail: string | null;
}

export type DiagnosticsFreshnessState = "ok" | "stale" | "unknown";

/** Last activity refresh. The caller judges staleness; the assembler only normalizes. */
export interface DiagnosticsFreshness {
  readonly lastActivityRefreshAt: string | null;
  readonly state: DiagnosticsFreshnessState;
}

/** Last recorded error. Null means none recorded, not "checked and clean". */
export interface DiagnosticsLastError {
  readonly at: string;
  readonly kind: string;
  readonly message: string;
}

/** No last-error input was supplied at all — distinct from "none recorded". */
export interface DiagnosticsLastErrorUnknown {
  readonly state: "unknown";
  readonly reason: string;
}

/** Replay recovery state. Counts are null — never zero-filled — when unknown. */
export interface DiagnosticsLifecycle {
  readonly replayResyncCount: number | null;
  readonly lastResyncAt: string | null;
  readonly lastError: DiagnosticsLastError | DiagnosticsLastErrorUnknown | null;
}

/** A source the report could not evaluate, or a finding such as a build mismatch. */
export interface DiagnosticsUnsupportedEntry {
  readonly source: string;
  readonly reason: string;
}

/** Local view only. Older Bridges and sanitized exports omit this entire block. */
export interface DiagnosticsOperations {
  /** A failed Runtime read is distinct from an empty terminal list. */
  readonly terminals: readonly { id: string; harness: string }[] | null;
  readonly previews: readonly { project: string; session: string; port: number; pid: number | null }[];
  readonly recentErrors: readonly DiagnosticsLastError[];
  readonly bridgeSource: { ui: string; bridge: string } | null;
}

/**
 * GET /diagnostics response: read-only support snapshot, facts never
 * actions. `unsupported` carries every gap and finding behind the numbers.
 */
export interface DiagnosticsResponse {
  readonly schema: "meridian-diagnostics/v1";
  readonly operations?: DiagnosticsOperations;
  readonly build: {
    readonly ui: DiagnosticsBuildEntry;
    readonly bridge: DiagnosticsBuildEntry;
    readonly runtime: DiagnosticsBuildEntry;
  };
  readonly health: {
    readonly bridgeHttp: DiagnosticsHealthEntry;
    readonly runtimeHttp: DiagnosticsHealthEntry;
    readonly runtimeWs: DiagnosticsHealthEntry;
  };
  readonly freshness: DiagnosticsFreshness;
  readonly lifecycle: DiagnosticsLifecycle;
  readonly unsupported: readonly DiagnosticsUnsupportedEntry[];
  readonly generatedAt: string;
}

export type TokenUsagePeriod = "today" | "7d" | "30d" | "all";

/** Null means that no reading for this counter was supplied. Cached reads are part of input. */
export interface TokenCounts {
  readonly input: number | null;
  readonly output: number | null;
  readonly cached: number | null;
  readonly total: number;
}

export interface TokenUsageTotals extends TokenCounts {
  readonly turns: number;
}

/** GET /diagnostics/token-usage?period=… uses the Bridge host's calendar. */
export interface TokenUsageResponse {
  readonly period: TokenUsagePeriod;
  readonly since: string | null;
  readonly asOf: string;
  readonly incomplete: boolean;
  readonly totals: TokenUsageTotals;
  readonly byModel: readonly (TokenUsageTotals & { provider: string; model: string })[];
  readonly byProject: readonly (TokenUsageTotals & { project: string })[];
}

/** Per-project task-home disk usage summary under `<taskHome>/<projectKey>`. */
export interface TaskDiskProjectEntry {
  readonly projectKey: string;
  readonly copyCount: number;
  readonly bytes: number;
}

/** Capacity and utilization for the drive holding `MERIDIAN_TASK_HOME`. */
export interface TaskDiskDriveInfo {
  readonly path: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly usedPercent: number;
}

/** GET /diagnostics/task-disk response. */
export interface TaskDiskResponse {
  readonly taskHome: string;
  readonly projects: readonly TaskDiskProjectEntry[];
  readonly totalTaskBytes: number;
  readonly totalCopies: number;
  readonly drive: TaskDiskDriveInfo | null;
  /** True when free space on the drive holding `taskHome` is below `warningThresholdBytes`. */
  readonly warning: boolean;
  /** Low-free-space level for this drive: min(50 GiB, 10% of the drive). 0 when the drive could not be read. */
  readonly warningThresholdBytes: number;
  readonly measuredAt: string;
  /** ISO timestamp of the last completed per-project directory scan, or null before the first scan finishes. */
  readonly projectsMeasuredAt: string | null;
  readonly refreshing: boolean;
}

/** Alias for `TaskDiskResponse`. */
export type TaskDiskStatus = TaskDiskResponse;

/** A finished or orphan task folder skipped during a reconciliation sweep. */
export interface TaskSweepSkippedEntry {
  readonly folder: string;
  readonly reason: string;
  readonly project?: string;
  readonly session?: string;
  readonly branch?: string;
}

/** POST /diagnostics/sweep-tasks response. */
export interface TaskSweepResponse {
  readonly ok: true;
  /** Number of finished/orphan task folders removed by reconciliation. */
  readonly removedCount: number;
  /** Number of idle build cache directories pruned across task copies. */
  readonly prunedCount: number;
  /** Estimated bytes freed by the sweep. */
  readonly freedBytes: number;
  /** Folders skipped during reconciliation with human-readable reasons. */
  readonly skipped: readonly TaskSweepSkippedEntry[];
  /** Refreshed task-disk snapshot measured after the sweep finishes. */
  readonly disk?: TaskDiskResponse;
  readonly sweptTasks: number;
  readonly prunedDirs: number;
  readonly reclaimedBytes: number;
  readonly skippedInUse: number;
  readonly skippedActive: number;
  readonly errors: readonly string[];
}
