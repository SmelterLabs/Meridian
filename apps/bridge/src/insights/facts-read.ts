/** Insights read path: loading score records and usage facts for a query, cleaning and filtering them, and joining facts to scores by trusted seat and native-session identity. */
import type { ModelPerformanceRecord } from './records.js';
import type { InsightsTokenTotals } from "../../../../shared/contracts/insights.js";
import {
  type CleanEvent,
  type FactsRead,
  type InsightsDeps,
  type InsightsFactsEvent,
  type InsightsFactsQuery,
  type InsightsFactsStats,
  type InsightsIdentity,
  type InsightsScoreLoad,
  type NormalizedQuery,
  type ScoreRead,
  StoreError,
  TOKEN_FIELDS,
  type TokenField,
} from './contract.js';
import { scoreFiltersActive } from './filters.js';

export function loadScores(deps: InsightsDeps, query: NormalizedQuery): ScoreRead {
  const keys = query.scope === 'all-registered' ? deps.registeredProjectKeys : [query.project];
  const records: ModelPerformanceRecord[] = [];
  const seen = new Set<string>();
  let malformed = 0;
  let conflicts = 0;
  let errorCount = 0;
  let mismatched = 0;
  let duplicateIds = 0;
  for (const key of keys) {
    let loaded: InsightsScoreLoad;
    try {
      loaded = deps.loadScores(key);
    } catch {
      throw new StoreError('score store failed');
    }
    if (
      !loaded ||
      !Array.isArray(loaded.resolvedRecords) ||
      !Array.isArray(loaded.malformedRows) ||
      !Array.isArray(loaded.conflicts) ||
      !Array.isArray(loaded.errors)
    ) {
      throw new StoreError('score store failed');
    }
    malformed += loaded.malformedRows.length;
    conflicts += loaded.conflicts.length;
    errorCount += loaded.errors.length;
    for (const record of loaded.resolvedRecords) {
      if (!record || record.projectKey !== key) {
        mismatched += 1;
        continue;
      }
      if (seen.has(record.recordId)) {
        duplicateIds += 1;
        continue;
      }
      seen.add(record.recordId);
      records.push(record);
    }
  }
  return {
    records: records.filter((record) => recordMatches(record, query, deps.identity)),
    malformed,
    conflicts,
    errorCount,
    mismatched,
    duplicateIds,
  };
}

function recordMatches(record: ModelPerformanceRecord, query: NormalizedQuery, identity?: InsightsIdentity): boolean {
  if (query.seat !== null) {
    if (!identity) {
      if (record.seatId !== query.seat) return false;
    } else if (!record.projectKey || !seatsEquivalent(record.projectKey, record.seatId, query.seat, identity)) {
      return false;
    }
  }
  if (query.harness !== null) {
    if (!identity) {
      if (record.harness !== query.harness) return false;
    } else {
      const left = record.harness ? (HARNESS_CANONICAL.get(record.harness) ?? null) : null;
      const right = HARNESS_CANONICAL.get(query.harness) ?? null;
      if (!left || !right || left !== right) return false;
    }
  }
  if (query.model !== null && record.observedModel !== query.model) return false;
  if (query.role !== null && record.role !== query.role) return false;
  if (query.category !== null && record.category !== query.category) return false;
  if (query.difficulty !== null && record.difficulty !== query.difficulty) return false;
  if (query.confidence !== null && record.modelConfidence !== query.confidence) return false;
  const ms = Date.parse(record.recordedAt);
  if (!Number.isFinite(ms)) return false;
  if (query.sinceMs !== null && ms < query.sinceMs) return false;
  if (query.untilMs !== null && ms > query.untilMs) return false;
  return true;
}

function factsQuery(query: NormalizedQuery, identity?: InsightsIdentity): InsightsFactsQuery {
  const built: {
    projectKey?: string;
    seatId?: string;
    harness?: string;
    since?: string;
    until?: string;
  } = {};
  if (query.scope === 'project') built.projectKey = query.project;
  if (query.seat && !identity) built.seatId = query.seat;
  if (query.harness && !identity) built.harness = query.harness;
  if (query.since) built.since = query.since;
  if (query.until) built.until = query.until;
  return built;
}

export function loadFacts(deps: InsightsDeps, query: NormalizedQuery): FactsRead {
  if (deps.facts === null) {
    return { available: false, events: [], torn: 0, duplicateIds: 0, skipped: 0, unregistered: 0 };
  }
  let stats: InsightsFactsStats;
  let raw: readonly InsightsFactsEvent[];
  try {
    stats = deps.facts.getStats();
    raw = deps.facts.query(factsQuery(query, deps.identity));
  } catch {
    throw new StoreError('facts store failed');
  }
  if (
    !stats ||
    typeof stats.tornLines !== 'number' ||
    !Number.isSafeInteger(stats.tornLines) ||
    stats.tornLines < 0 ||
    !Array.isArray(raw)
  ) {
    throw new StoreError('facts store failed');
  }
  const registered = new Set(deps.registeredProjectKeys);
  const seen = new Set<string>();
  const events: CleanEvent[] = [];
  let duplicateIds = 0;
  let skipped = 0;
  let unregistered = 0;
  for (const event of raw) {
    const clean = cleanEvent(event);
    if (!clean) {
      skipped += 1;
      continue;
    }
    if (seen.has(clean.eventId)) {
      duplicateIds += 1;
      continue;
    }
    seen.add(clean.eventId);
    if (clean.projectKey !== null && !registered.has(clean.projectKey)) {
      unregistered += 1;
      continue;
    }
    if (!eventMatches(clean, query, deps.identity)) continue;
    events.push(clean);
  }
  return { available: true, events, torn: stats.tornLines, duplicateIds, skipped, unregistered };
}

