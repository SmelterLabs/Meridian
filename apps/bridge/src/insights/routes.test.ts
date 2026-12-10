import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { UsageEvent } from './collectors/types.js';
import { FactsStore } from './facts.js';
import { isIsoTimestamp, type ModelPerformanceRecord } from './records.js';
import {
  handleInsightsRoute,
  handleModels,
  handleOverview,
  handleQuality,
  handleUsage,
  handleWork,
  INSIGHTS_LIMIT_DEFAULT,
  INSIGHTS_LIMIT_MAX,
  INSIGHTS_ROUTE_TABLE,
  type InsightsFactsEvent,
  type InsightsFactsQuery,
  type InsightsFactsReader,
  type InsightsHttpResult,
  type InsightsModelItem,
  type InsightsOverviewResponse,
  type InsightsQualityResponse,
  type InsightsResponse,
  type InsightsDeps,
  type InsightsScoreLoad,
  type InsightsUsageResponse,
  type InsightsWorkResponse,
} from './routes.js';

const CLOCK = '2026-10-03T15:00:00.000Z';

function record(over: Partial<ModelPerformanceRecord> = {}): ModelPerformanceRecord {
  return {
    schemaVersion: 1,
    recordId: '00000000-0000-0000-0000-000000000001',
    recordType: 'assessment',
    recordedAt: '2026-10-03T12:00:00.000Z',
    supersedes: null,
    projectKey: 'meridian',
    plan: 'docs/plans/test.md',
    sliceId: 'S-1',
    attempt: 1,
    role: 'implementer',
    category: 'feature',
    difficulty: 'medium',
    seatId: 'w1',
    sessionId: 'sess-1',
    taskId: 'task-1',
    harness: 'grok',
    requestedModel: 'grok-4',
    launchedModel: 'grok-4',
    observedModel: 'grok-4',
    modelEvidence: [],
    modelConfidence: 'observed',
    baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    candidateShas: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    mergeSha: null,
    startedAt: '2026-10-03T11:00:00.000Z',
    submittedAt: '2026-10-03T11:50:00.000Z',
    reviewedAt: '2026-10-03T12:00:00.000Z',
    acceptedAt: '2026-10-03T12:05:00.000Z',
    outcome: 'clean',
    accepted: true,
    firstPass: true,
    sendBacks: 0,
    pmTakeover: false,
    failureAttribution: 'none',
    rubricVersion: 1,
    scores: { correctness: 5, validation: 5, maintainability: 5, scope: 5, reporting: 5 },
    scoreRationale: {
      correctness: 'good',
      validation: 'good',
      maintainability: 'good',
      scope: 'good',
      reporting: 'good',
    },
    reviewer: { agent: 'SampleApp', harness: 'Hermes', model: 'reviewer-model' },
    evidence: [{ kind: 'test', ref: 'apps/bridge/src/insights/routes.test.ts', summary: 'passed' }],
    summary: 'Feature completed',
    limitations: [],
    usageRefs: [],
    contributionRefs: [],
    ...over,
  };
}

function scoreLoad(records: readonly ModelPerformanceRecord[], extra: Partial<InsightsScoreLoad> = {}): InsightsScoreLoad {
  return {
    resolvedRecords: records,
    malformedRows: [],
    conflicts: [],
    errors: [],
    ...extra,
  };
}

function event(over: Partial<InsightsFactsEvent> = {}): InsightsFactsEvent {
  return {
    eventId: 'evt-1',
    harness: 'grok',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    recordedAt: '2026-10-03T12:00:00.000Z',
    observedModel: 'grok-4',
    requestedModel: 'grok-4',
    projectKey: 'meridian',
    seatId: 'w1',
    tokens: { input: 100, output: 10, cacheRead: 40, cacheWrite: null, reasoning: null, total: 100 },
    ...over,
  };
}

function reader(events: readonly InsightsFactsEvent[], tornLines = 0): InsightsFactsReader {
  return {
    query: () => events,
    getStats: () => ({ totalEvents: events.length, tornLines, lastRecordedAt: null }),
  };
}

function usageInstantMs(value: string): number | null {
  if (!isIsoTimestamp(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function compareRecordedAt(a: string, b: string): number {
  const aMs = usageInstantMs(a);
  const bMs = usageInstantMs(b);
  if (aMs !== null && bMs !== null && aMs !== bMs) return aMs - bMs;
  if (aMs === null && bMs !== null) return 1;
  if (aMs !== null && bMs === null) return -1;
  return a.localeCompare(b);
}

/** Copies FactsStore.query: project and seat are indexed alone or together, and since/until are instants. */
function storeReader(events: readonly InsightsFactsEvent[], tornLines = 0): InsightsFactsReader & {
  readonly calls: InsightsFactsQuery[];
} {
  const calls: InsightsFactsQuery[] = [];
  const byId = new Map(events.map((event) => [event.eventId, event]));
  return {
    calls,
    query(options: InsightsFactsQuery = {}) {
      calls.push({ ...options });
      let candidateIds: string[] | undefined;
      if (options.projectKey && options.seatId) {
        candidateIds = events
          .filter((event) => event.projectKey === options.projectKey && event.seatId === options.seatId)
          .map((event) => event.eventId);
      } else if (options.projectKey) {
        candidateIds = events
          .filter((event) => event.projectKey === options.projectKey)
          .map((event) => event.eventId);
      } else if (options.seatId) {
        candidateIds = events
          .filter((event) => event.seatId === options.seatId)
          .map((event) => event.eventId);
      }
      if (options.sessionId) {
        const sessionIds = new Set(events.filter((event) => event.sessionId === options.sessionId).map((event) => event.eventId));
        candidateIds = candidateIds !== undefined ? candidateIds.filter((id) => sessionIds.has(id)) : [...sessionIds];
      }
      if (options.harness) {
        const harnessIds = new Set(events.filter((event) => event.harness === options.harness).map((event) => event.eventId));
        candidateIds = candidateIds !== undefined ? candidateIds.filter((id) => harnessIds.has(id)) : [...harnessIds];
      }
      const all = candidateIds !== undefined
        ? candidateIds.map((id) => byId.get(id)).filter((event): event is InsightsFactsEvent => event !== undefined)
        : [...byId.values()];
      let results = all;
      if (options.projectKey) results = results.filter((event) => event.projectKey === options.projectKey);
      if (options.seatId) results = results.filter((event) => event.seatId === options.seatId);
      if (options.since || options.until) {
        const sinceMs = options.since ? usageInstantMs(options.since) : null;
        const untilMs = options.until ? usageInstantMs(options.until) : null;
        results = results.filter((event) => {
          const ms = usageInstantMs(event.recordedAt);
          if (ms === null) return false;
          if (options.since && (sinceMs === null || ms < sinceMs)) return false;
          if (options.until && (untilMs === null || ms > untilMs)) return false;
          return true;
        });
      }
      results.sort((a, b) => compareRecordedAt(a.recordedAt, b.recordedAt));
      if (options.limit && options.limit > 0) results = results.slice(0, options.limit);
      return results;
    },
    getStats: () => ({ totalEvents: events.length, tornLines, lastRecordedAt: null }),
  };
}

function deps(options: {
  records?: readonly ModelPerformanceRecord[];
  byProject?: Record<string, InsightsScoreLoad>;
  facts?: InsightsFactsReader | null;
  clock?: string;
  projects?: readonly string[];
  current?: string;
  loadScores?: (projectKey: string) => InsightsScoreLoad;
} = {}): InsightsDeps & { loadScores: ReturnType<typeof vi.fn> } {
  const projects = options.projects ?? ['meridian'];
  const loadScores = vi.fn(options.loadScores ?? ((key: string) => {
    if (options.byProject?.[key]) return options.byProject[key];
    const records = (options.records ?? []).filter((row) => row.projectKey === key);
    return scoreLoad(records);
  }));
  return {
    clock: () => new Date(options.clock ?? CLOCK),
    currentProjectKey: options.current ?? 'meridian',
    registeredProjectKeys: projects,
    loadScores,
    facts: options.facts === undefined ? reader([]) : options.facts,
  };
}

function ok<T extends InsightsResponse>(result: InsightsHttpResult): T {
  expect(result.status).toBe(200);
  return result.body as T;
}

function keysOf(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) keysOf(entry, found);
    return found;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      found.push(key);
      keysOf(child, found);
    }
  }
  return found;
}

function expectNoRanking(value: unknown): void {
  for (const key of keysOf(value)) {
    expect(key.toLowerCase()).not.toMatch(/best|podium|winner/);
  }
}

describe('insights route table', () => {
  it('exports only the five GET handlers and rejects anything else', () => {
    expect(INSIGHTS_ROUTE_TABLE.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      'GET /insights/overview',
      'GET /insights/models',
      'GET /insights/work',
      'GET /insights/usage',
      'GET /insights/quality',
    ]);
    const result = handleInsightsRoute('/insights/overview/', {}, deps());
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: 'unknown insights route' });
  });
});

