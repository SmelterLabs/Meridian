export type InsightsRouteName = "overview" | "models" | "work" | "usage" | "quality";

/** Effective filter. An omitted project is already replaced with the current key. */
export interface InsightsQueryEcho {
  readonly project: string;
  readonly scope: "project" | "all-registered";
  readonly seat: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly role: "implementer" | "reviewer" | "pm" | null;
  readonly category:
    | "bugfix"
    | "feature"
    | "refactor"
    | "tests"
    | "docs"
    | "investigation"
    | "integration"
    | null;
  readonly difficulty: "small" | "medium" | "large" | null;
  readonly confidence: "observed" | "launch-only" | "requested-only" | "unknown" | "mixed" | null;
  readonly range: "7d" | "30d" | "custom" | "all";
  readonly since: string | null;
  readonly until: string | null;
  readonly limit: number;
  readonly offset: number;
  readonly filterApplicability: {
    readonly scores: "applied" | "not-this-route";
    readonly facts: "applied" | "joined-to-scores" | "not-this-route";
  };
}

export interface InsightsCoverageEntry {
  readonly source: string;
  readonly state: "ok" | "partial" | "unsupported" | "empty";
  readonly sampleCount: number | null;
  readonly reason: string | null;
}

export interface InsightsUnsupportedEntry {
  readonly source: string;
  readonly reason: string;
}

export interface InsightsAttributionBucket {
  readonly kind: "observed" | "requested-only" | "launch-only" | "unknown" | "mixed";
  readonly model: string | null;
  readonly harness: string | null;
  readonly count: number;
}

export interface InsightsAttribution {
  readonly observed: readonly InsightsAttributionBucket[];
  readonly requestedOnly: readonly InsightsAttributionBucket[];
  readonly launchOnly: readonly InsightsAttributionBucket[];
  readonly unknown: readonly InsightsAttributionBucket[];
  readonly mixed: readonly InsightsAttributionBucket[];
}

export interface InsightsDimensionMeans {
  readonly correctness: number;
  readonly validation: number;
  readonly maintainability: number;
  readonly scope: number;
  readonly reporting: number;
  readonly overall: number;
  readonly rubricVersion: 1;
  readonly judgment: "pm";
}

/** Share is of accepted slices that have an observed model, never a ranking. */
export interface InsightsModelContribution {
  readonly observedModel: string;
  readonly harness: string;
  readonly role: "implementer" | "reviewer" | "pm";
  readonly acceptedSlices: number;
  readonly attemptedSlices: number;
  readonly shareOfObservedAccepted: number | null;
  readonly comparableRated: number;
  readonly smallSample: boolean;
}

export interface InsightsWorkItem {
  readonly recordId: string;
  readonly projectKey: string;
  readonly seatId: string | null;
  readonly sessionId: string | null;
  readonly taskId: string | null;
  readonly sliceId: string;
  readonly attempt: number;
  readonly outcome: string;
  readonly accepted: boolean | null;
  readonly reviewer: {
    readonly agent: string | null;
    readonly harness: string | null;
    readonly model: string | null;
  };
  readonly baseSha: string | null;
  readonly candidateShas: readonly string[];
  readonly mergeSha: string | null;
  readonly sourceCommits: null;
  readonly changedFiles: null;
  readonly additions: null;
  readonly deletions: null;
  readonly fileKinds: null;
  readonly category: string;
  readonly difficulty: string;
  readonly observedModel: string | null;
  readonly requestedModel: string | null;
  readonly launchedModel: string | null;
  readonly modelConfidence: "observed" | "launch-only" | "requested-only" | "unknown" | "mixed";
  readonly evidence: readonly {
    readonly kind: "test" | "diff" | "behavior" | "commit" | "review" | "provider" | "other";
    readonly ref: string | null;
  }[];
  readonly startedAt: string | null;
  readonly submittedAt: string | null;
  readonly reviewedAt: string | null;
  readonly acceptedAt: string | null;
  readonly recordedAt: string;
}

export interface InsightsOverviewResponse {
  readonly schema: "meridian-insights/v1";
  readonly route: "overview";
  readonly generatedAt: string;
  readonly query: InsightsQueryEcho;
  readonly acceptedSlices: number;
  readonly reviewedAttempts: number;
  readonly firstPassAccepted: number;
  readonly firstPassKnown: number;
  readonly firstPassRate: number | null;
  readonly observedTokens: number | null;
  readonly observedEvents: number | null;
  readonly requestedTokens: number | null;
  readonly unknownTokens: number | null;
  readonly elapsedWorkMs: number | null;
  readonly elapsedSampleCount: number;
  readonly uniqueNonMergeCommits: null;
  readonly comparableRated: number;
  readonly smallSample: boolean;
  readonly coverage: readonly InsightsCoverageEntry[];
  readonly unsupported: readonly InsightsUnsupportedEntry[];
  readonly attribution: InsightsAttribution;
  readonly modelContribution: readonly InsightsModelContribution[];
  readonly contributionTotal: number;
  readonly recentWork: readonly InsightsWorkItem[];
  readonly total: number;
  readonly partial: boolean;
  readonly stale: boolean;
}

export interface InsightsModelItem {
  readonly observedModel: string;
  readonly harness: string;
  readonly role: "implementer" | "reviewer" | "pm";
  readonly configuration: null;
  readonly acceptedSlices: number;
  readonly attemptedSlices: number;
  readonly reviewRoles: readonly ("implementer" | "reviewer" | "pm")[];
  readonly firstPassRate: number | null;
  readonly firstPassKnown: number;
  readonly quality: InsightsDimensionMeans | null;
  readonly sendBacks: number;
  readonly takeovers: number;
  readonly tokensPerAcceptedSlice: number | null;
  readonly elapsedMedianMs: number | null;
  readonly sampleCount: number;
  readonly comparableRated: number;
  readonly smallSample: boolean;
}

