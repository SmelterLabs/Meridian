import { useEffect, useState, useSyncExternalStore } from "react";
import { DiagnosticsView } from "./DiagnosticsView";
import { TaskDiskPanel } from "./TaskDiskPanel";
import {
  copyDiagnosticsExport,
  getDiagnosticsState,
  hideDiagnostics,
  refreshDiagnostics,
  showDiagnostics,
  subscribeDiagnostics,
} from "./diagnosticsStore";

/** The Diagnostics section, inline in the settings window. Fetches on show and on Refresh only. */
export function DiagnosticsSection() {
  const state = useSyncExternalStore(subscribeDiagnostics, getDiagnosticsState, getDiagnosticsState);
  const [diskRefreshNonce, setDiskRefreshNonce] = useState(0);
  useEffect(() => {
    showDiagnostics();
    return () => hideDiagnostics();
  }, []);
  const handleRefresh = () => {
    refreshDiagnostics();
    setDiskRefreshNonce((n) => n + 1);
  };
  return (
    <div className="settings-diagnostics">
      <DiagnosticsView
        diskPanel={<TaskDiskPanel refreshNonce={diskRefreshNonce} />}
        data={state.data}
        loading={state.loading}
        error={state.error}
        stale={state.stale}
        sanitizedExport={state.exported}
        onCopyExport={(exported) => void copyDiagnosticsExport(exported)}
        copyStatus={state.copy.message && (
          <span className={`mc-insight-status${state.copy.state === "failed" ? " is-failed" : ""}`} role="status">
            {state.copy.message}
          </span>
        )}
        onRetry={handleRefresh}
      />
    </div>
  );
}