function cleanEvent(event: InsightsFactsEvent): CleanEvent | null {
  if (!event || typeof event.eventId !== 'string' || event.eventId.length === 0) return null;
  if (typeof event.harness !== 'string' || typeof event.sessionId !== 'string') return null;
  if (typeof event.recordedAt !== 'string') return null;
  const recordedMs = Date.parse(event.recordedAt);
  if (!Number.isFinite(recordedMs)) return null;
  const tokens = cleanTokens(event.tokens);
  if (!tokens) return null;
  const observed = nullableText(event.observedModel);
  const requested = nullableText(event.requestedModel);
  const blocked = new Set<TokenField>();
  const reasons = event.unsupportedReasons;
  if (reasons && typeof reasons === 'object') {
    if (typeof reasons.tokens === 'string' && reasons.tokens.length > 0) {
      for (const field of TOKEN_FIELDS) blocked.add(field);
    }
    if (typeof reasons.reasoning === 'string' && reasons.reasoning.length > 0) blocked.add('reasoning');
  }
  const family = observed ? 'observed' : requested ? 'requested' : 'unknown';
  return {
    eventId: event.eventId,
    harness: event.harness,
    sessionId: event.sessionId,
    turnId: nullableText(event.turnId),
    recordedAt: event.recordedAt,
    recordedMs,
    observedModel: observed,
    requestedModel: requested,
    projectKey: nullableText(event.projectKey),
    seatId: nullableText(event.seatId),
    tokens,
    blocked,
    family,
  };
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : value;
}

function cleanTokens(value: InsightsTokenTotals | undefined): InsightsTokenTotals | null {
  if (!value || typeof value !== 'object') return null;
  const tokens = {} as Record<TokenField, number | null>;
  for (const field of TOKEN_FIELDS) {
    const cell = value[field];
    if (cell === null) tokens[field] = null;
    else if (typeof cell === 'number' && Number.isFinite(cell) && cell >= 0) tokens[field] = cell;
    else return null;
  }
  return tokens;
}

function eventMatches(event: CleanEvent, query: NormalizedQuery, identity?: InsightsIdentity): boolean {
  if (query.scope === 'project' && event.projectKey !== query.project) return false;
  if (query.seat !== null) {
    if (!identity) {
      if (event.seatId !== query.seat) return false;
    } else {
      const project = event.projectKey ?? (query.scope === 'project' ? query.project : null);
      if (!project || !seatsEquivalent(project, event.seatId, query.seat, identity)) return false;
    }
  }
  if (query.harness !== null) {
    if (!identity) {
      if (event.harness !== query.harness) return false;
    } else {
      const left = HARNESS_CANONICAL.get(event.harness) ?? null;
      const right = HARNESS_CANONICAL.get(query.harness) ?? null;
      if (!left || !right || left !== right) return false;
    }
  }
  if (query.model !== null && event.observedModel !== query.model) return false;
  if (query.sinceMs !== null && event.recordedMs < query.sinceMs) return false;
  if (query.untilMs !== null && event.recordedMs > query.untilMs) return false;
  return true;
}

export const HARNESS_CANONICAL = new Map<string, string>([
  ["claude", "claude"],
  ["Claude", "claude"],
  ["codex", "codex"],
  ["Codex", "codex"],
  ["antigravity", "antigravity"],
  ["Antigravity", "antigravity"],
  ["grok", "grok"],
  ["Grok", "grok"],
  ["opencode", "opencode"],
  ["OpenCode", "opencode"],
  ["Opencode", "opencode"],
  ["muse", "muse"],
  ["Muse", "muse"],
]);

export const USAGE_IDENTITY_UNSUPPORTED = "No trustworthy native session links these assessments to usage. Token totals for this filtered scope stay unknown.";

export const USAGE_IDENTITY_PARTIAL = "Some assessments have no trustworthy usage identity. Known tokens are a partial subtotal.";

const NATIVE_SESSION_KIND = "native-session";

type SeatResolution =
  | { readonly status: "unique"; readonly id: string }
  | { readonly status: "ambiguous" }
  | { readonly status: "unknown" };