describe('GET /insights/overview', () => {
  it('defaults to the current registered project and a bounded page', () => {
    const harness = deps({ records: [record()] });
    const body = ok<InsightsOverviewResponse>(handleOverview({}, harness));
    expect(body.schema).toBe('meridian-insights/v1');
    expect(body.query.project).toBe('meridian');
    expect(body.query.scope).toBe('project');
    expect(body.query.range).toBe('all');
    expect(body.query.limit).toBe(INSIGHTS_LIMIT_DEFAULT);
    expect(body.generatedAt).toBe(CLOCK);
    expect(harness.loadScores).toHaveBeenCalledTimes(1);
    expect(harness.loadScores).toHaveBeenCalledWith('meridian');
    expectNoRanking(body);
  });

  it('rejects unknown fields, repeated fields, and caller paths without reading them', () => {
    const harness = deps();
    expect(handleOverview({ file: 'C:\\secret\\notes.md' }, harness)).toEqual({
      status: 400,
      body: { error: 'unknown query field: file' },
    });
    expect(JSON.stringify(handleOverview({ 'C:\\secret': '1' }, harness).body)).not.toContain('secret');
    expect(handleOverview('project=meridian&project=other', harness).status).toBe(400);
    const escaped = handleOverview({ project: 'C:\\Windows\\system32' }, harness);
    expect(escaped.status).toBe(400);
    expect(escaped.body).toEqual({ error: 'unknown project' });
    expect(JSON.stringify(escaped.body)).not.toContain('Windows');
    expect(harness.loadScores).not.toHaveBeenCalled();
  });

  it('bounds limit and offset and rejects a reversed window', () => {
    expect(handleOverview({ limit: '201' }, deps()).status).toBe(400);
    expect(handleOverview({ limit: '0' }, deps()).status).toBe(400);
    expect(handleOverview({ limit: '1.5' }, deps()).status).toBe(400);
    expect(handleOverview({ offset: '10001' }, deps()).status).toBe(400);
    expect(handleOverview({ since: 'yesterday' }, deps()).status).toBe(400);
    expect(handleOverview({
      since: '2026-10-03T00:00:00.000Z',
      until: '2026-10-01T00:00:00.000Z',
    }, deps()).status).toBe(400);
    expect(handleOverview({ range: '7d', since: '2026-10-01T00:00:00.000Z' }, deps()).status).toBe(400);
    expect(handleOverview({ range: 'custom' }, deps()).status).toBe(400);
    expect(handleOverview({ range: 'all', since: '2026-10-01T00:00:00.000Z' }, deps()).status).toBe(400);
  });

  it('uses an exact UTC window, including an offset instant on a DST boundary', () => {
    const clock = '2026-03-08T07:00:00.000Z';
    const rows = [
      record({ recordId: '00000000-0000-0000-0000-0000000000a1', recordedAt: '2026-03-01T07:00:00.000Z' }),
      record({ recordId: '00000000-0000-0000-0000-0000000000a2', recordedAt: '2026-03-01T06:59:59.999Z' }),
      record({ recordId: '00000000-0000-0000-0000-0000000000a3', recordedAt: '2026-03-01T02:00:00-05:00' }),
    ];
    const body = ok<InsightsOverviewResponse>(handleOverview({ range: '7d' }, deps({ records: rows, clock })));
    expect(body.query.since).toBe('2026-03-01T07:00:00.000Z');
    expect(body.query.until).toBe(clock);
    expect(body.recentWork.map((item) => item.recordId).sort()).toEqual([
      '00000000-0000-0000-0000-0000000000a1',
      '00000000-0000-0000-0000-0000000000a3',
    ]);
  });

  it('keeps requested and unknown models out of observed contribution and orders by name', () => {
    const rows = [
      record({
        recordId: '00000000-0000-0000-0000-0000000000b1',
        sliceId: 'S-b1',
        observedModel: 'zeta',
        accepted: true,
      }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000b2',
        sliceId: 'S-b2',
        observedModel: 'alpha',
        accepted: true,
        sessionId: 'sess-2',
      }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000b3',
        sliceId: 'S-b3',
        observedModel: null,
        requestedModel: 'requested-only-model',
        modelConfidence: 'requested-only',
        accepted: true,
      }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000b4',
        sliceId: 'S-b4',
        observedModel: null,
        modelConfidence: 'unknown',
        accepted: false,
      }),
    ];
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: rows })));
    expect(body.acceptedSlices).toBe(3);
    expect(body.modelContribution.map((row) => row.observedModel)).toEqual(['alpha', 'zeta']);
    expect(body.attribution.requestedOnly.map((bucket) => bucket.model)).toEqual(['requested-only-model']);
    expect(body.attribution.unknown).toHaveLength(1);
    expect(body.modelContribution.every((row) => row.shareOfObservedAccepted === 0.5)).toBe(true);
    expectNoRanking(body);
  });

  it('flags fewer than five comparable rated slices and still shows the mean', () => {
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: [record()] })));
    expect(body.comparableRated).toBe(1);
    expect(body.smallSample).toBe(true);
    expect(body.modelContribution[0]?.smallSample).toBe(true);
  });

  it('does not turn a missing fact store or an unsupported harness into zero tokens', () => {
    const missing = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: [record()], facts: null })));
    expect(missing.observedTokens).toBeNull();
    expect(missing.observedEvents).toBeNull();
    expect(missing.uniqueNonMergeCommits).toBeNull();
    expect(missing.partial).toBe(true);
    expect(missing.coverage.find((entry) => entry.source === 'facts')?.state).toBe('unsupported');

    const muse = event({
      harness: 'muse',
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
      unsupportedReasons: { tokens: 'no usage envelope' },
    });
    const unsupported = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record()],
      facts: reader([muse]),
    })));
    expect(unsupported.observedTokens).toBeNull();
    expect(unsupported.partial).toBe(true);
    expect(JSON.stringify(unsupported)).not.toContain('"observedTokens":0');
  });

  it('does not add cache or reasoning into the provider total', () => {
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record()],
      facts: reader([event()]),
    })));
    expect(body.observedTokens).toBe(100);
    expect(body.partial).toBe(false);
  });

  it('sums only known elapsed intervals and leaves git commits unknown', () => {
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: [record()] })));
    expect(body.elapsedWorkMs).toBe(65 * 60 * 1000);
    expect(body.elapsedSampleCount).toBe(1);
    expect(body.uniqueNonMergeCommits).toBeNull();
    const undated = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record({ startedAt: null, acceptedAt: null, reviewedAt: null, submittedAt: null })],
    })));
    expect(undated.elapsedWorkMs).toBeNull();
    expect(undated.elapsedSampleCount).toBe(0);
  });

  it('excludes first-pass nulls from the rate and pages recent work without dropping the total', () => {
    const rows = [1, 2, 3].map((n) => record({
      recordId: `00000000-0000-0000-0000-00000000000${n}`,
      recordedAt: `2026-10-0${n}T12:00:00.000Z`,
      firstPass: n === 3 ? null : n === 1,
      sessionId: `sess-${n}`,
    }));
    const body = ok<InsightsOverviewResponse>(handleOverview({ limit: '1', offset: '0' }, deps({ records: rows })));
    expect(body.total).toBe(3);
    expect(body.recentWork).toHaveLength(1);
    expect(body.recentWork[0]?.recordId).toBe('00000000-0000-0000-0000-000000000003');
    expect(body.firstPassKnown).toBe(2);
    expect(body.firstPassRate).toBe(0.5);
  });

  it('keeps two projects that share a seat number apart and drops a mismatched row', () => {
    const alpha = record({ projectKey: 'alpha', seatId: 'w8', summary: 'alpha work' });
    const beta = record({
      recordId: '00000000-0000-0000-0000-0000000000c2',
      projectKey: 'beta',
      seatId: 'w8',
      summary: 'BETA-SECRET',
      sessionId: 'sess-b',
    });
    const harness = deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      byProject: {
        alpha: scoreLoad([alpha, { ...beta, projectKey: 'beta' }]),
        beta: scoreLoad([beta]),
      },
    });
    const one = ok<InsightsOverviewResponse>(handleOverview({ project: 'alpha' }, harness));
    expect(one.reviewedAttempts).toBe(1);
    expect(one.partial).toBe(true);
    expect(JSON.stringify(one)).not.toContain('BETA-SECRET');
    const all = ok<InsightsOverviewResponse>(handleOverview({ project: 'all' }, deps({
      projects: ['alpha', 'beta'],
      current: 'nope',
      records: [alpha, beta],
    })));
    expect(all.reviewedAttempts).toBe(2);
    expect(all.recentWork.map((item) => item.projectKey).sort()).toEqual(['alpha', 'beta']);
  });

  it('hides store error text and marks the response partial', () => {
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record()],
      byProject: {
        meridian: scoreLoad([record()], {
          malformedRows: [{ lineNumber: 4, error: 'SECRET-LINE' }],
          conflicts: [{ targetId: 'x', message: 'SECRET-CONFLICT' }],
          errors: ['C:\\secret\\boom'],
        }),
      },
    })));
    expect(body.partial).toBe(true);
    const packed = JSON.stringify(body);
    expect(packed).not.toContain('SECRET-LINE');
    expect(packed).not.toContain('SECRET-CONFLICT');
    expect(packed).not.toContain('secret');
  });

  it('returns a fixed message when the score store throws', () => {
    const result = handleOverview({}, deps({
      loadScores: () => {
        throw new Error('C:\\Users\\dev\\secret\\model-performance.jsonl');
      },
    }));
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: 'score store failed' });
  });

  it('is stale only when the open window is older than a day', () => {
    const old = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record({ recordedAt: '2026-10-01T00:00:00.000Z' })],
      facts: reader([]),
    })));
    expect(old.stale).toBe(true);
    const historical = ok<InsightsOverviewResponse>(handleOverview({
      since: '2020-01-01T00:00:00.000Z',
      until: '2020-02-01T00:00:00.000Z',
    }, deps({
      records: [record({ recordedAt: '2020-01-15T00:00:00.000Z' })],
    })));
    expect(historical.stale).toBe(false);
    const empty = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: [] })));
    expect(empty.stale).toBe(false);
    expect(empty.reviewedAttempts).toBe(0);
  });

  it('keeps a commit sha and drops path, prompt, and secret evidence', () => {
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record({
        summary: 'PROMPT-LEAK-MARKER',
        limitations: ['/opt/agent/private.env'],
        candidateShas: ['/opt/agent/private.env', 'abc1234'],
        evidence: [
          { kind: 'diff', ref: 'abc1234', summary: 'PROMPT-LEAK-MARKER /opt/agent/private.env' },
          { kind: 'test', ref: 'C:\\Users\\dev\\notes.md', summary: 'see C:\\Users\\dev\\notes.md' },
          { kind: 'other', ref: '/opt/agent/private.env', summary: 'leak' },
          { kind: 'note', ref: 'abc1234', summary: 'PROMPT-LEAK-MARKER' },
        ] as ModelPerformanceRecord['evidence'],
      })],
    })));
    expect(body.recentWork[0]?.evidence).toEqual([
      { kind: 'diff', ref: 'abc1234' },
      { kind: 'test', ref: null },
      { kind: 'other', ref: null },
    ]);
    expect(body.recentWork[0]?.candidateShas).toEqual(['abc1234']);
    expect(body.recentWork[0]).not.toHaveProperty('summary');
    const packed = JSON.stringify(body);
    expect(packed).not.toContain('PROMPT-LEAK-MARKER');
    expect(packed).not.toContain('private.env');
    expect(packed).not.toContain('Users');
    expect(packed).not.toContain('notes.md');
  });

  it('collapses a duplicate record id', () => {
    const body = ok<InsightsOverviewResponse>(handleOverview({}, deps({
      records: [record({ summary: 'first' }), record({ summary: 'second' })],
    })));
    expect(body.reviewedAttempts).toBe(1);
    expect(body.partial).toBe(true);
    expect(body.recentWork[0]).not.toHaveProperty('summary');
    expect(JSON.stringify(body)).not.toContain('second');
  });

  it('accepts project=all even when the current key is not registered', () => {
    const harness = deps({ projects: ['meridian'], current: 'nope', records: [] });
    const body = ok<InsightsOverviewResponse>(handleOverview({ project: 'all' }, harness));
    expect(body.query.scope).toBe('all-registered');
    expect(harness.loadScores).toHaveBeenCalledWith('meridian');
  });
});

