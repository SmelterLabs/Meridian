import { getTerminal } from "./terminalRegistry";

/**
 * Refreshes all active terminals currently on the stage.
 * Ensures the WebGL/canvas viewport is re-sync'd and repainted when unhidden.
 */
export function refreshStageTiles(panels: Array<{ params?: { sessionId?: string } }>) {
  panels.forEach((p) => {
    const sessionId = p.params?.sessionId;
    if (sessionId) {
      const handle = getTerminal(sessionId);
      if (handle && handle.flushLayout) {
        handle.flushLayout();
      }
    }
  });
}
