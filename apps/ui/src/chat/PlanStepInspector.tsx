import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskPlanRun, TaskPlanStep, TaskPlanStepLog } from "../../../../shared/contracts/project-chat";
import {
  fetchPlanStep, planParallelProgress, planProgressLabel, planProgressTitle, shownPlanStepStatus, type ChatSessionSummary, type ShownPlanStepStatus,
} from "./chatClient";
import { COMMIT_HOLD_LABEL, planCommitWait } from "../../../../shared/commit-failure.js";
import { COMMIT_BLOCKED_LABEL } from "./commitBlocked";
import { COMMIT_FIXING_LABEL, isRefusedStep, planHasRefusedStep } from "./commitRefusal";
import { failedStepIndex, usePlanActions } from "./PlanActions";
import { providerName } from "./ChatModelPicker";
import { MessageRow, ToolActivity, groupTranscript } from "./TranscriptView";

export const STEP_STATUS_LABELS: Record<ShownPlanStepStatus, string> = {
  pending: "Pending",
  running: "Running",
  done: "Done",
  failed: "Failed",
  waiting: COMMIT_HOLD_LABEL,
  skipped: "Skipped",
};

/** A step's status in words. A failed step its own session declared blocked reads Blocked, not Failed, and one
 *  that waits for the person's OK to commit reads Needs your OK. One whose commit was refused reads Commit
 *  blocked, or Fixing the commit while that is being put right. */
export function stepStatusLabel(step: Pick<TaskPlanStep, "status" | "blocked" | "commitWaiting" | "commitRefused">, fixing = false): string {
  if (isRefusedStep(step)) return fixing ? COMMIT_FIXING_LABEL : COMMIT_BLOCKED_LABEL;
  const shown = shownPlanStepStatus(step);
  return shown === "failed" && step.blocked ? "Blocked" : STEP_STATUS_LABELS[shown];
}

export function stepStatusGlyph(status: ShownPlanStepStatus): string {
  switch (status) {
    case "done": return "✓";
    case "running": return "●";
    case "failed": return "!";
    case "waiting": return "?";
    case "skipped": return "–";
    default: return "○";
  }
}

/** A step's status mark in a step list. A running step gets a small spinner, so it cannot be read as done. */
export function StepStatusGlyph({ status }: { status: ShownPlanStepStatus }) {
  if (status === "running") return <span className="project-chat-task-spinner is-mini is-step" data-testid="plan-step-spinner" />;
  return <>{stepStatusGlyph(status)}</>;
}

/** What a plan's progress pill shows: `2/4`, or during a parallel wave a small spinner, the number of steps
 *  running, and done/total. The pill itself takes `planProgressPillProps`. */
export function PlanProgressLabel({ plan }: { plan: TaskPlanRun }) {
  const parallel = planParallelProgress(plan);
  if (!parallel) return <>{planProgressLabel(plan)}</>;
  return (
    <>
      <span className="project-chat-task-spinner is-mini" aria-hidden="true" />
      <span>{parallel.running}</span>
      <span aria-hidden="true">·</span>
      <span>{parallel.completed}/{parallel.total}</span>
    </>
  );
}

/** Attributes for the element that wraps `PlanProgressLabel`: during a parallel wave, the layout hook and
 *  the pill's meaning in words. */
export function planProgressPillProps(plan: TaskPlanRun): { "data-parallel"?: "true"; role?: "img"; "aria-label"?: string; title?: string } {
  if (!planParallelProgress(plan)) return {};
  const title = planProgressTitle(plan);
  return { "data-parallel": "true", role: "img", "aria-label": title, title };
}

const noop = () => {};

/** One step of a Grouped Plan Run in full, shown in the task pane in place of the plan's transcript: what the
 *  step was asked, what it depends on, and what its latest attempt said and did. A running step's output
 *  comes from the task's stream (`liveLog`); anything else is read from the Bridge. */
