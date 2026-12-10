/** Insights view builders: overview, models (with model items, their sort and contributions), work, usage and quality. */
import type { ModelPerformanceRecord } from './records.js';
import { roundHalfEven } from './aggregate.js';
import type {
  InsightsModelContribution,
  InsightsModelItem,
  InsightsModelsResponse,
  InsightsOverviewResponse,
  InsightsQualityItem,
  InsightsQualityResponse,
  InsightsTokenTotals,
  InsightsUsageResponse,
  InsightsWorkResponse,
} from "../../../../shared/contracts/insights.js";
import {
  type CleanEvent,
  CONFIG_REASON,
  COST_REASON,
  type FactsRead,
  INSIGHTS_LIMIT_MAX,
  INSIGHTS_SMALL_SAMPLE_BELOW,
  type InsightsDeps,
  type InsightsIdentity,
  type NormalizedQuery,
  SEND_BACK_REASON,
  SEPARATED,
  SUBSCRIPTION_NOTE,
  TOKEN_FIELDS,
} from './contract.js';
import { echoOf, scoreFiltersActive } from './filters.js';
import { loadFacts, loadScores } from './facts-read.js';
import {
  acceptedSliceCount,
  addGap,
  attemptedSliceCount,
  attributionOf,
  comparableSlices,
  compareNullable,
  countsTowardModelQuality,
  describeFacts,
  durationMs,
  emptyTokens,
  factsIncomplete,
  firstPassStats,
  gitGap,
  groupBy,
  harnessCoverage,
  isStale,
  meansOf,
  median,
  noteIdentity,
  observedGroups,
  openStrip,
  overallOf,
  page,
  publicId,
  requiredId,
  requiredTime,
  safeEvidence,
  scoreGaps,
  scorePartial,
  sessionCount,
  sortRecords,
  storeFactsPartial,
  sumTokens,
  tokensPerAccepted,
  toWorkItem,
  turnCount,
  usable,
  usageGroup,
  utcDay,
  withJoinedFacts,
} from './measures.js';

function buildModelItems(records: readonly ModelPerformanceRecord[], facts: FactsRead, identity?: InsightsIdentity): InsightsModelItem[] {
  const items: InsightsModelItem[] = [];
  for (const group of observedGroups(records)) {
    const observedModel = publicId(group.observedModel);
    const harness = publicId(group.harness);
    if (!observedModel || !harness) continue;
    const comparable = comparableSlices(group.records);
    const pass = firstPassStats(group.records);
    const durations = group.records
      .map(durationMs)
      .filter((value): value is number => value !== null);
    items.push({
      observedModel,
      harness,
      role: group.role,
      configuration: null,
      acceptedSlices: acceptedSliceCount(group.records),
      attemptedSlices: attemptedSliceCount(group.records),
      reviewRoles: [group.role],
      firstPassRate: pass.rate,
      firstPassKnown: pass.known,
      quality: meansOf(comparable),
      sendBacks: group.records.reduce((sum, record) => sum + record.sendBacks, 0),
      takeovers: group.records.filter((record) => record.pmTakeover).length,
      tokensPerAcceptedSlice: tokensPerAccepted(group.records, facts, identity),
      elapsedMedianMs: median(durations),
      sampleCount: group.records.length,
      comparableRated: comparable.length,
      smallSample: comparable.length < INSIGHTS_SMALL_SAMPLE_BELOW,
    });
  }
  return items;
}

