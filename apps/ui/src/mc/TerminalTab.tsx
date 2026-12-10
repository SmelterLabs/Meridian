import type { IDockviewPanelHeaderProps } from "dockview-react";
import { closeTerminal, terminalCloseError } from "./terminalClose";
import type { TermParams } from "./TerminalPanel";
import { terminalTabTitle, terminalTabTitleParts } from "./railLabel";
import { getCachedSeatRoster, subscribeSeatRoster } from "./seatPresentation";
import { normPath } from "./projectModel";
import { overflowMenu, type OverflowAction } from "./overflowMenu";
import { HarnessMark } from "../settings/harnessMarks";
import { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { WorkerActivityBadge } from "./WorkerActivityBadge";
import { WorkerDetailsToggle } from "./WorkerDetails";
import { getWorkerActivity, subscribeWorkerActivity } from "./workerActivity";
import { getObserved, useDisplayedPhase } from "./observedActivity";
import { liveHarnessModel, subscribeLiveHarnessModels } from "./modelDisplayName";
import "./railFastBadge.css";

/** Dispatched by a seat tile's ✕ menu; the rail opens its retire confirmation for `detail.folder`. */
export const RETIRE_SEAT_EVENT = "meridian:retire-seat";

/** The reviewer role of the seat whose worktree this tile is in, if any. */
export function reviewerRoleForTile(
  folder: string | null | undefined,
  workers: readonly { folder?: string | null; reviewer?: string | null }[],
): "primary" | "backup" | null {
  if (!folder) return null;
  const target = normPath(folder);
  const worker = workers.find(
    (candidate) =>
      typeof candidate.folder === "string" &&
      candidate.folder.length > 0 &&
      normPath(candidate.folder) === target,
  );
  return worker?.reviewer === "primary" || worker?.reviewer === "backup"
    ? worker.reviewer
    : null;
}

/** A tile is a seat tile when its folder is a registered worker's worktree. */
export function isSeatTile(
  folder: string | null | undefined,
  workers: readonly { folder?: string | null }[],
): boolean {
  if (!folder) return false;
  const target = normPath(folder);
  return workers.some(
    (worker) => typeof worker.folder === "string" && worker.folder.length > 0 && normPath(worker.folder) === target,
  );
}

/**
 * Floating-window title bar: the title, ↻ Restart and ✕ Close — nothing else
 * (the maintainer, 2026-09-23: the lock, pop-out, send-to-window and token chip are
 * gone; the width they took goes to the title). Titles that name an account
 * are derived live (the account can arrive late on reattach or change on a
 * restart); the worktree word is the part that shortens when the tab is
 * narrow, so the account stays readable.
 *
 * On a seat tile the ✕ is a two-item menu (the maintainer, 2026-09-23): close the tile
 * and keep the worktree, or retire the seat. Those choices used to live in the
 * Worker eligibility list's More actions menu; the tile is where they belong.
 */
export function TerminalTab(props: IDockviewPanelHeaderProps<TermParams>) {
  const { sessionId, folder } = props.params;
  const [roster, setRoster] = useState(getCachedSeatRoster);
  const activity = useSyncExternalStore(subscribeWorkerActivity,
    () => getWorkerActivity(sessionId), () => getWorkerActivity(sessionId));
  const phase = useDisplayedPhase(sessionId, activity.phase);
  const [closeMenu, setCloseMenu] = useState<{ index: number } | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const retiring = useRef(false);
  useEffect(() => subscribeSeatRoster(() => setRoster(getCachedSeatRoster())), []);
  // Muse's title names the live model, which arrives with the profile fetch.
  const harness = props.params.harness;
  useSyncExternalStore(subscribeLiveHarnessModels, () => liveHarnessModel(harness), () => liveHarnessModel(harness));
  const parts = terminalTabTitleParts(props.params, roster.accounts);
  const title =
    props.params.seatRole === "desk" ? props.api.title ?? "" : terminalTabTitle(props.params, roster.accounts);

  const closeTile = async () => {
    const panel = props.containerApi.getPanel(props.api.id);
    if (!panel) return false;
    setCloseError(null);
    try {
      return await closeTerminal(panel, () => props.containerApi.getPanel(props.api.id));
    } catch (error) {
      setCloseError(terminalCloseError(error));
      return false;
    }
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    closeTile();
  };

  const handleRestart = (e: React.MouseEvent) => {
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent("meridian:restart-terminal", { detail: { sessionId } }));
  };

  const seatTile = isSeatTile(folder, roster.workers);
  const reviewerRole = reviewerRoleForTile(folder, roster.workers);
  const closeActions: OverflowAction[] = [
    {
      key: "close",
      label: "Close — keeps the worktree",
      hint: "Ends this terminal and removes the tile. The seat and its worktree stay; Reopen it from Worker eligibility.",
      onSelect: closeTile,
    },
    {
      key: "retire",
      label: "Retire worker — deletes the seat",
      hint: "Ends this terminal, then asks you to confirm deleting the seat, its worktree folder and its number.",
      danger: true,
      onSelect: async () => {
        if (retiring.current) return;
        retiring.current = true;
        try {
          if (await closeTile()) {
            window.dispatchEvent(new CustomEvent(RETIRE_SEAT_EVENT, { detail: { folder } }));
          }
        } finally {
          retiring.current = false;
        }
      },
    },
  ];

  return (
    <div className="mc-tab">
      {closeError && <span className="mc-rail-error" role="alert" title={closeError}>{closeError}</span>}
      {/* The harness mark leads the title (the maintainer, 2026-09-23 evening). */}
      <HarnessMark className="mc-tab-mark" harness={props.params.harness} model={props.params.model} size={28} colored />
      <span className="mc-tab-title" title={title}>
        {parts ? (
          <>
            <span className="mc-tab-harness">{parts.harness}</span>
            <span className="mc-tab-sep"> · </span>
            <span className="mc-tab-worktree">{parts.worktree}</span>
            {parts.account ? (
              <>
                <span className="mc-tab-sep"> · </span>
                <span className="mc-tab-account">{parts.account}</span>
              </>
            ) : null}
          </>
        ) : (
          title
        )}
      </span>
      {reviewerRole ? (
        <span
          className={`mc-fleet-review-badge mc-tab-review-badge${reviewerRole === "backup" ? " mc-fleet-review-badge--backup" : ""}`}
          role="status"
          aria-label={reviewerRole === "primary" ? "Reviewer seat" : "Backup reviewer seat"}
          title={
            reviewerRole === "primary"
              ? "Reviews every finished slice. Takes no coding work."
              : "Reviews when the reviewer is busy. Still takes coding work, last in line."
          }
        >
          {reviewerRole === "primary" ? "Reviewer" : "Backup reviewer"}
        </span>
      ) : null}
      <div className="mc-tab-spacer" />
      {/* The slice strip is a full-width row under this header, owned by
          TerminalPanel (the maintainer, 2026-10-03: beside the badge it was a few characters wide). */}
      <WorkerActivityBadge phase={phase} completedAt={activity.completedAt} details={activity} note={getObserved(sessionId)?.detail} />
      {/* Compact worker-details toggle; the popover portals out, so the header keeps its size. */}
      <WorkerDetailsToggle sessionId={sessionId} params={props.params} />
      <button
        className="mc-tab-restart"
        title="Restart terminal (kills the process, respawns here)"
        onClick={handleRestart}
      >
        ↻
      </button>
      {seatTile ? (
        overflowMenu({
          id: `mc-tab-close-${sessionId}`,
          ariaLabel: "Close or retire this worker",
          open: closeMenu !== null,
          activeIndex: closeMenu?.index ?? -1,
          actions: closeActions,
          onOpen: (index) => setCloseMenu({ index }),
          onClose: () => setCloseMenu(null),
          onActiveIndex: (index) => setCloseMenu({ index }),
          className: "mc-tab-close-menu",
          menuClassName: "mc-tab-close-list",
          trigger: { label: "✕", className: "mc-tab-close", title: "Close or retire this worker" },
        })
      ) : (
        <button
          className="mc-tab-close"
          title="Close terminal"
          onClick={handleClose}
        >
          ✕
        </button>
      )}
    </div>
  );
}
