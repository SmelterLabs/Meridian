/**
 * Integration of the read-only project-wide shared changed paths (slice
 * I-OVERLAP): the entry control MissionControl can place, and the panel that
 * fetches GET /project-overlaps once on open and on explicit Refresh only —
 * no polling, no automatic action. The panel uses the shared
 * `DismissiblePanel` shell from SeatChangesPanel.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ProjectOverlaps } from "../changes/ProjectOverlaps";
import {
  getProjectOverlaps,
  type ProjectOverlapsRequest,
  type ProjectOverlapsResponse,
} from "../transport/projectOverlaps";
import { DismissiblePanel } from "./SeatChangesPanel";

export type ProjectOverlapsLoader = (
  request: ProjectOverlapsRequest,
  signal: AbortSignal,
) => Promise<ProjectOverlapsResponse>;

const defaultLoader: ProjectOverlapsLoader = (request, signal) => getProjectOverlaps({ signal }, request);

const WRONG_PROJECT_MESSAGE = "The scan answered for a different project. Refresh to try again.";

export interface ProjectOverlapsPanelProps {
  /** Registered project key; the Bridge resolves the seats from it. */
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly onClose: () => void;
  readonly load?: ProjectOverlapsLoader;
}

/**
 * Scans on open and on Refresh. Closing or switching project aborts the scan
 * in flight, and an answer from a superseded request is ignored. A failed
 * refresh keeps the last successful scan, shown as stale; switching project
 * drops the previous project's data instead of showing it as stale.
 */
export function ProjectOverlapsPanel({ projectKey, projectLabel, onClose, load = defaultLoader }: ProjectOverlapsPanelProps) {
  const [data, setData] = useState<ProjectOverlapsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const hasData = useRef(false);
  // The loader is read at call time so a new function identity never triggers a rescan.
  const loader = useRef(load);
  loader.current = load;

  const scan = useCallback(() => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    const current = () => !controller.signal.aborted && inFlight.current === controller;
    loader.current({ projectKey }, controller.signal).then(
      (next) => {
        if (!current()) return;
        if (next.projectKey !== projectKey) {
          setError(WRONG_PROJECT_MESSAGE);
          setStale(hasData.current);
          setLoading(false);
          return;
        }
        hasData.current = true;
        setData(next);
        setError(null);
        setStale(false);
        setLoading(false);
      },
      (failure: unknown) => {
        if (!current()) return;
        setError(failure instanceof Error && failure.message ? failure.message : "The scan failed. Try again.");
        setStale(hasData.current);
        setLoading(false);
      },
    );
  }, [projectKey]);

  useEffect(() => {
    hasData.current = false;
    setData(null);
    setError(null);
    setStale(false);
    scan();
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [scan]);

  return (
    <DismissiblePanel
      title={`Shared changed paths — ${projectLabel}`}
      onClose={onClose}
      actions={
        <button
          type="button"
          className="mc-insight-button"
          disabled={loading}
          aria-label={`Refresh shared changed paths for ${projectLabel}`}
          onClick={scan}
        >
          Refresh
        </button>
      }
    >
      <ProjectOverlaps
        projectLabel={projectLabel}
        data={data}
        loading={loading}
        error={error}
        stale={stale}
        onRetry={scan}
      />
    </DismissiblePanel>
  );
}

export interface ProjectOverlapsEntryProps {
  /** The active project's registered key, or null when there is no project to scan. */
  readonly projectKey: string | null;
  readonly projectLabel: string;
  readonly load?: ProjectOverlapsLoader;
}

/** The "Shared paths" control. Opens the panel for the active project; disabled without one. */
export function ProjectOverlapsEntry({ projectKey, projectLabel, load }: ProjectOverlapsEntryProps) {
  // The open state belongs to ONE project identity. ANY projectKey change —
  // losing the project or moving to a different one and later back — discards
  // the stale open intent during render, before a panel for the old project
  // can appear or scan again. It never reopens on its own.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const seenKey = useRef(projectKey);
  if (seenKey.current !== projectKey) {
    seenKey.current = projectKey;
    if (openFor !== null) setOpenFor(null);
  }
  const open = openFor !== null && openFor === projectKey;
  return (
    <>
      <button
        type="button"
        className="mc-insight-button"
        disabled={projectKey === null}
        aria-haspopup="dialog"
        title={
          projectKey
            ? `Read-only: paths with uncommitted changes in more than one seat of ${projectLabel}`
            : "Select a project to see shared changed paths"
        }
        onClick={() => setOpenFor(projectKey)}
      >
        Shared paths
      </button>
      {open && projectKey ? (
        <ProjectOverlapsPanel
          projectKey={projectKey}
          projectLabel={projectLabel}
          onClose={() => setOpenFor(null)}
          {...(load ? { load } : {})}
        />
      ) : null}
    </>
  );
}
