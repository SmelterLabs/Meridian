import type {
  DiagnosticsBuildEntry,
  DiagnosticsFreshness,
  DiagnosticsHealthEntry,
  DiagnosticsLifecycle,
  DiagnosticsResponse,
} from "../transport/diagnostics";
import "./diagnostics.css";

export interface DiagnosticsViewProps {
  /** The diagnostics response, or null while loading, failed, or absent. */
  readonly data: DiagnosticsResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  /** True when `data` is cached from an earlier fetch. */
  readonly stale: boolean;
  /**
   * Caller-provided sanitized export. The view never sanitizes or touches
   * the clipboard: it hands this object to `onCopyExport` untouched.
   */
  readonly sanitizedExport: DiagnosticsResponse | null;
  readonly onCopyExport: (exported: DiagnosticsResponse) => void;
  readonly onRetry?: () => void;
}

const BUILD_SIDES = [
  ["UI", "ui"],
  ["Bridge", "bridge"],
  ["Runtime", "runtime"],
] as const;

const HEALTH_ENDPOINTS = [
  ["Bridge HTTP", "bridgeHttp"],
  ["Runtime HTTP", "runtimeHttp"],
  ["Runtime WebSocket", "runtimeWs"],
] as const;

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "unknown";
}

function Pill({ tone, label }: { readonly tone: string; readonly label: string }) {
  return <span className={`diagnostics-pill is-${tone}`}>{label}</span>;
}

function BuildRow({ name, entry }: { readonly name: string; readonly entry: DiagnosticsBuildEntry }) {
  return (
    <li className="diagnostics-row">
      <span className="diagnostics-label">{name}</span>
      <span className="diagnostics-value">
        {entry.version ?? "unknown"} @ {shortSha(entry.sha)}
      </span>
      <span className="diagnostics-sub">{entry.date ?? "date unknown"}</span>
      <span className="diagnostics-pills">
        <Pill tone={entry.source} label={entry.source} />
        <Pill
          tone={entry.dirty === null ? "unknown" : entry.dirty ? "dirty" : "clean"}
          label={entry.dirty === null ? "dirty unknown" : entry.dirty ? "dirty" : "clean"}
        />
      </span>
    </li>
  );
}

function HealthRow({ name, entry }: { readonly name: string; readonly entry: DiagnosticsHealthEntry }) {
  return (
    <li className="diagnostics-row">
      <span className="diagnostics-label">{name}</span>
      <span className="diagnostics-pills">
        <Pill tone={entry.state} label={entry.state} />
      </span>
      <span className="diagnostics-sub">
        {[entry.checkedAt ?? "never checked", entry.detail].filter((part) => part !== null).join(" · ")}
      </span>
    </li>
  );
}

function FreshnessSection({ freshness }: { readonly freshness: DiagnosticsFreshness }) {
  return (
    <div className="diagnostics-section">
      <h3>Freshness</h3>
      <p className="diagnostics-line">
        <Pill tone={freshness.state} label={freshness.state} />{" "}
        <span className="diagnostics-value">
          last activity refresh {freshness.lastActivityRefreshAt ?? "unknown"}
        </span>
      </p>
    </div>
  );
}

function LifecycleSection({ lifecycle }: { readonly lifecycle: DiagnosticsLifecycle }) {
  return (
    <div className="diagnostics-section">
      <h3>Lifecycle</h3>
      <p className="diagnostics-line">
        replay resyncs{" "}
        <span className="diagnostics-value">
          {lifecycle.replayResyncCount === null ? "unknown" : lifecycle.replayResyncCount}
        </span>
        {" · "}last resync {lifecycle.lastResyncAt ?? "unknown"}
      </p>
      <p className="diagnostics-line">
        last error{" "}
        {lifecycle.lastError === null ? (
          <span className="diagnostics-sub">none recorded</span>
        ) : "state" in lifecycle.lastError ? (
          <span className="diagnostics-value">unknown — {lifecycle.lastError.reason}</span>
        ) : (
          <span className="diagnostics-value">
            {lifecycle.lastError.kind} — {lifecycle.lastError.message} ({lifecycle.lastError.at})
          </span>
        )}
      </p>
    </div>
  );
}

