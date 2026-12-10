import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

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
} from "../../../../shared/contracts/insights";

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

export type InsightsClientErrorCode =
  | "connection_failed"
  | "invalid_response"
  | "request_failed";

export class InsightsClientError extends Error {
  readonly name = "InsightsClientError";

  constructor(
    message: string,
    readonly code: InsightsClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface InsightsClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
}

export interface InsightsQueryParams {
  readonly project?: string;
  readonly seat?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly role?: string;
  readonly category?: string;
  readonly difficulty?: string;
  readonly confidence?: string;
  readonly since?: string;
  readonly until?: string;
  readonly range?: "7d" | "30d" | "custom" | "all";
  readonly limit?: number;
  readonly offset?: number;
  readonly sort?: string;
  readonly dir?: "asc" | "desc";
}

const INVALID_RESPONSE_MESSAGE =
  "The insights service returned an invalid response. Try again.";
const CONNECTION_FAILED_MESSAGE = "Couldn't reach the insights service. Try again.";
const REQUEST_FAILED_MESSAGE = "The insights request failed. Try again.";


export function insightsSearchParams(query: InsightsQueryParams = {}): URLSearchParams {
  const params = new URLSearchParams();
  const entries: readonly (readonly [keyof InsightsQueryParams, string | number | undefined])[] = [
    ["project", query.project],
    ["seat", query.seat],
    ["harness", query.harness],
    ["model", query.model],
    ["role", query.role],
    ["category", query.category],
    ["difficulty", query.difficulty],
    ["confidence", query.confidence],
    ["range", query.range],
    ["since", query.since],
    ["until", query.until],
    ["limit", query.limit],
    ["offset", query.offset],
    ["sort", query.sort],
    ["dir", query.dir],
  ];
  for (const [key, value] of entries) {
    if (value === undefined || value === "") continue;
    params.set(key, String(value));
  }
  return params;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): InsightsClientError {
  return new InsightsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
}

const FORBIDDEN_KEY = /^(best|bestmodel|podium|winner|rank)$/i;

function assertAllowed(value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) assertAllowed(entry);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) throw invalid();
    assertAllowed(child);
  }
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function text(value: unknown): string {
  if (typeof value !== "string") throw invalid();
  return value;
}

function textOrNull(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw invalid();
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalid();
  return value;
}

function boolOrNull(value: unknown): boolean | null {
  if (value === null) return null;
  if (typeof value !== "boolean") throw invalid();
  return value;
}

function nullableNumber(value: unknown): number | null {
  if (!isNullableNumber(value)) throw invalid();
  return value;
}

function finite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid();
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw invalid();
  return value as T;
}

function oneOfOrNull<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (value === null) return null;
  return oneOf(value, allowed);
}

const ROLES = ["implementer", "reviewer", "pm"] as const;
const CATEGORIES = ["bugfix", "feature", "refactor", "tests", "docs", "investigation", "integration"] as const;
const DIFFICULTIES = ["small", "medium", "large"] as const;
const CONFIDENCE = ["observed", "launch-only", "requested-only", "unknown", "mixed"] as const;
const RANGES = ["7d", "30d", "custom", "all"] as const;
const COVERAGE_STATES = ["ok", "partial", "unsupported", "empty"] as const;
const BUCKET_KINDS = ["observed", "requested-only", "launch-only", "unknown", "mixed"] as const;
const EVIDENCE_KINDS = ["test", "diff", "behavior", "commit", "review", "provider", "other"] as const;
const FAILURES = ["model", "pm-spec", "pm-review", "provider", "infrastructure", "mixed", "none", "unknown"] as const;
const TOKEN_NAMES = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total"] as const;

function parseCoverage(value: unknown): InsightsCoverageEntry[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((entry) => {
    if (!isRecord(entry)) throw invalid();
    return {
      source: text(entry.source),
      state: oneOf(entry.state, COVERAGE_STATES),
      sampleCount: nullableNumber(entry.sampleCount),
      reason: textOrNull(entry.reason),
    };
  });
}

function parseUnsupported(value: unknown): InsightsUnsupportedEntry[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((entry) => {
    if (!isRecord(entry)) throw invalid();
    return { source: text(entry.source), reason: text(entry.reason) };
  });
}

