/** Insights request parsing and filters: error mapping, the injected dependency check, the clock, raw query bounds, query normalisation, per-route filter applicability and the query echo. */
import { isIsoTimestamp, type Role } from './records.js';
import type { InsightsQueryEcho, InsightsRouteName } from "../../../../shared/contracts/insights.js";
import {
  DAY_MS,
  FIELD_CAP,
  INSIGHTS_LIMIT_DEFAULT,
  INSIGHTS_LIMIT_MAX,
  INSIGHTS_OFFSET_MAX,
  type InsightsDeps,
  type InsightsHttpResult,
  KNOWN_FIELDS,
  MAX_QUERY_ENTRIES,
  MAX_RAW_ENTRY_CHARS,
  MAX_RAW_QUERY_CHARS,
  type NormalizedQuery,
  QueryError,
  SORTS,
  StoreError,
} from './contract.js';

export function toHttpError(error: unknown): InsightsHttpResult {
  if (error instanceof QueryError || error instanceof StoreError) {
    return { status: error.status, body: { error: error.message } };
  }
  return { status: 500, body: { error: 'insights request failed' } };
}

function assertDeps(deps: InsightsDeps): void {
  if (
    !deps ||
    typeof deps.clock !== 'function' ||
    typeof deps.loadScores !== 'function' ||
    !Array.isArray(deps.registeredProjectKeys) ||
    typeof deps.currentProjectKey !== 'string'
  ) {
    throw new StoreError('insights request failed');
  }
  if (deps.facts === null) return;
  if (
    typeof deps.facts !== 'object' ||
    typeof deps.facts.query !== 'function' ||
    typeof deps.facts.getStats !== 'function'
  ) {
    throw new StoreError('facts store failed');
  }
}

function nowOf(deps: InsightsDeps): Date {
  let now: Date;
  try {
    now = deps.clock();
  } catch {
    throw new StoreError('clock failed');
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new StoreError('clock failed');
  return now;
}

function safeField(name: string): string | null {
  return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name) ? name : null;
}

function assertRawQuery(raw: string): void {
  if (raw.length > MAX_RAW_QUERY_CHARS) throw new QueryError('query is too large');
  if (raw.length === 0) return;
  const parts = raw.split('&').filter((part) => part.length > 0);
  if (parts.length > MAX_QUERY_ENTRIES) throw new QueryError('query has too many fields');
  for (const part of parts) {
    if (part.length > MAX_RAW_ENTRY_CHARS) throw new QueryError('query is too large');
  }
}

function entriesFromParams(params: URLSearchParams): [string, string][] {
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const [key, value] of params) {
    const field = safeField(key);
    if (seen.has(key)) {
      throw new QueryError(field ? `repeated query field: ${field}` : 'repeated query field');
    }
    seen.add(key);
    entries.push([key, value]);
  }
  return entries;
}

function queryEntries(input: unknown): [string, string][] {
  if (input === undefined || input === null) return [];
  if (typeof input === 'string' || input instanceof URLSearchParams) {
    const raw = input instanceof URLSearchParams
      ? input.toString()
      : input.startsWith('?') ? input.slice(1) : input;
    assertRawQuery(raw);
    return entriesFromParams(new URLSearchParams(raw));
  }
  if (typeof input !== 'object' || Array.isArray(input)) throw new QueryError('invalid query');
  const source = input as Record<string, unknown>;
  const keys = Object.keys(source).filter((key) => source[key] !== undefined);
  if (keys.length > MAX_QUERY_ENTRIES) throw new QueryError('query has too many fields');
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && key.length + 1 + value.length > MAX_RAW_ENTRY_CHARS) {
      throw new QueryError('query is too large');
    }
  }
  const entries: [string, string][] = [];
  for (const key of keys) {
    const value = source[key];
    const field = safeField(key);
    if (Array.isArray(value)) {
      throw new QueryError(field ? `repeated query field: ${field}` : 'repeated query field');
    }
    if (typeof value !== 'string') {
      throw new QueryError(field ? `invalid query value for ${field}` : 'invalid query value');
    }
    entries.push([key, value]);
  }
  return entries;
}