describe('GET /insights/models', () => {
  it('lists observed model rows only and refuses a best-model field', () => {
    const rows = [
      record({ observedModel: 'zeta', accepted: true }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000d2',
        observedModel: 'alpha',
        role: 'reviewer',
        sessionId: 'sess-2',
      }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000d3',
        observedModel: null,
        requestedModel: 'not-observed',
        modelConfidence: 'requested-only',
      }),
    ];
    const body = ok<InsightsResponse>(handleModels({}, deps({ records: rows })));
    if (body.route !== 'models') throw new Error('route');
    expect(body.items.map((item: InsightsModelItem) => `${item.observedModel}:${item.role}`)).toEqual([
      'alpha:reviewer',
      'zeta:implementer',
    ]);
    expect(body.items.every((item) => item.configuration === null)).toBe(true);
    expect(body.attribution.requestedOnly[0]?.model).toBe('not-observed');
    expectNoRanking(body);
  });

  it('sorts by a requested column without inventing a ranking field', () => {
    const rows = [
      record({ observedModel: 'alpha', accepted: false, sessionId: 'sess-a' }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000e2',
        observedModel: 'zeta',
        accepted: true,
        sessionId: 'sess-z',
      }),
    ];
    const body = ok<InsightsResponse>(handleModels({ sort: 'acceptedSlices', dir: 'desc' }, deps({ records: rows })));
    if (body.route !== 'models') throw new Error('route');
    expect(body.items.map((item) => item.observedModel)).toEqual(['zeta', 'alpha']);
    expect(handleModels({ sort: 'bestModel' }, deps()).status).toBe(400);
  });

  it('leaves tokens per accepted slice null unless every accepted slice is fully attributable', () => {
    const blank = ok<InsightsResponse>(handleModels({}, deps({ records: [record()], facts: null })));
    if (blank.route !== 'models') throw new Error('route');
    expect(blank.items[0]?.tokensPerAcceptedSlice).toBeNull();
    expect(blank.partial).toBe(false);
    expect(blank.coverage.find((entry) => entry.source === 'tokens')?.state).toBe('unsupported');

    const shared = ok<InsightsResponse>(handleModels({}, deps({
      records: [
        record({ sessionId: 'same', sliceId: 'S-shared-1' }),
        record({ recordId: '00000000-0000-0000-0000-0000000000f2', sessionId: 'same', sliceId: 'S-shared-2' }),
      ],
      facts: reader([event({ sessionId: 'same', tokens: { input: 10, output: 1, cacheRead: null, cacheWrite: null, reasoning: null, total: 10 } })]),
    })));
    if (shared.route !== 'models') throw new Error('route');
    expect(shared.items[0]?.tokensPerAcceptedSlice).toBeNull();
  });

  it('reports a median elapsed time and a small-sample flag under five rated slices', () => {
    const rows = [
      record({
        sliceId: 'S-m1',
        startedAt: '2026-10-03T12:00:00.000Z',
        acceptedAt: '2026-10-03T12:00:01.000Z',
      }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000g2',
        sliceId: 'S-m2',
        sessionId: 'sess-2',
        startedAt: '2026-10-03T12:00:00.000Z',
        acceptedAt: '2026-10-03T12:00:03.000Z',
      }),
    ];
    const body = ok<InsightsResponse>(handleModels({}, deps({ records: rows })));
    if (body.route !== 'models') throw new Error('route');
    expect(body.items[0]?.elapsedMedianMs).toBe(2000);
    expect(body.items[0]?.comparableRated).toBe(2);
    expect(body.items[0]?.smallSample).toBe(true);
    expect(body.items[0]?.quality?.overall).toBe(5);
    expect(body.items[0]?.quality?.judgment).toBe('pm');
    expect(body.items[0]?.quality?.rubricVersion).toBe(1);
  });

  it('does not let a provider failure count as a comparable model sample', () => {
    const rows = [1, 2, 3, 4, 5].map((n) => record({
      recordId: `00000000-0000-0000-0000-00000000010${n}`,
      sessionId: `sess-${n}`,
      failureAttribution: 'provider',
    }));
    const body = ok<InsightsResponse>(handleModels({}, deps({ records: rows })));
    if (body.route !== 'models') throw new Error('route');
    expect(body.items[0]?.comparableRated).toBe(0);
    expect(body.items[0]?.sampleCount).toBe(5);
    expect(body.items[0]?.smallSample).toBe(true);
    expect(body.items[0]?.quality).toBeNull();
  });

  it('maps role=worker onto implementer and matches observed model only', () => {
    const rows = [
      record({ role: 'implementer', observedModel: 'grok-4' }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000h2',
        role: 'reviewer',
        observedModel: 'grok-4',
        sessionId: 'sess-r',
      }),
    ];
    const body = ok<InsightsResponse>(handleModels({ role: 'worker', model: 'requested-name' }, deps({ records: rows })));
    if (body.route !== 'models') throw new Error('route');
    expect(body.items).toHaveLength(0);
    expect(body.query.role).toBe('implementer');
    const kept = ok<InsightsResponse>(handleModels({ role: 'PM', model: 'grok-4' }, deps({ records: rows })));
    if (kept.route !== 'models') throw new Error('route');
    expect(kept.items).toHaveLength(0);
    const workers = ok<InsightsResponse>(handleModels({ role: 'worker' }, deps({ records: rows })));
    if (workers.route !== 'models') throw new Error('route');
    expect(workers.items.map((item) => item.role)).toEqual(['implementer']);
  });
});

describe('GET /insights/work', () => {
  it('returns chronology with null git fields and no action payload', () => {
    const body = ok<InsightsWorkResponse>(handleWork({}, deps({ records: [record()] })));
    const item = body.items[0];
    expect(item?.sourceCommits).toBeNull();
    expect(item?.changedFiles).toBeNull();
    expect(item?.additions).toBeNull();
    expect(item?.deletions).toBeNull();
    expect(item?.fileKinds).toBeNull();
    expect(item?.baseSha).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(item?.sessionId).toBe('sess-1');
    expect(body.partial).toBe(false);
    expect(body.coverage.find((entry) => entry.source === 'git')?.state).toBe('unsupported');
    expectNoRanking(body);
    expect(JSON.stringify(body)).not.toMatch(/merge button|reset button|accept button/i);
  });

  it('filters by seat without treating the seat as a person across projects', () => {
    const rows = [
      record({ projectKey: 'alpha', seatId: 'w8', summary: 'alpha' }),
      record({
        recordId: '00000000-0000-0000-0000-0000000000i2',
        projectKey: 'beta',
        seatId: 'w8',
        summary: 'beta',
        sessionId: 'sess-b',
      }),
    ];
    const body = ok<InsightsWorkResponse>(handleWork({ project: 'all', seat: 'w8' }, deps({
      projects: ['alpha', 'beta'],
      records: rows,
    })));
    expect(body.total).toBe(2);
    expect(body.items.map((item) => item.projectKey).sort()).toEqual(['alpha', 'beta']);
  });
});