const PROSE_KEYS = new Set([
  "scoreRationale",
  "limitations",
  "transcript",
  "prompt",
  "rationale",
  "outputText",
]);

/** Item prose is rejected. The quality route's numeric aggregate is also named summary, and only that object is kept. */
function rejectProseKeys(value: unknown, allowQualitySummary = false): void {
  if (Array.isArray(value)) {
    for (const entry of value) rejectProseKeys(entry);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "summary") {
      if (!(allowQualitySummary && isRecord(child))) throw invalid();
      rejectProseKeys(child);
      continue;
    }
    if (PROSE_KEYS.has(key)) throw invalid();
    rejectProseKeys(child);
  }
}

function parseAttribution(value: unknown): InsightsAttribution {
  if (!isRecord(value)) throw invalid();
  const buckets = (key: string): InsightsAttributionBucket[] => {
    const list = value[key];
    if (!Array.isArray(list)) throw invalid();
    return list.map((bucket) => {
      if (!isRecord(bucket)) throw invalid();
      countOk(bucket.count);
      return {
        kind: oneOf(bucket.kind, BUCKET_KINDS),
        model: textOrNull(bucket.model),
        harness: textOrNull(bucket.harness),
        count: bucket.count as number,
      };
    });
  };
  return {
    observed: buckets("observed"),
    requestedOnly: buckets("requestedOnly"),
    launchOnly: buckets("launchOnly"),
    unknown: buckets("unknown"),
    mixed: buckets("mixed"),
  };
}

function parseQuery(value: unknown): InsightsQueryEcho {
  if (!isRecord(value)) throw invalid();
  const app = value.filterApplicability;
  if (!isRecord(app)) throw invalid();
  if (app.scores !== "applied" && app.scores !== "not-this-route") throw invalid();
  if (app.facts !== "applied" && app.facts !== "joined-to-scores" && app.facts !== "not-this-route") {
    throw invalid();
  }
  countOk(value.limit);
  countOk(value.offset);
  return {
    project: text(value.project),
    scope: oneOf(value.scope, ["project", "all-registered"] as const),
    seat: textOrNull(value.seat),
    harness: textOrNull(value.harness),
    model: textOrNull(value.model),
    role: oneOfOrNull(value.role, ROLES),
    category: oneOfOrNull(value.category, CATEGORIES),
    difficulty: oneOfOrNull(value.difficulty, DIFFICULTIES),
    confidence: oneOfOrNull(value.confidence, CONFIDENCE),
    range: oneOf(value.range, RANGES),
    since: textOrNull(value.since),
    until: textOrNull(value.until),
    limit: value.limit as number,
    offset: value.offset as number,
    filterApplicability: {
      scores: app.scores,
      facts: app.facts,
    },
  };
}

function parseEvidence(value: unknown): InsightsWorkItem["evidence"] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((entry) => {
    if (!isRecord(entry)) throw invalid();
    return { kind: oneOf(entry.kind, EVIDENCE_KINDS), ref: textOrNull(entry.ref) };
  });
}

function parseReviewer(value: unknown): InsightsWorkItem["reviewer"] {
  if (!isRecord(value)) throw invalid();
  return {
    agent: textOrNull(value.agent),
    harness: textOrNull(value.harness),
    model: textOrNull(value.model),
  };
}

function parseTokens(value: unknown): InsightsTokenTotals {
  if (!isRecord(value)) throw invalid();
  return {
    input: nullableNumber(value.input),
    output: nullableNumber(value.output),
    cacheRead: nullableNumber(value.cacheRead),
    cacheWrite: nullableNumber(value.cacheWrite),
    reasoning: nullableNumber(value.reasoning),
    total: nullableNumber(value.total),
  };
}

function parseMeans(value: unknown): InsightsDimensionMeans | null {
  if (value === null) return null;
  if (!isRecord(value)) throw invalid();
  if (value.rubricVersion !== 1 || value.judgment !== "pm") throw invalid();
  return {
    correctness: finite(value.correctness),
    validation: finite(value.validation),
    maintainability: finite(value.maintainability),
    scope: finite(value.scope),
    reporting: finite(value.reporting),
    overall: finite(value.overall),
    rubricVersion: 1,
    judgment: "pm",
  };
}

