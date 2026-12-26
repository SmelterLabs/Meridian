import { useState } from "react";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import * as client from "./chatClient";
import type { ChatSessionSummary } from "./chatClient";

const commands = {
  retry: ["Retry step", "Retrying…", "retryPlanStep"],
  done: ["Mark done", "Marking…", "markPlanStepDone"],
  skip: ["Skip step", "Skipping…", "skipPlanStep"],
  start: ["Start plan", "Starting…", "startPlanRun"],
  resume: ["Resume", "Resuming…", "startPlanRun"],
  pause: ["Pause after step", "Pausing…", "pausePlanRun"],
} as const;
type Command = keyof typeof commands;
const choices: Record<TaskPlanRun["state"], readonly Command[]> = {
  failed: ["retry", "done", "skip"],
  paused: ["resume", "skip"],
  idle: ["start"],
  running: [],
  completed: [],
};

export function usePlanActions(
  project: string, session: string, plan: TaskPlanRun | undefined, locked: boolean,
  onUpdated?: (session: ChatSessionSummary) => void,
) {
  const key = JSON.stringify([project, session, plan?.state, plan?.currentStepIndex]);
  const [request, setRequest] = useState<{ key: string; busy?: Command; error?: string }>();
  const busy = request?.key === key ? request.busy ?? null : null;
  const error = request?.key === key ? request.error : undefined;
  const buttons = plan ? choices[plan.state] : [];
  async function run(kind: Command, index?: number) {
    if (busy || (locked && kind !== "pause")) return;
    setRequest({ key, busy: kind });
    try {
      const action = client[commands[kind][2]];
      const updated = index === undefined ? await action(project, session) : await action(project, session, index);
      onUpdated?.(updated);
      setRequest((prev) => prev?.key === key ? undefined : prev);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Plan action failed.";
      setRequest((prev) => prev?.key === key ? { key, error: message } : prev);
    }
  }
  return { busy, error, buttons, disabled: locked || !!busy, run,
    primary: buttons[0] && commands[buttons[0]][0], busyLabel: busy && commands[busy][1] };
}

export type PlanActions = ReturnType<typeof usePlanActions>;

export function PlanButtons({ actions, recommend = false }: { actions: PlanActions; recommend?: boolean }) {
  return actions.buttons.map((kind, i) => (
    <button
      key={kind}
      type="button"
      className={i === 0 ? "plan-track-btn is-primary" : "plan-track-btn"}
      data-recommended={recommend && i === 0 ? "true" : undefined}
      disabled={actions.disabled}
      title={kind === "done" ? "The step’s work was finished by hand: count it as done without running it again" : undefined}
      onClick={() => void actions.run(kind)}
    >
      {actions.busy === kind ? commands[kind][1] : commands[kind][0]}
    </button>
  ));
}