describe('GET /insights/usage', () => {
  it('does not load scores or report zero tokens for an unsupported harness', () => {
    const harness = deps({
      facts: reader([event({
        harness: 'muse',
        observedModel: 'muse-default',
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
        unsupportedReasons: { tokens: 'no usage envelope' },
      })]),
    });
    const body = ok<InsightsUsageResponse>(handleUsage({}, harness));
    expect(harness.loadScores).not.toHaveBeenCalled();
    expect(body.tokens.total).toBeNull();
    expect(body.tokens.input).toBeNull();
    expect(body.observedEvents).toBe(0);
    expect(body.partial).toBe(true);
    expect(body.cost).toEqual({
      kind: 'unavailable',
      amount: null,
      currency: null,
      priceSourceDate: null,
      reason: 'No price source is stored on usage facts. Known charges and estimates are not invented.',
    });
    expect(body.subscriptionNote).toBe('Subscription usage percentages are quota metrics, not slice tokens or dollars.');
    expect(body.harnessCoverage[0]?.supported).toEqual([]);
    expectNoRanking(body);
  });

  it('keeps cache read beside input and does not fold it into the total', () => {
    const body = ok<InsightsUsageResponse>(handleUsage({}, deps({ facts: reader([event()]) })));
    expect(body.tokens).toEqual({
      input: 100,
      output: 10,
      cacheRead: 40,
      cacheWrite: null,
      reasoning: null,
      total: 100,
    });
    expect(body.partial).toBe(false);
  });

  it('separates requested, unknown, and unassigned usage', () => {
    const events = [
      event({ eventId: 'a', projectKey: 'alpha', tokens: { input: 3, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 3 } }),
      event({
        eventId: 'u',
        projectKey: null,
        observedModel: 'grok-4',
        tokens: { input: 7, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 7 },
      }),
      event({
        eventId: 'r',
        projectKey: 'alpha',
        observedModel: null,
        requestedModel: 'requested-only-model',
        tokens: { input: 4, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 4 },
      }),
      event({
        eventId: 'n',
        projectKey: 'alpha',
        observedModel: null,
        requestedModel: null,
        tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null },
      }),
    ];
    const all = ok<InsightsUsageResponse>(handleUsage({ project: 'all' }, deps({
      projects: ['alpha'],
      facts: reader(events),
    })));
    expect(all.tokens.total).toBe(3);
    expect(all.unassigned.events).toBe(1);
    expect(all.unassigned.tokens.total).toBe(7);
    expect(all.requestedSeparate.total).toBe(4);
    expect(all.byModel.map((row) => row.observedModel)).toEqual(['grok-4']);
    const one = ok<InsightsUsageResponse>(handleUsage({ project: 'alpha' }, deps({
      projects: ['alpha'],
      current: 'alpha',
      facts: reader(events),
    })));
    expect(one.unassigned.events).toBeNull();
    expect(one.tokens.total).toBe(3);
    expect(JSON.stringify(one.unassigned.tokens)).not.toContain(':7');
  });

  it('buckets days in UTC and collapses duplicate event ids', () => {
    const late = event({
      eventId: 'late',
      recordedAt: '2026-10-03T23:30:00-05:00',
      tokens: { input: 1, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 1 },
    });
    const body = ok<InsightsUsageResponse>(handleUsage({}, deps({ facts: reader([late]) })));
    expect(body.byDay[0]?.day).toBe('2026-10-04');
    const dup = ok<InsightsUsageResponse>(handleUsage({}, deps({
      facts: reader([
        event({ eventId: 'same', tokens: { input: 5, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 5 } }),
        event({ eventId: 'same', tokens: { input: 9, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 9 } }),
      ]),
    })));
    expect(dup.tokens.total).toBe(5);
    expect(dup.partial).toBe(true);
  });

  it('does not leak a facts-store exception', () => {
    const result = handleUsage({}, deps({
      facts: {
        query: () => {
          throw new Error('C:\\Users\\dev\\usage-facts.jsonl');
        },
        getStats: () => ({ totalEvents: 0, tornLines: 0, lastRecordedAt: null }),
      },
    }));
    expect(result.status).toBe(500);
    expect(JSON.stringify(result.body)).not.toContain('dev');
    expect(result.body).toEqual({ error: 'facts store failed' });
  });

  it('reports a real zero only when the provider sent zero', () => {
    const body = ok<InsightsUsageResponse>(handleUsage({}, deps({
      facts: reader([event({
        tokens: { input: 0, output: 0, cacheRead: null, cacheWrite: null, reasoning: null, total: 0 },
      })]),
    })));
    expect(body.tokens.total).toBe(0);
    expect(body.observedEvents).toBe(1);
    expect(body.partial).toBe(false);
  });

  it('drops facts that belong to another project even if the reader returns them', () => {
    const body = ok<InsightsUsageResponse>(handleUsage({ project: 'alpha' }, deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      facts: reader([
        event({ eventId: 'a', projectKey: 'alpha', tokens: { input: 2, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 2 } }),
        event({ eventId: 'b', projectKey: 'beta', tokens: { input: 9, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: 9 } }),
      ]),
    })));
    expect(body.tokens.total).toBe(2);
  });
});

describe('GET /insights/quality', () => {
  it('labels scores as PM judgment and leaves a null dimension null', () => {
    const body = ok<InsightsQualityResponse>(handleQuality({}, deps({
      records: [record({
        scores: { correctness: null, validation: 4, maintainability: 4, scope: 4, reporting: 4 },
      })],
    })));
    expect(body.items[0]?.scores.correctness).toBeNull();
    expect(body.items[0]?.overall).toBeNull();
    expect(body.items[0]?.judgment).toBe('pm');
    expect(body.items[0]?.rubricVersion).toBe(1);
    expect(JSON.stringify(body.items[0]?.scores)).not.toContain('0');
    expect(body.summary.smallSample).toBe(true);
    expect(body.summary.dimensionMeans).toBeNull();
  });

  it('weights a complete score 40/20/20/10/10 and excludes separated failures from the mean', () => {
    const rated = record({
      scores: { correctness: 5, validation: 1, maintainability: 1, scope: 1, reporting: 1 },
    });
    const provider = record({
      recordId: '00000000-0000-0000-0000-0000000000j2',
      sessionId: 'sess-p',
      failureAttribution: 'provider',
      scores: { correctness: 1, validation: 1, maintainability: 1, scope: 1, reporting: 1 },
      summary: 'provider outage',
    });
    const body = ok<InsightsQualityResponse>(handleQuality({ limit: '1' }, deps({ records: [rated, provider] })));
    expect(body.items).toHaveLength(1);
    expect(body.total).toBe(2);
    expect(body.summary.comparableRated).toBe(1);
    expect(body.summary.dimensionMeans?.overall).toBe(2.6);
    expect(body.summary.dimensionMeans?.judgment).toBe('pm');
    expect(body.summary.separatedFailureCount).toBe(1);
    const providerRow = ok<InsightsQualityResponse>(handleQuality({ offset: '1', limit: '1' }, deps({
      records: [rated, provider],
    }))).items[0];
    expect(providerRow?.countsTowardModelQuality).toBe(false);
    expect(providerRow?.overall).toBe(1);
  });

  it('keeps the small-sample flag false once five comparable slices exist, including off-page', () => {
    const rows = [1, 2, 3, 4, 5].map((n) => record({
      recordId: `00000000-0000-0000-0000-00000000020${n}`,
      sliceId: `S-${n}`,
      sessionId: `sess-${n}`,
      recordedAt: `2026-10-0${n}T12:00:00.000Z`,
    }));
    const body = ok<InsightsQualityResponse>(handleQuality({ limit: '1' }, deps({ records: rows })));
    expect(body.summary.comparableRated).toBe(5);
    expect(body.summary.smallSample).toBe(false);
    expect(body.items[0]?.smallSample).toBe(false);
  });
});

