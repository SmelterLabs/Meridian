import { useEffect, useState } from "react";
import { getTransport } from "../transport";
import { getProfiles } from "../transport/profiles";
import { loadAccountOptions } from "../transport/accounts";
import { type AccountOption } from "./accountChoice";
import { createSequencedTick, startVisiblePoll } from "./visiblePoll";
import { isDocumentVisible, onVisibilityChange } from "../visibility";
import {
  railLabel,
  runningProfileId,
  type McSession,
  type RailProfile,
} from "./railLabel";
import {
  getCachedSeatRoster,
  mapDaemonPtySessions,
  proveFreshRetirement,
  publishSeatRoster,
  sameShallowRecords,
  type AccountPolicyLite,
  type PtySessionLite,
  type SeatRosterSnapshot,
} from "./seatPresentation";
import {
  TileAccountChip,
  getCachedUsageRoster,
  publishFolderProfile,
  subscribeUsageRoster,
} from "./UsageStrip";
import { ProjectsRail } from "./ProjectsRail";
import { useModalFocus } from "../components/useModalFocus";
import { type ProjectSessionRow } from "./projectRows";
import {
  normPath,
  type ProjectsLoadError,
  type Project,
} from "./projectModel";
import { attentionRowsByProject } from "./attentionNavigation";
import { AttentionSummary } from "./AttentionSummary";
import type { WorkspaceState } from "./workspaces";
import { reloadProjectsBridge } from "../settings/bridgeClient";
import { eligibleSeats, supportsWorkerSeats, workersFromProject, type SeatReviewerRole, type WorkerSeatLite } from "./builderFolders";
import { WorkerEligibility } from "./WorkerEligibility";
import { RETIRE_SEAT_EVENT } from "./TerminalTab";
import { NewTerminalDialog, type NewTerminalLaunch } from "./NewTerminalDialog";
import {
  CLEAN_CHECK_REFUSAL_CODES,
  parseWorkerServiceFailure,
  type RemoveWorkerResult,
  type WorkerServiceFailure,
  WorkerRosterDialog,
  type WorkerRosterServices,
} from "./WorkerRosterDialog";

// Side-effect import ON PURPOSE: the rail's styles travel with the component,
// so it renders styled wherever it is mounted (tests, standalone).
import "./missionControl.css";
import "./railFastBadge.css";

const transport = getTransport();

/** The left control rail: what is used all day. The projects, the Attention
 *  summary, the error or notice line, the action row (+ New terminal, + Add
 *  worker, Default fleet, Arrange grid), the active project's plain Workers list, and the Apps
 *  launchers as one row at the foot. Setup (Accounts, Fast, the full worker
 *  eligibility controls) lives in the settings window. */
