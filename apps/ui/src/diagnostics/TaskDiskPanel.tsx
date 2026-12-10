import { useEffect, useRef, useState } from "react";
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
  type TaskSweepResponse,
  type TaskSweepSkippedEntry,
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
  readonly applyDisk: (disk: TaskDiskResponse) => void;
} {
  const [data, setData] = useState<TaskDiskResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const optionsRef = useRef(clientOptions);
  optionsRef.current = clientOptions;

  const applyDisk = (disk: TaskDiskResponse) => {
    setData(disk);
    setError(null);
    setLoading(false);
  };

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
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<TaskDiskChangedDetail | undefined>).detail;
      if (detail?.disk) {
        setData(detail.disk);
        setError(null);
        setLoading(false);
      }
    };
    window.addEventListener(TASK_DISK_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(TASK_DISK_CHANGED_EVENT, onChanged);
  }, []);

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
  return { data, loading, error, reload, applyDisk };
}

function summarizeSkipped(skipped: readonly TaskSweepSkippedEntry[]): string {
  let uncommitted = 0;
  let processes = 0;
  let unpushed = 0;
  const otherReasons: string[] = [];
  for (const item of skipped) {
    if (/uncommitted|ignored files|non-disposable/i.test(item.reason)) {
      uncommitted++;
    } else if (/PID \d+|in use|running process|process/i.test(item.reason)) {
      processes++;
    } else if (/unpushed/i.test(item.reason)) {
      unpushed++;
    } else if (!otherReasons.includes(item.reason)) {
      otherReasons.push(item.reason);
    }
  }
  const clauses: string[] = [];
  if (uncommitted > 0) clauses.push(`${uncommitted} with uncommitted work`);
  if (processes > 0) clauses.push(`${processes} with running processes`);
  if (unpushed > 0) clauses.push(`${unpushed} with unpushed commits`);
  if (otherReasons.length > 0) clauses.push(otherReasons.slice(0, 2).join("; "));
  const detail = clauses.length > 0 ? ` (${clauses.join(", ")})` : "";
  return `Skipped ${skipped.length}${detail}.`;
}

export function describeSweep(
  result: TaskSweepResponse,
  disk?: TaskDiskResponse | null,
  options?: { readonly projectKey?: string },
): string {
  const parts: string[] = [];
  const removed = result.removedCount;
  const pruned = result.prunedCount;
  const freed = result.freedBytes;
  const freedSuffix = freed > 0 ? ` (freed ${formatDiskBytes(freed)})` : "";
  const effectiveDisk = result.disk ?? disk ?? null;
  const remainingBytes = (() => {
    if (!effectiveDisk || effectiveDisk.projectsMeasuredAt === null) return 0;
    if (options?.projectKey) {
      const target = options.projectKey.toLowerCase();
      return effectiveDisk.projects.find((entry) => entry.projectKey.toLowerCase() === target)?.bytes ?? 0;
    }
    return effectiveDisk.totalTaskBytes;
  })();

  if (removed > 0 && pruned > 0) {
    parts.push(
      `Cleaned ${removed} finished task ${removed === 1 ? "folder" : "folders"} and pruned ${pruned} build ${pruned === 1 ? "cache" : "caches"}${freedSuffix}.`,
    );
  } else if (removed > 0) {
    parts.push(
      `Cleaned ${removed} finished task ${removed === 1 ? "folder" : "folders"}${freedSuffix}.`,
    );
  } else if (pruned > 0) {
    parts.push(
      `Pruned ${pruned} build ${pruned === 1 ? "cache" : "caches"} across ${result.sweptTasks} ${result.sweptTasks === 1 ? "task" : "tasks"}${freedSuffix}.`,
    );
  } else if (remainingBytes > 0) {
    parts.push(`Nothing to sweep: the remaining ${formatDiskBytes(remainingBytes)} is in active tasks.`);
  } else {
    parts.push("Nothing to sweep: no finished task folders or idle build caches found.");
  }

  if (result.skipped.length > 0) {
    parts.push(summarizeSkipped(result.skipped));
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
  const { data, loading, error, reload, applyDisk } = useTaskDisk(clientOptions, refreshNonce);
  const [sweeping, setSweeping] = useState(false);
  const [sweepStatus, setSweepStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const handleSweep = async () => {
    if (sweeping) return;
    setSweeping(true);
    setSweepStatus(null);
    try {
      const result = await sweepTasks(clientOptions);
      if (result.disk) {
        applyDisk(result.disk);
        notifyTaskDiskChanged(result.disk);
      } else {
        notifyTaskDiskChanged();
        await reload(true);
      }
      setSweepStatus({
        tone: result.errors.length > 0 ? "error" : "ok",
        text: describeSweep(result, result.disk ?? data),
      });
    } catch (failure) {
      setSweepStatus({
        tone: "error",
        text: failure instanceof Error ? failure.message : "Task sweep failed.",
      });
    } finally {
      setSweeping(false);
    }
  };

  const driveLabel = formatDriveLabel(data?.drive?.path);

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
          className="mc-insight-button diagnostics-sweep-button"
          data-testid="task-disk-sweep"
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
      </header>

      {data?.drive ? (
        <div className="diagnostics-drive" data-testid="task-disk-drive">
          <div className="diagnostics-drive-row">
            <span className="diagnostics-label">Drive{driveLabel ? ` (${driveLabel})` : ""}</span>
            <span className="diagnostics-value">
              {data.drive.usedPercent}% used ({formatDiskBytes(data.drive.freeBytes)} free of {formatDiskBytes(data.drive.totalBytes)})
            </span>
            {data.warning ? (
              <span className="diagnostics-pill is-stale" data-testid="task-disk-warning-pill">
                Low: under {formatDiskBytes(data.warningThresholdBytes)} free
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
