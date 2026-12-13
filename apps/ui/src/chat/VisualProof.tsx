import { useEffect, useState } from "react";
import type { TaskReviewLane } from "../../../../shared/contracts/review";
import type { TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof";
import { fetchVisualProof, fetchVisualProofImage } from "../transport/visualProof";
import { onPageResume } from "../visibility";
import type { ShownImage } from "./chatShared";

/** The Bridge takes screenshots in a moment after a turn ends, so the read made at that moment is followed by another. */
const SETTLE_REREAD_MS = 4_000;

export interface TaskVisualProof {
  /** Null until the first read answers. */
  readonly status: TaskVisualProofStatus | null;
  /** Object URLs of the kept screenshots, by file name. */
  readonly images: Readonly<Record<string, string>>;
}

/** True when the task's current commit has screenshots to look at. */
export function hasCurrentVisualProof(status: TaskVisualProofStatus | null | undefined): boolean {
  const capture = status?.capture;
  return Boolean(capture && !capture.stale && capture.shots.length > 0);
}

/**
 * Reads a task's visual proof and keeps it current: again whenever `refreshKey` changes (the task
 * committed, or its turn ended), once more a moment later, and when the page is looked at again.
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
  const [tick, setTick] = useState(0);

  const status = read?.key === taskKey ? read.status : null;

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void fetchVisualProof(projectKey, sessionId, controller.signal)
      .then((next) => { if (!controller.signal.aborted) setRead({ key: taskKey, status: next }); })
      // A missed read keeps what was last known; the next change reads again.
      .catch(() => {});
    return () => controller.abort();
  }, [enabled, projectKey, sessionId, taskKey, refreshKey, tick]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => setTick((n) => n + 1), SETTLE_REREAD_MS);
    return () => clearTimeout(timer);
  }, [enabled, taskKey, refreshKey]);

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

  return { status, images: images?.key === imagesKey ? images.urls : {} };
}

/**
 * Screenshots of the task's UI work, at the bottom of Review: what the task's own session saved of
 * the change it made. Shown only for a task that has screenshots.
 */
export function VisualProofStrip({
  proof,
  lane,
  onOpenImage,
}: {
  proof: TaskVisualProof | null | undefined;
  lane?: TaskReviewLane | null | undefined;
  onOpenImage: (image: ShownImage) => void;
}) {
  const capture = proof?.status?.capture;
  if (!proof || !capture || capture.shots.length === 0) return null;
  const count = capture.shots.length;

  return (
    <section className="visual-proof" data-testid="visual-proof" data-state={capture.stale ? "stale" : "current"} aria-label="Visual proof">
      <div className="visual-proof-head">
        <h5 className="visual-proof-title">Visual proof</h5>
        <span className="visual-proof-meta" data-testid="visual-proof-meta">
          {`${count} screenshot${count === 1 ? "" : "s"} · commit ${capture.commitSha.slice(0, 7)}`}
        </span>
        {capture.stale && (
          <span className="visual-proof-tag" data-testid="visual-proof-stale" title="The task has committed since these were taken">
            Older commit
          </span>
        )}
      </div>
      {!capture.stale && lane === "fast" && (
        <p className="visual-proof-note" data-testid="visual-proof-fast-note">
          Fast lane: these screenshots stand in for a review. Look them over, then ship; Run Review is still one click away.
        </p>
      )}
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
    </section>
  );
}
