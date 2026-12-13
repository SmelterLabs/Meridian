import type { ReactNode } from "react";
import { buildIdentityMismatch, readSourceShas } from "../buildTag";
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
  readonly copyStatus?: ReactNode;
  readonly children?: ReactNode;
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
          <span className="diagnostics-value">unavailable in this report</span>
        ) : (
          <span className="diagnostics-value">
            {lifecycle.lastError.kind} — {lifecycle.lastError.message} ({lifecycle.lastError.at})
          </span>
        )}
      </p>
    </div>
  );
}

function localTime(at: string) {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
  });
}

function healthIssues({ build, health, freshness, operations }: DiagnosticsResponse) {
  const issues: string[] = [];
  const names = {
    bridgeHttp: "The Bridge",
    runtimeHttp: "The Runtime",
    runtimeWs: "The terminal connection port",
  };
  for (const [, key] of HEALTH_ENDPOINTS) {
    const state = health[key].state;
    if (state === "unreachable") issues.push(`${names[key]} did not respond.`);
    if (state === "mismatch") issues.push(`${names[key]} returned an unexpected response.`);
    if (state === "unknown") issues.push(`${names[key]} could not be checked.`);
  }
  if (health.runtimeHttp.state === "ok" && operations?.terminals === null) {
    issues.push("The Runtime responded, but its list of open terminals is unavailable.");
  }
  if (freshness.state === "stale") issues.push("The activity information is out of date.");

  const versions = BUILD_SIDES.flatMap(([name, side]) => {
    const version = build[side].version?.replace(/^v/, "");
    return version ? [{ name, version }] : [];
  });
  const source = operations?.bridgeSource;
  if (new Set(versions.map(({ version }) => version)).size > 1) {
    const list = versions.map(({ name, version }) => `${name} v${version}`).join(", ");
    issues.push(`Versions differ (${list}). Check Settings → Updates.`);
  } else if (source && buildIdentityMismatch(readSourceShas(), {
    sha: build.bridge.sha ?? "", date: build.bridge.date ?? "", dirty: build.bridge.dirty, source,
  })) {
    issues.push("The UI and Bridge were built from different code. Reload this tab and check Settings → Updates.");
  }
  return issues;
}

function SystemHealth({ data, stale, loading, error, onRetry }: DiagnosticsViewProps) {
  const issues = data ? healthIssues(data) : [];
  const healthy = data && !error && !stale && !loading && !issues.length;
  return (
    <section className="diagnostics diagnostics-health" aria-label="System Health">
      <div className="diagnostics-heading">
        <h3>System Health</h3>
        {data && <time className="diagnostics-sub" dateTime={data.generatedAt}>Checked {localTime(data.generatedAt)}</time>}
        {onRetry && (
          <button type="button" className="mc-insight-button" disabled={loading} onClick={onRetry}
            data-testid={error && !data ? "diagnostics-retry" : undefined}>
            {error && !data ? "Retry" : "Refresh"}
          </button>
        )}
      </div>
      {healthy && <div className="diagnostics-ok" role="status">All systems healthy</div>}
      {loading && <div role="status">Loading diagnostics…</div>}
      {!loading && !data && !error && <div role="status">Diagnostics unavailable.</div>}
      {!loading && error && <div className="diagnostics-error" role="alert">{error}</div>}
      {data && stale && <div className="diagnostics-stale" role="status">Showing cached data from {localTime(data.generatedAt)}.</div>}
      {issues.length > 0 && (
        <div className="diagnostics-stale" role="alert">
          {issues.map((issue) => <div key={issue}>{issue}</div>)}
        </div>
      )}
    </section>
  );
}

