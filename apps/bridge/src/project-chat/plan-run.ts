import type {
  TaskPlanRun,
  TaskPlanState,
  TaskPlanStep,
  TaskPlanStepInput,
  TaskPlanStepStatus,
} from "../../../../shared/contracts/project-chat.js";
import { PLAN_STEP_COMMIT_REFUSED, PLAN_STEP_COMMIT_WAITING, refusedPlanStepIndex, waitingPlanStepIndex } from "../../../../shared/commit-failure.js";
import { fields, limitedString } from "./acp.js";

export const MIN_PLAN_STEPS = 2;
export const MAX_PLAN_STEPS = 24;
export const MAX_PLAN_STEP_TITLE = 120;
export const MAX_PLAN_STEP_PROMPT = 32_768;
export const MAX_PARALLEL_PLAN_STEPS = 4;

const VALID_STATES = new Set<TaskPlanState>(["idle", "running", "paused", "completed", "failed"]);
const VALID_STATUSES = new Set<TaskPlanStepStatus>(["pending", "running", "done", "failed", "skipped"]);
const VALID_STEP_ID = /^[a-zA-Z0-9._-]{1,48}$/;

function hasCycle(ids: readonly string[], depsById: ReadonlyMap<string, readonly string[]>): boolean {
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): boolean => {
    const s = state.get(id) ?? 0;
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(id, 1);
    for (const dep of depsById.get(id) ?? []) {
      if (visit(dep)) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const id of ids) {
    if (visit(id)) return true;
  }
  return false;
}

/** Validates incoming `planSteps` for task creation. Returns null if malformed or cyclic. */
export function parsePlanStepsInput(raw: unknown): TaskPlanStepInput[] | null {
  if (!Array.isArray(raw) || raw.length < MIN_PLAN_STEPS || raw.length > MAX_PLAN_STEPS) return null;
  const seenIds = new Set<string>();
  const parsed: Array<{ id: string; title: string; prompt: string; rawDeps: string[] | undefined }> = [];
  let hasAnyDeps = false;

  for (let i = 0; i < raw.length; i++) {
    const obj = fields(raw[i]);
    if (!obj) return null;
    if (typeof obj.title !== "string" || typeof obj.prompt !== "string") return null;
    const title = obj.title.trim().slice(0, MAX_PLAN_STEP_TITLE);
    const prompt = obj.prompt.trim().slice(0, MAX_PLAN_STEP_PROMPT);
    if (!title || !prompt) return null;

    let id = `step-${i + 1}`;
    if (obj.id !== undefined) {
      if (typeof obj.id !== "string") return null;
      const trimmedId = obj.id.trim();
      if (!VALID_STEP_ID.test(trimmedId)) return null;
      id = trimmedId;
    }
    if (seenIds.has(id)) return null;
    seenIds.add(id);

    let rawDeps: string[] | undefined;
    if (obj.dependsOn !== undefined) {
      if (!Array.isArray(obj.dependsOn)) return null;
      rawDeps = [];
      for (const entry of obj.dependsOn) {
        if (typeof entry !== "string" && typeof entry !== "number") return null;
        const dep = String(entry).trim();
        if (!dep) return null;
        rawDeps.push(dep);
      }
      hasAnyDeps = true;
    }

    parsed.push({ id, title, prompt, rawDeps });
  }

  if (!hasAnyDeps) {
    return parsed.map(({ id, title, prompt }) => (
      id.startsWith("step-") ? { title, prompt } : { id, title, prompt }
    ));
  }

  // Resolve dependency IDs (supporting 1-based numeric aliases when not an exact ID) and verify acyclicity.
  const idSet = new Set(parsed.map((s) => s.id));
  const depsById = new Map<string, string[]>();
  const steps: TaskPlanStepInput[] = [];
  for (const item of parsed) {
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const rawDep of item.rawDeps ?? []) {
      let target = rawDep;
      if (!idSet.has(target) && /^\d+$/.test(target)) {
        const idx = Number.parseInt(target, 10) - 1;
        if (idx >= 0 && idx < parsed.length) target = parsed[idx]!.id;
      }
      if (!idSet.has(target) || target === item.id) return null;
      if (!seen.has(target)) {
        seen.add(target);
        resolved.push(target);
      }
    }
    depsById.set(item.id, resolved);
    steps.push({ id: item.id, title: item.title, prompt: item.prompt, dependsOn: resolved });
  }

  if (hasCycle(parsed.map((s) => s.id), depsById)) return null;
  return steps;
}

