import type {
  InsightsModelItem,
  InsightsOverviewResponse,
  InsightsQualityItem,
  InsightsResponse,
  InsightsUsageGroup,
  InsightsWorkItem,
} from "../transport/insights";

const FORMULA = /^[\u0000-\u0020]*[=+\-@]/;
const CONTROL = /[\u0000-\u001F]/;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** Prefix a spreadsheet formula so a model name or count cannot become a live formula. */
export function neutralizeSpreadsheetCell(value: string): string {
  return FORMULA.test(value) || CONTROL.test(value) ? `'${value}` : value;
}

function basenameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function redactString(value: string): string {
  let text = value.replace(EMAIL, "[redacted-email]");
  text = text.replace(/[A-Za-z]:\\[^\s"]+/g, (match) => basenameOf(match));
  text = text.replace(/\\\\[^\s"]+/g, (match) => basenameOf(match));
  text = text.replace(/\/(?:Users|home|tmp|var|private)\/[^\s"]+/g, (match) => basenameOf(match));
  return text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Sanitize one string. JSON export does not walk objects; it copies a named allowlist. */
export function redactExportValue(value: unknown): unknown {
  if (typeof value !== "string") {
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    return null;
  }
  if (value.includes("PROMPT-LEAK-MARKER") || value.includes("private.env") || /[\\/]/.test(value)) return null;
  return redactString(value);
}

function scalar(value: unknown): unknown {
  return redactExportValue(value);
}

function present(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function take(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!present(record, key)) continue;
    out[key] = scalar(record[key]);
  }
  return out;
}

const QUERY_FIELDS = [
  "project", "scope", "seat", "harness", "model", "role", "category", "difficulty", "confidence",
  "range", "since", "until", "limit", "offset",
] as const;
const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total"] as const;
const MEAN_FIELDS = [
  "correctness", "validation", "maintainability", "scope", "reporting", "overall", "rubricVersion", "judgment",
] as const;
const CONTRIBUTION_FIELDS = [
  "observedModel", "harness", "role", "acceptedSlices", "attemptedSlices", "shareOfObservedAccepted",
  "comparableRated", "smallSample",
] as const;
const WORK_FIELDS = [
  "recordId", "projectKey", "seatId", "sessionId", "taskId", "sliceId", "attempt", "outcome", "accepted",
  "baseSha", "mergeSha", "sourceCommits", "changedFiles", "additions", "deletions", "fileKinds",
  "category", "difficulty", "observedModel", "requestedModel", "launchedModel", "modelConfidence",
  "startedAt", "submittedAt", "reviewedAt", "acceptedAt", "recordedAt",
] as const;
const MODEL_FIELDS = [
  "observedModel", "harness", "role", "configuration", "acceptedSlices", "attemptedSlices",
  "firstPassRate", "firstPassKnown", "sendBacks", "takeovers", "tokensPerAcceptedSlice",
  "elapsedMedianMs", "sampleCount", "comparableRated", "smallSample",
] as const;
const GROUP_FIELDS = [
  "key", "label", "observedModel", "harness", "projectKey", "day", "sessions", "turns", "events",
] as const;
const QUALITY_FIELDS = [
  "recordId", "projectKey", "sliceId", "attempt", "role", "category", "difficulty", "observedModel",
  "requestedModel", "modelConfidence", "rubricVersion", "judgment", "overall", "firstPass", "sendBacks",
  "pmTakeover", "failureAttribution", "countsTowardModelQuality", "recordedAt", "smallSample",
] as const;
const SUMMARY_FIELDS = [
  "comparableRated", "smallSample", "firstPassRate", "firstPassKnown", "sendBacks", "takeovers",
  "separatedFailureCount",
] as const;
const ENVELOPE_FIELDS = ["schema", "route", "generatedAt", "total", "partial", "stale"] as const;

function projectQuery(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out = take(value, QUERY_FIELDS);
  if (isPlainObject(value.filterApplicability)) {
    out.filterApplicability = take(value.filterApplicability, ["scores", "facts"]);
  }
  return out;
}

function projectRows(
  value: unknown,
  projectItem: (item: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => (isPlainObject(item) ? projectItem(item) : {}));
}

function projectTokens(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  return take(value, TOKEN_FIELDS);
}

function projectMeans(value: unknown): unknown {
  if (value === null) return null;
  if (!isPlainObject(value)) return undefined;
  return take(value, MEAN_FIELDS);
}

function projectWorkItem(item: Record<string, unknown>): Record<string, unknown> {
  const out = take(item, WORK_FIELDS);
  if (isPlainObject(item.reviewer)) out.reviewer = take(item.reviewer, ["agent", "harness", "model"]);
  if (Array.isArray(item.candidateShas)) out.candidateShas = item.candidateShas.map((sha) => scalar(sha));
  if (Array.isArray(item.evidence)) {
    out.evidence = item.evidence.map((entry) => (isPlainObject(entry) ? take(entry, ["kind", "ref"]) : {}));
  }
  return out;
}

function projectModelItem(item: Record<string, unknown>): Record<string, unknown> {
  const out = take(item, MODEL_FIELDS);
  if (Array.isArray(item.reviewRoles)) out.reviewRoles = item.reviewRoles.map((role) => scalar(role));
  if (present(item, "quality")) {
    const quality = projectMeans(item.quality);
    if (quality !== undefined) out.quality = quality;
  }
  return out;
}

function projectGroup(item: Record<string, unknown>): Record<string, unknown> {
  const out = take(item, GROUP_FIELDS);
  const tokens = projectTokens(item.tokens);
  if (tokens) out.tokens = tokens;
  return out;
}

function projectCoverage(value: unknown): Record<string, unknown>[] | undefined {
  return projectRows(value, (entry) => take(entry, ["source", "state", "sampleCount", "reason"]));
}

function projectUnsupported(value: unknown): Record<string, unknown>[] | undefined {
  return projectRows(value, (entry) => take(entry, ["source", "reason"]));
}

function projectAttribution(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ["observed", "requestedOnly", "launchOnly", "unknown", "mixed"]) {
    const buckets = projectRows(value[key], (bucket) => take(bucket, ["kind", "model", "harness", "count"]));
    if (buckets) out[key] = buckets;
  }
  return out;
}

function projectQualityItem(item: Record<string, unknown>): Record<string, unknown> {
  const out = take(item, QUALITY_FIELDS);
  if (isPlainObject(item.scores)) {
    out.scores = take(item.scores, ["correctness", "validation", "maintainability", "scope", "reporting"]);
  }
  if (isPlainObject(item.reviewer)) out.reviewer = take(item.reviewer, ["agent", "harness", "model"]);
  if (Array.isArray(item.evidence)) {
    out.evidence = item.evidence.map((entry) => (isPlainObject(entry) ? take(entry, ["kind", "ref"]) : {}));
  }
  return out;
}

function projectQualitySummary(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out = take(value, SUMMARY_FIELDS);
  if (present(value, "dimensionMeans")) {
    const means = projectMeans(value.dimensionMeans);
    if (means !== undefined) out.dimensionMeans = means;
  }
  return out;
}

function projectEnvelope(source: Record<string, unknown>): Record<string, unknown> {
  const out = take(source, ENVELOPE_FIELDS);
  const query = projectQuery(source.query);
  if (query) out.query = query;
  const coverage = projectCoverage(source.coverage);
  if (coverage) out.coverage = coverage;
  const unsupported = projectUnsupported(source.unsupported);
  if (unsupported) out.unsupported = unsupported;
  return out;
}

function assignList(
  out: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
  projectItem: (item: Record<string, unknown>) => Record<string, unknown>,
): void {
  const rows = projectRows(source[key], projectItem);
  if (rows) out[key] = rows;
}

function projectOverview(source: Record<string, unknown>): Record<string, unknown> {
  const out = projectEnvelope(source);
  Object.assign(out, take(source, [
    "acceptedSlices", "reviewedAttempts", "firstPassAccepted", "firstPassKnown", "firstPassRate",
    "observedTokens", "observedEvents", "requestedTokens", "unknownTokens", "elapsedWorkMs",
    "elapsedSampleCount", "uniqueNonMergeCommits", "comparableRated", "smallSample", "contributionTotal",
  ]));
  assignList(out, source, "modelContribution", (item) => take(item, CONTRIBUTION_FIELDS));
  assignList(out, source, "recentWork", projectWorkItem);
  const attribution = projectAttribution(source.attribution);
  if (attribution) out.attribution = attribution;
  return out;
}

function projectModels(source: Record<string, unknown>): Record<string, unknown> {
  const out = projectEnvelope(source);
  assignList(out, source, "items", projectModelItem);
  const attribution = projectAttribution(source.attribution);
  if (attribution) out.attribution = attribution;
  return out;
}

function projectWork(source: Record<string, unknown>): Record<string, unknown> {
  const out = projectEnvelope(source);
  assignList(out, source, "items", projectWorkItem);
  return out;
}

function projectUsage(source: Record<string, unknown>): Record<string, unknown> {
  const out = projectEnvelope(source);
  Object.assign(out, take(source, [
    "observedEvents", "sessions", "turns", "dayTotal", "modelTotal", "projectTotal", "subscriptionNote",
  ]));
  const tokens = projectTokens(source.tokens);
  if (tokens) out.tokens = tokens;
  const requested = projectTokens(source.requestedSeparate);
  if (requested) out.requestedSeparate = requested;
  const unknown = projectTokens(source.unknownSeparate);
  if (unknown) out.unknownSeparate = unknown;
  assignList(out, source, "byDay", projectGroup);
  assignList(out, source, "byModel", projectGroup);
  assignList(out, source, "byProject", projectGroup);
  if (isPlainObject(source.unassigned)) {
    const unassigned = take(source.unassigned, ["events"]);
    const unassignedTokens = projectTokens(source.unassigned.tokens);
    if (unassignedTokens) unassigned.tokens = unassignedTokens;
    out.unassigned = unassigned;
  }
  if (Array.isArray(source.harnessCoverage)) {
    out.harnessCoverage = source.harnessCoverage.map((entry) => {
      if (!isPlainObject(entry)) return {};
      const row = take(entry, ["harness"]);
      if (Array.isArray(entry.supported)) row.supported = entry.supported.map((field) => scalar(field));
      if (Array.isArray(entry.unsupported)) {
        row.unsupported = entry.unsupported.map((gap) => (isPlainObject(gap) ? take(gap, ["field", "reason"]) : {}));
      }
      return row;
    });
  }
  if (isPlainObject(source.cost)) {
    out.cost = take(source.cost, ["kind", "amount", "currency", "priceSourceDate", "reason"]);
  }
  return out;
}

function projectQuality(source: Record<string, unknown>): Record<string, unknown> {
  const out = projectEnvelope(source);
  assignList(out, source, "items", projectQualityItem);
  const summary = projectQualitySummary(source.summary);
  if (summary) out.summary = summary;
  return out;
}

function projectResponse(body: InsightsResponse): Record<string, unknown> {
  const source = body as unknown as Record<string, unknown>;
  if (body.route === "overview") return projectOverview(source);
  if (body.route === "models") return projectModels(source);
  if (body.route === "work") return projectWork(source);
  if (body.route === "usage") return projectUsage(source);
  return projectQuality(source);
}

function pageCapped(body: InsightsResponse): boolean {
  if (body.route === "overview") {
    return body.recentWork.length < body.total || body.modelContribution.length < body.contributionTotal;
  }
  if (body.route === "usage") return body.byDay.length < body.total;
  return body.items.length < body.total;
}

function scopeCells(body: InsightsResponse): unknown[] {
  return [
    "exportScope",
    "current-page",
    "limit",
    body.query.limit,
    "offset",
    body.query.offset,
    "total",
    body.total,
    "capped",
    pageCapped(body) ? "yes" : "no",
  ];
}

function csvField(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const neutralized = neutralizeSpreadsheetCell(raw);
  if (/[",\n\r]/.test(neutralized)) return `"${neutralized.replace(/"/g, '""')}"`;
  return neutralized;
}

function line(cells: readonly unknown[]): string {
  return cells.map((cell) => csvField(cell)).join(",");
}

function tokenCell(value: number | null): string {
  return value === null ? "unknown" : String(value);
}

function shareCell(value: number | null): string | number {
  return value === null ? "unknown" : value;
}

function overviewRows(body: InsightsOverviewResponse): unknown[][] {
  return [
    [
      "observedModel",
      "harness",
      "role",
      "acceptedSlices",
      "attemptedSlices",
      "shareOfObservedAccepted",
      "comparableRated",
      "smallSample",
    ],
    ...body.modelContribution.map((item) => [
      item.observedModel,
      item.harness,
      item.role,
      item.acceptedSlices,
      item.attemptedSlices,
      shareCell(item.shareOfObservedAccepted),
      item.comparableRated,
      item.smallSample,
    ]),
  ];
}

function modelRows(items: readonly InsightsModelItem[]): unknown[][] {
  return [
    [
      "observedModel",
      "harness",
      "role",
      "acceptedSlices",
      "attemptedSlices",
      "firstPassRate",
      "overall",
      "sendBacks",
      "takeovers",
      "tokensPerAcceptedSlice",
      "elapsedMedianMs",
      "comparableRated",
      "smallSample",
    ],
    ...items.map((item) => [
      item.observedModel,
      item.harness,
      item.role,
      item.acceptedSlices,
      item.attemptedSlices,
      shareCell(item.firstPassRate),
      item.quality === null ? "unknown" : item.quality.overall,
      item.sendBacks,
      item.takeovers,
      tokenCell(item.tokensPerAcceptedSlice),
      item.elapsedMedianMs === null ? "unknown" : item.elapsedMedianMs,
      item.comparableRated,
      item.smallSample,
    ]),
  ];
}

function workRows(items: readonly InsightsWorkItem[]): unknown[][] {
  return [
    [
      "projectKey",
      "seatId",
      "sliceId",
      "attempt",
      "outcome",
      "observedModel",
      "requestedModel",
      "launchedModel",
      "baseSha",
      "mergeSha",
      "category",
      "difficulty",
      "recordedAt",
    ],
    ...items.map((item) => [
      item.projectKey,
      item.seatId ?? "unknown",
      item.sliceId,
      item.attempt,
      item.outcome,
      item.observedModel ?? "unknown",
      item.requestedModel ?? "unknown",
      item.launchedModel ?? "unknown",
      item.baseSha ?? "unknown",
      item.mergeSha ?? "unknown",
      item.category,
      item.difficulty,
      item.recordedAt,
    ]),
  ];
}

function usageRows(groups: readonly InsightsUsageGroup[]): unknown[][] {
  return [
    ["day", "input", "output", "cacheRead", "cacheWrite", "reasoning", "total", "events"],
    ...groups.map((group) => [
      group.day ?? group.label,
      tokenCell(group.tokens.input),
      tokenCell(group.tokens.output),
      tokenCell(group.tokens.cacheRead),
      tokenCell(group.tokens.cacheWrite),
      tokenCell(group.tokens.reasoning),
      tokenCell(group.tokens.total),
      group.events,
    ]),
  ];
}

function qualityRows(items: readonly InsightsQualityItem[]): unknown[][] {
  return [
    [
      "recordId",
      "sliceId",
      "observedModel",
      "failureAttribution",
      "countsTowardModelQuality",
      "correctness",
      "validation",
      "maintainability",
      "scope",
      "reporting",
      "overall",
      "firstPass",
      "sendBacks",
      "pmTakeover",
      "rubricVersion",
      "judgment",
    ],
    ...items.map((item) => [
      item.recordId,
      item.sliceId,
      item.observedModel ?? "unknown",
      item.failureAttribution,
      item.countsTowardModelQuality,
      tokenCell(item.scores.correctness),
      tokenCell(item.scores.validation),
      tokenCell(item.scores.maintainability),
      tokenCell(item.scores.scope),
      tokenCell(item.scores.reporting),
      tokenCell(item.overall),
      item.firstPass === null ? "unknown" : item.firstPass,
      item.sendBacks,
      item.pmTakeover,
      item.rubricVersion,
      item.judgment,
    ]),
  ];
}

/** CSV of the current page. The first row says the page is capped. */
export function toInsightsCsv(body: InsightsResponse): string {
  const rows =
    body.route === "overview"
      ? overviewRows(body)
      : body.route === "models"
        ? modelRows(body.items)
        : body.route === "work"
          ? workRows(body.items)
          : body.route === "usage"
            ? usageRows(body.byDay)
            : qualityRows(body.items);
  return [scopeCells(body), ...rows].map((cells) => line(cells)).join("\r\n");
}

export function toInsightsJson(body: InsightsResponse): string {
  return JSON.stringify(
    {
      exportScope: "current-page",
      capped: pageCapped(body),
      limit: body.query.limit,
      offset: body.query.offset,
      total: body.total,
      body: projectResponse(body),
    },
    null,
    2,
  );
}

export function insightsExportFilename(route: InsightsResponse["route"], kind: "csv" | "json"): string {
  return `insights-${route}.${kind}`;
}