function parseScores(value: unknown): InsightsQualityItem["scores"] {
  if (!isRecord(value)) throw invalid();
  return {
    correctness: nullableNumber(value.correctness),
    validation: nullableNumber(value.validation),
    maintainability: nullableNumber(value.maintainability),
    scope: nullableNumber(value.scope),
    reporting: nullableNumber(value.reporting),
  };
}

function parseWorkItem(value: unknown): InsightsWorkItem {
  if (!isRecord(value)) throw invalid();
  if (
    value.sourceCommits !== null ||
    value.changedFiles !== null ||
    value.additions !== null ||
    value.deletions !== null ||
    value.fileKinds !== null
  ) {
    throw invalid();
  }
  if (!Array.isArray(value.candidateShas)) throw invalid();
  return {
    recordId: text(value.recordId),
    projectKey: text(value.projectKey),
    seatId: textOrNull(value.seatId),
    sessionId: textOrNull(value.sessionId),
    taskId: textOrNull(value.taskId),
    sliceId: text(value.sliceId),
    attempt: count(value.attempt),
    outcome: text(value.outcome),
    accepted: boolOrNull(value.accepted),
    reviewer: parseReviewer(value.reviewer),
    baseSha: textOrNull(value.baseSha),
    candidateShas: value.candidateShas.map((sha) => text(sha)),
    mergeSha: textOrNull(value.mergeSha),
    sourceCommits: null,
    changedFiles: null,
    additions: null,
    deletions: null,
    fileKinds: null,
    category: text(value.category),
    difficulty: text(value.difficulty),
    observedModel: textOrNull(value.observedModel),
    requestedModel: textOrNull(value.requestedModel),
    launchedModel: textOrNull(value.launchedModel),
    modelConfidence: oneOf(value.modelConfidence, CONFIDENCE),
    evidence: parseEvidence(value.evidence),
    startedAt: textOrNull(value.startedAt),
    submittedAt: textOrNull(value.submittedAt),
    reviewedAt: textOrNull(value.reviewedAt),
    acceptedAt: textOrNull(value.acceptedAt),
    recordedAt: text(value.recordedAt),
  };
}

function parseContribution(value: unknown): InsightsModelContribution {
  if (!isRecord(value)) throw invalid();
  return {
    observedModel: text(value.observedModel),
    harness: text(value.harness),
    role: oneOf(value.role, ROLES),
    acceptedSlices: count(value.acceptedSlices),
    attemptedSlices: count(value.attemptedSlices),
    shareOfObservedAccepted: nullableNumber(value.shareOfObservedAccepted),
    comparableRated: count(value.comparableRated),
    smallSample: bool(value.smallSample),
  };
}

function parseModelItem(value: unknown): InsightsModelItem {
  if (!isRecord(value) || value.configuration !== null) throw invalid();
  if (!Array.isArray(value.reviewRoles)) throw invalid();
  return {
    observedModel: text(value.observedModel),
    harness: text(value.harness),
    role: oneOf(value.role, ROLES),
    configuration: null,
    acceptedSlices: count(value.acceptedSlices),
    attemptedSlices: count(value.attemptedSlices),
    reviewRoles: value.reviewRoles.map((role) => oneOf(role, ROLES)),
    firstPassRate: nullableNumber(value.firstPassRate),
    firstPassKnown: count(value.firstPassKnown),
    quality: parseMeans(value.quality),
    sendBacks: count(value.sendBacks),
    takeovers: count(value.takeovers),
    tokensPerAcceptedSlice: nullableNumber(value.tokensPerAcceptedSlice),
    elapsedMedianMs: nullableNumber(value.elapsedMedianMs),
    sampleCount: count(value.sampleCount),
    comparableRated: count(value.comparableRated),
    smallSample: bool(value.smallSample),
  };
}

function parseUsageGroup(value: unknown): InsightsUsageGroup {
  if (!isRecord(value)) throw invalid();
  countOk(value.events);
  return {
    key: text(value.key),
    label: text(value.label),
    observedModel: textOrNull(value.observedModel),
    harness: textOrNull(value.harness),
    projectKey: textOrNull(value.projectKey),
    day: textOrNull(value.day),
    tokens: parseTokens(value.tokens),
    sessions: nullableNumber(value.sessions),
    turns: nullableNumber(value.turns),
    events: value.events as number,
  };
}

