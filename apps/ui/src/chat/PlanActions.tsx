import { useState, useSyncExternalStore } from "react";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import { refusedPlanStepIndex, waitingPlanStepIndex } from "../../../../shared/commit-failure.js";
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

// A task can have controls mounted in several panes. Claim it synchronously before the
// Bridge call, even if React has not yet drawn the disabled buttons in the other panes.
type PendingCommand = { kind: Command; index: number | undefined };
const pending = new Map<string, PendingCommand>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function setPending(key: string, request?: PendingCommand) {
  if (request) pending.set(key, request);
  else pending.delete(key);
  for (const listener of listeners) listener();
}

export function usePlanActions(
  project: string, session: string, plan: TaskPlanRun | undefined, locked: boolean,
  onUpdated?: (session: ChatSessionSummary) => void,
  stepIndex = plan?.currentStepIndex,
) {
  const taskKey = JSON.stringify([project, session]);
  const request = useSyncExternalStore(subscribe, () => pending.get(taskKey));
  const busy = request?.kind ?? null;
  const key = JSON.stringify([taskKey, plan?.state, stepIndex]);
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const error = !busy && failure?.key === key ? failure.message : undefined;
  // While a finished step only lacks its commit, that is the one thing to settle: the person's OK, which the
  // Bridge refuses these for, or the refusal, which Send to task settles.
  const buttons = plan && waitingPlanStepIndex(plan) === -1 && refusedPlanStepIndex(plan) === -1 ? choices[plan.state] : [];
  async function run(kind: Command, index?: number) {
    if (pending.has(taskKey) || (locked && kind !== "pause")) return;
    setPending(taskKey, { kind, index: index ?? plan?.currentStepIndex });
    setFailure(undefined);
    try {
      const action = client[commands[kind][2]];
      const updated = index === undefined ? await action(project, session) : await action(project, session, index);
      onUpdated?.(updated);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Plan action failed.";
      setFailure({ key, message });
    } finally {
      setPending(taskKey);
    }
  }
  return {
    busy, error, buttons, disabled: locked || !!busy, run,
    activeHere: !!request && request.index === stepIndex,
    primary: buttons[0] && commands[buttons[0]][0],
    busyLabel: busy && commands[busy][1],
  };
}

export type PlanActions = ReturnType<typeof usePlanActions>;

/** The step the plan's own buttons act on when it failed: the first one that did, as the Bridge takes it. */
export function failedStepIndex(plan: TaskPlanRun): number {
  return plan.steps.findIndex((step) => step.status === "failed");
}

/** `plain`: in Details, where the answer card holds the one highlighted button, the first button is marked
 *  as the step (`recommend`) and drawn like the others. `carried`: another place on the screen has the first
 *  button, so it is not drawn here again. */
export function PlanButtons({ actions, recommend = false, plain = false, carried = false }: { actions: PlanActions; recommend?: boolean; plain?: boolean; carried?: boolean }) {
  return actions.buttons.map((kind, i) => (
    <button
      key={kind}
      type="button"
      className={i === 0 && !plain ? "plan-track-btn is-primary" : "plan-track-btn"}
      data-recommended={recommend && i === 0 ? "true" : undefined}
      hidden={carried && i === 0}
      disabled={actions.disabled}
      title={kind === "done" ? "The step’s work was finished by hand: count it as done without running it again" : undefined}
      onClick={() => void actions.run(kind)}
    >
      {actions.activeHere && actions.busy === kind ? commands[kind][1] : commands[kind][0]}
    </button>
  ));
}