function sortModels(items: readonly InsightsModelItem[], query: NormalizedQuery): InsightsModelItem[] {
  const value = (item: InsightsModelItem): string | number | null => {
    switch (query.sort) {
      case 'harness': return item.harness;
      case 'role': return item.role;
      case 'acceptedSlices': return item.acceptedSlices;
      case 'attemptedSlices': return item.attemptedSlices;
      case 'firstPassRate': return item.firstPassRate;
      case 'sendBacks': return item.sendBacks;
      case 'takeovers': return item.takeovers;
      case 'comparableRated': return item.comparableRated;
      case 'elapsedMedianMs': return item.elapsedMedianMs;
      case 'tokensPerAcceptedSlice': return item.tokensPerAcceptedSlice;
      case 'sampleCount': return item.sampleCount;
      case 'observedModel':
      default: return `${item.observedModel}\u0000${item.harness}\u0000${item.role}`;
    }
  };
  return items.slice().sort((a, b) => {
    const primary = compareNullable(value(a), value(b), query.dir);
    if (primary !== 0) return primary;
    return `${a.observedModel}\u0000${a.harness}\u0000${a.role}`.localeCompare(
      `${b.observedModel}\u0000${b.harness}\u0000${b.role}`,
    );
  });
}

function contributions(records: readonly ModelPerformanceRecord[]): {
  rows: InsightsModelContribution[];
  total: number;
} {
  const groups = observedGroups(records).flatMap((group) => {
    const observedModel = publicId(group.observedModel);
    const harness = publicId(group.harness);
    return observedModel && harness ? [{ ...group, observedModel, harness }] : [];
  });
  const observedAccepted = groups.reduce(
    (sum, group) => sum + acceptedSliceCount(group.records),
    0,
  );
  const rows = groups.map((group) => {
    const accepted = acceptedSliceCount(group.records);
    const comparable = comparableSlices(group.records).length;
    return {
      observedModel: group.observedModel,
      harness: group.harness,
      role: group.role,
      acceptedSlices: accepted,
      attemptedSlices: attemptedSliceCount(group.records),
      shareOfObservedAccepted: observedAccepted > 0 ? roundHalfEven(accepted / observedAccepted, 4) : null,
      comparableRated: comparable,
      smallSample: comparable < INSIGHTS_SMALL_SAMPLE_BELOW,
    };
  });
  return { rows, total: rows.length };
}

function familyTokens(events: readonly CleanEvent[], family: CleanEvent['family']): InsightsTokenTotals {
  return sumTokens(events.filter((event) => event.family === family)).totals;
}

export function buildOverview(query: NormalizedQuery, deps: InsightsDeps): InsightsOverviewResponse {
  const scores = loadScores(deps, query);
  const facts = withJoinedFacts(loadFacts(deps, query), scores, query, deps.identity);
  const comparable = comparableSlices(scores.records);
  const pass = firstPassStats(scores.records);
  const durations = scores.records.map(durationMs).filter((value): value is number => value !== null);
  const chart = contributions(scores.records);
  const shown = chart.rows.slice(0, INSIGHTS_LIMIT_MAX);
  const work = sortRecords(scores.records, { ...query, sort: query.sort, dir: query.dir });
  const observed = usable(facts.events.filter((event) => event.family === 'observed' && event.projectKey !== null));
  const unassignedObserved = facts.events.filter((event) => event.family === 'observed' && event.projectKey === null);
  const observedSum = sumTokens(observed);
  const requestedSum = sumTokens(facts.events.filter((event) => event.family === 'requested'));
  const unknownSum = sumTokens(facts.events.filter((event) => event.family === 'unknown'));
  const fullyBlocked = facts.events.filter((event) => TOKEN_FIELDS.every((field) => event.blocked.has(field)));
  const strip = openStrip();
  scoreGaps(strip, scores);
  gitGap(strip);
  const identityPartial = scoreFiltersActive(query) ? noteIdentity(strip, scores.records, deps.identity) : false;
  const tokenGap = observedSum.gap || requestedSum.gap || unknownSum.gap || fullyBlocked.length > 0 || factsIncomplete(facts, facts.events);
  describeFacts(strip, facts, tokenGap);
  addGap(strip, 'cost', 'unsupported', null, COST_REASON);
  addGap(strip, 'configuration', 'unsupported', null, CONFIG_REASON);
  if (query.scope === 'all-registered' && unassignedObserved.length > 0) {
    addGap(strip, 'unassigned', 'ok', unassignedObserved.length, 'Unassigned usage is excluded from observed project tokens.');
  }
  const stamps = [
    ...scores.records.map((record) => record.recordedAt),
    ...facts.events.map((event) => event.recordedAt),
  ];
  return {
    schema: 'meridian-insights/v1',
    route: 'overview',
    generatedAt: query.now.toISOString(),
    query: echoOf(query, 'overview'),
    acceptedSlices: acceptedSliceCount(scores.records),
    reviewedAttempts: scores.records.length,
    firstPassAccepted: pass.accepted,
    firstPassKnown: pass.known,
    firstPassRate: pass.rate,
    observedTokens: observedSum.totals.total,
    observedEvents: facts.available ? observed.length : null,
    requestedTokens: requestedSum.totals.total,
    unknownTokens: unknownSum.totals.total,
    elapsedWorkMs: durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null,
    elapsedSampleCount: durations.length,
    uniqueNonMergeCommits: null,
    comparableRated: comparable.length,
    smallSample: comparable.length < INSIGHTS_SMALL_SAMPLE_BELOW,
    coverage: strip.coverage,
    unsupported: strip.unsupported,
    attribution: attributionOf(scores.records),
    modelContribution: shown,
    contributionTotal: chart.total,
    recentWork: page(work, query).map(toWorkItem),
    total: scores.records.length,
    partial: scorePartial(scores) || !facts.available || tokenGap || facts.unregistered > 0 || identityPartial,
    stale: isStale(query, stamps),
  };
}

