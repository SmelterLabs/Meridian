import "./AttentionSummary.css";
import { useCallback, useRef, useSyncExternalStore } from "react";
import {
  getWorkerActivity,
  subscribeWorkerActivity,
} from "./workerActivity";
import {
  getActivityFreshness,
  subscribeActivityFreshness,
} from "../transport/workerActivity";
import {
  collectAttentionSessions,
  EMPTY_ATTENTION_SUMMARY,
  selectAttentionSummary,
  type AttentionEntry,
  type AttentionProjectInput,
  type AttentionSessionRow,
  type AttentionSummary as AttentionSummaryData,
} from "./attentionSummaryModel";

/**
 * Cross-project "who needs the maintainer" summary for the rail. Read-only: it
 * subscribes to the shared worker-activity caches the tiles already feed and
 * raises a session through the parent's onFocus (which switches project and
 * focuses the tile). It never polls, fetches or acknowledges anything.
 */
export type AttentionListCoverage = {
  /**
   * unknown: no successful read yet (empty first cache).
   * available: the last read succeeded (even an authoritative empty list),
   *   including the project routing the rows depend on.
   * unavailable: the last terminal-list OR registry read failed or was
   * malformed; any retained rows are the last known ones, not a current
   * all-clear.
   */
  status: "unknown" | "available" | "unavailable";
  /** True when rows are shown from a snapshot that may no longer be current. */
  staleRows: boolean;
};

export function AttentionSummary({
  projects,
  sessionsByWorkspace,
  onFocus,
  listCoverage,
}: {
  /** Registered project metadata (a real `Project[]` fits). */
  projects?: readonly AttentionProjectInput[] | null;
  /** Live session rows per normalized workspace folder, as the rail holds. */
  sessionsByWorkspace?: ReadonlyMap<string, readonly AttentionSessionRow[]> | null;
  /** Raise this session: switches project and focuses its tile. */
  onFocus: (sessionId: string) => void;
  /** Honesty about the terminal-list snapshot the rows came from. */
  listCoverage?: AttentionListCoverage;
}) {
  // Props reach getSnapshot through a ref: the external store only knows its
  // own state, so the derived snapshot must be recomputed on a parent
  // re-render too, without resubscribing.
  const inputs = useRef({ projects, sessionsByWorkspace });
  inputs.current = { projects, sessionsByWorkspace };
  const cache = useRef<{ signature: string; value: AttentionSummaryData }>({
    signature: "",
    value: EMPTY_ATTENTION_SUMMARY,
  });

  const getSnapshot = useCallback(() => {
    const sources = collectAttentionSessions(
      inputs.current.projects,
      inputs.current.sessionsByWorkspace,
    );
    const signature = JSON.stringify([
      sources,
      sources.map((source) => getWorkerActivity(source.sessionId)),
      sources.map((source) =>
        getActivityFreshness(getWorkerActivity(source.sessionId).executionId),
      ),
    ]);
    if (signature === cache.current.signature) return cache.current.value;
    const value = selectAttentionSummary({
      projects: inputs.current.projects,
      sessionsByWorkspace: inputs.current.sessionsByWorkspace,
    });
    cache.current = { signature, value };
    return value;
  }, []);

  const summary = useSyncExternalStore(
    subscribeAttentionStores,
    getSnapshot,
    () => EMPTY_ATTENTION_SUMMARY,
  );

  const sections = [
    { key: "needs-input", title: "Needs input", entries: summary.needsInput },
    { key: "submitted", title: "Submitted for review", entries: summary.submitted },
  ].filter((section) => section.entries.length > 0);

  // An empty summary is only an all-clear when the data backing it — the
  // terminal list AND the project routing its rows depend on — was actually
  // read; an unknown or failed read stays honest.
  const coverage = listCoverage?.status ?? "available";
  const emptyLabel =
    coverage === "unknown"
      ? "Attention is starting — waiting for the terminal list and project registry."
      : coverage === "unavailable"
        ? (listCoverage?.staleRows ?? false)
          ? "Attention may be outdated — showing the last known state."
          : "Attention is unavailable right now — its data could not be read."
        : "Nothing needs you right now.";

  return (
    <div className="mc-attention" data-testid="attention-summary" data-coverage={coverage}>
      {sections.length === 0 ? (
        <div className="mc-attention-empty" data-testid="attention-empty">
          {emptyLabel}
        </div>
      ) : (
        <>
          {(listCoverage?.staleRows ?? false) && (coverage !== "available") ? (
            <div className="mc-attention-coverage" data-testid="attention-coverage-stale">
              {coverage === "unknown"
                ? "Refreshing attention data — showing the last known state."
                : "Some attention data could not be refreshed — rows may be outdated."}
            </div>
          ) : null}
          <div className="mc-attention-header">Needs you</div>
          {sections.map((section) => (
            <section
              key={section.key}
              className="mc-attention-section"
              data-testid={`attention-section-${section.key}`}
              aria-label={section.title}
            >
              <div className="mc-attention-section-title">
                {section.title}
                <span className="mc-attention-count">{section.entries.length}</span>
              </div>
              {section.entries.map((entry) => (
                <AttentionRow key={entry.sessionId} entry={entry} onFocus={onFocus} />
              ))}
            </section>
          ))}
        </>
      )}
    </div>
  );
}

