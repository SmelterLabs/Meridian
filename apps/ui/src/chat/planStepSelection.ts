import { useSyncExternalStore } from "react";

/** Which plan step's inspector is open. One at a time for the whole page: the sidebar's step rows and the
 *  task pane's progress track both set it, the task pane shows it, and opening any sidebar row (the plan's
 *  own included) clears it. It is not saved: a reload opens the plan's transcript. */
export interface PlanStepSelection {
  project: string;
  session: string;
  stepIndex: number;
}

let current: PlanStepSelection | null = null;
const listeners = new Set<() => void>();

function set(next: PlanStepSelection | null) {
  if (current?.project === next?.project && current?.session === next?.session && current?.stepIndex === next?.stepIndex) return;
  current = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const read = () => current;

export function selectPlanStep(project: string, session: string, stepIndex: number): void {
  set({ project, session, stepIndex });
}

/** Back to the plan's transcript. */
export function clearPlanStepSelection(): void {
  set(null);
}

export function usePlanStepSelection(): PlanStepSelection | null {
  return useSyncExternalStore(subscribe, read, read);
}

/** The step of this task whose inspector is open, or null. */
export function useSelectedPlanStep(project: string, session: string): number | null {
  const selection = usePlanStepSelection();
  return selection && selection.project === project && selection.session === session ? selection.stepIndex : null;
}
