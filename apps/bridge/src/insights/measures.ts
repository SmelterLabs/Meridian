/** Insights measures shared by the views: quality stats, public identifiers and evidence, slice counts, identity coverage, work items, attribution, token sums, partial and stale flags, the coverage strip, sorting and paging, usage grouping and the facts description. */
import {
  DIMENSION_WEIGHTS,
  type DimensionName,
  DIMENSIONS,
  isIsoTimestamp,
  type ModelPerformanceRecord,
  type Role,
} from './records.js';
import { roundHalfEven } from './aggregate.js';
import type {
  InsightsAttribution,
  InsightsAttributionBucket,
  InsightsCoverageEntry,
  InsightsDimensionMeans,
  InsightsTokenTotals,
  InsightsUnsupportedEntry,
  InsightsUsageGroup,
  InsightsUsageResponse,
  InsightsWorkItem,
} from "../../../../shared/contracts/insights.js";
import {
  type CleanEvent,
  type FactsRead,
  GIT_REASON,
  INSIGHTS_STALE_AFTER_MS,
  type InsightsIdentity,
  MODEL_QUALITY,
  type NormalizedQuery,
  type ScoreRead,
  TOKEN_FIELDS,
  type TokenField,
} from './contract.js';
import { scoreFiltersActive } from './filters.js';
import {
  assessmentTrusted,
  HARNESS_CANONICAL,
  identityMatches,
  joinFactsToScores,
  tokensAllNull,
  USAGE_IDENTITY_PARTIAL,
  USAGE_IDENTITY_UNSUPPORTED,
  verifiedNativeSession,
} from './facts-read.js';

export function countsTowardModelQuality(record: ModelPerformanceRecord): boolean {
  if (record.modelConfidence !== 'observed') return false;
  if (!record.observedModel?.trim() || !record.harness?.trim()) return false;
  if (!MODEL_QUALITY.has(record.failureAttribution)) return false;
  return DIMENSIONS.every((dim) => typeof record.scores[dim] === 'number');
}

export function durationMs(record: ModelPerformanceRecord): number | null {
  if (!record.startedAt) return null;
  const end = record.acceptedAt ?? record.reviewedAt ?? record.submittedAt;
  if (!end) return null;
  const startMs = Date.parse(record.startedAt);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return endMs - startMs;
}

export function firstPassStats(records: readonly ModelPerformanceRecord[]): {
  accepted: number;
  known: number;
  rate: number | null;
} {
  const knownRows = records.filter((record) => record.firstPass !== null && record.firstPass !== undefined);
  const accepted = knownRows.filter((record) => record.firstPass === true).length;
  return {
    accepted,
    known: knownRows.length,
    rate: knownRows.length > 0 ? roundHalfEven(accepted / knownRows.length, 4) : null,
  };
}

export function meansOf(records: readonly ModelPerformanceRecord[]): InsightsDimensionMeans | null {
  if (records.length === 0) return null;
  const sums: Record<DimensionName, number> = {
    correctness: 0,
    validation: 0,
    maintainability: 0,
    scope: 0,
    reporting: 0,
  };
  let weighted = 0;
  for (const record of records) {
    let row = 0;
    for (const dim of DIMENSIONS) {
      const score = record.scores[dim];
      if (typeof score !== 'number') return null;
      sums[dim] += score;
      row += score * DIMENSION_WEIGHTS[dim];
    }
    weighted += row;
  }
  const n = records.length;
  return {
    correctness: roundHalfEven(sums.correctness / n, 2),
    validation: roundHalfEven(sums.validation / n, 2),
    maintainability: roundHalfEven(sums.maintainability / n, 2),
    scope: roundHalfEven(sums.scope / n, 2),
    reporting: roundHalfEven(sums.reporting / n, 2),
    overall: roundHalfEven(weighted / n, 2),
    rubricVersion: 1,
    judgment: 'pm',
  };
}

