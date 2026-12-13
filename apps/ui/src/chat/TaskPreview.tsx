import { useEffect, useState } from "react";
import type { TaskPreviewStatus } from "../../../../shared/contracts/preview";
import { fetchTaskPreview, startTaskPreview, stopTaskPreview } from "../transport/preview";
import { onPageResume } from "../visibility";

/** While the server is coming up the pill should follow it closely; once it is up, only its end matters. */
const STARTING_POLL_MS = 1_000;
const READY_POLL_MS = 5_000;

function said(failure: unknown, fallback: string): string {
  const message = failure instanceof Error ? failure.message : "";
  return message && !message.startsWith("Daemon HTTP") ? message : fallback;
}

/** What to tell the person when a start or a stop was refused. */
export function previewFailureMessage(failure: unknown, action: "start" | "stop"): string {
  return said(failure, action === "start" ? "Couldn’t start the preview." : "Couldn’t stop the preview.");
}

const TASK_PREVIEW_CHANGED_EVENT = "meridian:task-preview-changed";

/** Says that a preview was started or stopped from somewhere other than the control below (a task's sidebar
 *  menu), so a control that is on screen reads the state again without waiting for its next poll. */
export function notifyTaskPreviewChanged(): void {
  try {
    window.dispatchEvent(new Event(TASK_PREVIEW_CHANGED_EVENT));
  } catch {
    // No window to tell: the control's own polling still finds the change.
  }
}

/** `localhost:5173/app` for `http://localhost:5173/app`. */
function shortAddress(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

/**
 * The task's live preview: one button that starts the task's copy as a web app
 * (and stops it again), and a pill that shows whether it is up and links to it.
 * Nothing here starts a preview on its own.
 */
export function TaskPreviewControl({ projectKey, sessionId }: { projectKey: string; sessionId: string }) {
  const taskKey = `${projectKey}\u0000${sessionId}`;
  const [read, setRead] = useState<{ key: string; status: TaskPreviewStatus } | null>(null);
  const [acting, setActing] = useState<{ key: string; action: "start" | "stop" } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [tick, setTick] = useState(0);

  const status = read?.key === taskKey ? read.status : null;
  const busy = acting?.key === taskKey ? acting.action : null;
  const error = failure?.key === taskKey ? failure.message : null;
  const state = status?.state ?? "stopped";
  const running = state === "starting" || state === "ready";

  useEffect(() => {
    const controller = new AbortController();
    void fetchTaskPreview(projectKey, sessionId, controller.signal)
      .then((next) => { if (!controller.signal.aborted) setRead({ key: taskKey, status: next }); })
      // A missed read keeps the last known state; the next poll or click tries again.
      .catch(() => {});
    return () => controller.abort();
  }, [projectKey, sessionId, taskKey, tick]);

  // `tick` is a dependency so that a read that failed (and so changed nothing else) is still followed
  // by another one: a Bridge that was briefly away must not leave the pill frozen.
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => setTick((n) => n + 1), state === "starting" ? STARTING_POLL_MS : READY_POLL_MS);
    return () => clearTimeout(timer);
  }, [running, state, read, tick]);

  useEffect(() => onPageResume(() => setTick((n) => n + 1)), []);

  useEffect(() => {
    const reread = () => setTick((n) => n + 1);
    window.addEventListener(TASK_PREVIEW_CHANGED_EVENT, reread);
    return () => window.removeEventListener(TASK_PREVIEW_CHANGED_EVENT, reread);
  }, []);

  async function act(action: "start" | "stop") {
    if (busy) return;
    const key = taskKey;
    setActing({ key, action });
    setFailure(null);
    try {
      const next = await (action === "start" ? startTaskPreview : stopTaskPreview)(projectKey, sessionId);
      setRead({ key, status: next });
    } catch (caught) {
      setFailure({ key, message: previewFailureMessage(caught, action) });
    } finally {
      setActing((current) => (current?.key === key ? null : current));
      setTick((n) => n + 1);
    }
  }

  const showLog = Boolean(status?.log.trim()) && (state === "failed" || state === "starting");
  return (
    <div className="project-chat-preview" data-testid="task-preview" data-state={state}>
      <div className="project-chat-preview-row">
        {running ? (
          <button
            type="button"
            className="project-chat-pill-btn"
            data-testid="task-preview-stop"
            disabled={busy !== null}
            onClick={() => void act("stop")}
          >
            {busy === "stop" ? "Stopping…" : "Stop preview"}
          </button>
        ) : (
          <button
            type="button"
            className="project-chat-pill-btn"
            data-testid="task-preview-start"
            title="Run this task’s copy as a web app on a free local port"
            disabled={busy !== null}
            onClick={() => void act("start")}
          >
            {busy === "start" ? "Starting…" : "Preview"}
          </button>
        )}
        {state === "starting" && (
          <span className="project-chat-preview-pill" data-state="starting" data-testid="task-preview-pill" role="status">
            <span className="project-chat-task-spinner" aria-hidden="true" />
            <span>Starting on port {status?.port}…</span>
          </span>
        )}
        {state === "ready" && status?.url && (
          <a
            className="project-chat-preview-pill"
            data-state="ready"
            data-testid="task-preview-pill"
            href={status.url}
            target="_blank"
            rel="noreferrer"
            title={`Open ${status.url} in a new tab`}
          >
            <span className="project-chat-preview-dot" aria-hidden="true" />
            <span>{shortAddress(status.url)}</span>
          </a>
        )}
        {state === "failed" && (
          <span className="project-chat-preview-pill" data-state="failed" data-testid="task-preview-pill" role="status">
            Preview failed
          </span>
        )}
      </div>
      {status?.detail && (
        <p className="project-chat-details-muted" data-testid="task-preview-detail" role={state === "failed" ? "alert" : "status"}>
          {status.detail}
        </p>
      )}
      {error && <p className="project-chat-sessions-error" role="alert" data-testid="task-preview-error">{error}</p>}
      {showLog && (
        <details className="project-chat-preview-log">
          <summary>Output{status?.command ? ` of ${status.command}` : ""}</summary>
          <pre data-testid="task-preview-log">{status?.log}</pre>
        </details>
      )}
    </div>
  );
}