export function buildModels(query: NormalizedQuery, deps: InsightsDeps): InsightsModelsResponse {
  const scores = loadScores(deps, query);
  const facts = withJoinedFacts(loadFacts(deps, query), scores, query, deps.identity);
  const items = sortModels(buildModelItems(scores.records, facts, deps.identity), query);
  const strip = openStrip();
  scoreGaps(strip, scores);
  const factsPartial = storeFactsPartial(facts);
  const needsTokens = items.some((item) => item.acceptedSlices > 0 && item.tokensPerAcceptedSlice === null);
  if (!facts.available) {
    addGap(strip, 'tokens', 'unsupported', null, 'Facts store is unavailable. Tokens per accepted slice stay blank.');
  } else if (factsPartial) {
    addGap(strip, 'tokens', 'partial', facts.events.length, 'Some usage facts were incomplete, duplicated, or torn. Tokens per accepted slice stay blank.');
  } else if (needsTokens) {
    addGap(strip, 'tokens', 'unsupported', null, 'Tokens per accepted slice stay blank unless every accepted slice has its own session and a provider total.');
  } else {
    addGap(strip, 'tokens', items.length === 0 ? 'empty' : 'ok', items.length, null);
  }
  addGap(strip, 'configuration', 'unsupported', null, CONFIG_REASON);
  const identityPartial = noteIdentity(strip, scores.records, deps.identity);
  const stamps = scores.records.map((record) => record.recordedAt);
  return {
    schema: 'meridian-insights/v1',
    route: 'models',
    generatedAt: query.now.toISOString(),
    query: echoOf(query, 'models'),
    items: page(items, query),
    total: items.length,
    attribution: attributionOf(scores.records),
    coverage: strip.coverage,
    unsupported: strip.unsupported,
    partial: scorePartial(scores) || factsPartial || identityPartial,
    stale: isStale(query, stamps),
  };
}

export function buildWork(query: NormalizedQuery, deps: InsightsDeps): InsightsWorkResponse {
  const scores = loadScores(deps, query);
  const ordered = sortRecords(scores.records, query);
  const strip = openStrip();
  scoreGaps(strip, scores);
  gitGap(strip);
  addGap(strip, 'send-backs', 'unsupported', null, SEND_BACK_REASON);
  return {
    schema: 'meridian-insights/v1',
    route: 'work',
    generatedAt: query.now.toISOString(),
    query: echoOf(query, 'work'),
    items: page(ordered, query).map(toWorkItem),
    total: ordered.length,
    coverage: strip.coverage,
    unsupported: strip.unsupported,
    partial: scorePartial(scores),
    stale: isStale(query, scores.records.map((record) => record.recordedAt)),
  };
}

