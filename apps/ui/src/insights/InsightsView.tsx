import { useEffect, useRef, useState } from "react";
import type { InsightsQueryParams, InsightsResponse, InsightsRouteName } from "../transport/insights";
import {
  CoverageStrip,
  ModelsPanel,
  OverviewPanel,
  QualityPanel,
  UsagePanel,
  WorkPanel,
  type DrillTarget,
} from "./InsightsPanels";
import { insightsExportFilename, toInsightsCsv, toInsightsJson } from "./export";
import {
  defaultInsightsFilters,
  INSIGHTS_TABS,
  toInsightsQuery,
  type InsightsFilterState,
  type InsightsTab,
} from "./filters";
import "./insights.css";

export interface InsightsProjectOption {
  readonly key: string;
  readonly label: string;
}

export interface InsightsLoader {
  load(route: InsightsRouteName, query: InsightsQueryParams, signal: AbortSignal): Promise<InsightsResponse>;
}

export interface InsightsViewProps {
  readonly loader: InsightsLoader;
  readonly projects: readonly InsightsProjectOption[];
  readonly currentProjectKey: string;
  readonly onExport?: (kind: "csv" | "json", filename: string, body: string) => void;
}

const TAB_LABEL: Record<InsightsTab, string> = {
  overview: "Overview",
  models: "Models",
  work: "Work",
  usage: "Usage",
  quality: "Quality",
};

const CATEGORIES = ["bugfix", "feature", "refactor", "tests", "docs", "investigation", "integration"] as const;
const DIFFICULTIES = ["small", "medium", "large"] as const;
const CONFIDENCE = ["observed", "launch-only", "requested-only", "unknown", "mixed"] as const;

type TextField = "seat" | "harness" | "model" | "since" | "until";

function inputValue(event: { target: EventTarget | null }): string {
  const target = event.target as { value?: unknown } | null;
  return typeof target?.value === "string" ? target.value : "";
}

function isEmpty(body: InsightsResponse): boolean {
  if (body.route === "overview") {
    return body.reviewedAttempts === 0 && body.modelContribution.length === 0 && body.recentWork.length === 0;
  }
  if (body.route === "usage") return body.observedEvents === 0;
  return body.total === 0;
}

function projectChoices(
  projects: readonly InsightsProjectOption[],
  currentProjectKey: string,
): readonly InsightsProjectOption[] {
  const options = [...projects];
  if (currentProjectKey !== "" && currentProjectKey !== "all" && !options.some((option) => option.key === currentProjectKey)) {
    options.unshift({ key: currentProjectKey, label: currentProjectKey });
  }
  if (!options.some((option) => option.key === "all")) {
    options.push({ key: "all", label: "All registered projects" });
  }
  return options;
}

/**
 * Five-tab insights screen. The loader identity is part of the load effect, so pass a stable object.
 * Loads on open, Refresh, tab change, and committed filters. It does not poll.
 */
