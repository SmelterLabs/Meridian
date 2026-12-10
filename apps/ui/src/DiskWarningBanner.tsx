import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { describeSweep } from "./diagnostics/TaskDiskPanel";
import { createSequencedTick, startVisiblePoll } from "./mc/visiblePoll";
import { openSettings } from "./settings/settingsStore";
import {
  formatDiskBytes,
  formatDriveLabel,
  getTaskDisk,
  notifyTaskDiskChanged,
  sweepTasks,
  TASK_DISK_CHANGED_EVENT,
  type DiagnosticsClientOptions,
  type TaskDiskChangedDetail,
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
  const [sweepFeedback, setSweepFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const selfDispatchingRef = useRef(false);

  const fetchDrive = useCallback(async () => {
    try {
      const next = await getTaskDisk({ ...clientOptions, driveOnly: true });
      setData(next);
      return next;
    } catch {
      // Silent: older Bridge without /diagnostics/task-disk or temporary disconnect.
      return null;
    }
  }, [clientOptions]);

  useEffect(() => {
    const sequencer = createSequencedTick(async (isLatest) => {
      try {
        const next = await getTaskDisk({ ...clientOptions, driveOnly: true });
        if (isLatest()) {
          setData(next);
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
    const onChanged = (event: Event) => {
      if (selfDispatchingRef.current) return;
      const detail = (event as CustomEvent<TaskDiskChangedDetail | undefined>).detail;
      if (detail?.disk) {
        setData(detail.disk);
      } else {
        sequencer.run();
      }
    };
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
    setSweepFeedback(null);
    try {
      const result = await sweepTasks(clientOptions);
      const updatedDisk = result.disk ?? (await fetchDrive()) ?? data;
      if (result.disk) {
        setData(result.disk);
      }
      setSweepFeedback({
        tone: result.errors.length > 0 ? "error" : "ok",
        text: describeSweep(result, updatedDisk),
      });
      selfDispatchingRef.current = true;
      try {
        notifyTaskDiskChanged(result.disk);
      } finally {
        selfDispatchingRef.current = false;
      }
    } catch (failure) {
      setSweepFeedback({
        tone: "error",
        text: failure instanceof Error && failure.message ? failure.message : "Sweep failed.",
      });
    } finally {
      setSweeping(false);
    }
  }, [sweeping, clientOptions, fetchDrive, data]);

  if (!data || !data.drive || dismissed || (!data.warning && !sweepFeedback)) {
    return null;
  }

  const driveLabel = formatDriveLabel(data.drive.path);
  const drivePrefix = driveLabel ? `${driveLabel} drive` : "Task drive";
  const hasTaskSize = data.projectsMeasuredAt !== null;
  const labelText = hasTaskSize
    ? `${drivePrefix} is ${data.drive.usedPercent}% full · ${formatDiskBytes(data.totalTaskBytes)} in Meridian tasks`
    : `${drivePrefix} is ${data.drive.usedPercent}% full (${formatDiskBytes(data.drive.freeBytes)} free)`;

  return (
    <div
      className="deploy-banner disk-warning-banner"
      data-testid="disk-warning-banner"
      role="alert"
    >
      <div className="deploy-banner-items">
        <div className="deploy-banner-item disk-warning-item">
          <span className="disk-warning-dot" aria-hidden="true" />
          <span
            className="deploy-banner-label"
            title={`${formatDiskBytes(data.drive.freeBytes)} free of ${formatDiskBytes(data.drive.totalBytes)}`}
          >
            {labelText}
          </span>
          {sweepFeedback ? (
            <span
              className={`deploy-banner-note${sweepFeedback.tone === "error" ? " disk-warning-note--error" : ""}`}
              data-testid="disk-warning-sweep-status"
              role={sweepFeedback.tone === "error" ? "alert" : "status"}
            >
              {sweepFeedback.text}
            </span>
          ) : null}
          <button
            type="button"
            className="deploy-banner-btn deploy-banner-btn--primary"
            data-testid="disk-warning-sweep"
            disabled={sweeping}
            aria-busy={sweeping || undefined}
            onClick={() => void handleSweep()}
          >
            {sweeping ? (
              <>
                <span className="sweep-spinner" aria-hidden="true" />
                Sweeping…
              </>
            ) : (
              "Sweep now"
            )}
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
