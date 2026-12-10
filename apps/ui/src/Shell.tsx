import { useEffect, useState, useSyncExternalStore } from "react";
import { Titlebar, subscribeInsights, getInsightsState, closeInsights } from "./Titlebar";
import { TermhostDegradeBanner } from "./TermhostDegradeBanner";
import { DeployBanner } from "./DeployBanner";
import { DiskWarningBanner } from "./DiskWarningBanner";
import { MissionControl } from "./mc/MissionControl";
import { ErrorBoundary } from "./ErrorBoundary";
import { InsightsWorkspace } from "./InsightsWorkspace";
import { ProjectChat } from "./chat/ProjectChat";
import { storageOrNull } from "./mc/workspaceStorage";

/** TerminalStage flushes its layout on this event (see TerminalStage.tsx); fire
 *  it whenever the terminal cockpit is shown so Dockview/xterm re-measure cleanly. */
export const BUILDER_STAGE_SHOWN_EVENT = "meridian:builder-shown";
const TERMINALS_OPEN_KEY = "meridian.terminalsOpen";

/** Tasks & Chat are the main screen; the worker terminal cockpit lives behind
 *  the Terminals toggle in the title bar. */
export function Shell() {
  const insights = useSyncExternalStore(subscribeInsights, getInsightsState, getInsightsState);
  const [terminalsOpen, setTerminalsOpen] = useState(storageOrNull()?.getItem(TERMINALS_OPEN_KEY) === "1");
  useEffect(() => storageOrNull()?.setItem(TERMINALS_OPEN_KEY, terminalsOpen ? "1" : "0"), [terminalsOpen]);

  useEffect(() => {
    if (!terminalsOpen) return;
    const h = requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(BUILDER_STAGE_SHOWN_EVENT)));
    return () => cancelAnimationFrame(h);
  }, [terminalsOpen]);

  return (
    <div style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}>
      <Titlebar terminalsOpen={terminalsOpen} onToggleTerminals={() => setTerminalsOpen((open) => !open)} />
      <TermhostDegradeBanner />
      <DeployBanner />
      <DiskWarningBanner />
      <div className="surface-container" style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
        {/* Keep MissionControl mounted so any open terminal PTYs stay alive when toggling back to Tasks. */}
        <div style={{ position: "relative", flex: 1, minWidth: 0, height: "100%", display: terminalsOpen ? "block" : "none" }}>
          <ErrorBoundary>
            <MissionControl active={terminalsOpen} surfaceView="projects" />
          </ErrorBoundary>
        </div>
        {!terminalsOpen ? <ProjectChat mode="main" onClose={() => setTerminalsOpen(true)} /> : null}
        {insights.open ? <InsightsWorkspace onClose={closeInsights} /> : null}
      </div>
    </div>
  );
}
