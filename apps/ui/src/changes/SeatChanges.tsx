import { useEffect, useState, type KeyboardEvent } from "react";
import type {
  SeatChangesFile,
  SeatChangesFileStatus,
  SeatChangesResponse,
} from "../transport/seatChanges";
import "./seatChanges.css";

export interface SeatChangesProps {
  /** The overview response, or null while loading, failed, or absent. */
  readonly data: SeatChangesResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  /** True when `data` is cached from an earlier fetch. */
  readonly stale: boolean;
  readonly selectedPath: string | null;
  readonly onSelectPath: (path: string | null) => void;
  readonly onRetry?: () => void;
}

const STATUS_LABELS: Record<SeatChangesFileStatus, string> = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  renamed: "Renamed",
  untracked: "Untracked",
  copied: "Copied",
  unmerged: "Unmerged",
};

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function lineCounts(file: SeatChangesFile): string | null {
  if (file.binary) return "binary";
  if (file.status === "untracked") return "untracked";
  if (file.additions === null || file.deletions === null) return "lines unavailable";
  return `+${file.additions} / -${file.deletions}`;
}

function areaFlags(file: SeatChangesFile): string | null {
  const areas: string[] = [];
  if (file.staged) areas.push("staged");
  if (file.unstaged) areas.push("unstaged");
  return areas.length > 0 ? areas.join(" · ") : null;
}

type DiffLineKind = "added" | "removed" | "hunk" | "context" | "meta";

function diffLineKind(line: string): DiffLineKind {
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("new file") ||
    line.startsWith("deleted file") ||
    line.startsWith("old mode") ||
    line.startsWith("new mode") ||
    line.startsWith("similarity") ||
    line.startsWith("rename ") ||
    line.startsWith("Binary files ")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return "added";
  if (line.startsWith("-") && !line.startsWith("---")) return "removed";
  return "context";
}

