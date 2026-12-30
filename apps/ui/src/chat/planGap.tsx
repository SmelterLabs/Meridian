import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import { planCommitRefused, planCommitRefusedSentence, planCommitWait, planCommitWaitSentence } from "../../../../shared/commit-failure.js";
import { PlanButtons, type PlanActions } from "./PlanActions";
import type { ConfirmOptions } from "../components/ConfirmDialog";

/** What a Grouped Plan Run still owes its branch: every step that is not done or skipped. */
export interface PlanGap {
  total: number;
  /** Steps that are done or skipped. */
  finished: number;
  failed: number;
  /** How many of the failed steps their own session declared blocked. */
  blocked: number;
  /** The words for the finished step that only lacks its commit (it waits for the person's OK, or was refused),
   *  when that is all that stopped the plan. Such a step is not counted as failed. */
  waiting?: string | undefined;
  running: number;
  pending: number;
  /** One line per unfinished step, in plan order: `Step 2/4: Wire UI — failed`. */
  missing: string[];
  /** `Plan incomplete (3/4): 1 step failed and is not finished on this branch`. */
  summary: string;
  /** What to do about it, to be followed by a "before …" clause: `retry, mark done, or skip it`. */
  fix: string;
  /**
   * True while the run is going normally: the plan says it is running and no step has failed. The standing
   * warnings stay hidden then, because an unfinished step is expected and the plan's progress pill already
   * says so. A failed step always counts as stopped short, whatever the plan's state claims.
   */
  progressing: boolean;
}

export type PlanGapAction = "open" | "ship" | "merge" | "review";

const count = (n: number) => `${n} ${n === 1 ? "step" : "steps"}`;

/**
 * The unfinished part of a task's plan, or null when there is no plan, the plan is still a draft, or every
 * step is done or skipped. It is read from the steps, not from the plan's state, so a plan whose state and
 * steps disagree is still reported.
 */
export function planGap(plan: TaskPlanRun | undefined | null, draft?: boolean): PlanGap | null {
  if (!plan || draft) return null;
  const total = plan.steps.length;
  const missing: string[] = [];
  let failed = 0;
  let blocked = 0;
  let running = 0;
  let pending = 0;
  const wait = planCommitWait(plan);
  const refused = wait ? null : planCommitRefused(plan);
  plan.steps.forEach((step, index) => {
    if (step.status === "done" || step.status === "skipped") return;
    if (index === wait?.index) {
      missing.push(`Step ${index + 1}/${total}: ${step.title} — waits for your OK to commit`);
      return;
    }
    if (index === refused?.index) {
      missing.push(`Step ${index + 1}/${total}: ${step.title} — finished, but its commit was refused`);
      return;
    }
    const isBlocked = step.status === "failed" && Boolean(step.blocked);
    if (step.status === "failed") failed += 1;
    else if (step.status === "running") running += 1;
    else pending += 1;
    if (isBlocked) blocked += 1;
    const state = isBlocked ? `blocked${step.error ? `: ${step.error}` : ""}`
      : step.status === "failed" ? "failed" : step.status === "running" ? "still running" : "not run yet";
    missing.push(`Step ${index + 1}/${total}: ${step.title} — ${state}`);
  });
  if (missing.length === 0) return null;
  const parts: string[] = [];
  const broke = failed - blocked;
  if (blocked > 0) parts.push(`${count(blocked)} ${blocked === 1 ? "is" : "are"} blocked and ${blocked === 1 ? "is" : "are"} not finished on this branch`);
  if (broke > 0) parts.push(`${count(broke)} failed and ${broke === 1 ? "is" : "are"} not finished on this branch`);
  if (wait) parts.push("1 step waits for your OK to commit");
  if (refused) parts.push("1 step is finished, but its commit was refused");
  if (running > 0) parts.push(`${count(running)} ${running === 1 ? "is" : "are"} still running`);
  if (pending > 0) parts.push(`${count(pending)} ${pending === 1 ? "has" : "have"} not run yet`);
  const them = missing.length === 1 ? "it" : "them";
  const fix = failed > 0
    ? `retry, mark done, or skip ${them}`
    : wait ? "allow its commit"
    : refused ? "send the refused commit to the task"
    : pending > 0 ? `run or skip ${them}` : `wait for ${them} to finish`;
  const finished = total - missing.length;
  return {
    total, finished, failed, blocked, running, pending, missing, fix,
    ...(failed > 0 ? {} : wait ? { waiting: planCommitWaitSentence(wait) } : refused ? { waiting: planCommitRefusedSentence(refused) } : {}),
    progressing: plan.state === "running" && failed === 0 && !wait && !refused,
    summary: `Plan incomplete (${finished}/${total}): ${parts.join(", ")}`,
  };
}