export function PlanStepInspector({
  projectKey,
  sessionId,
  plan,
  stepIndex,
  liveLog,
  runningTurn,
  readOnly = false,
  isDraft = false,
  fixing = false,
  carried = false,
  onBack,
  onPlanUpdated,
}: {
  projectKey: string;
  sessionId: string;
  plan: TaskPlanRun;
  stepIndex: number;
  /** This step as the task's open stream has seen it run, when it has. */
  liveLog?: TaskPlanStepLog | undefined;
  runningTurn: boolean;
  readOnly?: boolean;
  isDraft?: boolean;
  /** The task's refused commit is being put right (`commitBeingFixed`). */
  fixing?: boolean;
  /** Retrying the step the plan stopped at has a button elsewhere on the screen (see `PlanProgressTrack`). */
  carried?: boolean;
  onBack: () => void;
  onPlanUpdated?: ((session: ChatSessionSummary) => void) | undefined;
}) {
  const step = plan.steps[stepIndex];
  const [fetched, setFetched] = useState<{ key: string; log: TaskPlanStepLog } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [briefOpen, setBriefOpen] = useState<boolean | null>(null);
  const actions = usePlanActions(projectKey, sessionId, plan, runningTurn || plan.state === "running", onPlanUpdated, stepIndex);
  const busy = actions.busy === "retry" && actions.activeHere;
  const scroller = useRef<HTMLDivElement | null>(null);

  const stepKey = `${projectKey}\0${sessionId}\0${stepIndex}`;
  const status = step?.status;
  const commitSha = step?.commitSha;
  // Read again whenever the plan says the step moved on: started, finished, failed, or got a new commit.
  useEffect(() => {
    if (!status || isDraft) return;
    const controller = new AbortController();
    setLoadError(null);
    fetchPlanStep(projectKey, sessionId, stepIndex, controller.signal).then(
      (log) => { if (!controller.signal.aborted) setFetched({ key: stepKey, log }); },
      (error: unknown) => {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "Couldn’t load this step.");
      },
    );
    return () => controller.abort();
  }, [projectKey, sessionId, stepIndex, stepKey, status, commitSha, isDraft]);

  useEffect(() => { setBriefOpen(null); }, [stepKey]);

  const read = fetched?.key === stepKey && fetched.log.stepId === step?.id ? fetched.log : undefined;
  const live = liveLog && liveLog.stepId === step?.id ? liveLog : undefined;
  // The stream's copy is of the newest attempt it saw; an older one never wins over what was just read.
  const log = live && (!read || live.attempt >= read.attempt) ? live : read;
  const messages = log?.messages;
  const items = useMemo(() => groupTranscript(messages ?? []), [messages]);
  const isLive = Boolean(log?.live) && status === "running";

  // Follow a running step's output while the reader is at the end of it.
  const tail = messages?.at(-1);
  const tailLength = tail?.text.length ?? 0;
  useEffect(() => {
    const el = scroller.current;
    if (!el || !isLive) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
  }, [isLive, messages?.length, tailLength]);

  if (!step || !status) return null;

  const total = plan.steps.length;
  const dependencies = (step.dependsOn ?? []).map((id) => {
    const index = plan.steps.findIndex((other) => other.id === id);
    const found = plan.steps[index];
    return found ? { id, label: `${index + 1}. ${found.title}`, status: shownPlanStepStatus(found, fixing) } : { id, label: id, status: undefined };
  });
  // The step is finished and only waits for the person's OK: a question, not a failure. The plan's track above
  // has its one button, and no step can be run again until it is answered.
  const shown = shownPlanStepStatus(step, fixing);
  const lacksCommit = planCommitWait(plan) !== null || planHasRefusedStep(plan);
  const refused = isRefusedStep(step);
  const error = shown === "failed" && !refused ? (step.error ?? log?.error) : undefined;
  const showBrief = briefOpen ?? items.length === 0;
  const canAct = !readOnly && !isDraft && !lacksCommit && (status === "failed" || status === "done")
    && !(carried && plan.state === "failed" && status === "failed" && stepIndex === failedStepIndex(plan));
  const emptyText = isDraft || status === "pending" && !log?.attempt
    ? "This step has not run yet."
    : status === "skipped" && !log?.attempt
      ? "This step was skipped without running."
      : status === "running"
        ? "Waiting for the step’s first output…"
        : read || loadError ? "No output was recorded for this step." : "Loading the step’s output…";

  return (
    <div
      className="project-chat-transcript plan-step-inspector"
      data-testid="plan-step-inspector"
      data-status={shown}
      role="region"
      aria-label={`Step ${stepIndex + 1} of ${total}: ${step.title}`}
      tabIndex={0}
      ref={scroller}
    >
      <div className="project-chat-reading plan-step-inspector-body">
        <div className="plan-step-inspector-nav">
          <button type="button" className="plan-track-btn plan-step-back" onClick={onBack}>
            <span aria-hidden="true">←</span> Back to plan
          </button>
          {canAct && (
            <button
              type="button"
              className={`plan-track-btn${status === "failed" ? " is-primary" : ""}`}
              disabled={actions.disabled}
              title={status === "done"
                ? "Run this finished step again on the plan’s branch"
                : `Run this ${step.blocked ? "blocked" : "failed"} step again on the plan’s branch`}
              onClick={() => void actions.run("retry", stepIndex)}
            >
              {status === "failed" ? (busy ? "Retrying…" : "Retry step") : (busy ? "Starting…" : "Re-run step")}
            </button>
          )}
        </div>

        <header className="plan-step-inspector-head">
          <span className="plan-step-inspector-num">Step {stepIndex + 1}/{total}</span>
          <h3 className="plan-step-inspector-title">{step.title}</h3>
          <span className="plan-step-badge" data-status={shown}>
            <span aria-hidden="true">{stepStatusGlyph(shown)}</span> {stepStatusLabel(step, fixing)}
          </span>
          {isLive && <span className="plan-step-live" role="status">Live</span>}
        </header>

        <dl className="plan-step-inspector-meta">
          <div>
            <dt>Depends on</dt>
            <dd>
              {step.dependsOn === undefined
                ? (stepIndex === 0 ? "Nothing — first step" : "The steps before it, in order")
                : dependencies.length === 0
                  ? "Nothing — can run in parallel"
                  : dependencies.map((dep) => (
                    <span key={dep.id} className="plan-step-dep" data-status={dep.status}>
                      {dep.status && <span aria-hidden="true">{stepStatusGlyph(dep.status)} </span>}{dep.label}
                    </span>
                  ))}
            </dd>
          </div>
          {commitSha && (
            <div>
              <dt>Commit</dt>
              <dd><code className="plan-step-sha" title={commitSha}>{commitSha.slice(0, 8)}</code></dd>
            </div>
          )}
          {log && log.attempt > 0 && (
            <div>
              <dt>Run</dt>
              <dd>
                {log.parallel ? "Parallel wave" : "On the plan’s branch"}
                {log.attempt > 1 ? ` · attempt ${log.attempt}` : ""}
                {log.outcome === "interrupted" && status !== "running" ? " · last attempt was interrupted" : ""}
              </dd>
            </div>
          )}
        </dl>

        {(shown === "waiting" || (refused && !fixing)) && (
          <div className="plan-step-error-box" role="status" data-waiting="true">
            <strong>This step is finished</strong>
            <p className="plan-step-blocked-note">{step.error}</p>
          </div>
        )}
        {error && (
          <div className="plan-step-error-box" role="alert" data-blocked={step.blocked ? "true" : undefined}>
            <strong>{step.blocked ? "This step is blocked" : "This step failed"}</strong>
            {step.blocked && (
              <p className="plan-step-blocked-note">
                Its session said it could not complete the step. Anything it committed is on the branch.
                Retry it, mark it done, or skip it.
              </p>
            )}
            <pre>{error}</pre>
          </div>
        )}
        {actions.error && <p className="plan-track-error" role="alert">{actions.error}</p>}

        <section className="plan-step-section">
          <button
            type="button"
            className="plan-step-section-toggle"
            aria-expanded={showBrief}
            onClick={() => setBriefOpen(!showBrief)}
          >
            <span aria-hidden="true">{showBrief ? "▾" : "▸"}</span> Step brief
          </button>
          {showBrief && <pre className="plan-step-brief">{step.prompt}</pre>}
        </section>

        <section className="plan-step-section" aria-label="Step output">
          <h4 className="plan-step-section-title">Output</h4>
          {log?.truncated && <p className="plan-step-note">Earlier output of this long step was trimmed.</p>}
          {loadError && !log && <p className="plan-track-error" role="alert">{loadError}</p>}
          {items.length === 0 ? (
            <p className="plan-step-note" role="status">{emptyText}</p>
          ) : items.map((item) => item.kind === "tools" ? (
            <ToolActivity key={item.id} tools={item.tools} />
          ) : (
            <MessageRow
              key={item.message.id}
              message={item.message}
              provider={item.message.role === "assistant" && item.message.model ? providerName(item.message.model) : ""}
              showProvider={item.showProvider && Boolean(item.message.model)}
              streaming={null}
              reducedMotion
              scrollToTail={noop}
              openImage={noop}
            />
          ))}
          {isLive && items.length > 0 && (
            <div className="project-chat-working" role="status">
              <span className="project-chat-working-dots" aria-hidden="true"><span /><span /><span /></span>
              <span>Step is running…</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