describe('insights correction bounds', () => {
  function counted(total: number | null): InsightsFactsEvent['tokens'] {
    return { input: total, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total };
  }

  it('counts five attempts of one slice as one slice and keeps the attempt total', () => {
    const rows = [1, 2, 3, 4, 5].map((n) => record({
      recordId: `00000000-0000-0000-0000-00000000030${n}`,
      sliceId: 'S-same',
      attempt: n,
      sessionId: `sess-${n}`,
      recordedAt: `2026-10-0${n}T12:00:00.000Z`,
    }));
    const overview = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: rows })));
    expect(overview.acceptedSlices).toBe(1);
    expect(overview.reviewedAttempts).toBe(5);
    expect(overview.comparableRated).toBe(1);
    expect(overview.smallSample).toBe(true);
    const quality = ok<InsightsQualityResponse>(handleQuality({}, deps({ records: rows })));
    expect(quality.summary.comparableRated).toBe(1);
    expect(quality.summary.smallSample).toBe(true);
    expect(quality.items.every((item) => item.smallSample)).toBe(true);
    expect(quality.total).toBe(5);
    const models = ok<InsightsResponse>(handleModels({}, deps({ records: rows.slice(0, 2) })));
    if (models.route !== 'models') throw new Error('route');
    expect(models.items[0]?.comparableRated).toBe(1);
    expect(models.items[0]?.acceptedSlices).toBe(1);
    expect(models.items[0]?.sampleCount).toBe(2);
    expect(models.items[0]?.smallSample).toBe(true);
  });

  it('keeps a project filter from counting another project as unregistered', () => {
    const facts = storeReader([
      event({ eventId: 'alpha', projectKey: 'alpha', tokens: counted(2) }),
      event({ eventId: 'rogue', projectKey: 'rogue-project', tokens: counted(50) }),
    ]);
    const body = ok<InsightsUsageResponse>(handleUsage({ project: 'alpha' }, deps({
      projects: ['alpha'],
      current: 'alpha',
      facts,
    })));
    expect(facts.calls[0]).toMatchObject({ projectKey: 'alpha' });
    expect(facts.calls[0]?.seatId).toBeUndefined();
    expect(facts.calls[0]?.limit).toBeUndefined();
    expect(body.tokens.total).toBe(2);
    expect(body.partial).toBe(false);
    expect(body.coverage.find((entry) => entry.source === 'unregistered-projects')).toBeUndefined();
    expect(body.coverage.find((entry) => entry.source === 'facts')).toMatchObject({ state: 'ok' });
    expect(JSON.stringify(body.tokens)).not.toContain('50');
    expect(JSON.stringify(body)).not.toContain('rogue-project');

    const onlyRogue = storeReader([event({ eventId: 'rogue', projectKey: 'rogue-project', tokens: counted(50) })]);
    const empty = ok<InsightsUsageResponse>(handleUsage({ project: 'alpha' }, deps({
      projects: ['alpha'],
      current: 'alpha',
      facts: onlyRogue,
    })));
    expect(empty.tokens.total).toBeNull();
    expect(empty.partial).toBe(false);
    expect(empty.coverage.find((entry) => entry.source === 'facts')).toMatchObject({
      state: 'empty',
      reason: 'No usage facts in this scope.',
    });
    expect(empty.coverage.find((entry) => entry.source === 'unregistered-projects')).toBeUndefined();
  });

  it('passes seat and project together and keeps totals past the display page', () => {
    const seated = storeReader([event({ projectKey: 'alpha', seatId: 'w1', tokens: counted(3) })]);
    const seatBody = ok<InsightsUsageResponse>(handleUsage({ project: 'alpha', seat: 'w1' }, deps({
      projects: ['alpha'],
      current: 'alpha',
      facts: seated,
    })));
    expect(seated.calls[0]).toMatchObject({
      projectKey: 'alpha',
      seatId: 'w1',
    });
    expect(seated.calls[0]?.limit).toBeUndefined();
    expect(seatBody.tokens.total).toBe(3);

    const events = Array.from({ length: INSIGHTS_LIMIT_MAX + 5 }, (_, index) => event({
      eventId: `cap-${index}`,
      recordedAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(),
      tokens: counted(1),
    }));
    const facts = storeReader(events);
    const page = ok<InsightsUsageResponse>(handleUsage({ limit: '1' }, deps({ facts })));
    expect(facts.calls[0]?.limit).toBeUndefined();
    expect(page.query.limit).toBe(1);
    expect(page.tokens.total).toBe(INSIGHTS_LIMIT_MAX + 5);
    expect(page.observedEvents).toBe(INSIGHTS_LIMIT_MAX + 5);
    expect(page.byDay).toHaveLength(1);
    expect(page.dayTotal).toBe(1);
    expect(page.partial).toBe(false);
    expect(page.coverage.find((entry) => entry.source === 'facts')).toMatchObject({ state: 'ok' });
  });

  it('normalizes offset bounds to UTC before the lexical facts query', () => {
    const facts = storeReader([event({
      recordedAt: '2026-10-03T12:00:00.000Z',
      tokens: counted(8),
    })]);
    const body = ok<InsightsUsageResponse>(handleUsage({
      range: 'custom',
      since: '2026-10-03T13:00:00+02:00',
      until: '2026-10-03T15:00:00+02:00',
    }, deps({ facts })));
    expect(body.query.since).toBe('2026-10-03T11:00:00.000Z');
    expect(body.query.until).toBe('2026-10-03T13:00:00.000Z');
    expect(facts.calls[0]?.since).toBe('2026-10-03T11:00:00.000Z');
    expect(facts.calls[0]?.until).toBe('2026-10-03T13:00:00.000Z');
    expect(body.tokens.total).toBe(8);
  });

  it('treats an all-null token event as incomplete coverage and keeps a real zero', () => {
    const missing = ok<InsightsUsageResponse>(handleUsage({}, deps({
      facts: reader([event({ tokens: counted(null) })]),
    })));
    expect(missing.tokens.total).toBeNull();
    expect(missing.partial).toBe(true);
    expect(missing.coverage.find((entry) => entry.source === 'facts')?.state).not.toBe('ok');
  });

  it('joins facts to scores when a score-only filter is set and says so on the echo', () => {
    const keep = event({ eventId: 'keep', sessionId: 'sess-keep', tokens: counted(4) });
    const drop = event({ eventId: 'drop', sessionId: 'sess-drop', tokens: counted(9) });
    const joined = deps({
      records: [record({ sessionId: 'sess-keep', role: 'implementer' })],
      facts: reader([keep, drop]),
    });
    const usage = ok<InsightsUsageResponse>(handleUsage({ role: 'worker' }, joined));
    expect(joined.loadScores).toHaveBeenCalled();
    expect(usage.tokens.total).toBe(4);
    expect(usage.query.filterApplicability).toEqual({ scores: 'applied', facts: 'joined-to-scores' });

    const openDeps = deps({ facts: reader([keep, drop]) });
    const open = ok<InsightsUsageResponse>(handleUsage({}, openDeps));
    expect(openDeps.loadScores).not.toHaveBeenCalled();
    expect(open.tokens.total).toBe(13);
    expect(open.query.filterApplicability).toEqual({ scores: 'not-this-route', facts: 'applied' });

    const workFacts = storeReader([event()]);
    const work = ok<InsightsWorkResponse>(handleWork({ role: 'worker' }, deps({ records: [record()], facts: workFacts })));
    expect(workFacts.calls).toHaveLength(0);
    expect(work.query.filterApplicability).toEqual({ scores: 'applied', facts: 'not-this-route' });

    const overview = ok<InsightsOverviewResponse>(handleOverview({ category: 'feature' }, deps({
      records: [record({ sessionId: 'sess-keep', category: 'feature' })],
      facts: reader([keep, drop]),
    })));
    expect(overview.observedTokens).toBe(4);
    expect(overview.query.filterApplicability).toEqual({ scores: 'applied', facts: 'joined-to-scores' });

    const models = ok<InsightsResponse>(handleModels({ difficulty: 'medium', confidence: 'observed' }, deps({
      records: [record()],
    })));
    expect(models.query.filterApplicability).toEqual({ scores: 'applied', facts: 'joined-to-scores' });
  });

  it('rejects an oversized raw query before field parsing and still accepts every known field', () => {
    expect(handleOverview(`model=${'a'.repeat(400)}`, deps())).toEqual({
      status: 400,
      body: { error: 'query is too large' },
    });
    expect(handleOverview('x'.repeat(2_049), deps())).toEqual({
      status: 400,
      body: { error: 'query is too large' },
    });
    expect(handleOverview(Array.from({ length: 16 }, (_, index) => `f${index}=1`).join('&'), deps())).toEqual({
      status: 400,
      body: { error: 'query has too many fields' },
    });
    expect(handleOverview({ model: 'a'.repeat(320) }, deps())).toEqual({
      status: 400,
      body: { error: 'query is too large' },
    });
    const many: Record<string, string> = {};
    for (let index = 0; index < 16; index += 1) many[`f${index}`] = '1';
    expect(handleOverview(many, deps())).toEqual({
      status: 400,
      body: { error: 'query has too many fields' },
    });
    const fifteen = [
      'project=meridian',
      'seat=w1',
      'harness=grok',
      'model=grok-4',
      'role=worker',
      'category=feature',
      'difficulty=medium',
      'confidence=observed',
      'since=2026-10-01T00:00:00.000Z',
      'until=2026-10-04T00:00:00.000Z',
      'range=custom',
      'limit=10',
      'offset=0',
      'sort=recordedAt',
      'dir=desc',
    ].join('&');
    expect(fifteen.split('&')).toHaveLength(15);
    const accepted = ok<InsightsOverviewResponse>(handleOverview(fifteen, deps({ records: [record()] })));
    expect(accepted.query.seat).toBe('w1');
    expect(accepted.query.role).toBe('implementer');
    expect(accepted.query.limit).toBe(10);
    expect(accepted.reviewedAttempts).toBe(1);
  });

  it('omits quality prose and keeps the numeric summary', () => {
    const body = ok<InsightsQualityResponse>(handleQuality({}, deps({
      records: [record({
        summary: 'PROMPT-LEAK-MARKER',
        limitations: ['/opt/agent/private.env'],
      })],
    })));
    const packed = JSON.stringify(body);
    expect(packed).not.toContain('PROMPT-LEAK-MARKER');
    expect(packed).not.toContain('private.env');
    expect(packed).not.toContain('good');
    expect(body.items[0]).not.toHaveProperty('summary');
    expect(body.items[0]).not.toHaveProperty('scoreRationale');
    expect(body.items[0]).not.toHaveProperty('limitations');
    expect(body.summary.comparableRated).toBe(1);
  });
});

