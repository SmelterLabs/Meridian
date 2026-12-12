import type { IDockviewPanelHeaderProps } from "dockview-react";
import { closeTerminal, terminalCloseError } from "./terminalClose";
import type { TermParams } from "./TerminalPanel";
import { terminalTabTitle, terminalTabTitleParts } from "./railLabel";
import { getCachedLaunchRoster, subscribeLaunchRoster } from "./launchRoster";
import { HarnessMark } from "../settings/harnessMarks";
import { useState, useEffect, useSyncExternalStore } from "react";
import { liveHarnessModel, subscribeLiveHarnessModels } from "./modelDisplayName";

/**
 * Floating-window title bar: the title, ↻ Restart and ✕ Close, nothing else;
 * the width goes to the title. Titles that name an account are derived live
 * (the account can arrive late on reattach or change on a restart); the folder
 * word is the part that shortens when the tab is narrow, so the account stays
 * readable.
 */
export function TerminalTab(props: IDockviewPanelHeaderProps<TermParams>) {
  const { sessionId } = props.params;
  const [roster, setRoster] = useState(getCachedLaunchRoster);
  const [closeError, setCloseError] = useState<string | null>(null);
  useEffect(() => subscribeLaunchRoster(() => setRoster(getCachedLaunchRoster())), []);
  // Muse's title names the live model, which arrives with the profile fetch.
  const harness = props.params.harness;
  useSyncExternalStore(subscribeLiveHarnessModels, () => liveHarnessModel(harness), () => liveHarnessModel(harness));
  const parts = terminalTabTitleParts(props.params, roster.accounts);
  const title =
    props.params.terminalRole === "desk" ? props.api.title ?? "" : terminalTabTitle(props.params, roster.accounts);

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

  return (
    <div className="mc-tab">
      {closeError && <span className="mc-rail-error" role="alert" title={closeError}>{closeError}</span>}
      {/* The harness mark leads the title. */}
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
      <div className="mc-tab-spacer" />
      <button
        className="mc-tab-restart"
        title="Restart terminal (kills the process, respawns here)"
        onClick={handleRestart}
      >
        ↻
      </button>
      <button
        className="mc-tab-close"
        title="Close terminal"
        onClick={handleClose}
      >
        ✕
      </button>
    </div>
  );
}