export function buildUsage(query: NormalizedQuery, deps: InsightsDeps): InsightsUsageResponse {
  const scores = scoreFiltersActive(query) ? loadScores(deps, query) : null;
  const facts = scores ? withJoinedFacts(loadFacts(deps, query), scores, query, deps.identity) : loadFacts(deps, query);
  const assigned = facts.events.filter((event) => event.family === 'observed' && event.projectKey !== null);
  const unassignedEvents = facts.events.filter((event) => event.family === 'observed' && event.projectKey === null);
  const usableAssigned = usable(assigned);
  const summed = sumTokens(usableAssigned);
  const turns = turnCount(usableAssigned);
  const fullyBlocked = facts.events.filter((event) => TOKEN_FIELDS.every((field) => event.blocked.has(field)));
  const dayGroups = [...groupBy(usableAssigned, (event) => publicId(utcDay(event.recordedMs))).entries()]
    .sort((a, b) => compareNullable(a[0], b[0], query.dir))
    .map(([day, events]) => usageGroup(day, day, events, {
      observedModel: null,
      harness: null,
      projectKey: null,
      day,
    }));
  const modelGroups = [...groupBy(usableAssigned, (event) => {
    const model = publicId(event.observedModel);
    const harness = publicId(event.harness);
    return model && harness ? JSON.stringify([model, harness]) : null;
  }).entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, events]) => {
      const sample = events[0];
      const model = publicId(sample?.observedModel ?? null);
      const harness = publicId(sample?.harness ?? null);
      const label = model && harness ? `${model} · ${harness}` : key;
      return usageGroup(key, label, events, {
        observedModel: model,
        harness,
        projectKey: null,
        day: null,
      });
    });
  const projectGroups = [...groupBy(usableAssigned, (event) => publicId(event.projectKey)).entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([projectKey, events]) => usageGroup(projectKey, projectKey, events, {
      observedModel: null,
      harness: null,
      projectKey,
      day: null,
    }));
  const strip = openStrip();
  const gap = summed.gap || turns.gap || fullyBlocked.length > 0 || factsIncomplete(facts, facts.events);
  describeFacts(strip, facts, gap);
  const identityPartial = scores ? noteIdentity(strip, scores.records, deps.identity) : false;
  addGap(strip, 'cost', 'unsupported', null, COST_REASON);
  if (query.scope === 'project') {
    addGap(strip, 'unassigned', 'unsupported', null, 'Unassigned usage is reported only for all registered projects.');
  }
  const shownModels = modelGroups.slice(0, INSIGHTS_LIMIT_MAX);
  const shownProjects = projectGroups.slice(0, INSIGHTS_LIMIT_MAX);
  return {
    schema: 'meridian-insights/v1',
    route: 'usage',
    generatedAt: query.now.toISOString(),
    query: echoOf(query, 'usage'),
    tokens: summed.totals,
    observedEvents: facts.available ? usableAssigned.length : null,
    sessions: sessionCount(usableAssigned),
    turns: turns.turns,
    byDay: page(dayGroups, query),
    dayTotal: dayGroups.length,
    byModel: shownModels,
    modelTotal: modelGroups.length,
    byProject: shownProjects,
    projectTotal: projectGroups.length,
    unassigned: query.scope === 'all-registered'
      ? { events: unassignedEvents.length, tokens: sumTokens(usable(unassignedEvents)).totals }
      : { events: null, tokens: emptyTokens() },
    harnessCoverage: harnessCoverage(facts.events),
    requestedSeparate: familyTokens(facts.events, 'requested'),
    unknownSeparate: familyTokens(facts.events, 'unknown'),
    cost: {
      kind: 'unavailable',
      amount: null,
      currency: null,
      priceSourceDate: null,
      reason: COST_REASON,
    },
    subscriptionNote: SUBSCRIPTION_NOTE,
    coverage: strip.coverage,
    unsupported: strip.unsupported,
    total: dayGroups.length,
    partial: !facts.available || gap || facts.unregistered > 0 || identityPartial,
    stale: isStale(query, facts.events.map((event) => event.recordedAt)),
  };
}

