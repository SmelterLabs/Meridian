import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getTransport } from "../transport";
import { getProfiles } from "../transport/profiles";
import { loadAccountOptions } from "../transport/accounts";
import { type AccountOption } from "./accountChoice";
import { createSequencedTick, startVisiblePoll } from "./visiblePoll";
import { isDocumentVisible, onVisibilityChange } from "../visibility";
import { railLabel, type McSession, type RailProfile } from "./railLabel";
import {
  getCachedLaunchRoster,
  publishLaunchRoster,
  sameShallowRecords,
  type AccountPolicyLite,
} from "./launchRoster";
import {
  TileAccountChip,
  getCachedUsageRoster,
  publishFolderProfile,
  subscribeUsageRoster,
} from "./UsageStrip";
import { ProjectsRail } from "./ProjectsRail";
import { type ProjectSessionRow } from "./projectRows";
import {
  type ProjectsLoadError,
  type Project,
} from "./projectModel";
import type { WorkspaceState } from "./workspaces";
import { NewTerminalDialog, type NewTerminalLaunch } from "./NewTerminalDialog";

// Side-effect import ON PURPOSE: the rail's styles travel with the component,
// so it renders styled wherever it is mounted (tests, standalone).
import "./missionControl.css";

const transport = getTransport();

/** The left control rail: the projects, the error line, the action row
 *  (+ New terminal, Arrange grid) and the Apps launchers as one row at the
 *  foot. Setup (Projects, Accounts) lives in the settings window. */
export function McRail({
  rows,
  activeId,
  onFocus,
  onClose,
  onTidy,
  projects,
  projectsLoadError,
  sessionsByWorkspace,
  workspaceState,
  onSwitchWorkspace,
  onCloseProject,
  onDeleteProject,
  onRefreshProjects,
  onNewTerminal,
  onResumeConversation,
  activeProject,
  profiles,
  railError,
  width,
}: {
  rows: McSession[];
  activeId: string | null;
  onFocus: (id: string) => void;
  onClose: (id: string) => void;
  onTidy: () => void;
  projects?: Project[];
  /** The Bridge's fail-closed diagnostic for the last failed projects read. */
  projectsLoadError?: ProjectsLoadError | null;
  sessionsByWorkspace?: Map<string, ProjectSessionRow[]>;
  workspaceState?: WorkspaceState;
  onSwitchWorkspace?: (folder: string) => void;
  onCloseProject?: (folder: string) => void;
  onDeleteProject?: (folder: string) => void;
  onRefreshProjects?: () => unknown | Promise<unknown>;
  /** Open a plain terminal in the active project's folder or one of its tasks' copies. */
  onNewTerminal?: (launch: NewTerminalLaunch) => void;
  onResumeConversation?: (folder: string, claudeSessionId: string) => void;
  /** The project whose screen is showing: New terminal opens in it. */
  activeProject?: Project;
  profiles?: RailProfile[];
  /** The last rail-level failure (a terminal that would not open or close, a project action). */
  railError?: string | null;
  /** The rail's width in px (the resize handle lives in the parent). */
  width?: number;
}) {
  const [newTerminalOpen, setNewTerminalOpen] = useState(false);
  // Start from the shared cache so a mount never republishes a blank
  // snapshot over identities another surface already loaded; the poll
  // refreshes from here, and only successful reads land.
  const [fetchedProfiles, setFetchedProfiles] = useState<RailProfile[]>(() => [
    ...getCachedLaunchRoster().profiles,
  ]);
  const [fetchedAccounts, setFetchedAccounts] = useState<AccountOption[]>(() => [
    ...(getCachedLaunchRoster().accounts ?? []),
  ]);
  const [fetchedAccountPolicy, setFetchedAccountPolicy] = useState<AccountPolicyLite | null>(
    () => getCachedLaunchRoster().accountPolicy ?? null,
  );
  // A delayed polling response must not republish a snapshot over a newer
  // shared roster update (for example a profile-label change delivered by a
  // mounted surface). Track the last snapshot this rail itself published and
  // yield once when another publisher wins the race.
  const [rosterPublication] = useState(() => ({
    hasPublished: false,
    snapshot: getCachedLaunchRoster(),
  }));
  const rosterProfiles = profiles ?? fetchedProfiles;
  const [usageRoster, setUsageRoster] = useState(getCachedUsageRoster);

  useEffect(() => {
    let active = true;
    // Single-flight scheduled ticks with newest-wins generations: a slow read
    // can never overwrite newer state.
    // Failed reads resolve to "no new information" and leave cached data
    // alone; only successful reads — including authoritative empties — land.
    const sequenced = createSequencedTick((isLatest) =>
      Promise.all([
        getProfiles().then(
          (doc) => (Array.isArray(doc?.profiles) ? doc.profiles : undefined),
          () => undefined,
        ),
        loadAccountOptions().catch(() => null),
      ]).then(([profilesList, accountTruth]) => {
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
            ...(typeof (profile as { effort?: unknown }).effort === "string"
              ? { effort: (profile as { effort?: unknown }).effort as string }
              : {}),
          }));
          setFetchedProfiles((previous) =>
            sameShallowRecords(previous, nextProfiles) ? previous : nextProfiles,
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
    // would: Restart and New terminal read the policy primary from that cache. The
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
  }, []);

  useEffect(() => subscribeUsageRoster(() => setUsageRoster(getCachedUsageRoster())), []);

  useEffect(() => {
    const currentRoster = getCachedLaunchRoster();
    if (
      rosterPublication.hasPublished &&
      currentRoster !== rosterPublication.snapshot
    ) {
      rosterPublication.snapshot = currentRoster;
      return;
    }
    publishLaunchRoster({
      profiles: rosterProfiles,
      accounts: fetchedAccounts,
      accountPolicy: fetchedAccountPolicy,
    });
    rosterPublication.hasPublished = true;
    rosterPublication.snapshot = getCachedLaunchRoster();
    for (const row of rows) {
      publishFolderProfile(row.folder, row.profileId ?? null);
    }
  }, [rows, rosterProfiles, fetchedAccounts, fetchedAccountPolicy]);

  const openExternalApp = (app: string) => {
    transport.call("open_external_app", { app }).catch((e) =>
      console.error("open_external_app failed", app, e),
    );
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

  const actionRow = (
    <div className="mc-rail-actions">
      {onNewTerminal && activeProject ? (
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
              {railLabel(s, rows, fetchedAccounts)}
              {TileAccountChip({ profileId: s.profileId ?? null, roster: usageRoster })}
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

  return (
    <div className="mc-rail" style={width ? { width, flexBasis: width } : undefined}>
      {projectsOrSessions}
      {railError ? (
        <div className="mc-rail-error" role="alert" data-testid="mc-rail-error">
          {railError}
        </div>
      ) : null}
      {actionRow}
      {appsGroup}

      {/* Glass themes make the rail a containing block. Center the dialog in the viewport. */}
      {newTerminalOpen && onNewTerminal && activeProject && typeof document !== "undefined" ? createPortal(
        <NewTerminalDialog
          project={activeProject}
          profiles={rosterProfiles}
          accounts={fetchedAccounts}
          onOpen={onNewTerminal}
          onClose={() => setNewTerminalOpen(false)}
        />,
        document.body,
      ) : null}
    </div>
  );
}