function ActivityCards({ operations }: Pick<DiagnosticsResponse, "operations">) {
  const terminals = operations?.terminals;
  const previews = operations?.previews;
  const errors = operations?.recentErrors;
  return (
    <div className="diagnostics-grid">
      <section className="diagnostics diagnostics-section">
        <h3>Active Processes &amp; Ports</h3>
        <div>
          <strong>Open terminals (PTYs)</strong>
          {!terminals ? <p className="diagnostics-sub">The terminal list is unavailable.</p>
            : terminals.length === 0 ? <p className="diagnostics-sub">No open terminals.</p>
            : <ul>{terminals.map(({ id, harness }) => (
              <li className="diagnostics-row" key={id}>
                <span className="diagnostics-pill is-ok">{harness}</span>
                <span className="diagnostics-value">{id}</span>
              </li>
            ))}</ul>}
        </div>
        <div>
          <strong>Preview servers</strong>
          {!previews ? <p className="diagnostics-sub">The preview list is unavailable.</p>
            : previews.length === 0 ? <p className="diagnostics-sub">No previews running.</p>
            : <ul>{previews.map(({ project, session, port, pid }) => (
              <li className="diagnostics-row" key={`${project}:${session}`}>
                <span className="diagnostics-value">:{port}</span>
                <span>{project}</span>
                <span className="diagnostics-sub" title={session}>Task {session.slice(0, 8)}{pid !== null && ` · PID ${pid}`}</span>
              </li>
            ))}</ul>}
        </div>
      </section>
      <section className="diagnostics diagnostics-section">
        <h3>Recent Errors</h3>
        {!errors ? <p className="diagnostics-sub">Error history is unavailable.</p>
          : errors.length === 0 ? <p className="diagnostics-sub">No errors recorded since the Bridge started.</p>
          : <ul>{errors.slice(0, 10).map(({ at, kind, message }, index) => (
            <li key={`${at}:${index}`} className="diagnostics-row">
              <span className="diagnostics-pill is-unreachable">{kind}</span>
              <time className="diagnostics-sub" dateTime={at} title={at}>{localTime(at)}</time>
              <span className="diagnostics-message">{message}</span>
            </li>
          ))}</ul>}
      </section>
    </div>
  );
}

function missingChecks(data: DiagnosticsResponse) {
  // Older reports repeat one reason per missing field and also file build differences here.
  // Describe the actual gaps once, after the browser has supplied its own build stamp.
  const gaps: string[] = [];
  for (const [name, key] of BUILD_SIDES) {
    if (data.build[key].source !== "stamped") gaps.push(`The ${name} build information is incomplete.`);
  }
  if (data.freshness.state === "unknown") gaps.push("The last activity refresh time is unavailable.");
  if (data.lifecycle.replayResyncCount === null) gaps.push("The browser does not report how often it resynced.");
  for (const [name, key] of HEALTH_ENDPOINTS) {
    if (data.health[key].state === "unknown") gaps.push(`The ${name} check did not return a result.`);
  }
  return gaps;
}

function SupportDetails({ data, sanitizedExport, onCopyExport, copyStatus }: DiagnosticsViewProps) {
  if (!data) return null;
  const gaps = missingChecks(data);
  return (
    <details className="diagnostics diagnostics-support">
      <summary>Support Details</summary>
      <div className="diagnostics-footer">
        <button type="button" data-testid="diagnostics-copy-export" disabled={!sanitizedExport}
          onClick={() => { if (sanitizedExport) onCopyExport(sanitizedExport); }}>
          Copy support bundle
        </button>
        <span className="diagnostics-sub">
          {sanitizedExport ? "Metadata only. Credentials, user paths and process lists are excluded." : "Sanitized export unavailable."}
        </span>
        {copyStatus}
      </div>
      <p className="diagnostics-generated">Report generated {data.generatedAt}</p>
      <div className="diagnostics-grid">
        <div className="diagnostics-section">
          <h3>Build</h3>
          <ul>{BUILD_SIDES.map(([name, side]) => (
            <BuildRow key={side} name={name} entry={data.build[side]} />
          ))}</ul>
        </div>
        <div className="diagnostics-section">
          <h3>Health</h3>
          <ul>{HEALTH_ENDPOINTS.map(([name, endpoint]) => (
            <HealthRow key={endpoint} name={name} entry={data.health[endpoint]} />
          ))}</ul>
        </div>
        <FreshnessSection freshness={data.freshness} />
        <LifecycleSection lifecycle={data.lifecycle} />
      </div>
      {gaps.length > 0 && (
        <div className="diagnostics-section">
          <h3>Unavailable checks</h3>
          <ul>{gaps.map((gap) => <li key={gap} className="diagnostics-sub">{gap}</li>)}</ul>
        </div>
      )}
    </details>
  );
}

/** Keep independent usage panels mounted across report loading, failure and refresh. */
export function DiagnosticsView(props: DiagnosticsViewProps) {
  return (
    <section className="diagnostics-stack" aria-label="Diagnostics">
      <SystemHealth {...props} />
      {props.children}
      {props.data && <ActivityCards operations={props.data.operations} />}
      <SupportDetails {...props} />
    </section>
  );
}