describe('insights correction 2', () => {
  function counted(total: number | null): InsightsFactsEvent['tokens'] {
    return { input: total, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total };
  }

  it('does not echo an untrusted session id or model name', () => {
    const leaked = record({
      sessionId: '/opt/agent/private.env',
      observedModel: 'PROMPT-LEAK-MARKER',
      requestedModel: '/opt/agent/private.env',
      launchedModel: 'PROMPT-LEAK-MARKER',
      taskId: '/opt/agent/private.env',
      seatId: 'w1',
    });
    const work = ok<InsightsWorkResponse>(handleWork({}, deps({ records: [leaked] })));
    const item = work.items[0];
    expect(item?.sessionId).toBeNull();
    expect(item?.observedModel).toBeNull();
    expect(item?.requestedModel).toBeNull();
    expect(item?.launchedModel).toBeNull();
    expect(item?.taskId).toBeNull();
    expect(item?.seatId).toBe('w1');
    expect(item?.sliceId).toBe('S-1');
    const packedWork = JSON.stringify(work);
    expect(packedWork).not.toContain('PROMPT-LEAK-MARKER');
    expect(packedWork).not.toContain('private.env');
    expect(packedWork).not.toContain('/opt/');

    const overview = ok<InsightsOverviewResponse>(handleOverview({}, deps({ records: [leaked] })));
    const models = ok<InsightsResponse>(handleModels({}, deps({ records: [leaked] })));
    const quality = ok<InsightsQualityResponse>(handleQuality({}, deps({ records: [leaked] })));
    for (const body of [overview, models, quality]) {
      const packed = JSON.stringify(body);
      expect(packed).not.toContain('PROMPT-LEAK-MARKER');
      expect(packed).not.toContain('private.env');
      expect(packed).not.toContain('/opt/');
    }
    expect(overview.modelContribution).toEqual([]);
    expect(overview.reviewedAttempts).toBe(1);

    const usage = ok<InsightsUsageResponse>(handleUsage({}, deps({
      facts: reader([event({
        observedModel: 'PROMPT-LEAK-MARKER',
        harness: 'PROMPT-LEAK-MARKER',
        sessionId: '/opt/agent/private.env',
        requestedModel: '/opt/agent/private.env',
        tokens: counted(6),
      })]),
    })));
    expect(usage.tokens.total).toBe(6);
    expect(usage.byModel).toEqual([]);
    expect(usage.harnessCoverage).toEqual([]);
    const packedUsage = JSON.stringify(usage);
    expect(packedUsage).not.toContain('PROMPT-LEAK-MARKER');
    expect(packedUsage).not.toContain('private.env');
    expect(packedUsage).not.toContain('/opt/');
  });

  it('excludes an unregistered project when the scope is every registered project', () => {
    const facts = storeReader([
      event({ eventId: 'alpha', projectKey: 'alpha', tokens: counted(2) }),
      event({ eventId: 'rogue', projectKey: 'rogue-project', tokens: counted(50) }),
    ]);
    const body = ok<InsightsUsageResponse>(handleUsage({ project: 'all' }, deps({
      projects: ['alpha'],
      current: 'alpha',
      facts,
    })));
    expect(facts.calls[0]?.projectKey).toBeUndefined();
    expect(facts.calls[0]?.seatId).toBeUndefined();
    expect(body.query.scope).toBe('all-registered');
    expect(body.tokens.total).toBe(2);
    expect(body.partial).toBe(true);
    expect(body.coverage.find((entry) => entry.source === 'unregistered-projects')).toMatchObject({
      state: 'partial',
      sampleCount: 1,
      reason: 'Usage from projects that are not registered was excluded.',
    });
    expect(JSON.stringify(body)).not.toContain('rogue-project');
    expect(JSON.stringify(body.tokens)).not.toContain('50');
  });

  it('counts the same slice id in two registered projects as two slices', () => {
    const alpha = record({
      recordId: '00000000-0000-0000-0000-0000000000a1',
      projectKey: 'alpha',
      sliceId: 'S-1',
    });
    const beta = record({
      recordId: '00000000-0000-0000-0000-0000000000b9',
      projectKey: 'beta',
      sliceId: 'S-1',
    });
    const body = ok<InsightsOverviewResponse>(handleOverview({ project: 'all' }, deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      records: [alpha, beta],
    })));
    expect(body.query.scope).toBe('all-registered');
    expect(body.reviewedAttempts).toBe(2);
    expect(body.acceptedSlices).toBe(2);
    expect(body.comparableRated).toBe(2);
  });
});

describe('insights scope is applied before the display cap', () => {
  function counted(total: number): InsightsFactsEvent['tokens'] {
    return { input: total, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total };
  }

  function stamped(index: number): string {
    return new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString();
  }

  it('keeps one late project match when earlier facts belong to other projects', () => {
    const noise = Array.from({ length: 205 }, (_, index) => event({
      eventId: `other-${index}`,
      projectKey: 'beta',
      seatId: 'w9',
      recordedAt: stamped(index),
      tokens: counted(9),
    }));
    const hit = event({
      eventId: 'hit-project',
      projectKey: 'alpha',
      seatId: 'w2',
      recordedAt: '2026-10-02T00:00:00.000Z',
      tokens: counted(7),
    });
    const facts = storeReader([...noise, hit]);
    const body = ok<InsightsUsageResponse>(handleUsage({ project: 'alpha' }, deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      facts,
    })));
    expect(body.tokens.total).toBe(7);
    expect(body.observedEvents).toBe(1);
    expect(body.partial).toBe(false);
    expect(JSON.stringify(body)).not.toContain('beta');
    const overview = ok<InsightsOverviewResponse>(handleOverview({ project: 'alpha' }, deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      facts: storeReader([...noise, hit]),
    })));
    expect(overview.observedTokens).toBe(7);
    expect(overview.observedEvents).toBe(1);
  });

  it('keeps one late seat match when the seat filter is used without a project', () => {
    const noise = Array.from({ length: 205 }, (_, index) => event({
      eventId: `seat-${index}`,
      projectKey: 'meridian',
      seatId: 'w9',
      recordedAt: stamped(index),
      tokens: counted(4),
    }));
    const hit = event({
      eventId: 'hit-seat',
      projectKey: 'meridian',
      seatId: 'w2',
      recordedAt: '2026-10-02T00:00:00.000Z',
      tokens: counted(6),
    });
    const body = ok<InsightsUsageResponse>(handleUsage({ project: 'all', seat: 'w2' }, deps({
      facts: storeReader([...noise, hit]),
    })));
    expect(body.tokens.total).toBe(6);
    expect(body.observedEvents).toBe(1);
    expect(body.query.seat).toBe('w2');
    expect(body.partial).toBe(false);
  });

  it('keeps one late model match instead of letting earlier models fill the read', () => {
    const noise = Array.from({ length: 205 }, (_, index) => event({
      eventId: `model-${index}`,
      observedModel: 'other-model',
      recordedAt: stamped(index),
      tokens: counted(3),
    }));
    const hit = event({
      eventId: 'hit-model',
      observedModel: 'grok-target',
      recordedAt: '2026-10-02T00:00:00.000Z',
      tokens: counted(8),
    });
    const body = ok<InsightsUsageResponse>(handleUsage({ model: 'grok-target' }, deps({
      facts: storeReader([...noise, hit]),
    })));
    expect(body.tokens.total).toBe(8);
    expect(body.observedEvents).toBe(1);
    expect(body.partial).toBe(false);
    expect(JSON.stringify(body)).not.toContain('other-model');
  });

  it('counts every qualifying fact when the display page is capped', () => {
    const events = Array.from({ length: INSIGHTS_LIMIT_MAX + 5 }, (_, index) => event({
      eventId: `all-${index}`,
      recordedAt: stamped(index),
      tokens: counted(1),
    }));
    const body = ok<InsightsUsageResponse>(handleUsage({ limit: '1' }, deps({
      facts: storeReader(events),
    })));
    expect(body.query.limit).toBe(1);
    expect(body.byDay).toHaveLength(1);
    expect(body.observedEvents).toBe(INSIGHTS_LIMIT_MAX + 5);
    expect(body.tokens.total).toBe(INSIGHTS_LIMIT_MAX + 5);
    expect(body.partial).toBe(false);
    expect(body.coverage.find((entry) => entry.source === 'facts')).toMatchObject({ state: 'ok' });
  });

  it('skips invalid rows without dropping a later valid fact', () => {
    const noise = Array.from({ length: 205 }, (_, index) => event({
      eventId: `bad-${index}`,
      recordedAt: 'not-a-time',
      tokens: counted(9),
    }));
    const hit = event({
      eventId: 'hit-valid',
      recordedAt: '2026-10-02T00:00:00.000Z',
      tokens: counted(5),
    });
    const body = ok<InsightsUsageResponse>(handleUsage({}, deps({
      facts: storeReader([...noise, hit]),
    })));
    expect(body.tokens.total).toBe(5);
    expect(body.observedEvents).toBe(1);
    expect(body.partial).toBe(true);
    expect(JSON.stringify(body)).not.toContain('not-a-time');
  });

  it('joins a late fact to a score filter when earlier sessions do not match', () => {
    const noise = Array.from({ length: 205 }, (_, index) => event({
      eventId: `join-${index}`,
      sessionId: `sess-other-${index}`,
      recordedAt: stamped(index),
      tokens: counted(9),
    }));
    const hit = event({
      eventId: 'hit-join',
      sessionId: 'sess-keep',
      recordedAt: '2026-10-02T00:00:00.000Z',
      tokens: counted(4),
    });
    const body = ok<InsightsUsageResponse>(handleUsage({ role: 'worker' }, deps({
      records: [record({ sessionId: 'sess-keep', role: 'implementer' })],
      facts: storeReader([...noise, hit]),
    })));
    expect(body.tokens.total).toBe(4);
    expect(body.observedEvents).toBe(1);
    expect(body.query.filterApplicability.facts).toBe('joined-to-scores');
  });

  it('still reports a torn facts source as partial when the matching fact is present', () => {
    const body = ok<InsightsUsageResponse>(handleUsage({}, deps({
      facts: storeReader([event({ tokens: counted(3) })], 1),
    })));
    expect(body.tokens.total).toBe(3);
    expect(body.partial).toBe(true);
    expect(body.coverage.find((entry) => entry.source === 'facts')?.state).toBe('partial');
  });
});

