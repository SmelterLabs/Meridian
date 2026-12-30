import { useState } from "react";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import { ALLOW_COMMIT_LABEL, COMMIT_HOLD_LABEL } from "../../../../shared/commit-failure.js";
import { shownPlanState, shownPlanStepStatus, type ChatSessionSummary } from "./chatClient";
import { PlanButtons, usePlanActions } from "./PlanActions";
import { IconChevron } from "./chatShared";
import { PlanProgressLabel, StepStatusGlyph, planProgressPillProps, stepStatusLabel } from "./PlanStepInspector";

const STATE_LABELS: Record<ReturnType<typeof shownPlanState>, string> = {
  idle: "Ready",
  running: "Running",
  paused: "Paused",
  completed: "Complete",
  failed: "Stopped",
  waiting: COMMIT_HOLD_LABEL,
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
  onAllowCommit,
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
  /** Answers the question a waiting step's commit asks: gives the OK where its files are on the screen, and
   *  shows them otherwise. Without it (on a phone, where the bar has the button) the track has none. */
  onAllowCommit?: (() => void) | undefined;
}) {
  const [userExpanded, setExpanded] = useState(plan.state === "failed" || plan.state === "idle" || isDraft);
  // While a step's inspector is open the rows stay in view: they are how the person moves between steps.
  const expanded = userExpanded || selectedStepIndex !== null;
  const actions = usePlanActions(projectKey, sessionId, plan, runningTurn || readOnly || isDraft, onPlanUpdated);
  const { busy, error } = actions;

  // A finished step that waits for the person's OK to commit is a question, not a stop: amber, one button.
  const shownState = shownPlanState(plan);
  // A plan stopped on a step its own session declared blocked says so: nothing went wrong with the run.
  const stoppedOnBlocked = shownState === "failed" && Boolean(plan.steps.find((s) => s.status === "failed")?.blocked);
  const stateLabel = isDraft ? "Draft plan" : stoppedOnBlocked ? "Blocked" : STATE_LABELS[shownState];
  const runningSteps = plan.steps.filter((s) => s.status === "running");
  const completedCount = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const parallelWaveActive = plan.state === "running" && runningSteps.length > 1;
  const activeStep = plan.steps[plan.currentStepIndex] ?? null;
  return (
    <section
      className="plan-track"
      data-testid="plan-progress-track"
      data-state={shownState}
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
          <span className="plan-track-pill" data-state={shownState} {...planProgressPillProps(plan)}>
            <PlanProgressLabel plan={plan} />
          </span>
          <span className="plan-track-state" data-state={shownState}>{stateLabel}</span>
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
            <PlanButtons actions={actions} />
            {shownState === "waiting" && onAllowCommit && (
              <button
                type="button"
                className="plan-track-btn is-primary"
                data-testid="plan-allow-commit"
                disabled={runningTurn}
                title="Commits the finished step’s work as it is. The files it needs your OK for are in Details, under Pull Request."
                onClick={onAllowCommit}
              >
                {ALLOW_COMMIT_LABEL}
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
                onClick={() => void actions.run("pause")}
              >
                {busy === "pause" ? "Pausing…" : (parallelWaveActive ? "Pause after wave" : "Pause after step")}
              </button>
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
            const shown = shownPlanStepStatus(step);
            const isCurrent = plan.state !== "completed" && (step.status === "running" || (!parallelWaveActive && index === plan.currentStepIndex));
            const depsHint = step.dependsOn && step.dependsOn.length > 0 ? `after ${step.dependsOn.join(", ")}` : null;
            const isSelected = selectedStepIndex === index;
            const summary = (
              <>
                <span className="plan-track-step-glyph" aria-hidden="true">
                  <StepStatusGlyph status={shown} />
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
                data-status={shown}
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
                {!readOnly && !isDraft && !runningTurn && shownState !== "waiting" && step.status === "failed" && (
                  <>
                    <button
                      type="button"
                      className="plan-track-step-retry"
                      disabled={busy !== null}
                      onClick={() => void actions.run("retry", index)}
                    >
                      Retry
                    </button>
                    <button
                      type="button"
                      className="plan-track-step-retry"
                      disabled={busy !== null}
                      title="The step’s work was finished by hand: count it as done without running it again"
                      onClick={() => void actions.run("done", index)}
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