export function DiffBlock({ diff }: { readonly diff: string }) {
  const lines = diff.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return (
    <pre className="seat-changes-diff-code" tabIndex={0} aria-label="File diff">
      {lines.map((line, index) => (
        <span key={index} className={`seat-changes-diff-line is-${diffLineKind(line)}`}>
          {line === "" ? "\u00a0" : line}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

/**
 * Read-only seat Git overview. Renders purely from props: the parent owns
 * fetching, selection state, and retry. Facts only — no action here can
 * change the seat.
 */
export function SeatChanges({
  data,
  loading,
  error,
  stale,
  selectedPath,
  onSelectPath,
  onRetry,
}: SeatChangesProps) {
  const files: readonly SeatChangesFile[] = data?.files ?? [];
  const [activeIndex, setActiveIndex] = useState(() =>
    selectedPath ? Math.max(0, files.findIndex((file) => file.path === selectedPath)) : 0,
  );
  // An externally changed selection (or file list) moves the active row;
  // arrow keys keep working because they only touch the state, not the deps.
  useEffect(() => {
    if (!selectedPath) return;
    const index = files.findIndex((file) => file.path === selectedPath);
    if (index >= 0) setActiveIndex(index);
  }, [selectedPath, files]);
  const activeSafe = files.length === 0 ? 0 : Math.min(Math.max(0, activeIndex), files.length - 1);

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (files.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex(Math.min(files.length - 1, activeSafe + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(Math.max(0, activeSafe - 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(files.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const active = files[activeSafe];
      if (active) onSelectPath(active.path);
    } else if (event.key === "Escape") {
      onSelectPath(null);
    }
  };

  if (loading && !data) {
    return (
      <section className="seat-changes" aria-label="Seat changes">
        <div className="seat-changes-empty" role="status">
          Loading seat changes…
        </div>
      </section>
    );
  }

  if (error && !data) {
    return (
      <section className="seat-changes" aria-label="Seat changes">
        <div className="seat-changes-error" role="alert">
          <p>{error}</p>
          {onRetry ? (
            <button type="button" data-testid="seat-changes-retry" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="seat-changes" aria-label="Seat changes">
        <div className="seat-changes-empty" role="status">
          Seat changes unavailable.
        </div>
      </section>
    );
  }

  const fileDiff = data.file && data.file.path === selectedPath ? data.file : null;
  const diffRequested = selectedPath !== null && selectedPath !== undefined;

  return (
    <section className="seat-changes" aria-label="Seat changes">
      <header className="seat-changes-header">
        <div>
          <div className="seat-changes-eyebrow">Seat changes</div>
          <h2 className="seat-changes-title">{data.seatId}</h2>
          <p className="seat-changes-identity">
            {data.branch}
            {data.detachedHead ? " (detached)" : ""} · base {data.base.ref} @{" "}
            {shortSha(data.base.sha)} · HEAD {shortSha(data.headSha)}
          </p>
        </div>
        <div className="seat-changes-ahead" aria-label="Ahead and behind">
          <span>
            {data.ahead} ahead · {data.behind} behind
          </span>
        </div>
      </header>

      {stale ? (
        <p className="seat-changes-stale" role="status">
          Showing cached data from {data.generatedAt}.
        </p>
      ) : null}

      <p className="seat-changes-counts">
        {data.counts.dirty} dirty · {data.counts.untracked} untracked · {data.counts.ignored}{" "}
        ignored
      </p>

      {data.truncation.totalFiles === 0 ? (
        <p className="seat-changes-empty" role="status">
          Working tree clean — no changes against {data.base.ref}.
        </p>
      ) : (
        <div className="seat-changes-body">
          <div className="seat-changes-files-pane">
            <div
              className="seat-changes-files"
              role="listbox"
              aria-label="Changed files"
              aria-activedescendant={
                files.length > 0 ? `seat-changes-file-${activeSafe}` : undefined
              }
              tabIndex={0}
              onKeyDown={onListKeyDown}
            >
              {files.map((file, index) => {
                const counts = lineCounts(file);
                const areas = areaFlags(file);
                return (
                  <div
                    key={file.path}
                    id={`seat-changes-file-${index}`}
                    role="option"
                    aria-selected={file.path === selectedPath}
                    data-testid={`seat-changes-file-${file.path}`}
                    className={
                      `seat-changes-file${file.path === selectedPath ? " is-selected" : ""}` +
                      `${index === activeSafe ? " is-active" : ""}`
                    }
                    onClick={() => {
                      setActiveIndex(index);
                      onSelectPath(file.path);
                    }}
                  >
                    <span className="seat-changes-file-status">{STATUS_LABELS[file.status]}</span>
                    <span className="seat-changes-file-path">{file.path}</span>
                    {file.oldPath ? (
                      <span className="seat-changes-file-old">from {file.oldPath}</span>
                    ) : null}
                    <span className="seat-changes-file-meta">
                      {[counts, areas].filter((part) => part !== null).join(" · ")}
                    </span>
                  </div>
                );
              })}
            </div>
            {data.truncation.filesCapped ? (
              <p className="seat-changes-truncated" role="status">
                Showing {files.length} of {data.truncation.totalFiles} files.
              </p>
            ) : null}
          </div>

          <div className="seat-changes-diff-pane">
            {!diffRequested ? (
              <p className="seat-changes-empty" role="status">
                Select a file to view its diff.
              </p>
            ) : !fileDiff ? (
              <p className="seat-changes-empty" role="status">
                Diff for this path is not in this response.
              </p>
            ) : !fileDiff.available ? (
              <p className="seat-changes-empty" role="status">
                {fileDiff.untracked
                  ? "Untracked files have no diff — the path is not in the seat's HEAD."
                  : "Diff unavailable for this path."}
              </p>
            ) : fileDiff.diff === "" ? (
              <p className="seat-changes-empty" role="status">
                No differences for this path.
              </p>
            ) : (
              <>
                {fileDiff.binary ? (
                  <p className="seat-changes-binary" role="note">
                    Binary file — showing git&apos;s summary line only.
                  </p>
                ) : null}
                <DiffBlock diff={fileDiff.diff} />
                {fileDiff.truncated ? (
                  <p className="seat-changes-truncated" role="status">
                    Diff truncated at {fileDiff.byteCap} bytes.
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>
      )}

      {data.sharedPaths.length > 0 ? (
        <div className="seat-changes-shared">
          <h3>Also changed in other seats</h3>
          <ul>
            {data.sharedPaths.map((shared) => (
              <li key={shared.path}>
                <span className="seat-changes-shared-path">{shared.path}</span>{" "}
                <span className="seat-changes-shared-seats">{shared.seats.join(", ")}</span>
              </li>
            ))}
          </ul>
          <p className="seat-changes-shared-note">Shared paths are informational only.</p>
        </div>
      ) : null}

      {data.coverage.notes.length > 0 ? (
        <div className="seat-changes-notes">
          <h3>
            Coverage{data.coverage.partial ? " (partial)" : ""}
          </h3>
          <ul>
            {data.coverage.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