/**
 * Read-only diagnostics dashboard. Renders purely from props: the parent
 * owns fetching, the sanitized export object, and the clipboard. Facts
 * only — nothing here probes, repairs, or restarts.
 */
export function DiagnosticsView({
  data,
  loading,
  error,
  stale,
  sanitizedExport,
  onCopyExport,
  onRetry,
}: DiagnosticsViewProps) {
  if (loading && !data) {
    return (
      <section className="diagnostics" aria-label="Diagnostics">
        <div className="diagnostics-empty" role="status">
          Loading diagnostics…
        </div>
      </section>
    );
  }

  if (error && !data) {
    return (
      <section className="diagnostics" aria-label="Diagnostics">
        <div className="diagnostics-error" role="alert">
          <p>{error}</p>
          {onRetry ? (
            <button type="button" data-testid="diagnostics-retry" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="diagnostics" aria-label="Diagnostics">
        <div className="diagnostics-empty" role="status">
          Diagnostics unavailable.
        </div>
      </section>
    );
  }

  const buildMismatch =
    data.build.ui.sha !== null &&
    data.build.bridge.sha !== null &&
    data.build.ui.sha !== data.build.bridge.sha;

  return (
    <section className="diagnostics" aria-label="Diagnostics">
      <header className="diagnostics-header">
        <div>
          <div className="diagnostics-eyebrow">Diagnostics</div>
          <h2 className="diagnostics-title">Support snapshot</h2>
          <p className="diagnostics-generated">generated {data.generatedAt}</p>
        </div>
      </header>

      {buildMismatch ? (
        <p className="diagnostics-mismatch" role="alert">
          Mismatched build set: UI {shortSha(data.build.ui.sha)} != Bridge{" "}
          {shortSha(data.build.bridge.sha)}. Flagged for review — nothing restarts or repairs
          automatically.
        </p>
      ) : null}

      {stale ? (
        <p className="diagnostics-stale" role="status">
          Showing cached data from {data.generatedAt}.
        </p>
      ) : null}

      <div className="diagnostics-grid">
        <div className="diagnostics-section">
          <h3>Build</h3>
          <ul>
            {BUILD_SIDES.map(([name, side]) => (
              <BuildRow key={side} name={name} entry={data.build[side]} />
            ))}
          </ul>
        </div>

        <div className="diagnostics-section">
          <h3>Health</h3>
          <ul>
            {HEALTH_ENDPOINTS.map(([name, endpoint]) => (
              <HealthRow key={endpoint} name={name} entry={data.health[endpoint]} />
            ))}
          </ul>
        </div>

        <FreshnessSection freshness={data.freshness} />
        <LifecycleSection lifecycle={data.lifecycle} />

        <div className="diagnostics-section">
          <h3>Unsupported</h3>
          {data.unsupported.length === 0 ? (
            <p className="diagnostics-sub">None — every source reported.</p>
          ) : (
            <ul>
              {data.unsupported.map((entry) => (
                <li key={`${entry.source}:${entry.reason}`} className="diagnostics-row">
                  <span className="diagnostics-label">{entry.source}</span>
                  <span className="diagnostics-sub">{entry.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <footer className="diagnostics-footer">
        <button
          type="button"
          data-testid="diagnostics-copy-export"
          disabled={sanitizedExport === null}
          onClick={() => {
            if (sanitizedExport) onCopyExport(sanitizedExport);
          }}
        >
          Copy sanitized export
        </button>
        {sanitizedExport === null ? (
          <span className="diagnostics-sub">Sanitized export unavailable.</span>
        ) : (
          <span className="diagnostics-sub">
            Metadata only — tokens, credentials, and user paths are redacted.
          </span>
        )}
      </footer>
    </section>
  );
}
