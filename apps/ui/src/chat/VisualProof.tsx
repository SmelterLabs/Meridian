import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskReviewLane } from "../../../../shared/contracts/review";
import type { TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof";
import { captureVisualProof, fetchVisualProof, fetchVisualProofImage } from "../transport/visualProof";
import { onPageResume } from "../visibility";
import type { ShownImage } from "./chatShared";

/** A capture takes a minute or so; while one runs the strip follows it closely. */
const CAPTURING_POLL_MS = 2_000;
/** A capture is queued a moment after a turn ends, so the read made at that moment is followed by another. */
const SETTLE_REREAD_MS = 4_000;

function said(failure: unknown, fallback: string): string {
  const message = failure instanceof Error ? failure.message : "";
  return message && !message.startsWith("Daemon HTTP") ? message : fallback;
}

export interface TaskVisualProof {
  /** Null until the first read answers. */
  readonly status: TaskVisualProofStatus | null;
  /** Object URLs of the kept screenshots, by file name. */
  readonly images: Readonly<Record<string, string>>;
  readonly requesting: boolean;
  readonly error: string | null;
  readonly captureAgain: () => void;
}

/** True when the task's current commit has screenshots to look at. */
export function hasCurrentVisualProof(status: TaskVisualProofStatus | null | undefined): boolean {
  const capture = status?.capture;
  return Boolean(capture && capture.ok && !capture.stale && capture.shots.length > 0);
}

/**
 * Reads a task's visual proof and keeps it current: again whenever `refreshKey` changes (the task
 * committed, or its turn ended) and every couple of seconds while a capture runs.
 */
export function useTaskVisualProof(
  projectKey: string,
  sessionId: string,
  options: { readonly enabled: boolean; readonly refreshKey: string },
): TaskVisualProof {
  const { enabled, refreshKey } = options;
  const taskKey = `${projectKey}\u0000${sessionId}`;
  const [read, setRead] = useState<{ key: string; status: TaskVisualProofStatus } | null>(null);
  const [images, setImages] = useState<{ key: string; urls: Record<string, string> } | null>(null);
  const [requesting, setRequesting] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [tick, setTick] = useState(0);

  const status = read?.key === taskKey ? read.status : null;
  const capturing = Boolean(status?.capturing);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void fetchVisualProof(projectKey, sessionId, controller.signal)
      .then((next) => { if (!controller.signal.aborted) setRead({ key: taskKey, status: next }); })
      // A missed read keeps what was last known; the next poll or change reads again.
      .catch(() => {});
    return () => controller.abort();
  }, [enabled, projectKey, sessionId, taskKey, refreshKey, tick]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => setTick((n) => n + 1), SETTLE_REREAD_MS);
    return () => clearTimeout(timer);
  }, [enabled, taskKey, refreshKey]);

  useEffect(() => {
    if (!enabled || !capturing) return;
    const timer = setTimeout(() => setTick((n) => n + 1), CAPTURING_POLL_MS);
    return () => clearTimeout(timer);
  }, [enabled, capturing, read, tick]);

  useEffect(() => onPageResume(() => setTick((n) => n + 1)), []);

  // One capture is one set of files: its images are fetched once and let go when it is replaced.
  const capture = status?.capture ?? null;
  const shotNames = capture ? capture.shots.map((shot) => shot.name).join("\n") : "";
  const imagesKey = capture ? `${taskKey}\u0000${capture.capturedAt}\u0000${shotNames}` : "";
  useEffect(() => {
    if (!imagesKey || !shotNames) return;
    const controller = new AbortController();
    const made: string[] = [];
    void Promise.all(shotNames.split("\n").map(async (name) => {
      try {
        const blob = await fetchVisualProofImage(projectKey, sessionId, name, controller.signal);
        if (controller.signal.aborted) return null;
        const url = URL.createObjectURL(blob);
        made.push(url);
        return [name, url] as const;
      } catch {
        return null;
      }
    })).then((entries) => {
      if (controller.signal.aborted) return;
      setImages({ key: imagesKey, urls: Object.fromEntries(entries.filter((entry) => entry !== null)) });
    });
    return () => {
      controller.abort();
      for (const url of made) URL.revokeObjectURL(url);
    };
  }, [imagesKey, shotNames, projectKey, sessionId]);

  const latest = useRef({ projectKey, sessionId, taskKey });
  latest.current = { projectKey, sessionId, taskKey };
  const captureAgain = useCallback(() => {
    const { projectKey: project, sessionId: session, taskKey: key } = latest.current;
    setRequesting(key);
    setFailure(null);
    void captureVisualProof(project, session)
      .then((next) => setRead({ key, status: next }))
      .catch((caught: unknown) => setFailure({ key, message: said(caught, "Couldn’t start the capture.") }))
      .finally(() => {
        setRequesting((current) => (current === key ? null : current));
        setTick((n) => n + 1);
      });
  }, []);

  return {
    status,
    images: images?.key === imagesKey ? images.urls : {},
    requesting: requesting === taskKey,
    error: failure?.key === taskKey ? failure.message : null,
    captureAgain,
  };
}