describe('insights identity and partial facts coverage', () => {
  function counted(total: number): InsightsFactsEvent['tokens'] {
    return { input: total, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total };
  }

  function stamped(index: number): string {
    return new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString();
  }

  function stored(over: Partial<UsageEvent> & Pick<UsageEvent, 'eventId' | 'recordedAt'>): UsageEvent {
    return {
      harness: 'grok',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      observedModel: 'grok-4',
      requestedModel: 'grok-4',
      cwd: null,
      projectKey: 'meridian',
      seatId: 'w1',
      tokens: counted(4),
      rawUnits: 'tokens',
      sourceFile: 'sample.jsonl',
      sourceOffset: 0,
      ...over,
    };
  }

  it('counts offset and whole-second facts inside a UTC window through the real store', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'routes-instant-'));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      store.appendEvents([
        stored({ eventId: 'offset-inside', recordedAt: '2026-10-03T14:00:00+02:00', tokens: counted(3) }),
        stored({ eventId: 'zulu-inside', recordedAt: '2026-10-03T12:00:00Z', tokens: counted(5) }),
        stored({ eventId: 'offset-outside', recordedAt: '2026-10-03T12:00:00+02:00', tokens: counted(9) }),
      ]);
      const body = ok<InsightsUsageResponse>(handleUsage({
        range: 'custom',
        since: '2026-10-03T11:59:59Z',
        until: '2026-10-03T12:00:00Z',
      }, deps({ facts: store })));
      expect(body.tokens.total).toBe(8);
      expect(body.observedEvents).toBe(2);
      expect(body.partial).toBe(false);
      const raw = readFileSync(store.filePath, 'utf8');
      expect(raw).toContain('2026-10-03T14:00:00+02:00');
      expect(raw).toContain('2026-10-03T12:00:00Z');
      expect(raw).not.toContain('2026-10-03T12:00:00.000Z');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not join another project, harness, or seat onto one assessment, including past the display cap', () => {
    const noise = Array.from({ length: INSIGHTS_LIMIT_MAX + 5 }, (_, index) => event({
      eventId: `noise-${index}`,
      projectKey: 'alpha',
      harness: 'grok',
      seatId: 'w1',
      sessionId: `sess-noise-${index}`,
      recordedAt: stamped(index),
      tokens: counted(9),
    }));
    const otherProject = event({
      eventId: 'beta',
      projectKey: 'beta',
      harness: 'grok',
      seatId: 'w1',
      sessionId: 'sess-native',
      recordedAt: '2026-10-02T00:00:01.000Z',
      tokens: counted(10),
    });
    const otherHarness = event({
      eventId: 'codex',
      projectKey: 'alpha',
      harness: 'codex',
      seatId: 'w1',
      sessionId: 'sess-native',
      recordedAt: '2026-10-02T00:00:02.000Z',
      tokens: counted(100),
    });
    const otherSeat = event({
      eventId: 'seat-w2',
      projectKey: 'alpha',
      harness: 'grok',
      seatId: 'w2',
      sessionId: 'sess-native',
      recordedAt: '2026-10-02T00:00:03.000Z',
      tokens: counted(1000),
    });
    const otherModel = event({
      eventId: 'other-model',
      projectKey: 'alpha',
      harness: 'grok',
      seatId: 'w1',
      sessionId: 'sess-native',
      observedModel: 'other-model',
      recordedAt: '2026-10-02T00:00:04.000Z',
      tokens: counted(7),
    });
    const unknownSeat = event({
      eventId: 'unseated',
      projectKey: 'alpha',
      harness: 'grok',
      seatId: null,
      sessionId: 'sess-native',
      recordedAt: '2026-10-02T00:00:05.000Z',
      tokens: counted(8),
    });
    const match = event({
      eventId: 'match',
      projectKey: 'alpha',
      harness: 'grok',
      seatId: 'w1',
      sessionId: 'sess-native',
      observedModel: 'grok-4',
      recordedAt: '2026-10-02T00:00:06.000Z',
      tokens: counted(1),
    });
    const events = [...noise, otherProject, otherHarness, otherSeat, otherModel, unknownSeat, match];
    const assessment = record({
      projectKey: 'alpha',
      harness: 'grok',
      seatId: 'w1',
      sessionId: 'sess-native',
      observedModel: 'grok-4',
      role: 'implementer',
      accepted: true,
    });
    const harness = deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      records: [assessment],
      facts: storeReader(events),
    });
    const usage = ok<InsightsUsageResponse>(handleUsage({ project: 'all', role: 'worker' }, harness));
    expect(usage.tokens.total).toBe(8);
    expect(usage.observedEvents).toBe(2);
    expect(usage.partial).toBe(false);
    expect(JSON.stringify(usage)).not.toContain('codex');

    const models = ok<InsightsResponse>(handleModels({ project: 'all' }, deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      records: [assessment],
      facts: storeReader(events),
    })));
    if (models.route !== 'models') throw new Error('route');
    expect(models.items[0]?.tokensPerAcceptedSlice).toBe(1);
    expect(models.partial).toBe(false);
    expect(models.coverage.find((entry) => entry.source === 'tokens')?.state).toBe('ok');

    const unknownScore = record({
      recordId: '00000000-0000-0000-0000-0000000000aa',
      projectKey: 'alpha',
      harness: 'grok',
      seatId: null,
      sessionId: 'sess-native',
      role: 'implementer',
    });
    const unknown = ok<InsightsUsageResponse>(handleUsage({ project: 'all', role: 'worker' }, deps({
      projects: ['alpha', 'beta'],
      current: 'alpha',
      records: [unknownScore],
      facts: storeReader([match]),
    })));
    expect(unknown.tokens.total).toBeNull();
    expect(unknown.observedEvents).toBe(0);
  });

  it('does not report a complete model efficiency metric from a torn facts file', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'routes-torn-'));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      store.appendEvents([stored({
        eventId: 'valid-4',
        recordedAt: '2026-10-03T12:00:00.000Z',
        tokens: counted(4),
      })]);
      appendFileSync(store.filePath, 'not-json\n{"eventId":\n', 'utf8');
      const facts = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      expect(facts.getStats().tornLines).toBe(2);

      const usage = ok<InsightsUsageResponse>(handleUsage({}, deps({ facts })));
      expect(usage.tokens.total).toBe(4);
      expect(usage.partial).toBe(true);
      expect(usage.coverage.find((entry) => entry.source === 'facts')?.state).toBe('partial');

      const models = ok<InsightsResponse>(handleModels({}, deps({
        records: [record()],
        facts,
      })));
      if (models.route !== 'models') throw new Error('route');
      expect(models.items[0]?.tokensPerAcceptedSlice).toBeNull();
      expect(models.partial).toBe(true);
      expect(models.coverage.find((entry) => entry.source === 'tokens')).toMatchObject({
        state: 'partial',
        reason: 'Some usage facts were incomplete, duplicated, or torn. Tokens per accepted slice stay blank.',
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('withholds the model efficiency metric when facts rows are skipped or duplicated', () => {
    const skipped = ok<InsightsResponse>(handleModels({}, deps({
      records: [record()],
      facts: reader([
        event({ eventId: 'bad-time', recordedAt: 'not-a-time', tokens: counted(9) }),
        event({ eventId: 'good', tokens: counted(4) }),
      ]),
    })));
    if (skipped.route !== 'models') throw new Error('route');
    expect(skipped.items[0]?.tokensPerAcceptedSlice).toBeNull();
    expect(skipped.partial).toBe(true);
    expect(skipped.coverage.find((entry) => entry.source === 'tokens')?.state).toBe('partial');

    const duplicated = ok<InsightsResponse>(handleModels({}, deps({
      records: [record()],
      facts: reader([
        event({ eventId: 'same', tokens: counted(4) }),
        event({ eventId: 'same', tokens: counted(9) }),
      ]),
    })));
    if (duplicated.route !== 'models') throw new Error('route');
    expect(duplicated.items[0]?.tokensPerAcceptedSlice).toBeNull();
    expect(duplicated.partial).toBe(true);
    expect(duplicated.coverage.find((entry) => entry.source === 'tokens')?.state).toBe('partial');
  });
});