export function buildQuality(query: NormalizedQuery, deps: InsightsDeps): InsightsQualityResponse {
  const scores = loadScores(deps, query);
  const comparable = comparableSlices(scores.records);
  const pass = firstPassStats(comparable);
  const groupCounts = new Map<string, number>();
  for (const record of comparable) {
    const key = JSON.stringify([record.observedModel, record.harness, record.role]);
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }
  const ordered = sortRecords(scores.records, query);
  const items = ordered.map((record): InsightsQualityItem => {
    const counts = countsTowardModelQuality(record);
    const key = JSON.stringify([record.observedModel, record.harness, record.role]);
    const groupSize = groupCounts.get(key) ?? 0;
    return {
      recordId: requiredId(record.recordId),
      projectKey: requiredId(record.projectKey),
      sliceId: requiredId(record.sliceId),
      attempt: record.attempt,
      role: record.role,
      category: requiredId(record.category),
      difficulty: requiredId(record.difficulty),
      observedModel: publicId(record.observedModel),
      requestedModel: publicId(record.requestedModel),
      modelConfidence: record.modelConfidence,
      scores: {
        correctness: record.scores.correctness,
        validation: record.scores.validation,
        maintainability: record.scores.maintainability,
        scope: record.scores.scope,
        reporting: record.scores.reporting,
      },
      rubricVersion: 1,
      judgment: 'pm',
      overall: overallOf(record),
      firstPass: record.firstPass,
      sendBacks: record.sendBacks,
      pmTakeover: record.pmTakeover,
      failureAttribution: record.failureAttribution,
      countsTowardModelQuality: counts,
      reviewer: {
        agent: publicId(record.reviewer.agent),
        harness: publicId(record.reviewer.harness),
        model: publicId(record.reviewer.model),
      },
      evidence: safeEvidence(record.evidence),
      recordedAt: requiredTime(record.recordedAt),
      smallSample: !counts || groupSize < INSIGHTS_SMALL_SAMPLE_BELOW,
    };
  });
  const strip = openStrip();
  scoreGaps(strip, scores);
  addGap(strip, 'send-backs', 'unsupported', null, SEND_BACK_REASON);
  const separated = scores.records.filter((record) => SEPARATED.has(record.failureAttribution)).length;
  if (separated > 0) {
    addGap(strip, 'model-quality', 'ok', comparable.length, 'Provider, infrastructure, and PM spec or review failures are excluded from the model-quality mean.');
  }
  return {
    schema: 'meridian-insights/v1',
    route: 'quality',
    generatedAt: query.now.toISOString(),
    query: echoOf(query, 'quality'),
    items: page(items, query),
    total: items.length,
    summary: {
      comparableRated: comparable.length,
      smallSample: comparable.length < INSIGHTS_SMALL_SAMPLE_BELOW,
      dimensionMeans: meansOf(comparable),
      firstPassRate: pass.rate,
      firstPassKnown: pass.known,
      sendBacks: scores.records.reduce((sum, record) => sum + record.sendBacks, 0),
      takeovers: scores.records.filter((record) => record.pmTakeover).length,
      separatedFailureCount: separated,
    },
    coverage: strip.coverage,
    unsupported: strip.unsupported,
    partial: scorePartial(scores),
    stale: isStale(query, scores.records.map((record) => record.recordedAt)),
  };
}