export function parseQuery(input: unknown, deps: InsightsDeps, route: InsightsRouteName): NormalizedQuery {
  assertDeps(deps);
  const now = nowOf(deps);
  const raw = new Map<string, string>();
  for (const [key, value] of queryEntries(input)) {
    if (!KNOWN_FIELDS.has(key)) {
      const field = safeField(key);
      throw new QueryError(field ? `unknown query field: ${field}` : 'unknown query field');
    }
    const cap = FIELD_CAP[key] ?? 32;
    if (value.length > cap || value !== value.trim() || /[\u0000-\u001F]/.test(value)) {
      throw new QueryError(`invalid query value for ${key}`);
    }
    raw.set(key, value);
  }

  const requestedProject = raw.get('project') ?? null;
  const project = requestedProject ?? deps.currentProjectKey;
  if (project.length === 0) throw new QueryError('unknown project');
  const scope = project === 'all' ? 'all-registered' : 'project';
  if (scope === 'project' && !deps.registeredProjectKeys.includes(project)) {
    throw new QueryError('unknown project');
  }

  const rangeRaw = raw.get('range');
  const hasSince = raw.has('since');
  const hasUntil = raw.has('until');
  let range: NormalizedQuery['range'];
  if (rangeRaw === undefined) range = hasSince || hasUntil ? 'custom' : 'all';
  else if (rangeRaw === '7d' || rangeRaw === '30d' || rangeRaw === 'custom' || rangeRaw === 'all') range = rangeRaw;
  else throw new QueryError('invalid query value for range');

  let since = raw.get('since') ?? null;
  let until = raw.get('until') ?? null;
  if (since !== null && !isIsoTimestamp(since)) throw new QueryError('invalid query value for since');
  if (until !== null && !isIsoTimestamp(until)) throw new QueryError('invalid query value for until');
  if ((range === '7d' || range === '30d' || range === 'all') && (since !== null || until !== null)) {
    throw new QueryError('range conflicts with since/until');
  }
  if (range === 'custom' && since === null && until === null) {
    throw new QueryError('invalid query value for range');
  }
  if (range === '7d' || range === '30d') {
    const days = range === '7d' ? 7 : 30;
    until = now.toISOString();
    since = new Date(now.getTime() - days * DAY_MS).toISOString();
  }
  const sinceMs = since === null ? null : Date.parse(since);
  const untilMs = until === null ? null : Date.parse(until);
  if ((since !== null && !Number.isFinite(sinceMs)) || (until !== null && !Number.isFinite(untilMs))) {
    throw new QueryError('invalid query value for since');
  }
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    throw new QueryError('invalid query value for until');
  }
  if (sinceMs !== null) since = new Date(sinceMs).toISOString();
  if (untilMs !== null) until = new Date(untilMs).toISOString();

  const limit = raw.has('limit')
    ? parseBound(raw.get('limit') ?? '', 'limit', 1, INSIGHTS_LIMIT_MAX)
    : INSIGHTS_LIMIT_DEFAULT;
  const offset = raw.has('offset')
    ? parseBound(raw.get('offset') ?? '', 'offset', 0, INSIGHTS_OFFSET_MAX)
    : 0;

  const sortRaw = raw.get('sort') ?? null;
  if (sortRaw !== null && !SORTS[route].includes(sortRaw)) throw new QueryError('invalid query value for sort');
  const dirRaw = raw.get('dir') ?? null;
  if (dirRaw !== null && dirRaw !== 'asc' && dirRaw !== 'desc') throw new QueryError('invalid query value for dir');
  const sort = sortRaw ?? defaultSort(route);
  const dir = dirRaw ?? (route === 'models' || route === 'usage' ? 'asc' : 'desc');

  return {
    project,
    scope,
    seat: optionalText(raw, 'seat'),
    harness: optionalText(raw, 'harness'),
    model: optionalText(raw, 'model'),
    role: parseRole(raw.get('role')),
    category: parseEnum(raw.get('category'), 'category', [
      'bugfix', 'feature', 'refactor', 'tests', 'docs', 'investigation', 'integration',
    ] as const),
    difficulty: parseEnum(raw.get('difficulty'), 'difficulty', ['small', 'medium', 'large'] as const),
    confidence: parseEnum(raw.get('confidence'), 'confidence', [
      'observed', 'launch-only', 'requested-only', 'unknown', 'mixed',
    ] as const),
    range,
    since,
    until,
    sinceMs,
    untilMs,
    limit,
    offset,
    sort,
    dir,
    now,
  };
}

function defaultSort(route: InsightsRouteName): string {
  if (route === 'models') return 'observedModel';
  if (route === 'usage') return 'day';
  return 'recordedAt';
}

function optionalText(raw: Map<string, string>, field: string): string | null {
  const value = raw.get(field);
  if (value === undefined) return null;
  if (value.length === 0) throw new QueryError(`invalid query value for ${field}`);
  return value;
}

function parseBound(raw: string, field: string, min: number, max: number): number {
  if (!/^(0|[1-9]\d*)$/.test(raw)) throw new QueryError(`invalid query value for ${field}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new QueryError(`invalid query value for ${field}`);
  }
  return value;
}

function parseRole(value: string | undefined): Role | null {
  if (value === undefined) return null;
  const mapped: Record<string, Role> = {
    worker: 'implementer',
    implementer: 'implementer',
    reviewer: 'reviewer',
    pm: 'pm',
  };
  const role = mapped[value.toLowerCase()];
  if (!role) throw new QueryError('invalid query value for role');
  return role;
}

function parseEnum<T extends string>(
  value: string | undefined,
  field: string,
  allowed: readonly T[],
): T | null {
  if (value === undefined) return null;
  if (!allowed.includes(value as T)) throw new QueryError(`invalid query value for ${field}`);
  return value as T;
}

export function scoreFiltersActive(query: NormalizedQuery): boolean {
  return query.role !== null || query.category !== null || query.difficulty !== null || query.confidence !== null;
}

function applicability(route: InsightsRouteName, query: NormalizedQuery): InsightsQueryEcho['filterApplicability'] {
  const usesScores = route !== 'usage' || scoreFiltersActive(query);
  const usesFacts = route === 'overview' || route === 'models' || route === 'usage';
  if (!usesFacts) return { scores: 'applied', facts: 'not-this-route' };
  return {
    scores: usesScores ? 'applied' : 'not-this-route',
    facts: scoreFiltersActive(query) ? 'joined-to-scores' : 'applied',
  };
}

export function echoOf(query: NormalizedQuery, route: InsightsRouteName): InsightsQueryEcho {
  return {
    project: query.scope === 'all-registered' ? 'all' : query.project,
    scope: query.scope,
    seat: query.seat,
    harness: query.harness,
    model: query.model,
    role: query.role,
    category: query.category,
    difficulty: query.difficulty,
    confidence: query.confidence,
    range: query.range,
    since: query.since,
    until: query.until,
    limit: query.limit,
    offset: query.offset,
    filterApplicability: applicability(route, query),
  };
}