/** Builds a fresh Grouped Plan Run starting in `idle` state at step 0. */
export function createPlanRun(inputs: readonly TaskPlanStepInput[]): TaskPlanRun {
  const hasAnyDeps = inputs.some((input) => Array.isArray(input.dependsOn));
  return {
    state: "idle",
    currentStepIndex: 0,
    steps: inputs.map((input, index) => ({
      id: input.id && VALID_STEP_ID.test(input.id.trim()) ? input.id.trim() : `step-${index + 1}`,
      title: input.title.trim().slice(0, MAX_PLAN_STEP_TITLE),
      prompt: input.prompt.trim().slice(0, MAX_PLAN_STEP_PROMPT),
      status: "pending",
      ...(hasAnyDeps ? { dependsOn: [...(input.dependsOn ?? [])] } : {}),
    })),
  };
}

/** Whether a saved plan was running when it was written: what a Bridge that stopped mid-plan leaves on disk. */
export function persistedPlanWasRunning(raw: unknown): boolean {
  return fields(raw)?.state === "running";
}

/** Reads and validates a persisted `TaskPlanRun` from `project-chat.json`.
 *  Any plan that was actively running when the Bridge stopped is read as `paused`, with its in-flight
 *  steps back to `pending`: nothing in memory says a step is running when no CLI is. Whether the plan is
 *  then started again is decided by the startup resume pass, from the row's `resumeOnRestart` mark. */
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
    if (Array.isArray(item.dependsOn)) {
      step.dependsOn = item.dependsOn
        .filter((d): d is string => typeof d === "string" && VALID_STEP_ID.test(d.trim()))
        .map((d) => d.trim());
    }
    if (limitedString(item.commitSha, 128)) step.commitSha = item.commitSha;
    if (limitedString(item.error, 1024)) step.error = item.error;
    // A plan saved before the field has none: its failed steps read as failed, as they were.
    if (item.blocked === true && recoveredStatus === "failed") step.blocked = true;
    // A plan saved before this field has the words alone. That version also wrote them for a step whose reply
    // was cut short or blocked, and kept nothing that tells the two apart.
    else if (recoveredStatus === "failed" && (item.commitWaiting === true || item.error === PLAN_STEP_COMMIT_WAITING)) step.commitWaiting = true;
    else if (recoveredStatus === "failed" && item.commitRefused === true) step.commitRefused = true;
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
    steps: plan.steps.map((step) => ({
      ...step,
      ...(step.dependsOn ? { dependsOn: [...step.dependsOn] } : {}),
    })),
  };
}

/** Whether this plan declares explicit `dependsOn` edges enabling parallel waves. */
export function isParallelPlan(plan: TaskPlanRun): boolean {
  return plan.steps.some((step) => Array.isArray(step.dependsOn));
}

/** Returns indices of all currently running steps. */
export function runningPlanStepIndices(plan: TaskPlanRun): number[] {
  const out: number[] = [];
  for (let i = 0; i < plan.steps.length; i++) {
    if (plan.steps[i]!.status === "running") out.push(i);
  }
  return out;
}

/** Returns indices of pending steps whose prerequisites are satisfied and can start right now. */
export function readyPlanStepIndices(plan: TaskPlanRun): number[] {
  if (!isParallelPlan(plan)) {
    if (runningPlanStepIndices(plan).length > 0) return [];
    const idx = nextPendingStepIndex(plan, 0);
    return idx === -1 ? [] : [idx];
  }
  const statusById = new Map<string, TaskPlanStepStatus>();
  for (const step of plan.steps) statusById.set(step.id, step.status);
  const ready: number[] = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i]!;
    if (step.status !== "pending") continue;
    const deps = step.dependsOn ?? [];
    const satisfied = deps.every((depId) => {
      const st = statusById.get(depId);
      return st === "done" || st === "skipped";
    });
    if (satisfied) ready.push(i);
  }
  return ready;
}

/** Returns the index of the first failed step, or -1 if none. */
export function firstFailedPlanStepIndex(plan: TaskPlanRun): number {
  for (let i = 0; i < plan.steps.length; i++) {
    if (plan.steps[i]!.status === "failed") return i;
  }
  return -1;
}

/** True when every step is either `done` or `skipped`. */
export function isPlanAllFinished(plan: TaskPlanRun): boolean {
  return plan.steps.every((step) => step.status === "done" || step.status === "skipped");
}

/** Returns the index of the next pending step at or after `fromIndex`, or -1 if none remain. */
export function nextPendingStepIndex(plan: TaskPlanRun, fromIndex = 0): number {
  for (let i = Math.max(0, fromIndex); i < plan.steps.length; i++) {
    if (plan.steps[i]!.status === "pending") return i;
  }
  return -1;
}