function seatResolution(projectKey: string, seat: string, identity: InsightsIdentity): SeatResolution {
  if (seat.trim().length === 0) return { status: "unknown" };
  const workers = identity.workers.filter((worker) => worker.projectKey === projectKey && worker.id.length > 0);
  const aliasTargets = new Map<string, string>();
  const ambiguous = new Set<string>();
  const ids = new Set<string>();
  for (const worker of workers) {
    if (ids.has(worker.id)) ambiguous.add(worker.id);
    ids.add(worker.id);
    if (worker.number !== null && Number.isSafeInteger(worker.number) && worker.number > 0 && worker.number <= 9999) {
      const alias = `w${worker.number}`;
      const prior = aliasTargets.get(alias);
      if (prior === undefined) aliasTargets.set(alias, worker.id);
      else if (prior !== worker.id) ambiguous.add(alias);
    }
  }
  for (const [alias, target] of aliasTargets) {
    if (ids.has(alias) && alias !== target) ambiguous.add(alias);
  }
  if (ambiguous.has(seat)) return { status: "ambiguous" };
  if (ids.has(seat)) return { status: "unique", id: seat };
  const aliased = aliasTargets.get(seat);
  if (aliased === undefined || ambiguous.has(seat)) return aliased === undefined ? { status: "unknown" } : { status: "ambiguous" };
  return { status: "unique", id: aliased };
}

function seatsEquivalent(projectKey: string, left: string | null, right: string | null, identity: InsightsIdentity): boolean {
  if (left === null || right === null) return false;
  const a = seatResolution(projectKey, left, identity);
  const b = seatResolution(projectKey, right, identity);
  return a.status === "unique" && b.status === "unique" && a.id === b.id;
}

export function verifiedNativeSession(record: ModelPerformanceRecord): string | null {
  if (!Array.isArray(record.usageRefs)) return null;
  let found: string | null = null;
  for (const ref of record.usageRefs) {
    if (typeof ref !== "object" || ref === null || Array.isArray(ref)) continue;
    const proto = Object.getPrototypeOf(ref);
    if (proto !== Object.prototype && proto !== null) continue;
    const keys = Object.keys(ref as object);
    if (keys.length !== 3 || !keys.includes("kind") || !keys.includes("sessionId") || !keys.includes("evidence")) continue;
    const row = ref as Record<string, unknown>;
    if (row.kind !== NATIVE_SESSION_KIND) continue;
    if (typeof row.sessionId !== "string" || row.sessionId.length === 0 || row.sessionId.length > 512) continue;
    if (typeof row.evidence !== "string" || row.evidence.length === 0 || row.evidence.length > 256) continue;
    if (found !== null && found !== row.sessionId) return null;
    found = row.sessionId;
  }
  return found;
}

export function assessmentTrusted(record: ModelPerformanceRecord, identity: InsightsIdentity): boolean {
  if (!record.projectKey || !record.seatId || !record.harness) return false;
  const harness = HARNESS_CANONICAL.get(record.harness);
  if (!harness) return false;
  if (seatResolution(record.projectKey, record.seatId, identity).status !== "unique") return false;
  if (harness === "claude" || harness === "grok") return record.sessionId !== null && record.sessionId.trim().length > 0;
  return verifiedNativeSession(record) !== null;
}

/** Exact stored id. Blank is unknown and must not match a named id or another blank. */
function samePresentId(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return false;
  if (left.trim().length === 0 || right.trim().length === 0) return false;
  return left === right;
}

/**
 * A usage fact belongs to an assessment only when project, harness, session,
 * and seat all agree. Seat ids are the stored strings: w1 on one project is
 * not w1 on another, and a missing seat is not "any seat".
 */
function sessionsEquivalent(eventSession: string, record: ModelPerformanceRecord, harness: string): boolean {
  if (harness === "claude" || harness === "grok") return samePresentId(eventSession, record.sessionId);
  const native = verifiedNativeSession(record);
  return native !== null && samePresentId(eventSession, native);
}

export function identityMatches(event: CleanEvent, record: ModelPerformanceRecord, requireModel: boolean, identity?: InsightsIdentity): boolean {
  if (!samePresentId(event.projectKey, record.projectKey)) return false;
  if (!identity) {
    if (!samePresentId(event.harness, record.harness)) return false;
    if (!samePresentId(event.sessionId, record.sessionId)) return false;
    if (!samePresentId(event.seatId, record.seatId)) return false;
  } else {
    const eventHarness = HARNESS_CANONICAL.get(event.harness) ?? null;
    const recordHarness = record.harness ? (HARNESS_CANONICAL.get(record.harness) ?? null) : null;
    if (!eventHarness || !recordHarness || eventHarness !== recordHarness) return false;
    if (!event.projectKey || !seatsEquivalent(event.projectKey, event.seatId, record.seatId, identity)) return false;
    if (!sessionsEquivalent(event.sessionId, record, eventHarness)) return false;
  }
  if (!requireModel) return true;
  return samePresentId(event.observedModel, record.observedModel);
}

export function joinFactsToScores(events: readonly CleanEvent[], scores: ScoreRead, query: NormalizedQuery, identity?: InsightsIdentity): CleanEvent[] {
  if (!scoreFiltersActive(query)) return [...events];
  return events.filter((event) => scores.records.some((record) => identityMatches(event, record, false, identity)));
}

export function tokensAllNull(event: CleanEvent): boolean {
  return TOKEN_FIELDS.every((field) => event.tokens[field] === null);
}
