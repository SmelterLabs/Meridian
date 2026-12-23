import { anyAutomationOn } from "../../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../../shared/contracts/automation.js";
import type { ProjectChatStatus } from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewSnapshot } from "../../../../shared/contracts/review.js";
import {
  formatFindingsForTask, previousCompletedRound, reviewDecisionEvidence, summaryFromSnapshot,
} from "../../../../shared/review-evidence.js";
import {
  DEFAULT_MAX_REVIEW_ROUNDS, recommendationStateForTask, recommendNextAction,
  type RecommendationState, type ReviewRecommendation,
} from "../../../../shared/review-recommendation.js";
import type { ProjectChat } from "../project-chat.js";
import type { TaskReviewRunner } from "./review.js";
import type { TaskLastTurn } from "./store.js";

/**
 * Presses a task's recommended button when the setting for that button is on.
 *
 * There is one rule for what a task needs next: `recommendNextAction`, the same one the cockpit shows a
 * person. This file does not decide anything about a task's state. It reads the task again, builds the
 * rule's input with the builder the cockpit uses, and, when the answer is a button whose setting is on,
 * calls the service method that button calls. Where the rule's answer is right for a person and wrong
 * for something acting unasked, the difference is a guard in `chooseAutomaticAction`, with its reason.
 *
 * It runs when something happens to a task (a turn ends, a plan completes, a review finishes, a setting
 * changes, the Bridge starts) and never on a timer. It keeps no queue: a task it could not act on is
 * looked at again at the next thing that happens.
 */

/** Reviews that automation runs at once, across every project. One more waits for a review to finish. */
export const MAX_AUTOMATIC_REVIEWS = 2;
/** Conflict-resolution turns automation starts for one task. Still conflicted after these, a person looks. */
export const MAX_AUTOMATIC_RESOLVES = 2;

export const AUTOMATION_SETTING_NAMES = {
  autoReview: "Review automatically",
  autoSendFindings: "Send findings automatically",
  autoResolveConflicts: "Resolve conflicts automatically",
} as const;


export type AutomaticAction =
  /** Start a review. `model` is the ranked fallback, on the one retry of a failed review. */
  | { kind: "review"; key: string; retry: boolean; model?: string }
  | { kind: "send"; key: string; reviewId: string }
  | { kind: "resolve"; key: string }
  /** Nothing can be done unasked and a person has to look: automation pauses with this one line. */
  | { kind: "stop"; reason: string };

export interface AutomaticActionInput {
  settings: AutomationSettings;
  recommendation: ReviewRecommendation | null;
  state: RecommendationState;
  snapshot: Pick<TaskReviewSnapshot, "latest" | "stale" | "nextFallbackModel" | "repliedAfterSendBack">;
  /** The commit the task's copy is on. */
  head: string;
  lastTurn: TaskLastTurn | undefined;
  hasPlan: boolean;
  /** Conflict-resolution turns already started for this task. */
  resolves: number;
}

const USAGE_LIMIT = /quota|rate.?limit|usage.?limit|limit reached|too many requests|\b429\b|insufficient.?balance|out of credits|credit limit|exhausted/i;

/**
 * What automation does for a task in this state, or null for nothing. Pure: every fact comes in.
 * The recommendation decides; this only says whether its button may be pressed without a person.
 */