/** The gap to warn about beside the buttons: one the plan has stopped short on, not one it is still closing. */
export function stalledPlanGap(gap: PlanGap | null): PlanGap | null {
  return gap && !gap.progressing ? gap : null;
}

/** The warning shown beside the buttons that would act on an incomplete plan's branch. */
export function planGapSentence(gap: PlanGap, action: "merge" | "review"): string {
  if (gap.waiting) return gap.waiting;
  return `${gap.summary} — ${gap.fix} before ${action === "merge" ? "merging" : "spending a review round on this branch"}.`;
}

const CONFIRM: Record<PlanGapAction, { title: string; consequence: string; confirmLabel: string }> = {
  open: {
    title: "Open a pull request for an incomplete plan?",
    consequence: "The pull request will not contain that work.",
    confirmLabel: "Open PR anyway",
  },
  ship: {
    title: "Ship & merge an incomplete plan?",
    consequence: "Merging now ships the branch without that work.",
    confirmLabel: "Ship & merge anyway",
  },
  merge: {
    title: "Merge an incomplete plan?",
    consequence: "Merging now ships the branch without that work.",
    confirmLabel: "Merge anyway",
  },
  review: {
    title: "Review an incomplete plan?",
    consequence: "The review will cover the branch without that work, and it uses up a review round.",
    confirmLabel: "Review anyway",
  },
};

/** The question asked before a pull request or review action goes ahead on an incomplete plan. */
export function planGapConfirm(gap: PlanGap, action: PlanGapAction): ConfirmOptions {
  const { title, consequence, confirmLabel } = CONFIRM[action];
  const n = gap.missing.length;
  return {
    title,
    detail: `${n} of this plan’s ${gap.total} steps ${n === 1 ? "is" : "are"} not finished on this branch. ${consequence}`,
    path: gap.missing.join("\n"),
    confirmLabel,
    cancelLabel: "Go back",
    tone: "danger",
  };
}

/** The incomplete-plan warning in the Pull Request card. */
export function PlanGapCallout({ gap, plan, actions, recommend }: {
  gap: PlanGap; plan: TaskPlanRun; actions: PlanActions; recommend: boolean;
}) {
  const index = plan.currentStepIndex;
  const step = plan.steps[index];
  const reason = step?.error?.trim();
  if (gap.waiting) {
    return (
      <div className="project-chat-pr-conflict project-chat-pr-ask" role="status" data-testid="pr-plan-incomplete">
        <div className="project-chat-pr-conflict-head">
          <span className="project-chat-conflict-badge" aria-hidden="true">?</span>
          <div className="project-chat-pr-conflict-summary"><span>{gap.waiting}</span></div>
        </div>
      </div>
    );
  }
  return (
    <div className="project-chat-pr-conflict plan-recovery" role="alert" data-testid="pr-plan-incomplete">
      <div className="project-chat-pr-conflict-head">
        <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
        <div className="project-chat-pr-conflict-summary">
          <span>{planGapSentence(gap, "merge")}</span>
        </div>
      </div>
      {actions.primary && step && (
        <div>
          <strong>Step {index + 1}/{gap.total} · {step.title}</strong>
          {reason && <div title={reason}>{reason.length > 180 ? reason.slice(0, 179) + "…" : reason}</div>}
        </div>
      )}
      <PlanRecovery actions={actions} recommend={recommend} />
    </div>
  );
}

export function PlanRecovery({ actions, recommend }: { actions: PlanActions; recommend?: boolean }) {
  if (!actions.primary) return null;
  return (
    <>
      <div className="plan-recovery-actions"><PlanButtons actions={actions} recommend={!!recommend} plain /></div>
      {actions.error && <div role="alert">{actions.error}</div>}
    </>
  );
}