export function InsightsView({ loader, projects, currentProjectKey, onExport }: InsightsViewProps) {
  const [tab, setTab] = useState<InsightsTab>("overview");
  const [filters, setFilters] = useState<InsightsFilterState>(() => defaultInsightsFilters(currentProjectKey));
  const defaultProjectRef = useRef(currentProjectKey);
  useEffect(() => {
    const previous = defaultProjectRef.current;
    if (previous === currentProjectKey) return;
    defaultProjectRef.current = currentProjectKey;
    setFilters((current) => (current.project === previous ? { ...current, project: currentProjectKey } : current));
  }, [currentProjectKey]);
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<InsightsResponse | null>(null);
  const [exportText, setExportText] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pendingDrill = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setStatus("loading");
    setError(null);
    setData(null);
    setExportText(null);
    let pending: Promise<InsightsResponse>;
    try {
      pending = Promise.resolve(loader.load(tab, toInsightsQuery(filters), controller.signal));
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.then(
      (body) => {
        if (cancelled) return;
        if (body.route !== tab) {
          setStatus("error");
          setError("The insights service returned a different tab.");
          setData(null);
          return;
        }
        setData(body);
        setStatus("ready");
      },
      (err: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        const message = err instanceof Error && err.message ? err.message : "Couldn't load insights.";
        setStatus("error");
        setError(message);
        setData(null);
      },
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [tab, filters, refresh, loader]);

  useEffect(() => {
    if (!pendingDrill.current || status !== "ready" || tab !== "work") return;
    pendingDrill.current = false;
    panelRef.current?.focus();
  }, [status, tab, data]);

  function updateFilters(patch: Partial<InsightsFilterState>) {
    setFilters((prev) => ({ ...prev, ...patch, offset: patch.offset ?? 0 }));
  }

  function commitText(field: TextField, value: string) {
    setFilters((prev) => (prev[field] === value ? prev : { ...prev, [field]: value, offset: 0 }));
  }

  function bindText(field: TextField) {
    return {
      defaultValue: filters[field],
      onKeyDown: (event: { key: string; preventDefault: () => void; target: EventTarget | null }) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        commitText(field, inputValue(event));
      },
      onBlur: (event: { target: EventTarget | null }) => {
        commitText(field, inputValue(event));
      },
    };
  }

  function onTabKey(event: { key: string; preventDefault: () => void }, index: number) {
    const last = INSIGHTS_TABS.length - 1;
    let next = index;
    if (event.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (event.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;
    event.preventDefault();
    const nextTab = INSIGHTS_TABS[next];
    if (!nextTab) return;
    setTab(nextTab);
    tabRefs.current[next]?.focus();
  }

  function drill(target: DrillTarget) {
    const role = target.role === "implementer" ? "worker" : target.role;
    pendingDrill.current = true;
    setFilters((prev) => ({
      ...prev,
      model: target.observedModel,
      harness: target.harness,
      role,
      offset: 0,
    }));
    setTab("work");
    const index = INSIGHTS_TABS.indexOf("work");
    tabRefs.current[index]?.focus();
  }

  function onSort(column: string) {
    setFilters((prev) => ({
      ...prev,
      sort: column,
      dir: prev.sort === column && prev.dir === "asc" ? "desc" : "asc",
      offset: 0,
    }));
  }

  function pageLabel(body: InsightsResponse): string {
    if (body.total === 0) return "Showing 0 of 0";
    const shown =
      body.route === "overview"
        ? body.recentWork.length
        : body.route === "usage"
          ? body.byDay.length
          : body.items.length;
    const start = filters.offset + 1;
    const end = filters.offset + shown;
    return `Showing ${start}-${end} of ${body.total}`;
  }

  function exportAs(kind: "csv" | "json") {
    if (!data) return;
    const body = kind === "csv" ? toInsightsCsv(data) : toInsightsJson(data);
    const filename = insightsExportFilename(data.route, kind);
    setExportText(body);
    onExport?.(kind, filename, body);
  }

  const empty = data !== null && isEmpty(data);
  const choices = projectChoices(projects, currentProjectKey);

  return (
    <div className="insights" aria-busy={status === "loading"}>
      <header className="insights-header">
        <div>
          <h1 className="insights-title">Insights</h1>
          <p className="insights-scope" data-testid="insights-scope">
            Scope: {filters.project === "all" ? "all registered projects" : filters.project} · range {filters.range}
          </p>
          <p className="insights-note">Dates are stored in UTC and shown with the local clock beside them.</p>
        </div>
        <button type="button" data-testid="insights-refresh" onClick={() => setRefresh((value) => value + 1)}>
          Refresh
        </button>
      </header>
      <div className="insights-filters">
        <label className="insights-field">
          Project
          <select
            data-testid="insights-filter-project"
            value={filters.project}
            onChange={(event) => updateFilters({ project: event.target.value })}
          >
            {choices.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="insights-field">
          Range
          <select
            data-testid="insights-filter-range"
            value={filters.range}
            onChange={(event) => updateFilters({ range: event.target.value as InsightsFilterState["range"] })}
          >
            <option value="7d">7 days</option>
            <option value="30d">30 days</option>
            <option value="custom">Custom</option>
            <option value="all">All</option>
          </select>
        </label>
        <label className="insights-field">
          Seat
          <input key={`seat:${filters.seat}`} data-testid="insights-filter-seat" {...bindText("seat")} />
        </label>
        <label className="insights-field">
          Harness
          <input key={`harness:${filters.harness}`} data-testid="insights-filter-harness" {...bindText("harness")} />
        </label>
        <label className="insights-field">
          Model
          <input key={`model:${filters.model}`} data-testid="insights-filter-model" {...bindText("model")} />
        </label>
        <label className="insights-field">
          Role
          <select
            data-testid="insights-filter-role"
            value={filters.role}
            onChange={(event) => updateFilters({ role: event.target.value as InsightsFilterState["role"] })}
          >
            <option value="">Any role</option>
            <option value="worker">Worker</option>
            <option value="reviewer">Reviewer</option>
            <option value="pm">PM</option>
          </select>
        </label>
        <label className="insights-field">
          Category
          <select
            data-testid="insights-filter-category"
            value={filters.category}
            onChange={(event) => updateFilters({ category: event.target.value })}
          >
            <option value="">Any category</option>
            {CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </select>
        </label>
        <label className="insights-field">
          Difficulty
          <select
            data-testid="insights-filter-difficulty"
            value={filters.difficulty}
            onChange={(event) => updateFilters({ difficulty: event.target.value })}
          >
            <option value="">Any difficulty</option>
            {DIFFICULTIES.map((difficulty) => (
              <option key={difficulty} value={difficulty}>
                {difficulty}
              </option>
            ))}
          </select>
        </label>
        <label className="insights-field">
          Confidence
          <select
            data-testid="insights-filter-confidence"
            value={filters.confidence}
            onChange={(event) => updateFilters({ confidence: event.target.value })}
          >
            <option value="">Any confidence</option>
            {CONFIDENCE.map((confidence) => (
              <option key={confidence} value={confidence}>
                {confidence}
              </option>
            ))}
          </select>
        </label>
        {filters.range === "custom" ? (
          <>
            <label className="insights-field">
              Since
              <input key={`since:${filters.since}`} data-testid="insights-filter-since" {...bindText("since")} />
            </label>
            <label className="insights-field">
              Until
              <input key={`until:${filters.until}`} data-testid="insights-filter-until" {...bindText("until")} />
            </label>
          </>
        ) : null}
      </div>
      <div className="insights-tabs" role="tablist" aria-label="Insights">
        {INSIGHTS_TABS.map((name, index) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={`insights-tab-${name}`}
            className="insights-tab"
            data-testid={`insights-tab-${name}`}
            aria-selected={tab === name}
            tabIndex={tab === name ? 0 : -1}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            onClick={() => setTab(name)}
            onKeyDown={(event) => onTabKey(event, index)}
          >
            {TAB_LABEL[name]}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`insights-tab-${tab}`} tabIndex={-1} ref={panelRef} data-testid="insights-panel">
        {status === "loading" ? <p role="status">Loading insights…</p> : null}
        {status === "error" ? (
          <div className="insights-banner insights-error" role="alert">
            <p>{error}</p>
            <button type="button" onClick={() => setRefresh((value) => value + 1)}>
              Try again
            </button>
          </div>
        ) : null}
        {status === "ready" && data ? (
          <>
            {data.stale ? (
              <p className="insights-banner insights-stale" data-testid="insights-stale" role="status">
                These figures are more than a day behind the clock.
              </p>
            ) : null}
            {data.partial ? (
              <p className="insights-banner insights-partial" data-testid="insights-partial" role="status">
                Some records or metrics are incomplete. See the coverage strip.
              </p>
            ) : null}
            {empty ? <p data-testid="insights-empty">Nothing matches these filters.</p> : null}
            {!empty && data.route === "overview" ? <OverviewPanel body={data} onDrill={drill} /> : null}
            {!empty && data.route === "models" ? <ModelsPanel body={data} onDrill={drill} onSort={onSort} /> : null}
            {!empty && data.route === "work" ? <WorkPanel body={data} /> : null}
            {!empty && data.route === "usage" ? <UsagePanel body={data} /> : null}
            {!empty && data.route === "quality" ? <QualityPanel body={data} /> : null}
            <nav className="insights-paging" aria-label="Insights pages" data-testid="insights-paging">
              <button
                type="button"
                data-testid="insights-page-prev"
                disabled={filters.offset === 0}
                onClick={() => updateFilters({ offset: Math.max(0, filters.offset - filters.limit) })}
              >
                Previous
              </button>
              <p data-testid="insights-page-status">{pageLabel(data)}</p>
              <button
                type="button"
                data-testid="insights-page-next"
                disabled={filters.offset + filters.limit >= data.total}
                onClick={() => updateFilters({ offset: filters.offset + filters.limit })}
              >
                Next
              </button>
            </nav>
            <CoverageStrip coverage={data.coverage} unsupported={data.unsupported} />
            <div data-testid="insights-export">
              <button type="button" data-testid="insights-export-csv" onClick={() => exportAs("csv")}>
                Export CSV
              </button>
              <button type="button" data-testid="insights-export-json" onClick={() => exportAs("json")}>
                Export JSON
              </button>
            </div>
            {exportText !== null ? (
              <textarea className="insights-export-body" data-testid="insights-export-body" readOnly value={exportText} />
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
