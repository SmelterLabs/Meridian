/**
 * Common types and interfaces for harness usage collectors.
 */

export type Capability =
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
  | "modelPerTurn"
  | "timestamps"
  | "perTurnUsage"
  | "cumulativeUsage"
  | "sessionWorktreeMapping";

export interface TokenBreakdown {
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly reasoning: number | null;
  readonly total: number | null;
}

export interface UsageEvent {
  readonly eventId: string;
  readonly harness: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly recordedAt: string;
  readonly observedModel: string | null;
  readonly requestedModel: string | null;
  readonly cwd: string | null;
  readonly projectKey: string | null;
  readonly seatId: string | null;
  readonly tokens: TokenBreakdown;
  readonly rawUnits: string;
  readonly sourceFile: string;
  readonly sourceOffset: number;
  readonly unsupportedReasons?: Readonly<Record<string, string>>;
}

export interface FileCheckpoint {
  readonly offset: number;
  readonly fingerprint: string;
  readonly mtimeMs: number;
  readonly lastProcessedTimestamp?: string;
  readonly sessionCwd?: string | null;
  readonly sessionModel?: string | null;
  readonly projectKey?: string | null;
  readonly seatId?: string | null;
}

export interface SessionCumulativeCounter {
  readonly input: number;
  readonly output: number;
  readonly lastTurnId?: string;
  readonly epoch?: number;
  readonly deltaIndex?: number;
}

export interface DiscoveryCursor {
  readonly root: string;
  /** Coverage is incomplete at a directory, inventory, or depth ceiling. */
  readonly inventoryLimited?: boolean;
  /** Bounded, stable windows of directory names; no transcript content or open handles. */
  readonly stack: readonly {
    readonly directory: string;
    readonly index: number;
    readonly names?: readonly string[];
    readonly after?: string;
    readonly more?: boolean;
  }[];
}

export type CoverageReason = "discovery_limit" | "byte_limit" | "time_limit";

export interface CollectorCheckpoint {
  readonly version: 1;
  readonly discovery?: DiscoveryCursor;
  readonly scheduling?: { readonly sequence: number; readonly nextHarness: string; readonly nextSource?: string };
  readonly files: Record<string, FileCheckpoint>;
  readonly cumulativeCounters?: Record<string, SessionCumulativeCounter>;
}

export interface RegisteredSeatWorktree {
  readonly projectKey: string;
  readonly seatId: string;
  readonly folder: string;
  readonly harness: string;
}

export interface CollectorRunOptions {
  readonly harnessHome?: string;
  readonly checkpoint?: CollectorCheckpoint;
  readonly registeredWorktrees?: readonly RegisteredSeatWorktree[];
  readonly maxFiles?: number;
  readonly maxBytesPerFile?: number;
  readonly maxBytesPerRun?: number;
  readonly timeLimitMs?: number;
}

export interface UnsupportedField {
  readonly field: string;
  readonly reason: string;
}

export interface CollectorResult {
  readonly harness: string;
  readonly events: readonly UsageEvent[];
  readonly checkpoint: CollectorCheckpoint;
  readonly coverageReason?: CoverageReason;
  readonly scannedFiles: number;
  readonly errors: readonly string[];
  readonly unsupported?: readonly UnsupportedField[];
}

export interface HarnessCollector {
  readonly harness: string;
  readonly supports: readonly Capability[];
  collect(options: CollectorRunOptions): Promise<CollectorResult>;
}

export function createEmptyCheckpoint(): CollectorCheckpoint {
  return {
    version: 1,
    files: {},
    cumulativeCounters: {},
  };
}
