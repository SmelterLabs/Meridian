import "./workerActivity.css";
import { formatReadyStamp, type WorkerActivitySnapshot } from "./workerActivity";
import { getObserved, useDisplayedPhase, type DisplayPhase } from "./observedActivity";
import { useSyncExternalStore } from "react";
import { getWorkerActivity, subscribeWorkerActivity } from "./workerActivity";
import { getActivityFreshness, subscribeActivityFreshness } from "../transport/workerActivity";

const BADGE_LABEL: Record<Exclude<DisplayPhase, "idle">, string> = {
  working: "Working",
  ready: "Ready for review",
  done: "Done",
  "needs-input": "Needs input",
  fixing: "Fixing",
  reviewing: "Reviewing",
  unknown: "Unknown",
};

export function WorkerActivityDisplay({ sessionId }: { sessionId: string }) {
  const activity = useSyncExternalStore(subscribeWorkerActivity, () => getWorkerActivity(sessionId), () => getWorkerActivity(sessionId));
  const phase = useDisplayedPhase(sessionId, activity.phase);
  return <><WorkerActivityFrame phase={phase} /><WorkerActivityBadge phase={phase} completedAt={activity.completedAt} details={activity} note={getObserved(sessionId)?.detail} /></>;
}

export function WorkerActivityFrame({ phase }: { phase: DisplayPhase }) {
  if (phase === "idle") return null;
  return <div className={`mc-worker-frame mc-worker-frame--${phase}`} aria-hidden="true" />;
}

export function WorkerActivityBadge({
  phase,
  completedAt,
  details,
  note,
}: {
  phase: DisplayPhase;
  /** Bridge `at` for a ready report. Omit the clock when this is missing. */
  completedAt?: string | null;
  details?: WorkerActivitySnapshot;
  /** What the terminal showed, from the live observation. */
  note?: string | null;
}) {
  const observation = useSyncExternalStore(subscribeActivityFreshness, () => getActivityFreshness(details?.executionId), () => getActivityFreshness(details?.executionId));
  if (phase === "idle") return null;
  const stamp = formatReadyStamp(completedAt ?? details?.reportedAt);
  const detailText = details ? [details.reason, details.taskId && `Task ${details.taskId}`,
    details.executionId && `Execution ${details.executionId}`, details.reportedAt && `Transition ${details.reportedAt}`,
    details.readyEvidence, details.previousSubmission && `Previous submission: ${details.previousSubmission}`,
    details.confidence && `Confidence: ${details.confidence}`].filter(Boolean).join(" · ") : null;
  const observationText = [`Observation ${observation.freshness}`,
    observation.observedAt ? `Observed ${observation.observedAt}` : "Observed time unavailable",
    observation.ageMs !== null ? `Age ${Math.floor(observation.ageMs / 1000)}s (Bridge clock)` : "Age unverified"].join(" · ");
  return (
    <span
      className={`mc-worker-badge mc-worker-badge--${phase}`}
      role="status"
      title={[note, detailText, observationText, stamp.tooltip].filter(Boolean).join(" · ") || undefined}
    >
      {phase === "ready" || phase === "done" ? (
        <span className="mc-worker-badge-check" aria-hidden="true">
          ✓
        </span>
      ) : null}
      {phase === "unknown" && details?.reason === "Submitted · activity unverified" ? details.reason : BADGE_LABEL[phase]}
      {stamp.label ? (
        <time className="mc-worker-badge-time" dateTime={readyCompletedAtAttr(completedAt)}>
          {stamp.label}
        </time>
      ) : null}
    </span>
  );
}

function readyCompletedAtAttr(at: string | null | undefined): string | undefined {
  const value = at?.trim();
  return value || undefined;
}