/** Sets a plan's state after a person settled a step by hand (skipped it or marked it done): complete
 *  when nothing is left, stopped on the next failed step, otherwise paused at the next step until resumed. */
export function settlePlanAfterManualStep(plan: TaskPlanRun): void {
  if (isPlanAllFinished(plan)) {
    plan.state = "completed";
    plan.currentStepIndex = plan.steps.length;
    return;
  }
  const nextFailed = firstFailedPlanStepIndex(plan);
  plan.state = nextFailed !== -1 ? "failed" : "paused";
  plan.currentStepIndex = nextFailed !== -1
    ? nextFailed
    : (readyPlanStepIndices(plan)[0] ?? Math.max(0, nextPendingStepIndex(plan, 0)));
}

/** What starts the one line a step's session ends its reply with when it could not complete the step. */
export const PLAN_STEP_BLOCKED_MARKER = "MERIDIAN-STEP-BLOCKED:";
/** Longest blocked reason kept on a step. */
export const MAX_PLAN_STEP_BLOCKED_REASON = 300;

/** Reads the blocked line off the end of a step's final reply. Only the reply's last line that says
 *  anything counts, and only when it is exactly the marker (from the first column) and a reason: the same
 *  words quoted earlier in the reply, indented, or inside a sentence are prose, and a step is never judged
 *  from prose. Returns the reason and the reply without the line; null when the reply does not end with it. */
export function parsePlanStepBlocked(reply: string): { reason: string; text: string } | null {
  return parseClosingLine(reply, PLAN_STEP_BLOCKED_MARKER);
}

/** What starts the one line a task's session ends a reply with when the reply does not finish the work: it
 *  asks the person something, needs a decision or access, or could not do what was asked. */
export const TASK_WAITING_MARKER = "MERIDIAN-TASK-WAITING:";

/** The same reading as a blocked step's line, for an ordinary task reply. A reply that ended is not always
 *  work that is finished, and nothing is guessed from its prose: only this line says so. */
export function parseTaskWaiting(reply: string): { reason: string; text: string } | null {
  return parseClosingLine(reply, TASK_WAITING_MARKER);
}

/** What a task's session is told about that line, in its briefing. */
export const TASK_WAITING_INSTRUCTION =
  `If a reply ends without the work being finished (you are asking the user a question, you need a decision or access you do not have, or you could not do what was asked), make the very last line of that reply exactly \`${TASK_WAITING_MARKER} <one-line reason>\`, starting at the first column with nothing after the reason. Never write that line at the end of a reply that finishes the work.`;

function parseClosingLine(reply: string, marker: string): { reason: string; text: string } | null {
  const lines = reply.replace(/\r\n?/g, "\n").split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  if (last < 0) return null;
  const line = lines[last]!.trimEnd();
  if (!line.startsWith(marker)) return null;
  const reason = line.slice(marker.length).replace(/\s+/g, " ").trim();
  if (!reason) return null;
  return {
    reason: reason.slice(0, MAX_PLAN_STEP_BLOCKED_REASON),
    text: lines.slice(0, last).join("\n").trimEnd(),
  };
}

/** Marks a step blocked: failed, with the reason its own session gave. */
export function blockPlanStep(step: TaskPlanStep, reason: string): void {
  step.status = "failed";
  step.blocked = true;
  step.error = reason.slice(0, MAX_PLAN_STEP_BLOCKED_REASON);
}

/** Forgets how a step's last attempt ended, before it runs again or is settled by hand. */
export function clearPlanStepOutcome(step: TaskPlanStep): void {
  delete step.error;
  delete step.blocked;
  delete step.commitWaiting;
  delete step.commitRefused;
}

/** Marks a step whose reply finished cleanly and whose changes only wait for the person's OK to commit. */
export function waitPlanStepForCommit(step: TaskPlanStep): void {
  clearPlanStepOutcome(step);
  step.status = "failed";
  step.commitWaiting = true;
  step.error = PLAN_STEP_COMMIT_WAITING;
}

/** Marks a step whose reply finished cleanly and whose only fault is that its commit was refused. */
export function refusePlanStepCommit(step: TaskPlanStep, error: string = PLAN_STEP_COMMIT_REFUSED): void {
  clearPlanStepOutcome(step);
  step.status = "failed";
  step.commitRefused = true;
  step.error = error.slice(0, 400);
}

/** The step whose finished work only lacks its commit, whether that waits for the person's OK or was refused, or
 *  -1. The commit that is made next is that step's. */
export function uncommittedPlanStepIndex(plan: TaskPlanRun | undefined): number {
  const waiting = waitingPlanStepIndex(plan);
  return waiting !== -1 ? waiting : refusedPlanStepIndex(plan);
}