export function overallOf(record: ModelPerformanceRecord): number | null {
  for (const dim of DIMENSIONS) {
    if (typeof record.scores[dim] !== 'number') return null;
  }
  let row = 0;
  for (const dim of DIMENSIONS) row += (record.scores[dim] as number) * DIMENSION_WEIGHTS[dim];
  return roundHalfEven(row, 2);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (sorted.length % 2 === 1) return right ?? null;
  if (left === undefined || right === undefined) return null;
  return roundHalfEven((left + right) / 2, 0);
}

const EVIDENCE_KINDS = new Set(['test', 'diff', 'behavior', 'commit', 'review', 'provider', 'other']);

const SAFE_SHA = /^[0-9a-f]{7,64}$/i;

/** Bounded identifier. The leak markers match this charset, so they are rejected by name too. */
const PUBLIC_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function identifierLeak(value: string): boolean {
  return value.includes('..') || value.includes('PROMPT-LEAK-MARKER') || value.includes('private.env');
}

/** Allowlisted record string. A failure is null, never the original text. */
export function publicId(value: string | null): string | null {
  if (value === null) return null;
  if (identifierLeak(value) || !PUBLIC_ID.test(value)) return null;
  return value;
}

export function requiredId(value: string | null): string {
  return publicId(value) ?? 'unknown';
}

function publicSha(value: string | null): string | null {
  if (value === null) return null;
  if (identifierLeak(value) || !SAFE_SHA.test(value)) return null;
  return value;
}

function publicTime(value: string | null): string | null {
  if (value === null) return null;
  return isIsoTimestamp(value) ? value : null;
}

export function requiredTime(value: string): string {
  return publicTime(value) ?? 'unknown';
}

export function safeEvidence(
  items: readonly { readonly kind: string; readonly ref: string }[],
): InsightsWorkItem['evidence'] {
  const safe: { kind: 'test' | 'diff' | 'behavior' | 'commit' | 'review' | 'provider' | 'other'; ref: string | null }[] = [];
  for (const item of items) {
    if (!EVIDENCE_KINDS.has(item.kind)) continue;
    const kind = item.kind as 'test' | 'diff' | 'behavior' | 'commit' | 'review' | 'provider' | 'other';
    const ref = publicSha(item.ref);
    safe.push({ kind, ref });
  }
  return safe;
}

function sliceIdentity(record: ModelPerformanceRecord): string {
  return `${record.projectKey}\u0000${record.sliceId}`;
}

function distinctBySlice(records: readonly ModelPerformanceRecord[]): ModelPerformanceRecord[] {
  const chosen = new Map<string, ModelPerformanceRecord>();
  for (const record of records) {
    const key = sliceIdentity(record);
    const existing = chosen.get(key);
    if (!existing || record.attempt > existing.attempt || (record.attempt === existing.attempt && record.recordedAt > existing.recordedAt)) {
      chosen.set(key, record);
    }
  }
  return [...chosen.values()];
}

export function comparableSlices(records: readonly ModelPerformanceRecord[]): ModelPerformanceRecord[] {
  return distinctBySlice(records.filter(countsTowardModelQuality));
}

export function acceptedSliceCount(records: readonly ModelPerformanceRecord[]): number {
  return new Set(records.filter((record) => record.accepted === true).map(sliceIdentity)).size;
}

export function attemptedSliceCount(records: readonly ModelPerformanceRecord[]): number {
  return new Set(records.map(sliceIdentity)).size;
}

function identityCoverage(records: readonly ModelPerformanceRecord[], identity: InsightsIdentity): "ok" | "partial" | "unsupported" | "none" {
  const accepted = distinctBySlice(records.filter((record) => record.accepted === true));
  if (accepted.length === 0) return "none";
  const trusted = accepted.filter((record) => assessmentTrusted(record, identity)).length;
  if (trusted === 0) return "unsupported";
  if (trusted < accepted.length) return "partial";
  return "ok";
}

