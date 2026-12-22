import { useState } from "react";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import {
  markPlanStepDone,
  pausePlanRun,
  retryPlanStep,
  skipPlanStep,
  startPlanRun,
  type ChatSessionSummary,
} from "./chatClient";
import { IconChevron } from "./chatShared";
import { PlanProgressLabel, StepStatusGlyph, planProgressPillProps, stepStatusLabel } from "./PlanStepInspector";

const STATE_LABELS: Record<TaskPlanRun["state"], string> = {
  idle: "Ready",
  running: "Running",
  paused: "Paused",
  completed: "Complete",
  failed: "Stopped",
};

export function PlanProgressTrack({
  projectKey,
  sessionId,
  plan,
  runningTurn,
  readOnly = false,
  isDraft = false,
  onPlanUpdated,
  selectedStepIndex = null,
  onSelectStep,
}: {
  projectKey: string;
  sessionId: string;
  plan: TaskPlanRun;
  runningTurn: boolean;
  readOnly?: boolean;
  isDraft?: boolean;
  onPlanUpdated?: (session: ChatSessionSummary) => void;
  /** The step whose inspector is open in the task pane, if any. */
  selectedStepIndex?: number | null;
  /** Opens a step's inspector, or (with null) returns to the plan's transcript. With no handler the rows are plain text. */
  onSelectStep?: ((stepIndex: number | null) => void) | undefined;
}) {
  const [userExpanded, setExpanded] = useState(plan.state === "failed" || plan.state === "idle" || isDraft);
  // While a step's inspector is open the rows stay in view: they are how the person moves between steps.
  const expanded = userExpanded || selectedStepIndex !== null;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A plan stopped on a step its own session declared blocked says so: nothing went wrong with the run.
  const stoppedOnBlocked = plan.state === "failed" && Boolean(plan.steps.find((s) => s.status === "failed")?.blocked);
  const stateLabel = isDraft ? "Draft plan" : stoppedOnBlocked ? "Blocked" : STATE_LABELS[plan.state];
  const runningSteps = plan.steps.filter((s) => s.status === "running");
  const completedCount = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const parallelWaveActive = plan.state === "running" && runningSteps.length > 1;
  const activeStep = plan.steps[plan.currentStepIndex] ?? null;
  const controlsLocked = busy !== null || readOnly || isDraft;

  async function runAction(kind: string, action: () => Promise<ChatSessionSummary>) {
    if (controlsLocked) return;
    setBusy(kind);
    setError(null);
    try {
      const updated = await action();
      onPlanUpdated?.(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Plan action failed.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      className="plan-track"
      data-testid="plan-progress-track"
      data-state={plan.state}
      aria-label="Grouped plan progress"
    >
      <div className="plan-track-bar">
        <button
          type="button"
          className="plan-track-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <span className={`plan-track-chevron${expanded ? " is-open" : ""}`} aria-hidden="true">
            <IconChevron />
          </span>
          <span className="plan-track-pill" data-state={plan.state} {...planProgressPillProps(plan)}>
            <PlanProgressLabel plan={plan} />
          </span>
          <span className="plan-track-state" data-state={plan.state}>{stateLabel}</span>
          {parallelWaveActive && (
            <span className="plan-track-current">
              Running {runningSteps.length} in parallel · {completedCount}/{plan.steps.length} done
            </span>
          )}
          {!parallelWaveActive && activeStep && plan.state !== "completed" && (
            <span className="plan-track-current" title={activeStep.title}>
              Step {plan.currentStepIndex + 1}/{plan.steps.length}: {activeStep.title}
            </span>
          )}
          {plan.state === "completed" && (
            <span className="plan-track-current">
              All {plan.steps.length} steps finished — ready to preview, review, or ship
            </span>
          )}
        </button>

        {!readOnly && !isDraft && (
          <div className="plan-track-actions">
            {plan.state === "idle" && (
              <button
                type="button"
                className="plan-track-btn is-primary"
                disabled={busy !== null || runningTurn}
                onClick={() => void runAction("start", () => startPlanRun(projectKey, sessionId))}
              >
                {busy === "start" ? "Starting…" : "Start plan"}
              </button>
            )}
            {plan.state === "running" && (
              <button
                type="button"
                className="plan-track-btn"
                disabled={busy !== null}
                title={parallelWaveActive
                  ? "Let the active parallel wave finish, then pause before the next wave"
                  : "Let the active step finish, then pause before the next step"}
                onClick={() => void runAction("pause", () => pausePlanRun(projectKey, sessionId))}
              >
                {busy === "pause" ? "Pausing…" : (parallelWaveActive ? "Pause after wave" : "Pause after step")}
              </button>
            )}
            {plan.state === "paused" && (
              <>
                <button
                  type="button"
                  className="plan-track-btn is-primary"
                  disabled={busy !== null || runningTurn}
                  onClick={() => void runAction("start", () => startPlanRun(projectKey, sessionId))}
                >
                  {busy === "start" ? "Resuming…" : "Resume"}
                </button>
                <button
                  type="button"
                  className="plan-track-btn"
                  disabled={busy !== null || runningTurn}
                  onClick={() => void runAction("skip", () => skipPlanStep(projectKey, sessionId))}
                >
                  {busy === "skip" ? "Skipping…" : "Skip step"}
                </button>
              </>
            )}
            {plan.state === "failed" && (
              <>
                <button
                  type="button"
                  className="plan-track-btn is-primary"
                  disabled={busy !== null || runningTurn}
                  onClick={() => void runAction("retry", () => retryPlanStep(projectKey, sessionId))}
                >
                  {busy === "retry" ? "Retrying…" : "Retry step"}
                </button>
                <button
                  type="button"
                  className="plan-track-btn"
                  disabled={busy !== null || runningTurn}
                  title="The step’s work was finished by hand: count it as done without running it again"
                  onClick={() => void runAction("done", () => markPlanStepDone(projectKey, sessionId))}
                >
                  {busy === "done" ? "Marking…" : "Mark done"}
                </button>
                <button
                  type="button"
                  className="plan-track-btn"
                  disabled={busy !== null || runningTurn}
                  onClick={() => void runAction("skip", () => skipPlanStep(projectKey, sessionId))}
                >
                  {busy === "skip" ? "Skipping…" : "Skip step"}
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {error && (
        <p className="plan-track-error" role="alert">{error}</p>
      )}

      {expanded && (
        <ol className="plan-track-steps" data-testid="plan-progress-steps">
          {plan.steps.map((step, index) => {
            const isCurrent = plan.state !== "completed" && (step.status === "running" || (!parallelWaveActive && index === plan.currentStepIndex));
            const depsHint = step.dependsOn && step.dependsOn.length > 0 ? `after ${step.dependsOn.join(", ")}` : null;
            const isSelected = selectedStepIndex === index;
            const summary = (
              <>
                <span className="plan-track-step-glyph" aria-hidden="true">
                  <StepStatusGlyph status={step.status} />
                </span>
                <span className="plan-track-step-num">{index + 1}/{plan.steps.length}</span>
                <span className="plan-track-step-body">
                  <span className="plan-track-step-title">
                    {step.title}
                    {depsHint && step.status === "pending" && (
                      <span className="plan-track-step-deps"> ({depsHint})</span>
                    )}
                  </span>
                  {step.error && (
                    <span className="plan-track-step-error" data-blocked={step.blocked ? "true" : undefined}>
                      {step.blocked ? `Blocked: ${step.error}` : step.error}
                    </span>
                  )}
                </span>
              </>
            );
            return (
              <li
                key={step.id}
                className={`plan-track-step${isCurrent ? " is-current" : ""}${isSelected ? " is-selected" : ""}`}
                data-status={step.status}
                data-blocked={step.blocked && step.status === "failed" ? "true" : undefined}
              >
                {onSelectStep ? (
                  <button
                    type="button"
                    className="plan-track-step-open"
                    aria-current={isSelected ? "true" : undefined}
                    aria-label={`Step ${index + 1} of ${plan.steps.length}: ${step.title} (${stepStatusLabel(step)})`}
                    title={isSelected ? "Back to the plan" : "Open this step"}
                    onClick={() => onSelectStep(isSelected ? null : index)}
                  >
                    {summary}
                  </button>
                ) : <span className="plan-track-step-open">{summary}</span>}
                {/* Only a failed step offers Retry and Mark done here: a finished step is run again from its own view. */}
                {!readOnly && !isDraft && !runningTurn && step.status === "failed" && (
                  <>
                    <button
                      type="button"
                      className="plan-track-step-retry"
                      disabled={busy !== null}
                      onClick={() => void runAction(`retry-${index}`, () => retryPlanStep(projectKey, sessionId, index))}
                    >
                      Retry
                    </button>
                    <button
                      type="button"
                      className="plan-track-step-retry"
                      disabled={busy !== null}
                      title="The step’s work was finished by hand: count it as done without running it again"
                      onClick={() => void runAction(`done-${index}`, () => markPlanStepDone(projectKey, sessionId, index))}
                    >
                      Mark done
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