/** One store handle over both shared caches so a single subscription covers all rows. */
function subscribeAttentionStores(listener: () => void): () => void {
  const stopActivity = subscribeWorkerActivity(listener);
  const stopFreshness = subscribeActivityFreshness(listener);
  return () => {
    stopActivity();
    stopFreshness();
  };
}

function stateChip(entry: AttentionEntry): string {
  if (entry.section === "needs-input") return "Needs input";
  return entry.pmConfirmed ? "Ready" : "Submitted";
}

function ariaFor(entry: AttentionEntry): string {
  const who = [entry.projectName, entry.seatLabel].filter(Boolean).join(" ");
  const parts = [`${stateChip(entry)}: ${who}`];
  if (entry.detailFull) parts.push(entry.detailFull);
  if (entry.ageLabel) parts.push(`reported ${entry.ageLabel} ago`);
  return `${parts.join(" — ")}. Activate to open this terminal.`;
}

function AttentionRow({
  entry,
  onFocus,
}: {
  entry: AttentionEntry;
  onFocus: (sessionId: string) => void;
}) {
  const chip = stateChip(entry);
  const chipClass =
    entry.section === "needs-input"
      ? "mc-attention-chip mc-attention-chip--needs-input"
      : `mc-attention-chip mc-attention-chip--ready${entry.currentReady ? " is-current" : ""}`;
  const body = (
    <>
      <span className={chipClass}>{chip}</span>
      <span className="mc-attention-who">
        <span className="mc-attention-project">{entry.projectName}</span>
        {entry.seatLabel ? (
          <span className="mc-attention-seat">{entry.seatLabel}</span>
        ) : null}
      </span>
      {entry.detail ? (
        <span className="mc-attention-detail" title={entry.detailFull ?? undefined}>
          {entry.detail}
        </span>
      ) : null}
      <span className="mc-attention-meta">
        {entry.ageLabel ? (
          <span className="mc-attention-age">{entry.ageLabel} ago</span>
        ) : null}
      </span>
    </>
  );
  // Every enumerated row is a live session (dead/closed rows are omitted in
  // the model), so every row is a raisable button.
  return (
    <button
      type="button"
      className="mc-attention-row"
      data-testid="attention-row"
      data-section={entry.section}
      data-session={entry.sessionId}
      aria-label={ariaFor(entry)}
      title={ariaFor(entry)}
      onClick={() => onFocus(entry.sessionId)}
    >
      {body}
    </button>
  );
}