export function noteIdentity(strip: Strip, records: readonly ModelPerformanceRecord[], identity: InsightsIdentity | undefined): boolean {
  if (!identity) return false;
  const state = identityCoverage(records, identity);
  if (state === "unsupported") {
    addGap(strip, "usage-identity", "unsupported", null, USAGE_IDENTITY_UNSUPPORTED);
    return false;
  }
  if (state === "partial") {
    const known = distinctBySlice(records.filter((record) => record.accepted === true && assessmentTrusted(record, identity))).length;
    addGap(strip, "usage-identity", "partial", known, USAGE_IDENTITY_PARTIAL);
    return true;
  }
  return false;
}

export function toWorkItem(record: ModelPerformanceRecord): InsightsWorkItem {
  return {
    recordId: requiredId(record.recordId),
    projectKey: requiredId(record.projectKey),
    seatId: publicId(record.seatId),
    sessionId: publicId(record.sessionId),
    taskId: publicId(record.taskId),
    sliceId: requiredId(record.sliceId),
    attempt: record.attempt,
    outcome: requiredId(record.outcome),
    accepted: record.accepted,
    reviewer: {
      agent: publicId(record.reviewer.agent),
      harness: publicId(record.reviewer.harness),
      model: publicId(record.reviewer.model),
    },
    baseSha: publicSha(record.baseSha),
    candidateShas: record.candidateShas.flatMap((sha) => {
      const safe = publicSha(sha);
      return safe === null ? [] : [safe];
    }),
    mergeSha: publicSha(record.mergeSha),
    sourceCommits: null,
    changedFiles: null,
    additions: null,
    deletions: null,
    fileKinds: null,
    category: requiredId(record.category),
    difficulty: requiredId(record.difficulty),
    observedModel: publicId(record.observedModel),
    requestedModel: publicId(record.requestedModel),
    launchedModel: publicId(record.launchedModel),
    modelConfidence: record.modelConfidence,
    evidence: safeEvidence(record.evidence),
    startedAt: publicTime(record.startedAt),
    submittedAt: publicTime(record.submittedAt),
    reviewedAt: publicTime(record.reviewedAt),
    acceptedAt: publicTime(record.acceptedAt),
    recordedAt: requiredTime(record.recordedAt),
  };
}

export function attributionOf(records: readonly ModelPerformanceRecord[]): InsightsAttribution {
  const buckets = new Map<string, InsightsAttributionBucket>();
  for (const record of records) {
    let kind = attributionKind(record);
    let model = publicId(attributionModel(record, kind));
    let harness = publicId(record.harness);
    if (kind === 'observed' && (model === null || harness === null)) {
      kind = 'unknown';
      model = null;
      harness = null;
    }
    const key = JSON.stringify([kind, model, harness]);
    const existing = buckets.get(key);
    if (existing) {
      buckets.set(key, { ...existing, count: existing.count + 1 });
    } else {
      buckets.set(key, { kind, model, harness, count: 1 });
    }
  }
  const sorted = [...buckets.values()].sort((a, b) => {
    const model = (a.model ?? '\uffff').localeCompare(b.model ?? '\uffff');
    if (model !== 0) return model;
    return (a.harness ?? '').localeCompare(b.harness ?? '');
  });
  return {
    observed: sorted.filter((bucket) => bucket.kind === 'observed'),
    requestedOnly: sorted.filter((bucket) => bucket.kind === 'requested-only'),
    launchOnly: sorted.filter((bucket) => bucket.kind === 'launch-only'),
    unknown: sorted.filter((bucket) => bucket.kind === 'unknown'),
    mixed: sorted.filter((bucket) => bucket.kind === 'mixed'),
  };
}

function attributionKind(record: ModelPerformanceRecord): InsightsAttributionBucket['kind'] {
  if (
    record.modelConfidence === 'observed' &&
    record.observedModel?.trim() &&
    record.harness?.trim()
  ) {
    return 'observed';
  }
  if (record.modelConfidence === 'requested-only') return 'requested-only';
  if (record.modelConfidence === 'launch-only') return 'launch-only';
  if (record.modelConfidence === 'mixed') return 'mixed';
  return 'unknown';
}

