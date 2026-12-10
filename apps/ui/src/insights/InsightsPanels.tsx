import { useRef, useState } from "react";
import type {
  InsightsAttribution,
  InsightsCoverageEntry,
  InsightsDimensionMeans,
  InsightsModelContribution,
  InsightsModelsResponse,
  InsightsOverviewResponse,
  InsightsQualityItem,
  InsightsQualityResponse,
  InsightsUnsupportedEntry,
  InsightsUsageResponse,
  InsightsWorkItem,
  InsightsWorkResponse,
} from "../transport/insights";

type RowKeyEvent = { key: string; preventDefault: () => void };

function useRovingRows(count: number) {
  const refs = useRef<Array<HTMLTableRowElement | null>>([]);
  const [cursor, setCursor] = useState(0);

  function move(next: number) {
    if (count <= 0) return;
    const bounded = Math.max(0, Math.min(next, count - 1));
    setCursor(bounded);
    refs.current[bounded]?.focus();
  }

  function onKeyDown(event: RowKeyEvent, index: number, onEnter: () => void) {
    if (count <= 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(index + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      move(index - 1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      move(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      move(count - 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      onEnter();
    }
  }

  return { refs, cursor, onKeyDown };
}

export function tokenLabel(value: number | null): string {
  return value === null ? "unknown" : String(value);
}

function roleLabel(role: "implementer" | "reviewer" | "pm" | null): string {
  if (role === "implementer") return "worker";
  if (role === "reviewer") return "reviewer";
  if (role === "pm") return "PM";
  return "unknown";
}

function formatWhen(iso: string | null): string {
  if (!iso) return "unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${iso} local ${date.toLocaleString()}`;
}

function durationText(ms: number | null): string {
  if (ms === null) return "unknown";
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const clock = hours > 0 ? `${hours}h ${rest}m` : minutes > 0 ? `${minutes}m` : `${ms} ms`;
  return `${clock} (${ms} ms)`;
}

function rateText(rate: number | null, known: number): string {
  if (rate === null) return `unknown (${known} known)`;
  return `${rate} (${known} known)`;
}

function scoreText(value: number | null): string {
  return value === null ? "unknown" : String(value);
}

function meansText(means: InsightsDimensionMeans | null): string {
  if (!means) return "unknown";
  return `correctness ${means.correctness}, validation ${means.validation}, maintainability ${means.maintainability}, scope ${means.scope}, reporting ${means.reporting}, overall ${means.overall}. PM judgment · rubric v${means.rubricVersion}`;
}

function barWidth(value: number, max: number): string {
  if (max <= 0) return "0%";
  return `${Math.round((value / max) * 100)}%`;
}

export function SmallSample({ flag }: { readonly flag: boolean }) {
  if (!flag) return null;
  return (
    <p className="insights-small">Small sample. Fewer than five comparable rated slices.</p>
  );
}

export function CoverageStrip({
  coverage,
  unsupported,
}: {
  readonly coverage: readonly InsightsCoverageEntry[];
  readonly unsupported: readonly InsightsUnsupportedEntry[];
}) {
  if (coverage.length === 0 && unsupported.length === 0) return null;
  return (
    <section className="insights-coverage" aria-label="Coverage">
      <h2>Coverage</h2>
      <ul>
        {coverage.map((entry, index) => (
          <li key={`${entry.source}:${entry.state}:${index}`}>
            {entry.source}: {entry.state}
            {entry.sampleCount === null ? "" : ` (${entry.sampleCount})`}
            {entry.reason ? ` — ${entry.reason}` : ""}
          </li>
        ))}
        {unsupported.map((entry, index) => (
          <li key={`unsupported:${entry.source}:${index}`}>
            {entry.source}: {entry.reason}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Metric({
  label,
  value,
  testId,
  zeroNote = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly testId?: string;
  readonly zeroNote?: boolean;
}) {
  return (
    <article className="insights-card">
      <span className="insights-card-label">{label}</span>
      <span className="insights-card-value" data-testid={testId}>
        {value}
        {zeroNote && value === "0" ? <span className="insights-zero"> Provider reported zero.</span> : null}
      </span>
    </article>
  );
}

function AttributionBlock({ attribution }: { readonly attribution: InsightsAttribution }) {
  const groups = [
    ["Observed", attribution.observed],
    ["Requested only", attribution.requestedOnly],
    ["Launch only", attribution.launchOnly],
    ["Unknown", attribution.unknown],
    ["Mixed", attribution.mixed],
  ] as const;
  return (
    <section className="insights-attribution" aria-label="Model attribution">
      <h2>Attribution</h2>
      {groups.map(([label, buckets]) => {
        const list = Array.isArray(buckets) ? buckets : [];
        return (
        <div key={label}>
          <h3>{label}</h3>
          {list.length === 0 ? (
            <p>none</p>
          ) : (
            <ul>
              {list.map((bucket, index) => (
                <li key={`${bucket.kind}:${bucket.model ?? ""}:${bucket.harness ?? ""}:${index}`}>
                  {bucket.model ?? "unknown model"} · {bucket.harness ?? "unknown harness"} · {bucket.count}
                </li>
              ))}
            </ul>
          )}
        </div>
        );
      })}
    </section>
  );
}

export interface DrillTarget {
  readonly observedModel: string;
  readonly harness: string;
  readonly role: "implementer" | "reviewer" | "pm";
}

function SortHeader({
  column,
  label,
  onSort,
}: {
  readonly column: string;
  readonly label: string;
  readonly onSort: (column: string) => void;
}) {
  return (
    <th>
      <button type="button" data-testid={`insights-sort-${column}`} onClick={() => onSort(column)}>
        {label}
      </button>
    </th>
  );
}

export function OverviewPanel({
  body,
  onDrill,
}: {
  readonly body: InsightsOverviewResponse;
  readonly onDrill: (target: DrillTarget) => void;
}) {
  const max = body.modelContribution.reduce((highest, item) => Math.max(highest, item.acceptedSlices), 0);
  return (
    <div className="insights-panel">
      <SmallSample flag={body.smallSample} />
      <div className="insights-cards">
        <Metric label="Accepted slices" value={String(body.acceptedSlices)} />
        <Metric label="Reviewed attempts" value={String(body.reviewedAttempts)} />
        <Metric label="First-pass" value={rateText(body.firstPassRate, body.firstPassKnown)} />
        <Metric label="Observed tokens" value={tokenLabel(body.observedTokens)} testId="insights-token-total" zeroNote />
        <Metric label="Requested tokens" value={tokenLabel(body.requestedTokens)} zeroNote />
        <Metric label="Unknown tokens" value={tokenLabel(body.unknownTokens)} zeroNote />
        <Metric label="Elapsed work" value={durationText(body.elapsedWorkMs)} />
        <Metric label="Elapsed samples" value={String(body.elapsedSampleCount)} />
        <Metric label="Unique non-merge commits" value="unsupported" />
        <Metric label="Comparable rated" value={String(body.comparableRated)} />
      </div>
      <figure className="insights-chart">
        <figcaption>Accepted slices by observed model. Not a ranking.</figcaption>
        {body.modelContribution.length === 0 ? (
          <p>No observed-model contribution in this window.</p>
        ) : (
          <ul>
            {body.modelContribution.map((item) => (
              <li key={`${item.observedModel}:${item.harness}:${item.role}`}>
                <button type="button" onClick={() => onDrill(item)}>
                  {contributionText(item)}
                </button>
                <span className="insights-bar" aria-hidden="true" style={{ width: barWidth(item.acceptedSlices, max) }} />
              </li>
            ))}
          </ul>
        )}
      </figure>
      <section aria-label="Recent work">
        <h2>Recent evaluated work</h2>
        {body.recentWork.length === 0 ? (
          <p>No evaluated work in this window.</p>
        ) : (
          <ul>
            {body.recentWork.map((item) => (
              <li key={item.recordId} data-testid="insights-recent-work">
                {item.projectKey} seat {item.seatId ?? "unknown"} session {item.sessionId ?? "unknown"} · {item.sliceId} attempt {item.attempt} · {item.outcome}
              </li>
            ))}
          </ul>
        )}
      </section>
      <AttributionBlock attribution={body.attribution} />
    </div>
  );
}

function contributionText(item: InsightsModelContribution): string {
  const share = item.shareOfObservedAccepted === null ? "unknown" : String(item.shareOfObservedAccepted);
  return `${item.observedModel} · ${item.harness} · ${roleLabel(item.role)}: ${item.acceptedSlices} accepted of ${item.attemptedSlices} attempted, share ${share}`;
}

export function ModelsPanel({
  body,
  onDrill,
  onSort,
}: {
  readonly body: InsightsModelsResponse;
  readonly onDrill: (target: DrillTarget) => void;
  readonly onSort: (column: string) => void;
}) {
  const rows = useRovingRows(body.items.length);
  return (
    <div className="insights-panel">
      <p className="insights-note">Not a ranking. Requested, launch-only, unknown, and mixed attribution stay in their own groups.</p>
      <SmallSample flag={body.items.some((item) => item.smallSample)} />
      <div className="insights-table-scroll">
        <table className="insights-table">
          <thead>
            <tr>
              <SortHeader column="observedModel" label="Observed model" onSort={onSort} />
              <th>Harness</th>
              <th>Role</th>
              <th>Configuration</th>
              <SortHeader column="acceptedSlices" label="Accepted" onSort={onSort} />
              <SortHeader column="attemptedSlices" label="Attempted" onSort={onSort} />
              <th>Review roles</th>
              <SortHeader column="firstPassRate" label="First-pass" onSort={onSort} />
              <th>Quality</th>
              <SortHeader column="sendBacks" label="Send-backs" onSort={onSort} />
              <SortHeader column="takeovers" label="Takeovers" onSort={onSort} />
              <SortHeader column="tokensPerAcceptedSlice" label="Tokens per accepted slice" onSort={onSort} />
              <SortHeader column="elapsedMedianMs" label="Elapsed median" onSort={onSort} />
              <SortHeader column="sampleCount" label="Samples" onSort={onSort} />
            </tr>
          </thead>
          <tbody>
            {body.items.map((item, index) => (
              <tr
                key={`${item.observedModel}:${item.harness}:${item.role}`}
                data-testid="insights-model-row"
                tabIndex={index === rows.cursor ? 0 : -1}
                ref={(node) => {
                  rows.refs.current[index] = node;
                }}
                onKeyDown={(event) => rows.onKeyDown(event, index, () => onDrill(item))}
              >
                <td>{item.observedModel}</td>
                <td>{item.harness}</td>
                <td>{roleLabel(item.role)}</td>
                <td>unsupported</td>
                <td>{item.acceptedSlices}</td>
                <td>{item.attemptedSlices}</td>
                <td>{item.reviewRoles.length === 0 ? "none" : item.reviewRoles.map((role) => roleLabel(role)).join(", ")}</td>
                <td>{rateText(item.firstPassRate, item.firstPassKnown)}</td>
                <td>
                  {meansText(item.quality)}
                  {item.smallSample ? " Small sample." : ""}
                </td>
                <td>{item.sendBacks}</td>
                <td>{item.takeovers}</td>
                <td>{tokenLabel(item.tokensPerAcceptedSlice)}</td>
                <td>{durationText(item.elapsedMedianMs)}</td>
                <td>{item.sampleCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <AttributionBlock attribution={body.attribution} />
    </div>
  );
}

export function WorkPanel({ body }: { readonly body: InsightsWorkResponse }) {
  const rows = useRovingRows(body.items.length);
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <div className="insights-panel">
      <p className="insights-note">A seat number is not an identity over time. Session and attempt stay with the row. Line counts are unsupported.</p>
      <div className="insights-table-scroll">
        <table className="insights-table">
          <thead>
            <tr>
              <th>Project</th>
              <th>Seat</th>
              <th>Session</th>
              <th>Slice</th>
              <th>Attempt</th>
              <th>Outcome</th>
              <th>Observed model</th>
              <th>Recorded</th>
            </tr>
          </thead>
          <tbody>
            {body.items.map((item, index) => (
              <WorkRow
                key={item.recordId}
                item={item}
                index={index}
                cursor={rows.cursor}
                open={openId === item.recordId}
                setRef={(node) => {
                  rows.refs.current[index] = node;
                }}
                onKeyDown={(event) =>
                  rows.onKeyDown(event, index, () =>
                    setOpenId((current) => (current === item.recordId ? null : item.recordId)),
                  )
                }
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function WorkRow({
  item,
  index,
  cursor,
  open,
  setRef,
  onKeyDown,
}: {
  readonly item: InsightsWorkItem;
  readonly index: number;
  readonly cursor: number;
  readonly open: boolean;
  readonly setRef: (node: HTMLTableRowElement | null) => void;
  readonly onKeyDown: (event: RowKeyEvent) => void;
}) {
  return (
    <>
      <tr
        data-testid="insights-work-row"
        tabIndex={index === cursor ? 0 : -1}
        ref={setRef}
        onKeyDown={onKeyDown}
      >
        <td>{item.projectKey}</td>
        <td>{item.seatId ?? "unknown"}</td>
        <td>{item.sessionId ?? "unknown"}</td>
        <td>{item.sliceId}</td>
        <td>{item.attempt}</td>
        <td>{item.outcome}</td>
        <td>{item.observedModel ?? "unknown"}</td>
        <td>{formatWhen(item.recordedAt)}</td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={8}>
            <p>Narrative text is omitted.</p>
            <p>
              Reviewer {item.reviewer.agent ?? "unknown"} · {item.reviewer.harness ?? "unknown"} · {item.reviewer.model ?? "unknown"}
            </p>
            <p>Base {item.baseSha ?? "unknown"}</p>
            <p>Candidates {item.candidateShas.length === 0 ? "none" : item.candidateShas.join(", ")}</p>
            <p>Merge {item.mergeSha ?? "unknown"}</p>
            <p>Source commits unsupported. Changed files unsupported. Additions unsupported. Deletions unsupported. File kinds unsupported.</p>
            <p>
              Category {item.category} · difficulty {item.difficulty} · requested {item.requestedModel ?? "unknown"} · launched {item.launchedModel ?? "unknown"} · confidence {item.modelConfidence}
            </p>
            <p>Task {item.taskId ?? "unknown"} · accepted {item.accepted === null ? "unknown" : item.accepted ? "yes" : "no"}</p>
            <p>Started {formatWhen(item.startedAt)} · submitted {formatWhen(item.submittedAt)} · reviewed {formatWhen(item.reviewedAt)} · accepted at {formatWhen(item.acceptedAt)}</p>
            {item.evidence.length === 0 ? (
              <p>No evidence attached.</p>
            ) : (
              <ul>
                {item.evidence.map((entry, evidenceIndex) => (
                  <li key={`${entry.kind}:${evidenceIndex}`}>
                    {entry.kind}{entry.ref ? ` ${entry.ref}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </td>
        </tr>
      ) : null}
    </>
  );
}

function TokenCards({
  tokens,
  totalTestId,
}: {
  readonly tokens: InsightsUsageResponse["tokens"];
  readonly totalTestId?: string;
}) {
  return (
    <div className="insights-cards">
      <Metric label="Input" value={tokenLabel(tokens.input)} zeroNote />
      <Metric label="Output" value={tokenLabel(tokens.output)} zeroNote />
      <Metric label="Cache read" value={tokenLabel(tokens.cacheRead)} zeroNote />
      <Metric label="Cache write" value={tokenLabel(tokens.cacheWrite)} zeroNote />
      <Metric label="Reasoning" value={tokenLabel(tokens.reasoning)} zeroNote />
      <Metric label="Total" value={tokenLabel(tokens.total)} testId={totalTestId} zeroNote />
    </div>
  );
}

export function UsagePanel({ body }: { readonly body: InsightsUsageResponse }) {
  return (
    <div className="insights-panel">
      <h2>Observed tokens</h2>
      <TokenCards tokens={body.tokens} totalTestId="insights-token-total" />
      <p>Observed events: {body.observedEvents === null ? "unknown" : body.observedEvents}</p>
      <p>Sessions: {body.sessions === null ? "unknown" : body.sessions}</p>
      <p>Turns: {body.turns === null ? "unknown" : body.turns}</p>
      <figure className="insights-chart">
        <figcaption>Observed tokens by UTC day. Not a ranking.</figcaption>
        {body.byDay.length === 0 ? (
          <p>No observed day buckets.</p>
        ) : (
          <ul>
            {body.byDay.map((group) => (
              <li key={group.key}>
                {group.day ?? group.label}: total {tokenLabel(group.tokens.total)}
              </li>
            ))}
          </ul>
        )}
      </figure>
      <UsageTable title="By day" groups={body.byDay} />
      <UsageTable title="By model" groups={body.byModel} />
      <UsageTable title="By project" groups={body.byProject} />
      <section aria-label="Separate attribution">
        <h2>Requested only</h2>
        <TokenCards tokens={body.requestedSeparate} />
        <h2>Unknown</h2>
        <TokenCards tokens={body.unknownSeparate} />
        <p>Unassigned events: {body.unassigned.events === null ? "unknown" : body.unassigned.events}</p>
        <p>Unassigned total tokens: {tokenLabel(body.unassigned.tokens.total)}</p>
      </section>
      <section aria-label="Harness coverage">
        <h2>Harness coverage</h2>
        {body.harnessCoverage.length === 0 ? (
          <p>No harness coverage reported.</p>
        ) : (
          <ul>
            {body.harnessCoverage.map((entry) => (
              <li key={entry.harness}>
                {entry.harness}: supported {entry.supported.length === 0 ? "none" : entry.supported.join(", ")}
                ; unsupported{" "}
                {entry.unsupported.length === 0
                  ? "none"
                  : entry.unsupported.map((gap) => `${gap.field} (${gap.reason})`).join(", ")}
              </li>
            ))}
          </ul>
        )}
      </section>
      <p>Cost: unavailable. {body.cost.reason}</p>
      <p>{body.subscriptionNote}</p>
    </div>
  );
}

function UsageTable({
  title,
  groups,
}: {
  readonly title: string;
  readonly groups: InsightsUsageResponse["byDay"];
}) {
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <div className="insights-table-scroll">
        <table className="insights-table">
          <thead>
            <tr>
              <th>Group</th>
              <th>Input</th>
              <th>Output</th>
              <th>Cache read</th>
              <th>Cache write</th>
              <th>Reasoning</th>
              <th>Total</th>
              <th>Events</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => (
              <tr key={group.key}>
                <td>{group.label}</td>
                <td>{tokenLabel(group.tokens.input)}</td>
                <td>{tokenLabel(group.tokens.output)}</td>
                <td>{tokenLabel(group.tokens.cacheRead)}</td>
                <td>{tokenLabel(group.tokens.cacheWrite)}</td>
                <td>{tokenLabel(group.tokens.reasoning)}</td>
                <td>{tokenLabel(group.tokens.total)}</td>
                <td>{group.events}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function QualityPanel({ body }: { readonly body: InsightsQualityResponse }) {
  const rows = useRovingRows(body.items.length);
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <div className="insights-panel">
      <p className="insights-note">PM judgment · rubric v1. Numeric scores are PM judgment, not an objective benchmark.</p>
      <SmallSample flag={body.summary.smallSample} />
      <div className="insights-cards">
        <Metric label="Comparable rated" value={String(body.summary.comparableRated)} />
        <Metric label="Dimension means" value={meansText(body.summary.dimensionMeans)} />
        <Metric label="First-pass" value={rateText(body.summary.firstPassRate, body.summary.firstPassKnown)} />
        <Metric label="Send-backs" value={String(body.summary.sendBacks)} />
        <Metric label="PM takeovers" value={String(body.summary.takeovers)} />
        <Metric
          label="Kept out of model quality"
          value={String(body.summary.separatedFailureCount)}
        />
      </div>
      <p>Provider, infrastructure, spec, and review failures stay out of the model-quality mean.</p>
      <div className="insights-table-scroll">
        <table className="insights-table">
          <thead>
            <tr>
              <th>Slice</th>
              <th>Role</th>
              <th>Observed model</th>
              <th>Failure</th>
              <th>Counts toward model quality</th>
              <th>Overall</th>
              <th>Recorded</th>
            </tr>
          </thead>
          <tbody>
            {body.items.map((item, index) => (
              <QualityRow
                key={item.recordId}
                item={item}
                index={index}
                cursor={rows.cursor}
                open={openId === item.recordId}
                setRef={(node) => {
                  rows.refs.current[index] = node;
                }}
                onKeyDown={(event) =>
                  rows.onKeyDown(event, index, () =>
                    setOpenId((current) => (current === item.recordId ? null : item.recordId)),
                  )
                }
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function QualityRow({
  item,
  index,
  cursor,
  open,
  setRef,
  onKeyDown,
}: {
  readonly item: InsightsQualityItem;
  readonly index: number;
  readonly cursor: number;
  readonly open: boolean;
  readonly setRef: (node: HTMLTableRowElement | null) => void;
  readonly onKeyDown: (event: RowKeyEvent) => void;
}) {
  return (
    <>
      <tr tabIndex={index === cursor ? 0 : -1} ref={setRef} onKeyDown={onKeyDown}>
        <td>
          {item.sliceId} attempt {item.attempt}
        </td>
        <td>{roleLabel(item.role)}</td>
        <td>{item.observedModel ?? "unknown"}</td>
        <td>{item.failureAttribution}</td>
        <td>{item.countsTowardModelQuality ? "yes" : "no"}</td>
        <td>{scoreText(item.overall)}</td>
        <td>{formatWhen(item.recordedAt)}</td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={7}>
            <p>PM judgment · rubric v1</p>
            <p>
              correctness {scoreText(item.scores.correctness)}, validation {scoreText(item.scores.validation)}, maintainability {scoreText(item.scores.maintainability)}, scope {scoreText(item.scores.scope)}, reporting {scoreText(item.scores.reporting)}
            </p>
            <p>First-pass {item.firstPass === null ? "unknown" : item.firstPass ? "yes" : "no"} · send-backs {item.sendBacks} · PM takeover {item.pmTakeover ? "yes" : "no"}</p>
            <p>Requested {item.requestedModel ?? "unknown"} · confidence {item.modelConfidence} · category {item.category} · difficulty {item.difficulty}</p>
            <p>Narrative text is omitted. Send-back reasons are not a separate v1 field.</p>
            {item.evidence.length === 0 ? (
              <p>No reviewer findings attached.</p>
            ) : (
              <ul>
                {item.evidence.map((entry, evidenceIndex) => (
                  <li key={`${entry.kind}:${evidenceIndex}`}>
                    {entry.kind}{entry.ref ? ` ${entry.ref}` : ""}
                  </li>
                ))}
              </ul>
            )}
            {item.smallSample ? <p>Small sample.</p> : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}
