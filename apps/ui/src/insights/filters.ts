import type { InsightsQueryParams } from "../transport/insights";

export type InsightsTab = "overview" | "models" | "work" | "usage" | "quality";

export const INSIGHTS_TABS: readonly InsightsTab[] = [
  "overview",
  "models",
  "work",
  "usage",
  "quality",
];

export interface InsightsFilterState {
  readonly project: string;
  readonly seat: string;
  readonly harness: string;
  readonly model: string;
  readonly role: "" | "worker" | "reviewer" | "pm";
  readonly category: string;
  readonly difficulty: string;
  readonly confidence: string;
  readonly range: "7d" | "30d" | "custom" | "all";
  readonly since: string;
  readonly until: string;
  readonly sort: string;
  readonly dir: "asc" | "desc";
  readonly limit: number;
  readonly offset: number;
}

/** The screen opens on the last 30 days. The API's own default, when range is omitted, is all. */
export function defaultInsightsFilters(currentProjectKey: string): InsightsFilterState {
  return {
    project: currentProjectKey,
    seat: "",
    harness: "",
    model: "",
    role: "",
    category: "",
    difficulty: "",
    confidence: "",
    range: "30d",
    since: "",
    until: "",
    sort: "",
    dir: "desc",
    limit: 50,
    offset: 0,
  };
}

/** Query string for the open tab. Empty controls are omitted. Custom dates travel only for a custom range. */
export function toInsightsQuery(filters: InsightsFilterState): InsightsQueryParams {
  return {
    project: filters.project,
    range: filters.range,
    ...(filters.seat ? { seat: filters.seat } : {}),
    ...(filters.harness ? { harness: filters.harness } : {}),
    ...(filters.model ? { model: filters.model } : {}),
    ...(filters.role ? { role: filters.role } : {}),
    ...(filters.category ? { category: filters.category } : {}),
    ...(filters.difficulty ? { difficulty: filters.difficulty } : {}),
    ...(filters.confidence ? { confidence: filters.confidence } : {}),
    ...(filters.range === "custom" && filters.since ? { since: filters.since } : {}),
    ...(filters.range === "custom" && filters.until ? { until: filters.until } : {}),
    ...(filters.sort ? { sort: filters.sort, dir: filters.dir } : {}),
    limit: filters.limit,
    offset: filters.offset,
  };
}