function attributionModel(
  record: ModelPerformanceRecord,
  kind: InsightsAttributionBucket['kind'],
): string | null {
  if (kind === 'observed') return record.observedModel;
  if (kind === 'requested-only') return record.requestedModel;
  if (kind === 'launch-only') return record.launchedModel;
  if (kind === 'mixed') return record.observedModel ?? record.requestedModel;
  return null;
}

interface ObservedGroup {
  readonly observedModel: string;
  readonly harness: string;
  readonly role: Role;
  readonly records: ModelPerformanceRecord[];
}

export function observedGroups(records: readonly ModelPerformanceRecord[]): ObservedGroup[] {
  const groups = new Map<string, ObservedGroup>();
  for (const record of records) {
    if (attributionKind(record) !== 'observed' || !record.observedModel || !record.harness) continue;
    const key = JSON.stringify([record.observedModel, record.harness, record.role]);
    const existing = groups.get(key);
    if (existing) existing.records.push(record);
    else {
      groups.set(key, {
        observedModel: record.observedModel,
        harness: record.harness,
        role: record.role,
        records: [record],
      });
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.observedModel.localeCompare(b.observedModel) ||
    a.harness.localeCompare(b.harness) ||
    a.role.localeCompare(b.role),
  );
}

export function emptyTokens(): InsightsTokenTotals {
  return {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    reasoning: null,
    total: null,
  };
}

export function sumTokens(events: readonly CleanEvent[]): { totals: InsightsTokenTotals; gap: boolean } {
  const totals: Record<TokenField, number | null> = {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    reasoning: null,
    total: null,
  };
  let gap = false;
  for (const field of TOKEN_FIELDS) {
    let sum = 0;
    let reported = 0;
    let missing = 0;
    for (const event of events) {
      if (event.blocked.has(field)) {
        missing += 1;
        continue;
      }
      const value = event.tokens[field];
      if (typeof value !== 'number') missing += 1;
      else {
        sum += value;
        reported += 1;
      }
    }
    totals[field] = reported === 0 ? null : sum;
    if (reported > 0 && missing > 0) gap = true;
  }
  return { totals, gap };
}

export function sessionCount(events: readonly CleanEvent[]): number | null {
  if (events.length === 0) return null;
  return new Set(events.map((event) => event.sessionId)).size;
}

export function turnCount(events: readonly CleanEvent[]): { turns: number | null; gap: boolean } {
  if (events.length === 0) return { turns: null, gap: false };
  const withTurn = events.filter((event) => event.turnId !== null);
  if (withTurn.length === 0) return { turns: null, gap: false };
  return {
    turns: new Set(withTurn.map((event) => event.turnId)).size,
    gap: withTurn.length !== events.length,
  };
}

export function usable(events: readonly CleanEvent[]): CleanEvent[] {
  return events.filter((event) => TOKEN_FIELDS.some((field) => !event.blocked.has(field)));
}

export function storeFactsPartial(facts: FactsRead): boolean {
  return facts.unregistered > 0 || facts.duplicateIds > 0 || facts.skipped > 0 || facts.torn > 0;
}

function sessionJoinKey(record: ModelPerformanceRecord, identity: InsightsIdentity | undefined): string | null {
  if (!identity) return record.sessionId;
  const harness = record.harness ? (HARNESS_CANONICAL.get(record.harness) ?? null) : null;
  if (harness === "claude" || harness === "grok") {
    return record.sessionId !== null && record.sessionId.trim().length > 0 ? record.sessionId : null;
  }
  return verifiedNativeSession(record);
}

export function tokensPerAccepted(
  records: readonly ModelPerformanceRecord[],
  facts: FactsRead,
  identity?: InsightsIdentity,
): number | null {
  if (!facts.available || storeFactsPartial(facts)) return null;
  const accepted = distinctBySlice(records.filter((record) => record.accepted === true));
  if (accepted.length === 0) return null;
  const considered = identity ? accepted.filter((record) => assessmentTrusted(record, identity)) : accepted;
  if (considered.length === 0) return null;
  const sessions = considered.map((record) => sessionJoinKey(record, identity));
  if (sessions.some((session) => !session)) return null;
  if (new Set(sessions).size !== sessions.length) return null;
  let sum = 0;
  for (const record of considered) {
    const matching = facts.events.filter((event) =>
      identityMatches(event, record, true, identity) &&
      !event.blocked.has('total'),
    );
    if (matching.length === 0 || matching.some((event) => typeof event.tokens.total !== 'number')) return null;
    for (const event of matching) sum += event.tokens.total ?? 0;
  }
  return roundHalfEven(sum / considered.length, 2);
}

export function scorePartial(scores: ScoreRead): boolean {
  return scores.malformed + scores.conflicts + scores.errorCount + scores.mismatched + scores.duplicateIds > 0;
}

export function isStale(query: NormalizedQuery, stamps: readonly string[]): boolean {
  if (query.untilMs !== null && query.untilMs < query.now.getTime() - INSIGHTS_STALE_AFTER_MS) return false;
  let newest = Number.NEGATIVE_INFINITY;
  for (const stamp of stamps) {
    const ms = Date.parse(stamp);
    if (Number.isFinite(ms) && ms > newest) newest = ms;
  }
  if (!Number.isFinite(newest)) return false;
  return query.now.getTime() - newest > INSIGHTS_STALE_AFTER_MS;
}

interface Strip {
  readonly coverage: InsightsCoverageEntry[];
  readonly unsupported: InsightsUnsupportedEntry[];
}

export function openStrip(): Strip {
  return { coverage: [], unsupported: [] };
}

export function addGap(
  strip: Strip,
  source: string,
  state: InsightsCoverageEntry['state'],
  sampleCount: number | null,
  reason: string | null,
): void {
  strip.coverage.push({ source, state, sampleCount, reason });
  if ((state === 'unsupported' || state === 'partial' || state === 'empty') && reason) {
    strip.unsupported.push({ source, reason });
  }
}

export function scoreGaps(strip: Strip, scores: ScoreRead): void {
  const problems = scores.malformed + scores.conflicts + scores.errorCount + scores.mismatched + scores.duplicateIds;
  if (problems === 0) {
    addGap(strip, 'scores', scores.records.length === 0 ? 'empty' : 'ok', scores.records.length,
      scores.records.length === 0 ? 'No PM assessments in this scope.' : null);
    return;
  }
  addGap(
    strip,
    'scores',
    'partial',
    scores.records.length,
    'Some PM rows were malformed, conflicting, duplicated, or belonged to another project. Their text is omitted.',
  );
}

export function gitGap(strip: Strip): void {
  addGap(strip, 'git', 'unsupported', null, GIT_REASON);
}

export function compareNullable(a: string | number | null, b: string | number | null, dir: 'asc' | 'desc'): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const factor = dir === 'asc' ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return (a - b) * factor;
  return String(a).localeCompare(String(b)) * factor;
}

