import { useEffect, useRef, useState } from "react";
import {
  formatDiskBytes,
  getTaskDisk,
  notifyTaskDiskChanged,
  sweepTasks,
  type DiagnosticsClientOptions,
  type TaskDiskResponse,
  type TaskSweepResponse,
} from "../transport/diagnostics";
import "./diagnostics.css";

const REFRESH_POLL_MS = 3_000;

export interface TaskDiskPanelProps {
  /** Incrementing this counter triggers a fresh task-disk fetch. */
  readonly refreshNonce?: number;
  /** Optional client overrides for tests. */
  readonly clientOptions?: DiagnosticsClientOptions;
}

/**
 * Shared hook for Settings → Diagnostics and Settings → Projects: fetches
 * `GET /diagnostics/task-disk` and polls every 3 s while a background project
 * scan is still running (`refreshing: true`).
 */
export function useTaskDisk(
  clientOptions?: DiagnosticsClientOptions,
  refreshNonce = 0,
): {
  readonly data: TaskDiskResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: (refresh?: boolean) => Promise<void>;
} {
  const [data, setData] = useState<TaskDiskResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const optionsRef = useRef(clientOptions);
  optionsRef.current = clientOptions;

  const load = async (refresh = false, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const next = await getTaskDisk({ ...optionsRef.current, refresh, signal });
      if (!signal?.aborted) setData(next);
    } catch (failure) {
      if (!signal?.aborted) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void load(refreshNonce > 0, controller.signal);
    return () => controller.abort();
  }, [clientOptions, refreshNonce]);

  useEffect(() => {
    if (!data?.refreshing) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void getTaskDisk({ ...optionsRef.current, signal: controller.signal })
        .then((next) => { if (!controller.signal.aborted) setData(next); })
        .catch(() => { /* Keep showing last reading and re-arm poll. */ })
        .finally(() => { if (!controller.signal.aborted) setPollTick((n) => n + 1); });
    }, REFRESH_POLL_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [data?.refreshing, data?.measuredAt, pollTick, clientOptions]);

  const reload = (refresh = false) => load(refresh);
  return { data, loading, error, reload };
}

export function describeSweep(result: TaskSweepResponse): string {
  const parts: string[] = [];
  if (result.prunedDirs > 0) {
    const reclaimed = result.reclaimedBytes > 0 ? `, ~${formatDiskBytes(result.reclaimedBytes)} freed` : "";
    parts.push(
      `Swept ${result.sweptTasks} ${result.sweptTasks === 1 ? "task" : "tasks"}, pruned ${result.prunedDirs} build cache ${result.prunedDirs === 1 ? "dir" : "dirs"}${reclaimed}.`,
    );
  } else {
    parts.push("No idle build caches to prune.");
  }
  if (result.skippedActive > 0) {
    parts.push(`${result.skippedActive} active skipped.`);
  }
  if (result.skippedInUse > 0) {
    parts.push(`${result.skippedInUse} in use skipped.`);
  }
  if (result.errors.length > 0) {
    parts.push(`Errors (${result.errors.length}): ${result.errors.join("; ")}`);
  }
  return parts.join(" ");
}

/**
 * Displays per-project task-home disk usage, drive utilization, and a one-click
 * Sweep now action (`POST /diagnostics/sweep-tasks`) inside Settings → Diagnostics.
 */
