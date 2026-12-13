import { useEffect, useState } from "react";
import { getTokenUsage, type TokenUsagePeriod, type TokenUsageResponse, type TokenUsageTotals } from "../transport/diagnostics";
import "./diagnostics.css";

const PERIODS = [["today", "Today"], ["7d", "7d"], ["30d", "30d"], ["all", "All time"]] as const;
const METRICS = [["total", "Total tokens"], ["input", "Input"], ["output", "Output"], ["cached", "Cached reads"]] as const;
const numbers = new Intl.NumberFormat();

function Breakdown({ title, rows, total }: {
  title: string;
  rows: readonly (TokenUsageTotals & { label: string })[];
  total: number;
}) {
  return (
    <div className="token-breakdown">
      <h4>{title}</h4>
      <ul>
        {rows.map((row) => (
          <li key={row.label}>
            <div className="token-row">
              <span>{row.label}</span>
              <span className="diagnostics-value">{numbers.format(row.total)}</span>
            </div>
            <div className="token-share" aria-hidden="true">
              <div style={{ width: `${total ? 100 * row.total / total : 0}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function UsageSummary({ report }: { report: TokenUsageResponse }) {
  const { totals, byModel, byProject } = report;
  return (
    <>
      {report.incomplete && <div className="diagnostics-stale" role="alert">Some usage records could not be read. Totals may be incomplete.</div>}
      {totals.turns === 0 ? (
        <div className="diagnostics-empty" role="status">
          {report.incomplete ? "No readable token counts for this period." : "No token usage recorded for this period."}
        </div>
      ) : (
        <>
          <dl className="token-metrics">
            {METRICS.map(([key, label]) => (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{totals[key] === null ? <span aria-label="Not reported">—</span> : numbers.format(totals[key])}</dd>
              </div>
            ))}
          </dl>
          <div className="diagnostics-grid">
            <Breakdown title="Provider / model" total={totals.total}
              rows={byModel.map((row) => ({ ...row, label: `${row.provider} / ${row.model}` }))} />
            <Breakdown title="Project" total={totals.total}
              rows={byProject.map((row) => ({ ...row, label: row.project }))} />
          </div>
          <span className="diagnostics-sub">
            {numbers.format(totals.turns)} recorded {totals.turns === 1 ? "turn" : "turns"}. Only reported counts are shown. Cached reads count toward the total once.
          </span>
        </>
      )}
    </>
  );
}

export function TokenUsagePanel({ refreshNonce }: { refreshNonce: number }) {
  const [period, setPeriod] = useState<TokenUsagePeriod>("today");
  const [report, setReport] = useState<TokenUsageResponse | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setReport(null);
    setFailed(false);
    void getTokenUsage(period, { signal: controller.signal }).then(
      (next) => { if (!controller.signal.aborted) setReport(next); },
      () => { if (!controller.signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [period, refreshNonce]);

  return (
    <section className="diagnostics token-usage" aria-label="Token Usage">
      <div className="diagnostics-heading">
        <h3>Token Usage</h3>
        <div role="group" aria-label="Token usage period" className="token-periods">
          {PERIODS.map(([value, label]) => (
            <button type="button" key={value} aria-pressed={period === value} onClick={() => setPeriod(value)}>{label}</button>
          ))}
        </div>
      </div>
      {failed ? <div className="diagnostics-error" role="alert">Could not load token usage. Select Refresh to try again.</div>
        : report?.period === period ? <UsageSummary report={report} />
        : <span role="status" className="diagnostics-sub">Loading token usage…</span>}
    </section>
  );
}
