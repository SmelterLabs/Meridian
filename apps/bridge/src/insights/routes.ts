/**
 * Pure Insights handlers. They return {status, body} and do not read the
 * filesystem, bind HTTP, or import the PM-owned facts store. Callers inject
 * the score loader, a facts reader shaped like FactsStore.query/getStats,
 * and a clock. There is no best-model field.
 *
 * This file holds the HTTP handlers and re-exports the public surface. The
 * rest is beside it: contract.ts (types, limits, route table), filters.ts
 * (query parsing), facts-read.ts (loading and joining scores and facts),
 * measures.ts (shared measures) and summaries.ts (the view builders).
 */
import type { InsightsRouteName } from "../../../../shared/contracts/insights.js";
import { INSIGHTS_ROUTE_TABLE, type InsightsDeps, type InsightsHttpResult } from './contract.js';
import { parseQuery, toHttpError } from './filters.js';
import { buildModels, buildOverview, buildQuality, buildUsage, buildWork } from './summaries.js';
export {
  INSIGHTS_LIMIT_DEFAULT,
  INSIGHTS_LIMIT_MAX,
  INSIGHTS_OFFSET_MAX,
  INSIGHTS_SMALL_SAMPLE_BELOW,
  INSIGHTS_STALE_AFTER_MS,
  INSIGHTS_ROUTE_TABLE,
} from './contract.js';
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
  InsightsErrorBody,
  InsightsHttpResult,
  InsightsScoreLoad,
  InsightsFactsEvent,
  InsightsFactsStats,
  InsightsFactsQuery,
  InsightsFactsReader,
  InsightsWorkerRef,
  InsightsIdentity,
  InsightsDeps,
} from './contract.js';

function dispatch(route: InsightsRouteName, query: unknown, deps: InsightsDeps): InsightsHttpResult {
  try {
    const parsed = parseQuery(query, deps, route);
    if (route === 'overview') return { status: 200, body: buildOverview(parsed, deps) };
    if (route === 'models') return { status: 200, body: buildModels(parsed, deps) };
    if (route === 'work') return { status: 200, body: buildWork(parsed, deps) };
    if (route === 'usage') return { status: 200, body: buildUsage(parsed, deps) };
    return { status: 200, body: buildQuality(parsed, deps) };
  } catch (error) {
    return toHttpError(error);
  }
}

export function handleOverview(query: unknown, deps: InsightsDeps): InsightsHttpResult {
  return dispatch('overview', query, deps);
}

export function handleModels(query: unknown, deps: InsightsDeps): InsightsHttpResult {
  return dispatch('models', query, deps);
}

export function handleWork(query: unknown, deps: InsightsDeps): InsightsHttpResult {
  return dispatch('work', query, deps);
}

export function handleUsage(query: unknown, deps: InsightsDeps): InsightsHttpResult {
  return dispatch('usage', query, deps);
}

export function handleQuality(query: unknown, deps: InsightsDeps): InsightsHttpResult {
  return dispatch('quality', query, deps);
}

export function handleInsightsRoute(path: string, query: unknown, deps: InsightsDeps): InsightsHttpResult {
  const match = INSIGHTS_ROUTE_TABLE.find((entry) => entry.path === path);
  if (!match) return { status: 404, body: { error: 'unknown insights route' } };
  return dispatch(match.route, query, deps);
}