/** Keeps such a step in line with what the task's commit now stands at: `hold` for the person's OK, or refused.
 *  True when that changed the step. `error` is what a step that is refused now, and was not before, says. */
export function matchPlanStepToCommit(plan: TaskPlanRun | undefined, hold: boolean, error?: string): boolean {
  const step = plan?.steps[uncommittedPlanStepIndex(plan)];
  if (!step || Boolean(step.commitWaiting) === hold) return false;
  if (hold) waitPlanStepForCommit(step); else refusePlanStepCommit(step, error);
  return true;
}

/** Said of a step whose commit was refused, once nothing is left of the refusal and Meridian made no commit. */
export const PLAN_STEP_REFUSED_GONE =
  "Its changes are not in the task's copy any more, and Meridian did not commit them: they were committed or thrown away. Mark the step done if its work is on the branch, or retry it.";

/** Said of a waiting step whose question went away without Meridian making its commit. */
export const PLAN_STEP_COMMIT_GONE =
  "Its changes no longer wait for your OK: they were committed or thrown away outside Meridian. Mark the step done if its work is on the branch, or retry it.";

/** A step that only lacked its commit and lacks nothing any more, without its changes being committed: an
 *  ordinary failed step with the reason, which stops the plan. False when there is no such step. */
export function failUncommittedPlanStep(plan: TaskPlanRun | undefined): boolean {
  const index = uncommittedPlanStepIndex(plan);
  if (!plan || index === -1) return false;
  const step = plan.steps[index]!;
  const reason = step.commitRefused ? PLAN_STEP_REFUSED_GONE : PLAN_STEP_COMMIT_GONE;
  clearPlanStepOutcome(step);
  step.error = reason;
  plan.state = "failed";
  plan.currentStepIndex = index;
  return true;
}

/** Whether every failed step of the plan is one its session declared blocked (false when none failed). */
export function onlyBlockedPlanSteps(plan: TaskPlanRun): boolean {
  const failed = plan.steps.filter((step) => step.status === "failed");
  return failed.length > 0 && failed.every((step) => step.blocked);
}

/** Builds the framed prompt sent to the task's CLI for a single plan step. */
export function formatPlanStepPrompt(
  plan: TaskPlanRun,
  stepIndex: number,
  opts: { parallel?: boolean } = {},
): string {
  const step = plan.steps[stepIndex];
  if (!step) return "";
  const total = plan.steps.length;
  const guidance = opts.parallel
    ? "This step is running in parallel with sibling steps in an isolated sub-worktree and will be merged automatically into the shared plan branch when it finishes. Stay focused on this step's files to avoid merge conflicts, and do not open or merge a pull request."
    : "Work on this step on the current shared branch. Do not open or merge a pull request yet — Meridian handles PRs after all plan steps finish.";
  return [
    `[Plan Step ${stepIndex + 1}/${total}: ${step.title}]`,
    guidance,
    // The only way a step is marked not done: Meridian never guesses it from the reply's prose or from
    // whether files changed, because a step can validly change nothing.
    `If you could not complete this step (it is impossible from here, it waits on something outside this branch, or you stopped without doing it), make the very last line of your reply exactly \`${PLAN_STEP_BLOCKED_MARKER} <one-line reason>\`, starting at the first column with nothing after the reason. Meridian then stops the plan on this step and shows the reason. Never write that line for a step you completed, including one that needed no changes.`,
    "",
    step.prompt,
  ].join("\n");
}

/** The canonical brief for one plan step, in the same form `planStepRequest` extracts from a sequential
 *  step message: `[Plan Step k/N: title]\nprompt`. */
export function planStepBrief(plan: TaskPlanRun, stepIndex: number): string {
  const step = plan.steps[stepIndex];
  return step ? `[Plan Step ${stepIndex + 1}/${plan.steps.length}: ${step.title}]\n${step.prompt.trim()}` : "";
}

/** A step's message without the working rules `formatPlanStepPrompt` puts around it: the step's name and what
 *  it asks for. Any other text comes back as it is. */
export function planStepRequest(text: string): string {
  const rules = /^(\[Plan Step \d+\/\d+: [^\n]*\])\n[\s\S]*?\n\n/.exec(text);
  return rules ? `${rules[1]}\n${text.slice(rules[0].length)}` : text;
}

/** Readable per-step commit message for end-of-turn auto-commit on the shared branch. */
export function planStepCommitMessage(taskTitle: string, plan: TaskPlanRun, stepIndex: number): string {
  const step = plan.steps[stepIndex];
  if (!step) return `${taskTitle} (work in progress)`;
  return `${taskTitle} — Step ${stepIndex + 1}/${plan.steps.length}: ${step.title}`;
}