describe('trusted registry identity', () => {
  const workers = [{ projectKey: 'meridian', id: 'meridian-w8', number: 8 }];
  const identity = { workers };

  function claudeRecord(over: Partial<ModelPerformanceRecord> = {}): ModelPerformanceRecord {
    return record({
      harness: 'claude',
      seatId: 'meridian-w8',
      sessionId: 'sess-1',
      observedModel: 'claude-test',
      ...over,
    });
  }

  function claudeFact(over: Partial<InsightsFactsEvent> = {}): InsightsFactsEvent {
    return event({
      eventId: 'claude-evt-1',
      harness: 'claude',
      seatId: 'meridian-w8',
      sessionId: 'sess-1',
      observedModel: 'claude-test',
      requestedModel: null,
      projectKey: 'meridian',
      tokens: { input: 40, output: 2, cacheRead: null, cacheWrite: null, reasoning: null, total: 42 },
      ...over,
    });
  }

  it('returns identical scoped totals for a canonical worker id and its w-number alias', () => {
    const rec = claudeRecord();
    const fact = claudeFact();
    const withId = { ...deps({ records: [rec], facts: reader([fact]) }), identity };
    const canonical = ok<InsightsUsageResponse>(handleUsage({ role: 'implementer', seat: 'meridian-w8' }, withId));
    const aliased = ok<InsightsUsageResponse>(handleUsage({ role: 'implementer', seat: 'w8' }, withId));
    expect(canonical.tokens.total).toBe(42);
    expect(canonical.observedEvents).toBe(1);
    expect(aliased.tokens).toEqual(canonical.tokens);
    expect(aliased.observedEvents).toBe(1);

    const overviewAlias = ok<InsightsOverviewResponse>(handleOverview({ seat: 'w8' }, withId));
    expect(overviewAlias.acceptedSlices).toBe(1);
    expect(overviewAlias.observedTokens).toBe(42);

    const noId = ok<InsightsUsageResponse>(
      handleUsage({ role: 'implementer', seat: 'w8' }, deps({ records: [rec], facts: reader([fact]) })),
    );
    expect(noId.observedEvents).toBe(0);
    expect(noId.tokens.total).toBeNull();
  });

  it('fails a duplicated numeric alias closed while the canonical id still works', () => {
    const rec = claudeRecord();
    const fact = claudeFact();
    const ambiguous = {
      ...deps({ records: [rec], facts: reader([fact]) }),
      identity: { workers: [...workers, { projectKey: 'meridian', id: 'meridian-w8x', number: 8 }] },
    };
    const alias = ok<InsightsUsageResponse>(handleUsage({ role: 'implementer', seat: 'w8' }, ambiguous));
    expect(alias.observedEvents).toBe(0);
    expect(alias.tokens.total).toBeNull();
    const canonical = ok<InsightsUsageResponse>(handleUsage({ role: 'implementer', seat: 'meridian-w8' }, ambiguous));
    expect(canonical.tokens.total).toBe(42);
  });

  it('rejects cross-project aliases, foreign ids, and prefix lookalikes', () => {
    const rec = claudeRecord();
    const fact = claudeFact();
    const foreign = {
      ...deps({ records: [rec], facts: reader([fact]) }),
      identity: { workers: [{ projectKey: 'other', id: 'other-w8', number: 8 }] },
    };
    for (const seat of ['w8', 'other-w8', 'garbage-w8', 'meridian-w8-extra']) {
      const res = ok<InsightsUsageResponse>(handleUsage({ role: 'implementer', seat }, foreign));
      expect(res.observedEvents).toBe(0);
    }
    const lookalike = ok<InsightsUsageResponse>(
      handleUsage({ role: 'implementer', seat: 'garbage-w8' }, { ...deps({ records: [rec], facts: reader([fact]) }), identity }),
    );
    expect(lookalike.observedEvents).toBe(0);
  });

  it('reports unknown identity for an untagged codex session and leaves raw bytes unchanged', () => {
    const rec = record({
      harness: 'codex',
      seatId: 'meridian-w8',
      sessionId: 'pty-uuid-1',
      observedModel: null,
      usageRefs: [],
    });
    const fact = event({
      eventId: 'codex-evt-1',
      harness: 'codex',
      seatId: 'meridian-w8',
      sessionId: 'native-abc',
      observedModel: null,
      requestedModel: null,
      projectKey: 'meridian',
      tokens: { input: 90, output: 10, cacheRead: null, cacheWrite: null, reasoning: null, total: 100 },
    });
    const before = JSON.stringify(rec);
    const res = ok<InsightsUsageResponse>(
      handleUsage({ role: 'implementer' }, { ...deps({ records: [rec], facts: reader([fact]) }), identity }),
    );
    expect(res.coverage).toContainEqual(expect.objectContaining({ source: 'usage-identity', state: 'unsupported' }));
    expect(res.observedEvents).toBe(0);
    expect(res.tokens.total).toBeNull();
    expect(JSON.stringify(rec)).toBe(before);
  });

  it('joins an explicitly verified native codex association without guessing model identity', () => {
    const rec = record({
      harness: 'Codex',
      seatId: 'w8',
      sessionId: 'pty-uuid-1',
      observedModel: null,
      usageRefs: [{ kind: 'native-session', sessionId: 'native-abc', evidence: 'pm-note-1' }],
    });
    const fact = event({
      eventId: 'codex-evt-1',
      harness: 'codex',
      seatId: 'meridian-w8',
      sessionId: 'native-abc',
      observedModel: 'codex-native-model',
      requestedModel: null,
      projectKey: 'meridian',
      tokens: { input: 90, output: 10, cacheRead: null, cacheWrite: null, reasoning: null, total: 100 },
    });
    const before = JSON.stringify(rec);
    const res = ok<InsightsUsageResponse>(
      handleUsage({ role: 'implementer' }, { ...deps({ records: [rec], facts: reader([fact]) }), identity }),
    );
    expect(res.tokens.total).toBe(100);
    expect(res.observedEvents).toBe(1);
    expect(res.coverage.some((entry) => entry.source === 'usage-identity' && entry.state === 'unsupported')).toBe(false);
    expect(res.byModel.map((row) => row.observedModel)).toEqual(['codex-native-model']);
    expect(JSON.parse(before).observedModel).toBeNull();
    expect(JSON.stringify(rec)).toBe(before);
  });

  it('does not qualify malformed or over-permissive usage refs', () => {
    const fact = event({
      eventId: 'codex-evt-1',
      harness: 'codex',
      seatId: 'meridian-w8',
      sessionId: 'native-abc',
      projectKey: 'meridian',
      tokens: { input: 90, output: 10, cacheRead: null, cacheWrite: null, reasoning: null, total: 100 },
    });
    const candidates: unknown[][] = [
      [{ sessionId: 'native-abc' }],
      [{ kind: 'native-session', sessionId: 'native-abc', evidence: 'pm-note-1', extra: true }],
      [{ kind: 'other', sessionId: 'native-abc', evidence: 'pm-note-1' }],
      ['native-abc'],
    ];
    for (const usageRefs of candidates) {
      const rec = record({ harness: 'codex', seatId: 'meridian-w8', sessionId: 'pty-uuid-1', usageRefs });
      const res = ok<InsightsUsageResponse>(
        handleUsage({ role: 'implementer' }, { ...deps({ records: [rec], facts: reader([fact]) }), identity }),
      );
      expect(res.observedEvents).toBe(0);
      expect(res.coverage).toContainEqual(expect.objectContaining({ source: 'usage-identity', state: 'unsupported' }));
    }
  });

  it('keeps matching session strings from cross-joining across projects, harnesses, and seats', () => {
    const rec = claudeRecord();
    const sameSessionOtherProject = claudeFact({ eventId: 'x-project', projectKey: 'other' });
    const sameSessionOtherHarness = claudeFact({ eventId: 'x-harness', harness: 'codex' });
    const sameSessionOtherSeat = claudeFact({ eventId: 'x-seat', seatId: 'meridian-w9' });
    const res = ok<InsightsUsageResponse>(handleUsage(
      { project: 'all', role: 'implementer' },
      {
        ...deps({ records: [rec], facts: reader([sameSessionOtherProject, sameSessionOtherHarness, sameSessionOtherSeat]), projects: ['meridian', 'other'] }),
        identity,
      },
    ));
    expect(res.observedEvents).toBe(0);
    expect(res.tokens.total).toBeNull();
  });
});