/**
 * Screenshots of the task's UI work, at the top of Review: what the project's own `review:ui`
 * script captured from this task's copy. Shown only for a task that has, or is getting, a capture.
 */
export function VisualProofStrip({
  proof,
  lane,
  readOnly = false,
  onOpenImage,
}: {
  proof: TaskVisualProof | null | undefined;
  lane?: TaskReviewLane | null | undefined;
  /** A merged task keeps its screenshots and takes no new ones. */
  readOnly?: boolean;
  onOpenImage: (image: ShownImage) => void;
}) {
  const status = proof?.status;
  if (!proof || !status) return null;
  const { capture, capturing, eligible } = status;
  if (!capture && !capturing && !eligible) return null;

  const current = hasCurrentVisualProof(status);
  const state = capturing ? "capturing" : !capture ? "none" : !capture.ok ? "failed" : capture.stale ? "stale" : "current";
  const canCapture = eligible && !readOnly && !capturing;
  const count = capture?.shots.length ?? 0;
  const meta = capturing
    ? "Capturing…"
    : !capture
      ? "No screenshots yet"
      : `${count} screenshot${count === 1 ? "" : "s"} · commit ${capture.commitSha.slice(0, 7)}`;

  return (
    <section className="visual-proof" data-testid="visual-proof" data-state={state} aria-label="Visual proof">
      <div className="visual-proof-head">
        <h5 className="visual-proof-title">Visual proof</h5>
        <span className="visual-proof-meta" data-testid="visual-proof-meta" role="status">
          {capturing && <span className="project-chat-task-spinner" aria-hidden="true" />}
          <span>{meta}</span>
        </span>
        {capture && !capturing && capture.stale && (
          <span className="visual-proof-tag" data-testid="visual-proof-stale" title="The task has committed since these were taken">
            Older commit
          </span>
        )}
        {canCapture && (
          <button
            type="button"
            className="project-chat-pill-btn visual-proof-capture"
            data-testid="visual-proof-capture"
            title="Run the project’s review:ui script on this task’s current commit"
            disabled={proof.requesting}
            onClick={proof.captureAgain}
          >
            {proof.requesting ? "Starting…" : capture ? "Capture again" : "Capture"}
          </button>
        )}
      </div>
      {current && lane === "fast" && (
        <p className="visual-proof-note" data-testid="visual-proof-fast-note">
          Fast lane: these screenshots stand in for a review. Look them over, then ship; Run Review is still one click away.
        </p>
      )}
      {capture && count > 0 && (
        <div className="visual-proof-grid">
          {capture.shots.map((shot, idx) => {
            const src = proof.images[shot.name];
            return (
              <button
                key={shot.name}
                type="button"
                className="visual-proof-shot"
                data-testid={`visual-proof-shot-${idx}`}
                title={shot.caption}
                disabled={!src}
                onClick={() => src && onOpenImage({ src, name: shot.caption })}
              >
                {src
                  ? <img src={src} alt={shot.caption} className="visual-proof-img" />
                  : <span className="visual-proof-img visual-proof-img-pending" aria-hidden="true" />}
                <span className="visual-proof-caption">{shot.caption}</span>
              </button>
            );
          })}
        </div>
      )}
      {capture?.detail && !capturing && (
        <p className="visual-proof-detail" data-testid="visual-proof-detail" role={capture.ok ? "status" : "alert"}>
          {capture.detail}
        </p>
      )}
      {proof.error && <p className="project-chat-sessions-error" role="alert" data-testid="visual-proof-error">{proof.error}</p>}
      {capture?.log.trim() && !capturing && (
        <details className="project-chat-preview-log">
          <summary>Output of review:ui</summary>
          <pre data-testid="visual-proof-log">{capture.log}</pre>
        </details>
      )}
    </section>
  );
}
