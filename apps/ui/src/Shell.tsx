import { useEffect, useState } from "react";
import { TITLEBAR_CLASS, Titlebar, titlebarMenuActions } from "./Titlebar";
import { TermhostDegradeBanner } from "./TermhostDegradeBanner";
import { DeployBanner } from "./DeployBanner";
import { appUpdateController } from "./appUpdate/controller";
import { DiskWarningBanner } from "./DiskWarningBanner";
import { MissionControl } from "./mc/MissionControl";
import { ErrorBoundary } from "./ErrorBoundary";
import { AppContextMenu } from "./components/AppContextMenu";
import { ProjectChat } from "./chat/ProjectChat";
import { storageOrNull } from "./mc/workspaceStorage";
import { isSmallOrTouchScreen } from "./smallScreen";
import { getOpenRequest, subscribeOpenRequest } from "./notifications/openTask";
import { closeSettings } from "./settings/settingsStore";

/** TerminalStage flushes its layout on this event (see TerminalStage.tsx); fire
 *  it whenever the terminal cockpit is shown so Dockview/xterm re-measure cleanly. */
export const BUILDER_STAGE_SHOWN_EVENT = "meridian:builder-shown";
const TERMINALS_OPEN_KEY = "meridian.terminalsOpen";

/** Tasks & Chat are the main screen; the terminal cockpit lives behind
 *  the Terminals toggle in the title bar. */
export function Shell() {
  const [terminalsOpen, setTerminalsOpen] = useState(storageOrNull()?.getItem(TERMINALS_OPEN_KEY) === "1" && !getOpenRequest());
  // A pressed notification is answered by Tasks & Chat, so whatever is in front of it steps aside.
  useEffect(() => subscribeOpenRequest(() => {
    if (!getOpenRequest()) return;
    setTerminalsOpen(false);
    closeSettings();
  }), []);
  useEffect(() => storageOrNull()?.setItem(TERMINALS_OPEN_KEY, terminalsOpen ? "1" : "0"), [terminalsOpen]);
  // A phone or tablet showing Tasks & Chat carries no terminals: the stage and its socket wait until the
  // cockpit is opened, then stay for the life of the page. A desktop mounts them at once, as it always has.
  const [terminalsMounted, setTerminalsMounted] = useState(() => terminalsOpen || !isSmallOrTouchScreen());
  const showTerminals = (open: boolean) => {
    if (open) setTerminalsMounted(true);
    setTerminalsOpen(open);
  };

  useEffect(() => {
    if (!terminalsOpen) return;
    const h = requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(BUILDER_STAGE_SHOWN_EVENT)));
    return () => cancelAnimationFrame(h);
  }, [terminalsOpen]);

  return (
    <div style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}>
      <Titlebar terminalsOpen={terminalsOpen} onToggleTerminals={() => showTerminals(!terminalsOpen)} />
      {/* Listens on the terminal socket, so it waits for the terminals too. */}
      {terminalsMounted ? <TermhostDegradeBanner /> : null}
      <DeployBanner onBuildSettled={() => void appUpdateController.check(true)} />
      <DiskWarningBanner />
      {/* A right-click on any surface without a menu of its own; the title bar adds its two controls. */}
      <AppContextMenu
        surfaces={[{
          className: TITLEBAR_CLASS,
          label: "Title bar actions",
          actions: () => titlebarMenuActions({ terminalsOpen, onToggleTerminals: () => showTerminals(!terminalsOpen) }),
        }]}
      />
      <div className="surface-container" style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
        {/* Keep MissionControl mounted so any open terminal PTYs stay alive when toggling back to Tasks.
            It also hosts the Settings window, so it mounts even while its terminals are held back. */}
        <div style={{ position: "relative", flex: 1, minWidth: 0, height: "100%", display: terminalsOpen ? "block" : "none" }}>
          <ErrorBoundary>
            <MissionControl active={terminalsOpen} surfaceView="projects" terminals={terminalsMounted} />
          </ErrorBoundary>
        </div>
        {!terminalsOpen ? <ProjectChat mode="main" onClose={() => showTerminals(true)} /> : null}
      </div>
    </div>
  );
}
