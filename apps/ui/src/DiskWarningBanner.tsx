import { useCallback, useEffect, useState, type JSX } from "react";
import { describeSweep } from "./diagnostics/TaskDiskPanel";
import { createSequencedTick, startVisiblePoll } from "./mc/visiblePoll";
import { openSettings } from "./settings/settingsStore";
import {
  formatDiskBytes,
  getTaskDisk,
  notifyTaskDiskChanged,
  sweepTasks,
  TASK_DISK_CHANGED_EVENT,
  type DiagnosticsClientOptions,
  type TaskDiskResponse,
} from "./transport/diagnostics";
import { isDocumentVisible, onVisibilityChange } from "./visibility";
import "./DeployBanner.css";

export const DISK_WARNING_POLL_MS = 60_000;

export interface DiskWarningBannerProps {
  /** Override poll interval (tests). */
  readonly pollMs?: number;
  /** Override fetch/token options passed to requestBridge (tests). */
  readonly clientOptions?: DiagnosticsClientOptions;
  /** Override Settings navigation action (tests). */
  readonly onOpenDiagnostics?: () => void;
}

/**
 * Dismissible top cockpit warning banner shown when the drive holding
 * `MERIDIAN_TASK_HOME` reaches or exceeds 80% used (`GET /diagnostics/task-disk?driveOnly=1`).
 * Uses `driveOnly=1` so the banner answers in <1 ms from `statfs` and never
 * triggers a background directory walk.
 */
export function DiskWarningBanner(props: DiskWarningBannerProps = {}): JSX.Element | null {
  const {
    pollMs = DISK_WARNING_POLL_MS,
    clientOptions,
    onOpenDiagnostics,
  } = props;

  const [data, setData] = useState<TaskDiskResponse | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [sweeping, setSweeping] = useState(false);
  const [sweepNote, setSweepNote] = useState<string | null>(null);

  const fetchDrive = useCallback(async () => {
    try {
      const next = await getTaskDisk({ ...clientOptions, driveOnly: true });
      setData(next);
    } catch {
      // Silent: older Bridge without /diagnostics/task-disk or temporary disconnect.
    }
  }, [clientOptions]);

  useEffect(() => {
    const sequencer = createSequencedTick(async (isLatest) => {
      try {
        const next = await getTaskDisk({ ...clientOptions, driveOnly: true });
        if (isLatest()) {
          setData(next);
          setSweepNote(null);
        }
      } catch {
        // Silent on 404 or transient disconnect.
      }
    });
    const stop = startVisiblePoll({
      tick: () => sequencer.runUnlessInflight(),
      onReturn: () => sequencer.run(),
      isVisible: isDocumentVisible,
      onVisibilityChange,
      pollMs,
    });
    const onChanged = () => sequencer.run();
    window.addEventListener(TASK_DISK_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener(TASK_DISK_CHANGED_EVENT, onChanged);
      stop();
      sequencer.dispose();
    };
  }, [pollMs, clientOptions]);

  const handleSweep = useCallback(async () => {
    if (sweeping) return;
    setSweeping(true);
    setSweepNote(null);
    try {
      const result = await sweepTasks(clientOptions);
      notifyTaskDiskChanged();
      await fetchDrive();
      setSweepNote(describeSweep(result));
    } catch (failure) {
      setSweepNote(failure instanceof Error && failure.message ? failure.message : "Sweep failed");
    } finally {
      setSweeping(false);
    }
  }, [sweeping, clientOptions, fetchDrive]);

  if (!data || !data.warning || !data.drive || dismissed) {
    return null;
  }

  const showTaskSize = data.projectsMeasuredAt !== null && data.totalTaskBytes > 0;
  const noteParts: string[] = [];
  if (showTaskSize) noteParts.push(`Task copies: ${formatDiskBytes(data.totalTaskBytes)}`);
  if (sweepNote) noteParts.push(sweepNote);

  return (
    <div
      className="deploy-banner disk-warning-banner"
      data-testid="disk-warning-banner"
      role="alert"
    >
      <div className="deploy-banner-items">
        <div className="deploy-banner-item disk-warning-item">
          <span className="disk-warning-dot" aria-hidden="true" />
          <span className="deploy-banner-label">
            Task drive {data.drive.usedPercent}% full ({formatDiskBytes(data.drive.freeBytes)} free)
          </span>
          {noteParts.length > 0 ? (
            <span className="deploy-banner-note">{noteParts.join(" · ")}</span>
          ) : null}
          <button
            type="button"
            className="deploy-banner-btn deploy-banner-btn--primary"
            data-testid="disk-warning-sweep"
            disabled={sweeping}
            onClick={() => void handleSweep()}
          >
            {sweeping ? "Sweeping…" : "Sweep now"}
          </button>
          <button
            type="button"
            className="deploy-banner-btn"
            data-testid="disk-warning-diagnostics"
            onClick={() => {
              if (onOpenDiagnostics) onOpenDiagnostics();
              else openSettings("diagnostics");
            }}
          >
            Diagnostics
          </button>
          <button
            type="button"
            className="deploy-banner-dismiss"
            data-testid="disk-warning-dismiss"
            aria-label="Dismiss disk space warning"
            onClick={() => setDismissed(true)}
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}
