/** Insights wire contract: limits, the public request and response types, the route table, query field caps and sorts, fixed reason texts, the error classes and the internal record shapes the read path passes around. */
import type {
  Category,
  Difficulty,
  FailureAttribution,
  ModelConfidence,
  ModelPerformanceRecord,
  Role,
} from './records.js';
import type {
  InsightsAttribution,
  InsightsAttributionBucket,
  InsightsCoverageEntry,
  InsightsDimensionMeans,
  InsightsModelContribution,
  InsightsModelItem,
  InsightsModelsResponse,
  InsightsOverviewResponse,
  InsightsQualityItem,
  InsightsQualityResponse,
  InsightsQueryEcho,
  InsightsResponse,
  InsightsRouteName,
  InsightsTokenTotals,
  InsightsUnsupportedEntry,
  InsightsUsageGroup,
  InsightsUsageResponse,
  InsightsWorkItem,
  InsightsWorkResponse,
} from "../../../../shared/contracts/insights.js";

export const INSIGHTS_LIMIT_DEFAULT = 50;

export const INSIGHTS_LIMIT_MAX = 200;

export const INSIGHTS_OFFSET_MAX = 10_000;

export const INSIGHTS_SMALL_SAMPLE_BELOW = 5;

export const INSIGHTS_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export const DAY_MS = 86_400_000;

export const MAX_RAW_QUERY_CHARS = 2_048;

export const MAX_QUERY_ENTRIES = 15;

export const MAX_RAW_ENTRY_CHARS = 320;

export type {
  InsightsAttribution,
  InsightsAttributionBucket,
  InsightsCoverageEntry,
  InsightsDimensionMeans,
  InsightsModelContribution,
  InsightsModelItem,
  InsightsModelsResponse,
  InsightsOverviewResponse,
  InsightsQualityItem,
  InsightsQualityResponse,
  InsightsQueryEcho,
  InsightsResponse,
  InsightsRouteName,
  InsightsTokenTotals,
  InsightsUnsupportedEntry,
  InsightsUsageGroup,
  InsightsUsageResponse,
  InsightsWorkItem,
  InsightsWorkResponse,
};

export interface InsightsErrorBody {
  readonly error: string;
}

export interface InsightsHttpResult {
  readonly status: number;
  readonly body: InsightsResponse | InsightsErrorBody;
}

export interface InsightsScoreLoad {
  readonly resolvedRecords: readonly ModelPerformanceRecord[];
  readonly malformedRows: readonly { readonly lineNumber: number; readonly error: string }[];
  readonly conflicts: readonly { readonly targetId: string; readonly message: string }[];
  readonly errors: readonly string[];
}

/** Read side of the facts store. No paths, no writes. */
export interface InsightsFactsEvent {
  readonly eventId: string;
  readonly harness: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly recordedAt: string;
  readonly observedModel: string | null;
  readonly requestedModel: string | null;
  readonly projectKey: string | null;
  readonly seatId: string | null;
  readonly tokens: InsightsTokenTotals;
  readonly unsupportedReasons?: Readonly<Record<string, string>>;
}

export interface InsightsFactsStats {
  readonly totalEvents: number;
  readonly tornLines: number;
  readonly lastRecordedAt: string | null;
}

export interface InsightsFactsQuery {
  readonly projectKey?: string;
  readonly seatId?: string;
  readonly sessionId?: string;
  readonly harness?: string;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
}

export interface InsightsFactsReader {
  query(options: InsightsFactsQuery): readonly InsightsFactsEvent[];
  getStats(): InsightsFactsStats;
}

export interface InsightsWorkerRef {
  readonly projectKey: string;
  readonly id: string;
  readonly number: number | null;
}

/** Trusted registry snapshot. Omitted means exact stored ids, the I-FACTS fence. */
export interface InsightsIdentity {
  readonly workers: readonly InsightsWorkerRef[];
}

export interface InsightsDeps {
  readonly clock: () => Date;
  readonly currentProjectKey: string;
  readonly registeredProjectKeys: readonly string[];
  readonly loadScores: (projectKey: string) => InsightsScoreLoad;
  readonly facts: InsightsFactsReader | null;
  readonly identity?: InsightsIdentity;
}