function parseUsageGroups(value: unknown): InsightsUsageGroup[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((entry) => parseUsageGroup(entry));
}

function parseHarnessCoverage(value: unknown): InsightsUsageResponse["harnessCoverage"] {
  if (!Array.isArray(value)) throw invalid();
  return value.map((entry) => {
    if (!isRecord(entry) || !Array.isArray(entry.supported) || !Array.isArray(entry.unsupported)) throw invalid();
    return {
      harness: text(entry.harness),
      supported: entry.supported.map((field) => oneOf(field, TOKEN_NAMES)),
      unsupported: entry.unsupported.map((gap) => {
        if (!isRecord(gap)) throw invalid();
        return { field: text(gap.field), reason: text(gap.reason) };
      }),
    };
  });
}

function parseQualityItem(value: unknown): InsightsQualityItem {
  if (!isRecord(value) || value.judgment !== "pm" || value.rubricVersion !== 1) throw invalid();
  return {
    recordId: text(value.recordId),
    projectKey: text(value.projectKey),
    sliceId: text(value.sliceId),
    attempt: count(value.attempt),
    role: oneOf(value.role, ROLES),
    category: text(value.category),
    difficulty: text(value.difficulty),
    observedModel: textOrNull(value.observedModel),
    requestedModel: textOrNull(value.requestedModel),
    modelConfidence: oneOf(value.modelConfidence, CONFIDENCE),
    scores: parseScores(value.scores),
    rubricVersion: 1,
    judgment: "pm",
    overall: nullableNumber(value.overall),
    firstPass: boolOrNull(value.firstPass),
    sendBacks: count(value.sendBacks),
    pmTakeover: bool(value.pmTakeover),
    failureAttribution: oneOf(value.failureAttribution, FAILURES),
    countsTowardModelQuality: bool(value.countsTowardModelQuality),
    reviewer: parseReviewer(value.reviewer),
    evidence: parseEvidence(value.evidence),
    recordedAt: text(value.recordedAt),
    smallSample: bool(value.smallSample),
  };
}

function parseQualitySummary(value: unknown): InsightsQualityResponse["summary"] {
  if (!isRecord(value)) throw invalid();
  return {
    comparableRated: count(value.comparableRated),
    smallSample: bool(value.smallSample),
    dimensionMeans: parseMeans(value.dimensionMeans),
    firstPassRate: nullableNumber(value.firstPassRate),
    firstPassKnown: count(value.firstPassKnown),
    sendBacks: count(value.sendBacks),
    takeovers: count(value.takeovers),
    separatedFailureCount: count(value.separatedFailureCount),
  };
}

function countOk(value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
}

function count(value: unknown): number {
  countOk(value);
  return value as number;
}