export interface InsightsModelsResponse {
  readonly schema: "meridian-insights/v1";
  readonly route: "models";
  readonly generatedAt: string;
  readonly query: InsightsQueryEcho;
  readonly items: readonly InsightsModelItem[];
  readonly total: number;
  readonly attribution: InsightsAttribution;
  readonly coverage: readonly InsightsCoverageEntry[];
  readonly unsupported: readonly InsightsUnsupportedEntry[];
  readonly partial: boolean;
  readonly stale: boolean;
}

export interface InsightsWorkResponse {
  readonly schema: "meridian-insights/v1";
  readonly route: "work";
  readonly generatedAt: string;
  readonly query: InsightsQueryEcho;
  readonly items: readonly InsightsWorkItem[];
  readonly total: number;
  readonly coverage: readonly InsightsCoverageEntry[];
  readonly unsupported: readonly InsightsUnsupportedEntry[];
  readonly partial: boolean;
  readonly stale: boolean;
}

export interface InsightsTokenTotals {
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly reasoning: number | null;
  readonly total: number | null;
}

export interface InsightsUsageGroup {
  readonly key: string;
  readonly label: string;
  readonly observedModel: string | null;
  readonly harness: string | null;
  readonly projectKey: string | null;
  readonly day: string | null;
  readonly tokens: InsightsTokenTotals;
  readonly sessions: number | null;
  readonly turns: number | null;
  readonly events: number;
}

export interface InsightsUsageResponse {
  readonly schema: "meridian-insights/v1";
  readonly route: "usage";
  readonly generatedAt: string;
  readonly query: InsightsQueryEcho;
  readonly tokens: InsightsTokenTotals;
  readonly observedEvents: number | null;
  readonly sessions: number | null;
  readonly turns: number | null;
  readonly byDay: readonly InsightsUsageGroup[];
  readonly dayTotal: number;
  readonly byModel: readonly InsightsUsageGroup[];
  readonly modelTotal: number;
  readonly byProject: readonly InsightsUsageGroup[];
  readonly projectTotal: number;
  readonly unassigned: {
    readonly events: number | null;
    readonly tokens: InsightsTokenTotals;
  };
  readonly harnessCoverage: readonly {
    readonly harness: string;
    readonly supported: readonly ("input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "total")[];
    readonly unsupported: readonly {
      readonly field: string;
      readonly reason: string;
    }[];
  }[];
  readonly requestedSeparate: InsightsTokenTotals;
  readonly unknownSeparate: InsightsTokenTotals;
  readonly cost: {
    readonly kind: "unavailable";
    readonly amount: null;
    readonly currency: null;
    readonly priceSourceDate: null;
    readonly reason: string;
  };
  readonly subscriptionNote: "Subscription usage percentages are quota metrics, not slice tokens or dollars.";
  readonly coverage: readonly InsightsCoverageEntry[];
  readonly unsupported: readonly InsightsUnsupportedEntry[];
  readonly total: number;
  readonly partial: boolean;
  readonly stale: boolean;
}

export interface InsightsQualityItem {
  readonly recordId: string;
  readonly projectKey: string;
  readonly sliceId: string;
  readonly attempt: number;
  readonly role: "implementer" | "reviewer" | "pm";
  readonly category: string;
  readonly difficulty: string;
  readonly observedModel: string | null;
  readonly requestedModel: string | null;
  readonly modelConfidence: "observed" | "launch-only" | "requested-only" | "unknown" | "mixed";
  readonly scores: {
    readonly correctness: number | null;
    readonly validation: number | null;
    readonly maintainability: number | null;
    readonly scope: number | null;
    readonly reporting: number | null;
  };
  readonly rubricVersion: 1;
  readonly judgment: "pm";
  readonly overall: number | null;
  readonly firstPass: boolean | null;
  readonly sendBacks: number;
  readonly pmTakeover: boolean;
  readonly failureAttribution:
    | "model"
    | "pm-spec"
    | "pm-review"
    | "provider"
    | "infrastructure"
    | "mixed"
    | "none"
    | "unknown";
  readonly countsTowardModelQuality: boolean;
  readonly reviewer: {
    readonly agent: string | null;
    readonly harness: string | null;
    readonly model: string | null;
  };
  readonly evidence: readonly {
    readonly kind: "test" | "diff" | "behavior" | "commit" | "review" | "provider" | "other";
    readonly ref: string | null;
  }[];
  readonly recordedAt: string;
  readonly smallSample: boolean;
}

export interface InsightsQualityResponse {
  readonly schema: "meridian-insights/v1";
  readonly route: "quality";
  readonly generatedAt: string;
  readonly query: InsightsQueryEcho;
  readonly items: readonly InsightsQualityItem[];
  readonly total: number;
  readonly summary: {
    readonly comparableRated: number;
    readonly smallSample: boolean;
    readonly dimensionMeans: InsightsDimensionMeans | null;
    readonly firstPassRate: number | null;
    readonly firstPassKnown: number;
    readonly sendBacks: number;
    readonly takeovers: number;
    readonly separatedFailureCount: number;
  };
  readonly coverage: readonly InsightsCoverageEntry[];
  readonly unsupported: readonly InsightsUnsupportedEntry[];
  readonly partial: boolean;
  readonly stale: boolean;
}

export type InsightsResponse =
  | InsightsOverviewResponse
  | InsightsModelsResponse
  | InsightsWorkResponse
  | InsightsUsageResponse
  | InsightsQualityResponse;