export const INSIGHTS_ROUTE_TABLE: readonly {
  readonly method: 'GET';
  readonly path: `/insights/${InsightsRouteName}`;
  readonly route: InsightsRouteName;
}[] = [
  { method: 'GET', path: '/insights/overview', route: 'overview' },
  { method: 'GET', path: '/insights/models', route: 'models' },
  { method: 'GET', path: '/insights/work', route: 'work' },
  { method: 'GET', path: '/insights/usage', route: 'usage' },
  { method: 'GET', path: '/insights/quality', route: 'quality' },
];

export const KNOWN_FIELDS = new Set([
  'project', 'seat', 'harness', 'model', 'role', 'category', 'difficulty',
  'confidence', 'since', 'until', 'range', 'limit', 'offset', 'sort', 'dir',
]);

export const FIELD_CAP: Record<string, number> = {
  project: 256,
  seat: 128,
  harness: 64,
  model: 256,
  role: 32,
  category: 32,
  difficulty: 16,
  confidence: 32,
  since: 64,
  until: 64,
  range: 16,
  limit: 8,
  offset: 8,
  sort: 64,
  dir: 8,
};

export const SORTS: Record<InsightsRouteName, readonly string[]> = {
  overview: ['recordedAt', 'sliceId', 'attempt', 'outcome', 'projectKey'],
  models: [
    'observedModel', 'harness', 'role', 'acceptedSlices', 'attemptedSlices',
    'firstPassRate', 'sendBacks', 'takeovers', 'comparableRated',
    'elapsedMedianMs', 'tokensPerAcceptedSlice', 'sampleCount',
  ],
  work: ['recordedAt', 'projectKey', 'seatId', 'sliceId', 'attempt', 'outcome', 'category', 'difficulty'],
  usage: ['day'],
  quality: ['recordedAt', 'sliceId', 'attempt', 'overall', 'sendBacks', 'projectKey'],
};

export const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total'] as const;

export type TokenField = typeof TOKEN_FIELDS[number];

export const MODEL_QUALITY: ReadonlySet<FailureAttribution> = new Set([
  'model', 'none', 'mixed', 'unknown',
]);

export const SEPARATED: ReadonlySet<FailureAttribution> = new Set([
  'provider', 'infrastructure', 'pm-spec', 'pm-review',
]);

export const GIT_REASON = 'Changed files, line counts, and unique commits are not on the PM record. This route does not read git.';

export const COST_REASON = 'No price source is stored on usage facts. Known charges and estimates are not invented.';

export const SUBSCRIPTION_NOTE = 'Subscription usage percentages are quota metrics, not slice tokens or dollars.' as const;

export const SEND_BACK_REASON = 'v1 records do not store a separate send-back reason. See the summary and limitations.';

export const CONFIG_REASON = 'Effort and context configuration are not loaded on the PM record.';

export class QueryError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'QueryError';
  }
}

export class StoreError extends Error {
  readonly status = 500;
  constructor(message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

export interface NormalizedQuery {
  readonly project: string;
  readonly scope: 'project' | 'all-registered';
  readonly seat: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly role: Role | null;
  readonly category: Category | null;
  readonly difficulty: Difficulty | null;
  readonly confidence: ModelConfidence | null;
  readonly range: '7d' | '30d' | 'custom' | 'all';
  readonly since: string | null;
  readonly until: string | null;
  readonly sinceMs: number | null;
  readonly untilMs: number | null;
  readonly limit: number;
  readonly offset: number;
  readonly sort: string;
  readonly dir: 'asc' | 'desc';
  readonly now: Date;
}

export interface ScoreRead {
  readonly records: readonly ModelPerformanceRecord[];
  readonly malformed: number;
  readonly conflicts: number;
  readonly errorCount: number;
  readonly mismatched: number;
  readonly duplicateIds: number;
}

export interface CleanEvent {
  readonly eventId: string;
  readonly harness: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly recordedAt: string;
  readonly recordedMs: number;
  readonly observedModel: string | null;
  readonly requestedModel: string | null;
  readonly projectKey: string | null;
  readonly seatId: string | null;
  readonly tokens: InsightsTokenTotals;
  readonly blocked: ReadonlySet<TokenField>;
  readonly family: 'observed' | 'requested' | 'unknown';
}

export interface FactsRead {
  readonly available: boolean;
  readonly events: readonly CleanEvent[];
  readonly torn: number;
  readonly duplicateIds: number;
  readonly skipped: number;
  readonly unregistered: number;
}
