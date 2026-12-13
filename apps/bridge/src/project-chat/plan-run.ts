import type {
  TaskPlanRun,
  TaskPlanState,
  TaskPlanStep,
  TaskPlanStepInput,
  TaskPlanStepStatus,
} from "../../../../shared/contracts/project-chat.js";
import { fields, limitedString } from "./acp.js";

export const MIN_PLAN_STEPS = 2;
export const MAX_PLAN_STEPS = 24;
export const MAX_PLAN_STEP_TITLE = 120;
export const MAX_PLAN_STEP_PROMPT = 32_768;

const VALID_STATES = new Set<TaskPlanState>(["idle", "running", "paused", "completed", "failed"]);
const VALID_STATUSES = new Set<TaskPlanStepStatus>(["pending", "running", "done", "failed", "skipped"]);

/** Validates incoming `planSteps` for task creation. Returns null if malformed. */
export function parsePlanStepsInput(raw: unknown): TaskPlanStepInput[] | null {
  if (!Array.isArray(raw) || raw.length < MIN_PLAN_STEPS || raw.length > MAX_PLAN_STEPS) return null;
  const steps: TaskPlanStepInput[] = [];
  for (const item of raw) {
    const obj = fields(item);
    if (!obj) return null;
    if (typeof obj.title !== "string" || typeof obj.prompt !== "string") return null;
    const title = obj.title.trim().slice(0, MAX_PLAN_STEP_TITLE);
    const prompt = obj.prompt.trim().slice(0, MAX_PLAN_STEP_PROMPT);
    if (!title || !prompt) return null;
    steps.push({ title, prompt });
  }
  return steps;
}

/** Builds a fresh Grouped Plan Run starting in `idle` state at step 0. */
export function createPlanRun(inputs: readonly TaskPlanStepInput[]): TaskPlanRun {
  return {
    state: "idle",
    currentStepIndex: 0,
    steps: inputs.map((input, index) => ({
      id: `step-${index + 1}`,
      title: input.title.trim().slice(0, MAX_PLAN_STEP_TITLE),
      prompt: input.prompt.trim().slice(0, MAX_PLAN_STEP_PROMPT),
      status: "pending",
    })),
  };
}

/** Reads and validates a persisted `TaskPlanRun` from `project-chat.json`.
 *  Any plan that was actively running when the Bridge stopped is recovered to `paused`
 *  (and its in-flight step back to `pending`) so a restart never auto-runs behind the user's back. */
export function readPersistedPlanRun(raw: unknown): TaskPlanRun | undefined {
  const obj = fields(raw);
  if (!obj || !Array.isArray(obj.steps) || obj.steps.length < MIN_PLAN_STEPS || obj.steps.length > MAX_PLAN_STEPS) {
    return undefined;
  }
  if (typeof obj.state !== "string" || !VALID_STATES.has(obj.state as TaskPlanState)) return undefined;
  const steps: TaskPlanStep[] = [];
  let hadRunningStep = false;
  for (let i = 0; i < obj.steps.length; i++) {
    const item = fields(obj.steps[i]);
    if (!item) return undefined;
    const title = typeof item.title === "string" ? item.title.trim().slice(0, MAX_PLAN_STEP_TITLE) : "";
    const prompt = typeof item.prompt === "string" ? item.prompt.trim().slice(0, MAX_PLAN_STEP_PROMPT) : "";
    const status = typeof item.status === "string" && VALID_STATUSES.has(item.status as TaskPlanStepStatus)
      ? (item.status as TaskPlanStepStatus)
      : null;
    if (!title || !prompt || !status) return undefined;
    const id = limitedString(item.id, 64) ? item.id : `step-${i + 1}`;
    let recoveredStatus: TaskPlanStepStatus = status;
    if (status === "running") {
      hadRunningStep = true;
      recoveredStatus = "pending";
    }
    const step: TaskPlanStep = { id, title, prompt, status: recoveredStatus };
    if (limitedString(item.commitSha, 128)) step.commitSha = item.commitSha;
    if (limitedString(item.error, 1024)) step.error = item.error;
    steps.push(step);
  }
  const rawIndex = typeof obj.currentStepIndex === "number" && Number.isInteger(obj.currentStepIndex)
    ? Math.max(0, Math.min(obj.currentStepIndex, steps.length))
    : 0;
  let state = obj.state as TaskPlanState;
  if (state === "running" || hadRunningStep) {
    state = "paused";
  }
  return { state, currentStepIndex: rawIndex, steps };
}

/** Defensive deep clone for API summaries so callers cannot mutate persisted store state. */
export function clonePlanRun(plan: TaskPlanRun): TaskPlanRun {
  return {
    state: plan.state,
    currentStepIndex: plan.currentStepIndex,
    steps: plan.steps.map((step) => ({ ...step })),
  };
}

/** Returns the index of the next pending step at or after `fromIndex`, or -1 if none remain. */
export function nextPendingStepIndex(plan: TaskPlanRun, fromIndex = 0): number {
  for (let i = Math.max(0, fromIndex); i < plan.steps.length; i++) {
    if (plan.steps[i]!.status === "pending") return i;
  }
  return -1;
}

/** Builds the framed prompt sent to the task's CLI for a single plan step. */
export function formatPlanStepPrompt(plan: TaskPlanRun, stepIndex: number): string {
  const step = plan.steps[stepIndex];
  if (!step) return "";
  const total = plan.steps.length;
  return [
    `[Plan Step ${stepIndex + 1}/${total}: ${step.title}]`,
    "Work on this step on the current shared branch. Do not open or merge a pull request yet — Meridian handles PRs after all plan steps finish.",
    "",
    step.prompt,
  ].join("\n");
}

/** Readable per-step commit message for end-of-turn auto-commit on the shared branch. */
export function planStepCommitMessage(taskTitle: string, plan: TaskPlanRun, stepIndex: number): string {
  const step = plan.steps[stepIndex];
  if (!step) return `${taskTitle} (work in progress)`;
  return `${taskTitle} — Step ${stepIndex + 1}/${plan.steps.length}: ${step.title}`;
}
