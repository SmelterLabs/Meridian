import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { describeSweep } from "./diagnostics/TaskDiskPanel";
import {
  clearDismissedFreeBytes,
  isDismissalActive,
  readDismissedFreeBytes,
  writeDismissedFreeBytes,
} from "./diskWarningDismissal";
import { createSequencedTick, startVisiblePoll } from "./mc/visiblePoll";
import { PERIODIC_READ_TIMEOUT_MS } from "./transport/http";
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
/** A sweep result stays on screen at least this long, even when the sweep cleared the warning. */
export const SWEEP_RESULT_MIN_VISIBLE_MS = 10_000;
/** Sweep now is offered only when the cached scan shows at least this much in task copies. */
export const SWEEP_WORTHWHILE_BYTES = 1024 ** 3;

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
 * `MERIDIAN_TASK_HOME` is low on free space (`warning` from
 * `GET /diagnostics/task-disk?driveOnly=1`). Uses `driveOnly=1` so the banner
 * answers in <1 ms from `statfs` and never triggers a directory walk; the task
 * copy total it shows, and the decision to offer Sweep now, come from whatever
 * per-project scan the Bridge already has cached.
 *
 * A dismissal is remembered in localStorage against the free-space reading at
 * the time (see `diskWarningDismissal.ts`). A sweep result is cleared only by
 * the next sweep or a dismissal, never by a background refresh, and holds the
 * banner open for `SWEEP_RESULT_MIN_VISIBLE_MS` when the sweep cleared the warning.
 */
export function DiskWarningBanner(props: DiskWarningBannerProps = {}): JSX.Element | null {
  const {
    pollMs = DISK_WARNING_POLL_MS,
    clientOptions,
    onOpenDiagnostics,
  } = props;

  const [data, setData] = useState<TaskDiskResponse | null>(null);
  const [dismissedFreeBytes, setDismissedFreeBytes] = useState<number | null>(() => readDismissedFreeBytes());
  const [sweeping, setSweeping] = useState(false);
  const [sweepFeedback, setSweepFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  /** True once the current sweep result has been on screen for its minimum time. */
  const [sweepFeedbackAged, setSweepFeedbackAged] = useState(false);
  const selfDispatchingRef = useRef(false);

  const fetchDrive = useCallback(async () => {
    try {
      const next = await getTaskDisk({ ...clientOptions, driveOnly: true, timeoutMs: PERIODIC_READ_TIMEOUT_MS });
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
        const next = await getTaskDisk({ ...clientOptions, driveOnly: true, timeoutMs: PERIODIC_READ_TIMEOUT_MS });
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

  // The warning cleared: forget the dismissal so a warning that comes back is shown again.
  const warningCleared = data !== null && data.drive !== null && !data.warning;
  useEffect(() => {
    if (!warningCleared) return;
    clearDismissedFreeBytes();
    setDismissedFreeBytes(null);
  }, [warningCleared]);

  useEffect(() => {
    setSweepFeedbackAged(false);
    if (!sweepFeedback) return;
    const timer = setTimeout(() => setSweepFeedbackAged(true), SWEEP_RESULT_MIN_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [sweepFeedback]);

  // With no warning left, the result has had its time: drop it so it cannot
  // reappear beside a later warning it has nothing to do with.
  useEffect(() => {
    if (sweepFeedbackAged && warningCleared) setSweepFeedback(null);
  }, [sweepFeedbackAged, warningCleared]);

  const handleDismiss = useCallback(() => {
    setSweepFeedback(null);
    if (data?.drive && data.warning) {
      writeDismissedFreeBytes(data.drive.freeBytes);
      setDismissedFreeBytes(data.drive.freeBytes);
    }
  }, [data]);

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

  if (!data || !data.drive) return null;
  const warningShown = data.warning && !isDismissalActive(dismissedFreeBytes, data.drive.freeBytes);
  // A sweep can only be started from a visible banner, so its result is always
  // shown, including for its minimum time after the sweep cleared the warning.
  if (!warningShown && !sweepFeedback) return null;

  const driveLabel = formatDriveLabel(data.drive.path);
  const hasTaskSize = data.projectsMeasuredAt !== null;
  const freeText = `${formatDiskBytes(data.drive.freeBytes)} free`;
  const labelText =
    (data.warning ? `Task drive low: ${freeText}` : `Task drive: ${freeText}`) +
    (hasTaskSize ? ` · ${formatDiskBytes(data.totalTaskBytes)} in Meridian tasks` : "");
  // Task copies are often a sliver of the drive: only offer the sweep when the
  // cached scan says there is something worth sweeping. Not measured yet = no button.
  const sweepCanHelp = hasTaskSize && data.totalTaskBytes >= SWEEP_WORTHWHILE_BYTES;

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
            title={`${driveLabel ? `${driveLabel} ` : ""}${freeText} of ${formatDiskBytes(data.drive.totalBytes)}`}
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
          {sweepCanHelp || sweeping ? (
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
          ) : null}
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
            onClick={handleDismiss}
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}