export function chooseAutomaticAction(input: AutomaticActionInput): AutomaticAction | null {
  const { settings, recommendation, state, snapshot, head, lastTurn } = input;
  // A turn that ran into an account's usage limit: the work is not done and another turn would hit the
  // same limit. The account is the person's to change; nothing is retried on another one.
  if (lastTurn?.usageLimit) return { kind: "stop", reason: lastTurn.usageLimit };
  if (!recommendation || recommendation.blocked) return null;
  const review = state.review ?? null;
  const latest = snapshot.latest;
  // Guard: the rule recommends a review for any commits that have none. A person can see that the task is
  // still talking; automation cannot, so it reviews only work whose last turn ended by itself and did not
  // say it was waiting. A stopped or failed turn, and a reply that asks a question, leave the commits
  // unreviewed until a person acts. A plan's steps are judged by the plan, which must be complete.
  const finished = lastTurn ? lastTurn.outcome === "finished" && !lastTurn.waiting : input.hasPlan;

  switch (recommendation.action) {
    case "run_review":
    case "re_review": {
      if (settings.autoReview !== "on" || !finished) return null;
      if (latest?.status === "failed") {
        // A failed review is never a pass. It is run again once, on the ranked fallback model when one
        // is offered, and a second failure is a person's to look at.
        const key = `review-retry:${head}`;
        if (USAGE_LIMIT.test(latest.error ?? "") && !snapshot.nextFallbackModel) {
          return { kind: "stop", reason: `The review could not run: ${oneLine(latest.error)}` };
        }
        return { kind: "review", key, retry: true, ...(snapshot.nextFallbackModel ? { model: snapshot.nextFallbackModel } : {}) };
      }
      if (latest?.status === "canceled") return { kind: "stop", reason: "The review was cancelled before it finished." };
      // Guard: the rule also recommends reviewing a commit again when its review left no verdict, or
      // when the task answered findings without committing. Another review of the same commit proves
      // nothing new, and running it unasked could go on for ever.
      if (latest?.status === "completed" && !snapshot.stale) {
        return {
          kind: "stop",
          reason: snapshot.repliedAfterSendBack
            ? "The task answered the findings without a new commit."
            : "The review ended without a verdict.",
        };
      }
      return { kind: "review", key: `review:${head}`, retry: false };
    }
    case "send_findings": {
      if (settings.autoSendFindings === "off" || !latest) return null;
      const blocking = (review?.blockerCount ?? 0) > 0 || review?.verdict === "changes_requested";
      if (settings.autoSendFindings === "blockers" && !blocking) return null;
      return { kind: "send", key: `send:${latest.id}`, reviewId: latest.id };
    }
    case "ship_merge": {
      // Guard: on the Fast lane the rule says a task with no review may ship, because a person can look
      // at it instead. Someone who turned automatic review on asked for the review, on every lane.
      if (settings.autoReview === "on" && !latest && state.lane === "fast") {
        return finished ? { kind: "review", key: `review:${head}`, retry: false } : null;
      }
      // Guard: an approval with advisory warnings is ready to merge, and for a person that is the right
      // next button. Someone who chose "blockers and warnings" asked for the warnings to be fixed first,
      // so they are sent back, but only below the round cap: after the last round the approval stands
      // with its warnings, or fixing warnings could go round for ever.
      if (settings.autoSendFindings === "blockers_and_warnings" && latest?.status === "completed" && !snapshot.stale &&
          review?.verdict === "approve" && (review.warningCount ?? 0) > 0 && !review.sentBack &&
          (review.round ?? 1) < DEFAULT_MAX_REVIEW_ROUNDS) {
        return { kind: "send", key: `send:${latest.id}`, reviewId: latest.id };
      }
      return null;
    }
    case "resolve_conflicts": {
      if (settings.autoResolveConflicts !== "on" || !(state.pr?.state === "open" && state.pr.conflicted)) return null;
      if (input.resolves >= MAX_AUTOMATIC_RESOLVES) {
        return { kind: "stop", reason: `The pull request still conflicts after ${MAX_AUTOMATIC_RESOLVES} automatic attempts to resolve it.` };
      }
      return { kind: "resolve", key: `resolve:${head}` };
    }
    default:
      // `decide` and `check_work` are a person's by definition.
      return null;
  }
}

function oneLine(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, 160) || "no reason was given.";
}

/** The rule's input for a task, from the same reads the cockpit's Details pane makes. */
export function automationRecommendationInput(
  task: { commits: number; running: boolean; merging?: boolean | undefined; latestReview?: unknown },
  status: NonNullable<ProjectChatStatus["task"]>,
  snapshot: TaskReviewSnapshot,
) {
  return {
    commits: task.commits,
    lane: snapshot.lane ?? null,
    taskRunning: task.running,
    merging: Boolean(task.merging),
    merged: false,
    pr: status.pr,
    hasLocalConflicts: (status.conflictingFiles ?? []).length > 0,
    reviewerAvailable: Boolean(snapshot.suggestedModel),
    // Findings go straight into the task's conversation: there is always somewhere to send them.
    sendAvailable: true,
    workUnknown: status.headSha === null || status.headSha === undefined || Boolean(task.latestReview && !snapshot.latest) ||
      Boolean(snapshot.historyUnavailable),
    offBranch: Boolean(status.offBranch),
    evidence: reviewDecisionEvidence(snapshot).evidence,
    resolvingConflicts: Boolean(status.resolvingConflicts),
    baseBranch: status.pr?.base ?? null,
    behindCount: status.behindCount,
    hasUncommitted: status.uncommitted.length > 0,
    repliedAfterSendBack: Boolean(snapshot.repliedAfterSendBack),
    review: summaryFromSnapshot(snapshot),
  };
}

