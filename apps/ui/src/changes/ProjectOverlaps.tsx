import type {
  ProjectOverlapsResponse,
  ProjectOverlapsSeat,
  ProjectOverlapsSeatState,
} from "../transport/projectOverlaps";
import "./ProjectOverlaps.css";

export interface ProjectOverlapsProps {
  readonly projectLabel: string;
  /** The last successful scan, or null while loading, failed, or absent. */
  readonly data: ProjectOverlapsResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  /** True when `data` is from an earlier scan and the latest refresh failed. */
  readonly stale: boolean;
  readonly onRetry?: () => void;
}

const STATE_LABELS: Record<ProjectOverlapsSeatState, string> = {
  scanned: "Scanned",
  capped: "Scanned (capped)",
  failed: "Not read",
  skipped: "Skipped",
};

export const PROJECT_OVERLAPS_SCOPE_TEXT =
  "Compares each seat's uncommitted changes (staged, unstaged and untracked files) against that seat's own HEAD. " +
  "Changes already committed on seat branches are not included. A shared path is potential overlap, not a proven merge conflict.";

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "—";
}

function seatName(seat: ProjectOverlapsSeat | undefined, seatId: string): string {
  if (!seat) return seatId;
  return seat.branch ? `${seat.label} (${seat.branch})` : seat.label;
}

/**
 * Read-only project-wide shared changed paths. Renders purely from props:
 * the parent owns fetching, refresh and staleness. Facts only — nothing here
 * can change a seat.
 */
export function ProjectOverlaps({ projectLabel, data, loading, error, stale, onRetry }: ProjectOverlapsProps) {
  const scope = (
    <p className="project-overlaps-scope" role="note">
      {PROJECT_OVERLAPS_SCOPE_TEXT}
    </p>
  );

  if (!data) {
    return (
      <section className="project-overlaps" aria-label={`Shared changed paths for ${projectLabel}`}>
        {scope}
        {loading ? (
          <p className="project-overlaps-empty" role="status">
            Scanning seats…
          </p>
        ) : error ? (
          <div className="project-overlaps-error" role="alert">
            <p>{error}</p>
            {onRetry ? (
              <button type="button" className="mc-insight-button" onClick={onRetry}>
                Retry
              </button>
            ) : null}
          </div>
        ) : (
          <p className="project-overlaps-empty" role="status">
            Shared changed paths unavailable.
          </p>
        )}
      </section>
    );
  }

  const seatsById = new Map(data.seats.map((seat) => [seat.seatId, seat]));
  const { coverage } = data;

  return (
    <section className="project-overlaps" aria-label={`Shared changed paths for ${projectLabel}`}>
      {scope}
      <p className="project-overlaps-freshness">
        Scanned <time dateTime={data.generatedAt}>{data.generatedAt}</time> · {coverage.scannedSeats} of{" "}
        {coverage.registeredSeats} registered seat{coverage.registeredSeats === 1 ? "" : "s"} read
        {coverage.omittedSeats > 0
          ? ` · ${coverage.omittedSeats} registry entr${coverage.omittedSeats === 1 ? "y" : "ies"} not listed`
          : null}
        {loading ? <span role="status"> · Refreshing…</span> : null}
      </p>

      {stale ? (
        <div className="project-overlaps-stale" role="status">
          Showing the last successful scan from {data.generatedAt}; the latest refresh failed
          {error ? `: ${error}` : "."}
        </div>
      ) : null}

      {coverage.partial ? (
        <p className="project-overlaps-partial" role="status">
          Partial coverage: some seats or paths were not compared, so overlap may be missing from this list.
        </p>
      ) : null}

      {data.overlaps.length === 0 ? (
        <p className="project-overlaps-empty" role="status">
          {coverage.partial
            ? "No shared changed paths among the seats and paths that were compared. Coverage is partial."
            : `No shared changed paths: all ${coverage.scannedSeats} registered seat${
                coverage.scannedSeats === 1 ? " was" : "s were"
              } read and no uncommitted path is changed in two seats.`}
        </p>
      ) : (
        <ul className="project-overlaps-list" aria-label="Paths changed in more than one seat">
          {data.overlaps.map((overlap) => (
            <li key={overlap.path} className="project-overlaps-item">
              <span className="project-overlaps-path">{overlap.path}</span>
              {overlap.renamed ? (
                <span className="project-overlaps-tag" title="At least one seat renamed to or from this path">
                  rename
                </span>
              ) : null}
              <span className="project-overlaps-seats">
                {overlap.seats.length} seats: {overlap.seats.map((id) => seatName(seatsById.get(id), id)).join(", ")}
              </span>
            </li>
          ))}
        </ul>
      )}

      <table className="project-overlaps-table" aria-label="Seats in this scan">
        <thead>
          <tr>
            <th scope="col">Seat</th>
            <th scope="col">Branch</th>
            <th scope="col">HEAD</th>
            <th scope="col">Base</th>
            <th scope="col">State</th>
            <th scope="col">Changed paths</th>
            <th scope="col">Observed</th>
          </tr>
        </thead>
        <tbody>
          {data.seats.map((seat) => (
            <tr key={seat.seatId} className={`project-overlaps-seat is-${seat.state}`}>
              <th scope="row">{seat.label}</th>
              <td>
                {seat.branch ?? (seat.detachedHead ? "detached" : "—")}
              </td>
              <td className="project-overlaps-mono">{shortSha(seat.headSha)}</td>
              <td className="project-overlaps-mono">
                {seat.base ? `${seat.base.ref} @ ${shortSha(seat.base.sha)}` : "—"}
              </td>
              <td>
                {STATE_LABELS[seat.state]}
                {seat.note ? <span className="project-overlaps-note"> — {seat.note}</span> : null}
              </td>
              <td>{seat.changedPaths ?? "—"}</td>
              <td>{seat.observedAt ? <time dateTime={seat.observedAt}>{seat.observedAt}</time> : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {coverage.notes.length > 0 ? (
        <div className="project-overlaps-notes">
          <h3>Coverage notes</h3>
          <ul>
            {coverage.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