export function page<T>(items: readonly T[], query: NormalizedQuery): T[] {
  return items.slice(query.offset, query.offset + query.limit);
}

export function sortRecords(records: readonly ModelPerformanceRecord[], query: NormalizedQuery): ModelPerformanceRecord[] {
  const value = (record: ModelPerformanceRecord): string | number | null => {
    switch (query.sort) {
      case 'sliceId': return record.sliceId;
      case 'attempt': return record.attempt;
      case 'outcome': return record.outcome;
      case 'projectKey': return record.projectKey;
      case 'seatId': return record.seatId;
      case 'category': return record.category;
      case 'difficulty': return record.difficulty;
      case 'overall': return overallOf(record);
      case 'sendBacks': return record.sendBacks;
      case 'recordedAt':
      default: {
        const ms = Date.parse(record.recordedAt);
        return Number.isFinite(ms) ? ms : null;
      }
    }
  };
  return records.slice().sort((a, b) => {
    const primary = compareNullable(value(a), value(b), query.dir);
    if (primary !== 0) return primary;
    return a.recordId.localeCompare(b.recordId);
  });
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function usageGroup(
  key: string,
  label: string,
  events: readonly CleanEvent[],
  extra: Pick<InsightsUsageGroup, 'observedModel' | 'harness' | 'projectKey' | 'day'>,
): InsightsUsageGroup {
  const turns = turnCount(events);
  return {
    key,
    label,
    observedModel: extra.observedModel,
    harness: extra.harness,
    projectKey: extra.projectKey,
    day: extra.day,
    tokens: sumTokens(events).totals,
    sessions: sessionCount(events),
    turns: turns.turns,
    events: events.length,
  };
}

export function groupBy(events: readonly CleanEvent[], keyOf: (event: CleanEvent) => string | null): Map<string, CleanEvent[]> {
  const groups = new Map<string, CleanEvent[]>();
  for (const event of events) {
    const key = keyOf(event);
    if (key === null) continue;
    const list = groups.get(key);
    if (list) list.push(event);
    else groups.set(key, [event]);
  }
  return groups;
}

export function harnessCoverage(events: readonly CleanEvent[]): InsightsUsageResponse['harnessCoverage'] {
  const byHarness = groupBy(events, (event) => publicId(event.harness));
  return [...byHarness.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([harness, rows]) => {
    const supported: TokenField[] = [];
    const unsupported: { field: string; reason: string }[] = [];
    for (const field of TOKEN_FIELDS) {
      const blocked = rows.filter((event) => event.blocked.has(field));
      const reported = rows.some((event) => !event.blocked.has(field) && typeof event.tokens[field] === 'number');
      if (blocked.length === rows.length) {
        unsupported.push({
          field,
          reason: field === 'reasoning' && blocked.some((event) => !event.blocked.has('input'))
            ? 'The harness did not expose reasoning tokens.'
            : 'The harness did not expose this token field.',
        });
      } else if (reported) supported.push(field);
      else unsupported.push({ field, reason: 'No event in this harness reported this field.' });
    }
    return { harness, supported, unsupported };
  });
}

export function withJoinedFacts(facts: FactsRead, scores: ScoreRead, query: NormalizedQuery, identity?: InsightsIdentity): FactsRead {
  if (!scoreFiltersActive(query)) return facts;
  return { ...facts, events: joinFactsToScores(facts.events, scores, query, identity) };
}

export function factsIncomplete(facts: FactsRead, events: readonly CleanEvent[]): boolean {
  return facts.unregistered > 0 || facts.duplicateIds > 0 || facts.skipped > 0 || facts.torn > 0
    || events.some(tokensAllNull);
}

export function describeFacts(strip: Strip, facts: FactsRead, tokenGap: boolean): void {
  if (!facts.available) {
    addGap(strip, 'facts', 'unsupported', null, 'Facts store is unavailable. Token totals stay unknown.');
    return;
  }
  if (tokenGap || factsIncomplete(facts, facts.events)) {
    addGap(strip, 'facts', 'partial', facts.events.length, 'Some usage facts were incomplete, duplicated, or torn. Missing token fields stay blank.');
  } else if (facts.events.length === 0) {
    addGap(strip, 'facts', 'empty', 0, 'No usage facts in this scope.');
  } else {
    addGap(strip, 'facts', 'ok', facts.events.length, null);
  }
  if (facts.unregistered > 0) {
    addGap(
      strip,
      'unregistered-projects',
      'partial',
      facts.unregistered,
      'Usage from projects that are not registered was excluded.',
    );
  }
}