type Chat = Pick<ProjectChat,
  "automationTask" | "automationTasks" | "automationFor" | "claimAutomationAction" | "automationNotice" |
  "setTaskAutomationPaused" | "projectStatus" | "sessionFolder" | "sendReviewFindings" | "openPr">;
type Reviews = Pick<TaskReviewRunner, "snapshot" | "start" | "activeRuns">;

export class TaskAutomation {
  /** One evaluation per task at a time; a second request while one runs makes it run once more after. */
  private readonly running = new Map<string, { again: boolean }>();
  /** Tasks whose review had to wait for one of the running reviews to end. Looked at again, from their
   *  saved state, when a review finishes: this holds no work, only which tasks to read again. */
  private readonly waitingForReviewSlot = new Set<string>();
  private readonly work = new Set<Promise<void>>();
  private stopped = false;

  constructor(
    private readonly chat: Chat,
    private readonly reviews: Reviews,
    private readonly log?: (message: string) => void,
  ) {}

  /** Something happened to this task: look at it again. Never throws and never blocks the caller. */
  notify(projectKey: string, session: string): void {
    if (this.stopped || !session) return;
    const key = `${projectKey}\u0000${session}`;
    const current = this.running.get(key);
    if (current) { current.again = true; return; }
    const entry = { again: false };
    this.running.set(key, entry);
    const run = (async () => {
      try {
        do {
          entry.again = false;
          await this.evaluate(projectKey, session);
        } while (entry.again && !this.stopped);
      } catch (error) {
        this.log?.(`[automation] ${projectKey}/${session}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.running.delete(key);
      }
    })();
    this.work.add(run);
    void run.finally(() => this.work.delete(run));
  }

  /** A review ended: its own task, and every task that was waiting for a review to end. */
  reviewFinished(projectKey: string, session: string): void {
    this.notify(projectKey, session);
    const waiting = [...this.waitingForReviewSlot];
    this.waitingForReviewSlot.clear();
    for (const key of waiting) {
      const at = key.indexOf("\u0000");
      this.notify(key.slice(0, at), key.slice(at + 1));
    }
  }

  /** Every task there is: after a start, and when a setting that reaches many tasks changes. */
  notifyAll(projectKey?: string): void {
    for (const task of this.chat.automationTasks()) {
      if (!projectKey || task.project === projectKey) this.notify(task.project, task.session);
    }
  }

  /** Resolves when nothing is being evaluated. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.idle();
  }

  private async evaluate(projectKey: string, session: string): Promise<void> {
    const before = this.chat.automationTask(projectKey, session);
    if (!before) return;
    const resolved = await this.chat.automationFor(projectKey, session);
    const settings = resolved.values;
    // Every setting off: nothing is read and nothing is done, exactly as before the settings existed.
    if (!anyAutomationOn(settings) || before.paused) return;
    if (before.summary.running || before.summary.merging) return;
    const [status, snapshot] = await Promise.all([
      this.chat.projectStatus(before.root, session),
      this.reviews.snapshot(projectKey, session),
    ]);
    // Read again after the slow part: a person may have sent a message, paused, or started something.
    const task = this.chat.automationTask(projectKey, session);
    if (!task || task.paused || task.summary.running || task.summary.merging || this.stopped) return;
    const detail = status.task;
    if (!detail || !detail.headSha) return;
    // The cockpit shows no recommendation while a plan has steps left or failed, or after a merge that
    // was refused for a reason other than a conflict. Those are a person's.
    if (task.planUnfinished || (detail.pr?.state === "open" && detail.pr.mergeError && !detail.pr.conflicted)) return;
    const state = recommendationStateForTask(automationRecommendationInput(task.summary, detail, snapshot));
    const choice = chooseAutomaticAction({
      settings,
      recommendation: recommendNextAction(state),
      state,
      snapshot,
      head: detail.headSha,
      lastTurn: task.lastTurn,
      hasPlan: Boolean(task.summary.plan),
      resolves: task.resolves,
    });
    if (!choice) return;
    if (choice.kind === "stop") {
      await this.stopOnce(projectKey, session, detail.headSha, choice.reason);
      return;
    }
    const sourceOf = (setting: keyof typeof AUTOMATION_SETTING_NAMES) => {
      const from = resolved.sources[setting];
      const value = setting === "autoSendFindings" ? `: ${settings.autoSendFindings === "blockers" ? "blockers" : "blockers and warnings"}` : "";
      return `“${AUTOMATION_SETTING_NAMES[setting]}${value}” is on${from === "task" ? " for this task" : from === "project" ? " for this project" : ""}`;
    };
    const short = detail.headSha.slice(0, 7);

    if (choice.kind === "review") {
      if (this.reviews.activeRuns >= MAX_AUTOMATIC_REVIEWS) {
        this.waitingForReviewSlot.add(`${projectKey}\u0000${session}`);
        return;
      }
      if (!this.chat.claimAutomationAction(projectKey, session, choice.key)) {
        // Already tried for this commit. A retry that was used up means the review failed twice.
        if (choice.retry) await this.stopOnce(projectKey, session, detail.headSha, "The review failed twice.");
        return;
      }
      this.chat.automationNotice(projectKey, session, choice.retry
        ? `Automation: the review of ${short} failed, so it is being run once more${choice.model ? ` on ${choice.model}` : ""} (${sourceOf("autoReview")}).`
        : `Automation: started a review of ${short} (${sourceOf("autoReview")}).`);
      await this.act(projectKey, session, "start the review", () =>
        this.reviews.start(projectKey, session, choice.model ? { model: choice.model } : {}));
      return;
    }

    if (choice.kind === "send") {
      const run = snapshot.latest;
      if (!run || run.id !== choice.reviewId) return;
      if (!this.chat.claimAutomationAction(projectKey, session, choice.key)) return;
      const text = formatFindingsForTask(run, previousCompletedRound(snapshot.history, 0));
      const blockers = run.findings.filter((finding) => finding.severity === "blocker").length;
      const warnings = run.findings.filter((finding) => finding.severity === "warning").length;
      const what = [blockers ? `${blockers} blocker${blockers === 1 ? "" : "s"}` : "", warnings ? `${warnings} warning${warnings === 1 ? "" : "s"}` : ""]
        .filter(Boolean).join(" and ") || "the review's findings";
      this.chat.automationNotice(projectKey, session, `Automation: sent ${what} back to the task (${sourceOf("autoSendFindings")}).`);
      await this.act(projectKey, session, "send the findings to the task", async () => {
        const folder = await this.chat.sessionFolder(task.root, session);
        await this.chat.sendReviewFindings({ key: projectKey, folder, session }, text, [], run.id);
      });
      return;
    }

    if (!this.chat.claimAutomationAction(projectKey, session, choice.key, { resolve: true })) return;
    this.chat.automationNotice(projectKey, session,
      `Automation: asked the task to resolve the pull request's conflicts (${sourceOf("autoResolveConflicts")}; attempt ${task.resolves + 1} of ${MAX_AUTOMATIC_RESOLVES}).`);
    await this.act(projectKey, session, "start resolving the conflicts", async () => {
      const folder = await this.chat.sessionFolder(task.root, session);
      // The same call as the Resolve conflicts button.
      await this.chat.openPr({ key: projectKey, folder, session }, { merge: true, resolveConflicts: true });
    });
  }

  /** Runs one service call. A refusal is never worked around: it is said in the transcript and the task
   *  waits for a person. */
  private async act(projectKey: string, session: string, what: string, call: () => Promise<unknown>): Promise<void> {
    try {
      await call();
    } catch (error) {
      await this.pause(projectKey, session, `Could not ${what}: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
  }

  /** Pauses for a state a person has to look at, once for that state. Resumed with nothing changed, the
   *  task is left alone, not paused again with the same words. */
  private async stopOnce(projectKey: string, session: string, head: string, reason: string): Promise<void> {
    if (!this.chat.claimAutomationAction(projectKey, session, `stop:${head}:${oneLine(reason).slice(0, 80)}`)) return;
    await this.pause(projectKey, session, reason);
  }

  private async pause(projectKey: string, session: string, reason: string): Promise<void> {
    const line = oneLine(reason);
    try {
      const answer = await this.chat.setTaskAutomationPaused(projectKey, session, { reason: line });
      // Said once: a task that was already paused keeps its first reason.
      if (answer.automationPaused?.reason === line) {
        this.chat.automationNotice(projectKey, session, `Automation paused for this task: ${line} Resume it when you have looked.`, "failed");
      }
    } catch (error) {
      this.log?.(`[automation] could not pause ${projectKey}/${session}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
