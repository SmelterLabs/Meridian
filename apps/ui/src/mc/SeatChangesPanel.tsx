/**
 * Integration of the read-only seat-change overview (slice F-W): which seat
 * is selected, the toolbar entry that opens it, and the panel that fetches
 * GET /seat-changes on open and on explicit refresh only — no polling.
 * `DismissiblePanel` is the shared dialog shell (also used by the title
 * bar's diagnostics panel): Escape from the focused control closes it and
 * focus returns to whatever opened it.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../components/useModalFocus";
import { SeatChanges } from "../changes/SeatChanges";
import {
  getSeatChanges,
  type SeatChangesRequest,
  type SeatChangesResponse,
} from "../transport/seatChanges";
import { normPath, type Project } from "./projectModel";
import type { McSession } from "./railLabel";
import "./seatChangesPanel.css";

export interface DismissiblePanelProps {
  readonly title: string;
  readonly onClose: () => void;
  /** Extra header controls (Refresh, …) placed before Close. */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

/**
 * Modal panel in a body portal. Focus moves to Close on open; Tab wraps
 * inside while open and the background is inert; Escape from any focused
 * control inside closes; on unmount focus returns to the element that was
 * focused when it opened. Behavior comes from the shared useModalFocus hook.
 */
export function DismissiblePanel({ title, onClose, actions, children }: DismissiblePanelProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus({ onClose, initialFocus: closeRef });
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="mc-insight-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="mc-insight-panel" role="dialog" aria-modal="true" aria-label={title}>
        <header className="mc-insight-panel-header">
          <h2 className="mc-insight-panel-title">{title}</h2>
          <div className="mc-insight-panel-actions">
            {actions}
            <button ref={closeRef} type="button" className="mc-insight-button" onClick={onClose}>
              Close
            </button>
          </div>
        </header>
        <div className="mc-insight-panel-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export interface SelectedSeat {
  readonly folder: string;
  /** The registry's label for the seat, else its id. */
  readonly label: string;
}

/**
 * The active tile's seat when that tile runs in a registered worker folder of
 * the active project; otherwise null (Home Base, the project root, no tile).
 */
export function selectedWorkerSeat(
  projects: readonly Project[],
  activeFolder: string,
  sessions: readonly McSession[],
  activeId: string | null,
): SelectedSeat | null {
  if (!activeId) return null;
  const session = sessions.find((candidate) => candidate.id === activeId);
  if (!session?.folder) return null;
  const project = projects.find((candidate) => normPath(candidate.folder) === normPath(activeFolder));
  const seat = project?.workers?.find(
    (worker) => typeof worker.folder === "string" && worker.folder.length > 0 && normPath(worker.folder) === normPath(session.folder),
  );
  if (!seat?.folder) return null;
  const label = typeof seat.label === "string" && seat.label.trim() ? seat.label : seat.id ?? seat.folder;
  return { folder: seat.folder, label };
}

export type SeatChangesLoader = (request: SeatChangesRequest, signal: AbortSignal) => Promise<SeatChangesResponse>;

const defaultLoader: SeatChangesLoader = (request, signal) => getSeatChanges({ signal }, request);

export interface SeatChangesPanelProps {
  readonly folder: string;
  readonly label: string;
  readonly onClose: () => void;
  readonly load?: SeatChangesLoader;
}

/** Fetches on open, on selecting a file, and on Refresh; a failed refetch keeps the last data as stale. */
export function SeatChangesPanel({ folder, label, onClose, load = defaultLoader }: SeatChangesPanelProps) {
  const [data, setData] = useState<SeatChangesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const hasData = useRef(false);

  const fetchChanges = useCallback(
    (path: string | null) => {
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      setLoading(true);
      const request: SeatChangesRequest = path === null ? { folder } : { folder, path };
      load(request, controller.signal).then(
        (next) => {
          if (controller.signal.aborted) return;
          hasData.current = true;
          setData(next);
          setError(null);
          setStale(false);
          setLoading(false);
        },
        (failure: unknown) => {
          if (controller.signal.aborted) return;
          setError(failure instanceof Error ? failure.message : String(failure));
          setStale(hasData.current);
          setLoading(false);
        },
      );
    },
    [folder, load],
  );

  useEffect(() => {
    fetchChanges(null);
    return () => inFlight.current?.abort();
  }, [fetchChanges]);

  const onSelectPath = (path: string | null) => {
    setSelectedPath(path);
    if (path !== null) fetchChanges(path);
  };

  return (
    <DismissiblePanel
      title={`Changes — ${label}`}
      onClose={onClose}
      actions={
        <button type="button" className="mc-insight-button" disabled={loading} onClick={() => fetchChanges(selectedPath)}>
          Refresh
        </button>
      }
    >
      {stale && error ? (
        <p className="mc-insight-error" role="alert">
          {error}
        </p>
      ) : null}
      <SeatChanges
        data={data}
        loading={loading}
        error={error}
        stale={stale}
        selectedPath={selectedPath}
        onSelectPath={onSelectPath}
        onRetry={() => fetchChanges(selectedPath)}
      />
    </DismissiblePanel>
  );
}

export interface SeatChangesEntryProps {
  readonly seat: SelectedSeat | null;
  readonly load?: SeatChangesLoader;
}

/** The per-seat "Changes" control. Disabled until a registered worker seat's tile is active. */
export function SeatChangesEntry({ seat, load }: SeatChangesEntryProps) {
  const [openSeat, setOpenSeat] = useState<SelectedSeat | null>(null);
  return (
    <div className="mc-seat-tools">
      <button
        type="button"
        className="mc-insight-button"
        disabled={seat === null}
        aria-haspopup="dialog"
        title={seat ? `Read-only Git changes for ${seat.label}` : "Select a worker seat's tile to see its changes"}
        onClick={() => {
          if (seat) setOpenSeat(seat);
        }}
      >
        Changes
      </button>
      <span className="mc-seat-tools-label">{seat ? seat.label : "No worker seat selected"}</span>
      {openSeat ? (
        <SeatChangesPanel
          folder={openSeat.folder}
          label={openSeat.label}
          onClose={() => setOpenSeat(null)}
          {...(load ? { load } : {})}
        />
      ) : null}
    </div>
  );
}