/** Reject a payload that is not the mirrored contract, including a ranking field. */
export function parseInsightsResponse(body: unknown): InsightsResponse {
  if (!isRecord(body)) throw invalid();
  assertAllowed(body);
  if (body.schema !== "meridian-insights/v1") throw invalid();
  if (
    body.route !== "overview" &&
    body.route !== "models" &&
    body.route !== "work" &&
    body.route !== "usage" &&
    body.route !== "quality"
  ) {
    throw invalid();
  }
  if (typeof body.generatedAt !== "string" || body.generatedAt.length === 0) throw invalid();
  rejectProseKeys(body, body.route === "quality");
  const common = {
    schema: "meridian-insights/v1" as const,
    generatedAt: body.generatedAt,
    query: parseQuery(body.query),
    partial: bool(body.partial),
    stale: bool(body.stale),
    coverage: parseCoverage(body.coverage),
    unsupported: parseUnsupported(body.unsupported),
  };
  if (body.route === "overview") {
    if (body.uniqueNonMergeCommits !== null) throw invalid();
    if (!Array.isArray(body.modelContribution) || !Array.isArray(body.recentWork)) throw invalid();
    return {
      ...common,
      route: "overview",
      acceptedSlices: count(body.acceptedSlices),
      reviewedAttempts: count(body.reviewedAttempts),
      firstPassAccepted: count(body.firstPassAccepted),
      firstPassKnown: count(body.firstPassKnown),
      firstPassRate: nullableNumber(body.firstPassRate),
      observedTokens: nullableNumber(body.observedTokens),
      observedEvents: nullableNumber(body.observedEvents),
      requestedTokens: nullableNumber(body.requestedTokens),
      unknownTokens: nullableNumber(body.unknownTokens),
      elapsedWorkMs: nullableNumber(body.elapsedWorkMs),
      elapsedSampleCount: count(body.elapsedSampleCount),
      uniqueNonMergeCommits: null,
      comparableRated: count(body.comparableRated),
      smallSample: bool(body.smallSample),
      attribution: parseAttribution(body.attribution),
      modelContribution: body.modelContribution.map((item) => parseContribution(item)),
      contributionTotal: count(body.contributionTotal),
      recentWork: body.recentWork.map((item) => parseWorkItem(item)),
      total: count(body.total),
    };
  }
  if (body.route === "models") {
    if (!Array.isArray(body.items)) throw invalid();
    return {
      ...common,
      route: "models",
      items: body.items.map((item) => parseModelItem(item)),
      total: count(body.total),
      attribution: parseAttribution(body.attribution),
    };
  }
  if (body.route === "work") {
    if (!Array.isArray(body.items)) throw invalid();
    return {
      ...common,
      route: "work",
      items: body.items.map((item) => parseWorkItem(item)),
      total: count(body.total),
    };
  }
  if (body.route === "usage") {
    if (!isRecord(body.cost) || body.cost.kind !== "unavailable" || body.cost.amount !== null) throw invalid();
    if (body.cost.currency !== null || body.cost.priceSourceDate !== null) throw invalid();
    if (
      body.subscriptionNote !==
      "Subscription usage percentages are quota metrics, not slice tokens or dollars."
    ) {
      throw invalid();
    }
    if (!isRecord(body.unassigned)) throw invalid();
    return {
      ...common,
      route: "usage",
      tokens: parseTokens(body.tokens),
      observedEvents: nullableNumber(body.observedEvents),
      sessions: nullableNumber(body.sessions),
      turns: nullableNumber(body.turns),
      byDay: parseUsageGroups(body.byDay),
      dayTotal: count(body.dayTotal),
      byModel: parseUsageGroups(body.byModel),
      modelTotal: count(body.modelTotal),
      byProject: parseUsageGroups(body.byProject),
      projectTotal: count(body.projectTotal),
      unassigned: {
        events: nullableNumber(body.unassigned.events),
        tokens: parseTokens(body.unassigned.tokens),
      },
      harnessCoverage: parseHarnessCoverage(body.harnessCoverage),
      requestedSeparate: parseTokens(body.requestedSeparate),
      unknownSeparate: parseTokens(body.unknownSeparate),
      cost: {
        kind: "unavailable",
        amount: null,
        currency: null,
        priceSourceDate: null,
        reason: text(body.cost.reason),
      },
      subscriptionNote: body.subscriptionNote,
      total: count(body.total),
    };
  }
  if (!Array.isArray(body.items)) throw invalid();
  return {
    ...common,
    route: "quality",
    items: body.items.map((item) => parseQualityItem(item)),
    total: count(body.total),
    summary: parseQualitySummary(body.summary),
  };
}

const ROUTE_PATH: Record<InsightsRouteName, string> = {
  overview: "/insights/overview",
  models: "/insights/models",
  work: "/insights/work",
  usage: "/insights/usage",
  quality: "/insights/quality",
};

/**
 * Client for the five Insights GET routes. Server wiring is a later
 * integration; this only speaks the handler contract.
 */
export async function getInsights(
  route: InsightsRouteName,
  query: InsightsQueryParams,
  options: InsightsClientOptions,
): Promise<InsightsResponse> {
  const params = insightsSearchParams(query);
  const search = params.toString();
  const base = resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "");
  const url = `${base}${ROUTE_PATH[route]}${search ? `?${search}` : ""}`;
  let res: Response;
  try {
    res = await requestBridge(url, {
      method: "GET",
      signal: options.signal,
    }, options);
  } catch (error) {
    if (error instanceof HttpTransportError) {
      const message = REQUEST_FAILED_MESSAGE;
      throw new InsightsClientError(message, "request_failed", error.status);
    }
    throw new InsightsClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new InsightsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
  const parsed = parseInsightsResponse(body);
  if (parsed.route !== route) {
    throw new InsightsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
  return parsed;
}