export function TaskDiskPanel({ refreshNonce = 0, clientOptions }: TaskDiskPanelProps) {
  const { data, loading, error, reload } = useTaskDisk(clientOptions, refreshNonce);
  const [sweeping, setSweeping] = useState(false);
  const [sweepStatus, setSweepStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const handleSweep = async () => {
    if (sweeping) return;
    setSweeping(true);
    setSweepStatus(null);
    try {
      const result = await sweepTasks(clientOptions);
      setSweepStatus({
        tone: result.errors.length > 0 ? "error" : "ok",
        text: describeSweep(result),
      });
      notifyTaskDiskChanged();
      await reload(true);
    } catch (failure) {
      setSweepStatus({
        tone: "error",
        text: failure instanceof Error ? failure.message : "Task sweep failed.",
      });
    } finally {
      setSweeping(false);
    }
  };

  return (
    <section className="diagnostics diagnostics-task-disk" aria-label="Task disk usage" data-testid="task-disk-panel">
      <header className="diagnostics-task-disk-header">
        <div>
          <div className="diagnostics-eyebrow">Storage</div>
          <h3 className="diagnostics-task-disk-title">Task worktree disk usage</h3>
          {data ? (
            <p className="diagnostics-generated">
              {data.projectsMeasuredAt !== null ? (
                <>
                  {data.totalCopies} {data.totalCopies === 1 ? "copy" : "copies"} · ~{formatDiskBytes(data.totalTaskBytes)} apparent in{" "}
                </>
              ) : data.refreshing ? (
                "Scanning project sizes… in "
              ) : (
                "In "
              )}
              <span>{data.taskHome}</span>
              {data.projectsMeasuredAt !== null && data.refreshing ? " (updating…)" : null}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          className="mc-insight-button"
          data-testid="task-disk-sweep"
          disabled={sweeping}
          onClick={() => void handleSweep()}
        >
          {sweeping ? "Sweeping…" : "Sweep now"}
        </button>
      </header>

      {data?.drive ? (
        <div className="diagnostics-drive" data-testid="task-disk-drive">
          <div className="diagnostics-drive-row">
            <span className="diagnostics-label">Drive</span>
            <span className="diagnostics-value">
              {data.drive.usedPercent}% used ({formatDiskBytes(data.drive.freeBytes)} free of {formatDiskBytes(data.drive.totalBytes)})
            </span>
            {data.warning ? (
              <span className="diagnostics-pill is-stale" data-testid="task-disk-warning-pill">
                ≥ {data.warningThresholdPercent}% full
              </span>
            ) : (
              <span className="diagnostics-pill is-ok">ok</span>
            )}
          </div>
          <div className="diagnostics-drive-bar" role="progressbar" aria-valuenow={data.drive.usedPercent} aria-valuemin={0} aria-valuemax={100} aria-label="Task drive utilization">
            <div
              className={`diagnostics-drive-bar-fill${data.warning ? " is-warning" : ""}`}
              style={{ width: `${Math.min(100, Math.max(0, data.drive.usedPercent))}%` }}
            />
          </div>
        </div>
      ) : null}

      {loading && !data ? (
        <p className="diagnostics-sub" role="status">Measuring task disk usage…</p>
      ) : null}

      {error && !data ? (
        <p className="mc-insight-error" role="alert">{error}</p>
      ) : null}

      {data ? (
        <div className="diagnostics-section">
          <h3>By project</h3>
          {data.projectsMeasuredAt === null && data.refreshing ? (
            <p className="diagnostics-sub" role="status">Scanning task copies in the background…</p>
          ) : data.projects.length === 0 ? (
            <p className="diagnostics-sub">No task copies on disk.</p>
          ) : (
            <>
              <ul data-testid="task-disk-projects">
                {data.projects.map((entry) => (
                  <li key={entry.projectKey} className="diagnostics-row diagnostics-task-disk-row">
                    <span className="diagnostics-label diagnostics-task-disk-project" title={entry.projectKey}>
                      {entry.projectKey}
                    </span>
                    <span className="diagnostics-value">~{formatDiskBytes(entry.bytes)}</span>
                    <span className="diagnostics-sub">
                      {entry.copyCount} {entry.copyCount === 1 ? "copy" : "copies"}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="diagnostics-sub">
                Per-project sizes sum apparent file sizes (hard-linked dependencies are counted per copy).
              </p>
            </>
          )}
        </div>
      ) : null}

      {sweepStatus ? (
        <p
          className={`mc-insight-status${sweepStatus.tone === "error" ? " is-failed" : ""}`}
          role="status"
          data-testid="task-disk-sweep-status"
        >
          {sweepStatus.text}
        </p>
      ) : null}
    </section>
  );
}