export function McRail({
  rows,
  activeId,
  onFocus,
  onClose,
  onTidy,
  onSpawnAll,
  projects,
  projectsLoadError,
  projectsPending,
  sessionsByWorkspace,
  workspaceState,
  onSwitchWorkspace,
  onCloseProject,
  onDeleteProject,
  onRefreshProjects,
  onOpenWorker,
  onNewTerminal,
  onWorkerRemoved,
  onResumeConversation,
  fleetProject,
  ptySessions,
  profiles,
  railError,
  railNotice,
  defaultFleetBusy,
  onSeatAccountChange,
  width,
  onFocusAttentionSession,
  attentionNotice,
}: {
  rows: McSession[];
  activeId: string | null;
  onFocus: (id: string) => void;
  onClose: (id: string) => void;
  onTidy: () => void;
  onSpawnAll: () => void;
  /** Unused since Accounts moved to the settings window; removed at integration. */
  onOpenAccounts?: () => void;
  /** Unused since Accounts moved to the settings window; removed at integration. */
  accountsOpen?: boolean;
  projects?: Project[];
  /** The Bridge's fail-closed diagnostic for the last failed projects read. */
  projectsLoadError?: ProjectsLoadError | null;
  /** True while the current registry read has not settled (pending ≠ success). */
  projectsPending?: boolean;
  sessionsByWorkspace?: Map<string, ProjectSessionRow[]>;
  workspaceState?: WorkspaceState;
  onSwitchWorkspace?: (folder: string) => void;
  onCloseProject?: (folder: string) => void;
  onDeleteProject?: (folder: string) => void;
  onRefreshProjects?: () => unknown | Promise<unknown>;
  onOpenWorker?: (worker: WorkerSeatLite) => void;
  /** Open a plain terminal in the active project's folder or one of its tasks' copies. */
  onNewTerminal?: (launch: NewTerminalLaunch) => void;
  onWorkerRemoved?: (worker: WorkerSeatLite) => void;
  onResumeConversation?: (folder: string, claudeSessionId: string) => void;
  /** Active workspace project — the rail ranks/stands-by its registered worker seats. */
  fleetProject?: Project;
  /** Unused since the rail's Workers list became read-only (eligibility is
   *  edited in the settings window); removed at integration. */
  onSeatEligibilityChange?: (
    seats: { id: string; standby: boolean; reviewer?: SeatReviewerRole | null }[],
  ) => void | Promise<void>;
  /** Daemon-global PTY list (`pty_list_sessions`). Window-independent. */
  ptySessions?: PtySessionLite[];
  profiles?: RailProfile[];
  /** The last rail-level failure (open worker, eligibility save, default fleet). */
  railError?: string | null;
  /** Progress notice while default fleet or other long operations run. */
  railNotice?: string | null;
  /** True while the default fleet is running (disables the button and changes label). */
  defaultFleetBusy?: boolean;
  /** A roster row's Account changed (the parent restarts that seat's open tile). */
  onSeatAccountChange?: (worker: WorkerSeatLite, accountId: string) => void;
  /** The rail's width in px (the resize handle lives in the parent). */
  width?: number;
  /** Raise an attention row's PTY session (navigation only; the parent owns it). */
  onFocusAttentionSession?: (ptySessionId: string) => void;
  /** Bounded navigation outcome line (target gone, routing unavailable, …). */
  attentionNotice?: string | null;
}) {
  const [workerRosterOpen, setWorkerRosterOpen] = useState(false);
  const [newTerminalOpen, setNewTerminalOpen] = useState(false);
  // Start from the shared cache so a mount never republishes a blank
  // snapshot over identities another surface already loaded; the poll
  // refreshes from here, and only successful reads land.
  const [fetchedProfiles, setFetchedProfiles] = useState<RailProfile[]>(() => [
    ...getCachedSeatRoster().profiles,
  ]);
  const [fetchedAccounts, setFetchedAccounts] = useState<AccountOption[]>(() => [
    ...(getCachedSeatRoster().accounts ?? []),
  ]);
  const [fetchedAccountPolicy, setFetchedAccountPolicy] = useState<AccountPolicyLite | null>(
    () => getCachedSeatRoster().accountPolicy ?? null,
  );
  const [fetchedPtySessions, setFetchedPtySessions] = useState<PtySessionLite[]>(() => [
    ...(getCachedSeatRoster().ptySessions ?? []),
  ]);
  // Coverage of the terminal list the attention summary reads, tracked in
  // THIS poll's success/error handling (no second poll): unknown until a read
  // succeeds (a pre-populated shared cache counts as known), available after
  // any successful read (including an authoritative empty list), unavailable
  // after a failed/malformed read while the last-known rows are retained.
  const [ptyListCoverage, setPtyListCoverage] = useState<"unknown" | "available" | "unavailable">(
    () => ((getCachedSeatRoster().ptySessions ?? []).length > 0 ? "available" : "unknown"),
  );
  // A delayed polling response must not republish a snapshot over a newer
  // shared roster update (for example a profile-label change delivered by a
  // mounted surface). Track the last snapshot this rail itself published and
  // yield once when another publisher wins the race.
  const [rosterPublication] = useState(() => ({
    hasPublished: false,
    snapshot: getCachedSeatRoster(),
  }));
  const badgeProfiles = profiles ?? fetchedProfiles;
  const badgePtySessions = ptySessions ?? fetchedPtySessions;
  const [usageRoster, setUsageRoster] = useState(getCachedUsageRoster);
  const [retireCandidate, setRetireCandidate] = useState<WorkerSeatLite | null>(null);
  const [retiringSeat, setRetiringSeat] = useState(false);
  const [retireError, setRetireError] = useState<WorkerServiceFailure | null>(null);
  const retireDialogRef = useModalFocus<HTMLDivElement>({
    active: retireCandidate !== null,
    onClose: () => {
      setRetireCandidate(null);
      setRetireError(null);
    },
  });

  useEffect(() => {
    let active = true;
    // Single-flight scheduled ticks with newest-wins generations (mirroring
    // the worker-activity poll): a slow read can never overwrite newer state.
    // Failed reads resolve to "no new information" and leave cached data
    // alone; only successful reads — including authoritative empties — land.
    const sequenced = createSequencedTick((isLatest) =>
      Promise.all([
        getProfiles().then(
          (doc) => (Array.isArray(doc?.profiles) ? doc.profiles : undefined),
          () => undefined,
        ),
        // A rejected or malformed PTY read resolves to "no new information"
        // (never to an empty list): only a fully validated row array lands below.
        transport.call<unknown>("pty_list_sessions").then(
          (value) => mapDaemonPtySessions(value),
          () => undefined,
        ),
        loadAccountOptions().catch(() => null),
      ]).then(([profilesList, sessions, accountTruth]) => {
        if (!active || !isLatest()) return;
        if (accountTruth && Array.isArray(accountTruth.accounts)) {
          setFetchedAccounts((previous) =>
            sameShallowRecords(previous, accountTruth.accounts)
              ? previous
              : accountTruth.accounts,
          );
          setFetchedAccountPolicy((previous) =>
            previous &&
            previous.enabled === accountTruth.policy.enabled &&
            sameShallowRecords(previous.policies, accountTruth.policy.policies)
              ? previous
              : accountTruth.policy,
          );
        }
        if (profilesList !== undefined) {
          const nextProfiles = profilesList.map((profile) => ({
            id: profile.id,
            label: profile.label,
            harness: profile.harness,
            model: profile.model,
            standby: profile.standby,
            rank:
              typeof (profile as { rank?: unknown }).rank === "number"
                ? (profile as { rank: number }).rank
                : undefined,
            ...(typeof (profile as { effort?: unknown }).effort === "string"
              ? { effort: (profile as { effort?: unknown }).effort as string }
              : {}),
          }));
          setFetchedProfiles((previous) =>
            sameShallowRecords(previous, nextProfiles) ? previous : nextProfiles,
          );
        }
        // Failed/malformed PTY reads keep the last-known sessions, so the
        // roster keeps reporting live terminals until a valid read — an
        // authoritative empty array is the only thing that clears them. The
        // coverage flag records which happened, so the attention summary can
        // label retained rows honestly instead of claiming an all-clear.
        setPtyListCoverage(sessions !== undefined ? "available" : "unavailable");
        if (sessions !== undefined) {
          const nextPtySessions = sessions;
          setFetchedPtySessions((previous) =>
            sameShallowRecords(previous, nextPtySessions) ? previous : nextPtySessions,
          );
        }
      }),
    );
    // Visibility return is an on-demand refresh, not a scheduled tick: it
    // invalidates the current generation so a read pending across hide/show goes
    // stale instead of publishing pre-hide data as current. Overlap stays
    // bounded — at most one interval is armed, and only the newest
    // generation's results land.
    const stop = startVisiblePoll({
      tick: () => sequenced.runUnlessInflight(),
      onReturn: () => sequenced.run(),
      isVisible: isDocumentVisible,
      onVisibilityChange,
    });
    // A saved Accounts dialog must reach the launch cache before the poll
    // would: Restart/Open read the policy primary from that cache. The
    // on-demand run invalidates the old generation immediately and coalesces
    // one latest refresh behind any actual in-flight operation.
    const onAccountsChanged = () => sequenced.run();
    window.addEventListener("meridian:accounts-changed", onAccountsChanged);
    return () => {
      active = false;
      sequenced.dispose();
      stop();
      window.removeEventListener("meridian:accounts-changed", onAccountsChanged);
    };
  }, [fleetProject]);

  useEffect(() => subscribeUsageRoster(() => setUsageRoster(getCachedUsageRoster())), []);

  useEffect(() => {
    const currentRoster = getCachedSeatRoster();
    if (
      rosterPublication.hasPublished &&
      currentRoster !== rosterPublication.snapshot
    ) {
      rosterPublication.snapshot = currentRoster;
      return;
    }
    const workers = workersFromProject(fleetProject);
    const reviewerByWorkerId = new Map(
      eligibleSeats(fleetProject).map((seat) => [seat.id, seat.reviewer] as const),
    );
    publishSeatRoster({
      workers: workers.flatMap((worker) =>
        typeof worker.id === "string" && worker.id.length > 0
          ? [
              {
                id: worker.id,
                folder: worker.folder,
                number: typeof worker.number === "number" ? worker.number : null,
                label: typeof worker.label === "string" ? worker.label : null,
                lastProfileId:
                  typeof worker.lastProfileId === "string"
                    ? worker.lastProfileId
                    : null,
                harness:
                  typeof worker.harness === "string" ? worker.harness : null,
                model: typeof worker.model === "string" ? worker.model : null,
                ...(reviewerByWorkerId.get(worker.id)
                  ? { reviewer: reviewerByWorkerId.get(worker.id) }
                  : {}),
              },
            ]
          : [],
      ) as SeatRosterSnapshot["workers"],
      profiles: badgeProfiles,
      accounts: fetchedAccounts,
      accountPolicy: fetchedAccountPolicy,
      railRows: rows,
      ptySessions: badgePtySessions,
    });
    rosterPublication.hasPublished = true;
    rosterPublication.snapshot = getCachedSeatRoster();
    for (const row of rows) {
      publishFolderProfile(
        row.folder,
        runningProfileId(row, {
          workers,
          profiles: badgeProfiles,
        }),
      );
    }
  }, [rows, fleetProject, badgeProfiles, badgePtySessions, fetchedAccounts, fetchedAccountPolicy]);

  const openExternalApp = (app: string) => {
    transport.call("open_external_app", { app }).catch((e) =>
      console.error("open_external_app failed", app, e),
    );
  };

  // A seat tile's ✕ menu chose Retire: open the same confirmation the rail
  // owns, for the registered seat whose worktree the tile was in. The tile
  // has already ended its terminal, so the confirm's live-work proof passes.
  useEffect(() => {
    const onRetireSeat = (event: Event) => {
      const folder = (event as CustomEvent<{ folder?: string }>).detail?.folder;
      if (!folder || !fleetProject) return;
      const target = normPath(folder);
      const worker = workersFromProject(fleetProject).find(
        (candidate) => typeof candidate.folder === "string" && normPath(candidate.folder) === target,
      );
      if (!worker) return;
      setRetireCandidate(worker);
      setRetireError(null);
    };
    window.addEventListener(RETIRE_SEAT_EVENT, onRetireSeat);
    return () => window.removeEventListener(RETIRE_SEAT_EVENT, onRetireSeat);
  }, [fleetProject]);

  const handleRetire = async (keepFolder = false) => {
    if (!fleetProject || !retireCandidate?.id || retiringSeat) return;
    setRetiringSeat(true);
    setRetireError(null);
    try {
      const [ptySessions] = await Promise.allSettled([
        transport.call<unknown>("pty_list_sessions"),
      ]);
      const proof = proveFreshRetirement({
        seat: {
          id: retireCandidate.id,
          folder:
            typeof retireCandidate.folder === "string" ? retireCandidate.folder : null,
        },
        ptySessions,
        rows,
      });
      if (!proof.ok) {
        setRetireError({ message: proof.message });
        return;
      }
      if (proof.blocked) {
        const name = retireCandidate.label ?? retireCandidate.id;
        setRetireError({
          message: `${name} still has a live terminal. Close it first, then retire the seat.`,
        });
        return;
      }
      // NOTHING is announced to the parent before the Bridge agrees. The seat
      // removal callback closes the seat's tiles and drops it from the caller's
      // roster, so firing it optimistically made a REFUSED removal (409 dirty,
      // unmerged commits) still take the seat off the UI while the worktree
      // survived on disk. Both the clean path and the keep-folder escape hatch
      // run through here, so both are gated by the same await.
      const result = await transport.call<RemoveWorkerResult>("remove_worker", {
        projectFolder: fleetProject.folder,
        workerId: retireCandidate.id,
        ...(keepFolder ? { keepFolder: true } : {}),
      });
      await onRefreshProjects?.();
      onWorkerRemoved?.(result?.removed ?? retireCandidate);
      setRetireCandidate(null);
    } catch (caught) {
      setRetireError(parseWorkerServiceFailure(caught));
    } finally {
      setRetiringSeat(false);
    }
  };

  const showProjects =
    projects &&
    sessionsByWorkspace &&
    workspaceState &&
    onSwitchWorkspace &&
    onCloseProject &&
    onDeleteProject &&
    onRefreshProjects &&
    onResumeConversation;

  const addWorkerButton =
    supportsWorkerSeats(fleetProject) ? (
      <button
        type="button"
        className="mc-new mc-add-worker"
        data-testid="mc-add-worker"
        title="Add or remove a worker seat for this project"
        aria-expanded={workerRosterOpen}
        onClick={() => setWorkerRosterOpen((open) => !open)}
      >
        + Add worker
      </button>
    ) : null;

  const workerLaunch = (
    <div className="mc-rail-actions">
      {onNewTerminal && fleetProject ? (
        <button
          type="button"
          className="mc-new mc-new-terminal"
          data-testid="mc-new-terminal"
          title="Open a CLI or a shell in this project's folder or in one of its tasks"
          onClick={() => setNewTerminalOpen(true)}
        >
          + New terminal
        </button>
      ) : null}
      {addWorkerButton}
      <button
        type="button"
        className="mc-new mc-fleet-launch"
        onClick={onSpawnAll}
        disabled={defaultFleetBusy}
        title={defaultFleetBusy ? "Creating default fleet…" : "Create the default seats (one per default-fleet profile) and open every eligible seat"}
      >
        {defaultFleetBusy ? "Creating fleet…" : "Default fleet"}
      </button>
      <button
        type="button"
        className="mc-tidy"
        onClick={onTidy}
        disabled={rows.length === 0}
        title="Arrange terminals in a grid"
      >
        Arrange grid
      </button>
    </div>
  );

  const appsGroup = (
    <div className="mc-apps-group" role="group" aria-label="Apps">
      <div className="mc-apps-buttons">
        <button type="button" className="mc-app-button" title="Open Antigravity" onClick={() => openExternalApp("antigravity")}>
          Antigravity
        </button>
        <button type="button" className="mc-app-button" title="Open Claude" onClick={() => openExternalApp("claude")}>
          Claude
        </button>
        <button type="button" className="mc-app-button" title="Open Codex" onClick={() => openExternalApp("codex")}>
          Codex
        </button>
        <button type="button" className="mc-app-button" title="Open Cursor" onClick={() => openExternalApp("cursor")}>
          Cursor
        </button>
        <button type="button" className="mc-app-button" title="Open Grok" onClick={() => openExternalApp("grok")}>
          Grok
        </button>
      </div>
    </div>
  );

  const projectsOrSessions = showProjects ? (
    <ProjectsRail
      projects={projects}
      projectsLoadError={projectsLoadError}
      sessionsByWorkspace={sessionsByWorkspace}
      workspaceState={workspaceState}
      onSwitch={onSwitchWorkspace}
      onFocusSession={onFocus}
      onCloseSession={onClose}
      onCloseProject={onCloseProject}
      onDeleteProject={onDeleteProject}
      onRefreshProjects={onRefreshProjects}
      onResumeConversation={onResumeConversation}
    />
  ) : (
    <div className="mc-rail-list">
      {rows.length === 0 ? (
        <div className="mc-rail-empty" data-testid="mc-rail-empty">
          No open terminals. Use + New terminal to open one.
        </div>
      ) : (
        rows.map((s) => (
          <div
            key={s.id}
            className={"mc-rail-row" + (s.id === activeId ? " active" : "")}
            onClick={() => onFocus(s.id)}
          >
            <span className={"mc-dot" + (s.status === "dead" ? " dead" : "")} />
            <span className="mc-label">
              {railLabel(s, rows, {
                workers: workersFromProject(fleetProject),
                profiles: badgeProfiles,
                accounts: fetchedAccounts,
              })}
              {TileAccountChip({
                profileId: runningProfileId(s, {
                  workers: workersFromProject(fleetProject),
                  profiles: badgeProfiles,
                }),
                roster: usageRoster,
              })}
            </span>
            <button
              className="mc-close"
              title="Close terminal"
              onClick={(e) => { e.stopPropagation(); onClose(s.id); }}
            >
              x
            </button>
          </div>
        ))
      )}
    </div>
  );

  const attentionSection = onFocusAttentionSession ? (
    <section
      className="mc-attention-wrap"
      data-testid="mc-attention-wrap"
      aria-label="Attention"
    >
      <AttentionSummary
        projects={projects ?? []}
        sessionsByWorkspace={attentionRowsByProject(badgePtySessions, projects)}
        onFocus={onFocusAttentionSession}
        listCoverage={{
          // Coverage includes registry routing availability AND liveness of
          // the registry read itself: a pending current read (even with
          // retained cache rows) and a failed read are both not-a-success,
          // so a successful PTY list can never paint an all-clear over
          // routing that may be stale. Empty success stays authoritative.
          status:
            ptyListCoverage === "unavailable" || projectsLoadError
              ? "unavailable"
              : ptyListCoverage === "unknown" || projectsPending
                ? "unknown"
                : "available",
          staleRows:
            (ptyListCoverage !== "available" || Boolean(projectsLoadError) || Boolean(projectsPending)) &&
            badgePtySessions.length > 0,
        }}
      />
      {attentionNotice ? (
        <div className="mc-attention-notice" role="status" data-testid="mc-attention-notice">
          {attentionNotice}
        </div>
      ) : null}
    </section>
  ) : null;

  return (
    <div className="mc-rail" style={width ? { width, flexBasis: width } : undefined}>
      {projectsOrSessions}
      {attentionSection}
      {railError ? (
        <div className="mc-rail-error" role="alert" data-testid="mc-rail-error">
          {railError}
        </div>
      ) : railNotice ? (
        <div
          className="mc-rail-error mc-rail-error--notice"
          role="status"
          data-testid="mc-rail-notice"
        >
          {railNotice}
        </div>
      ) : null}
      {workerLaunch}
      {supportsWorkerSeats(fleetProject) ? (
        <WorkerEligibility
          controls={false}
          project={fleetProject}
          rows={rows}
          profiles={badgeProfiles}
          accounts={fetchedAccounts}
          {...(onOpenWorker ? { onOpenWorker } : {})}
          retiring={retiringSeat}
        />
      ) : null}
      {appsGroup}

      {retireCandidate && (
        <div ref={retireDialogRef} className="mc-kill-modal-overlay" role="dialog" aria-modal="true" aria-label="Permanently delete worker">
          <div className="mc-kill-modal">
            <div className="mc-kill-modal-title">
              Permanently delete {retireCandidate.label ?? retireCandidate.id}?
            </div>
            <div className="mc-kill-modal-body">
              Removes its worktree and recycles its number. This is different from Close/Reopen.
            </div>
            {retireError ? (
              <div role="alert" className="mc-worker-error" style={{ marginBottom: 14 }}>
                <div>
                  {retireError.code ? `${retireError.code}: ` : ""}
                  {retireError.message}
                </div>
                {retireError.folder ? <div>Worktree retained: {retireError.folder}</div> : null}
                {retireError.branch ? <div>Branch: {retireError.branch}</div> : null}
              </div>
            ) : null}
            <div className="mc-kill-modal-actions">
              <button
                type="button"
                className="mc-kill-modal-cancel"
                disabled={retiringSeat}
                onClick={() => {
                  setRetireCandidate(null);
                  setRetireError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="mc-kill-modal-danger"
                disabled={retiringSeat}
                onClick={() => handleRetire(false)}
              >
                Confirm
              </button>
              {retireError && retireError.code && CLEAN_CHECK_REFUSAL_CODES.has(retireError.code) ? (
                <button
                  type="button"
                  className="mc-kill-modal-cancel"
                  disabled={retiringSeat}
                  onClick={() => handleRetire(true)}
                >
                  Remove row, keep folder
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )}
      {newTerminalOpen && onNewTerminal && fleetProject ? (
        <NewTerminalDialog
          project={fleetProject}
          profiles={badgeProfiles}
          accounts={fetchedAccounts}
          onOpen={onNewTerminal}
          onClose={() => setNewTerminalOpen(false)}
        />
      ) : null}
      {workerRosterOpen && supportsWorkerSeats(fleetProject) ? (
        <WorkerRosterDialog
          project={fleetProject}
          onClose={() => setWorkerRosterOpen(false)}
          services={{
            call: ((command, args) =>
              transport.call(command, args)) as WorkerRosterServices["call"],
            reloadBridge: () => reloadProjectsBridge(),
            refreshProjects: () => onRefreshProjects?.(),
            openWorker: (worker) => onOpenWorker?.(worker),
            workerRemoved: (worker) => onWorkerRemoved?.(worker),
            accountChanged: (worker, accountId) => onSeatAccountChange?.(worker, accountId),
          }}
          accounts={fetchedAccounts}
        />
      ) : null}
    </div>
  );
}
