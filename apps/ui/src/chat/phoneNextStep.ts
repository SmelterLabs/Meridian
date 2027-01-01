import type { ReviewNextAction } from "../../../../shared/review-recommendation.js";
import { ALLOW_COMMIT_LABEL, COMMIT_HOLD_LABEL } from "../../../../shared/commit-failure.js";
import {
  isProjectChatSession, isTaskDone, taskStatus, taskStatusText, taskStatusTone, WAITING_FOR_ANSWER,
  type ChatSessionSummary, type RowTone, type TaskStatus,
} from "./chatClient";
import { recommendationSection, recommendForTask } from "./reviewRecommendation";
import { taskAnswer, type TaskAnswer } from "./taskAnswer";
import { mergeAwaitsChecks } from "../../../../shared/task-turn.js";

/** The Details section a button lives in. */
export type DetailsSection = "pr" | "review";

/**
 * What Details knows about the open task's next step. Details owns the recommendation and its buttons; the
 * phone's bar only repeats them, so this is everything the bar is told and it decides nothing with it.
 */
export interface DetailsStepFacts {
  /** `project\u0000session`: facts for another task are ignored. */
  readonly sessionKey: string;
  readonly planAction?: string | undefined;
  readonly planError?: string | undefined;
  /** The recommendation Details is showing, or `null` when it shows none (or has not read the task yet). */
  readonly recommendation: { readonly action: ReviewNextAction; readonly label: string; readonly blocked: boolean } | null;
  /** The section the recommended button is in. */
  readonly section: DetailsSection | null;
  /** The recommended button as Details draws it now: there or not, and whether it can be pressed. */
  readonly button: { readonly present: boolean; readonly disabled: boolean; readonly reason?: string | undefined };
  /** The words of a pull request action that is running (`Shipping…`), or `null`. */
  readonly busy: string | null;
  /** The step is a message the card sends in one press: its button, and why the last press sent nothing. */
  readonly ask?: { readonly label: string; readonly error?: string | undefined } | undefined;
  /** The step the answer card has its highlighted button for, or `null`. */
  readonly card?: TaskAnswer["step"] | undefined;
  /** What was really checked, on one line, when the step is the merge. */
  readonly checked?: string | undefined;
  /** A conflict fix is running in the task's chat. */
  readonly resolving: boolean;
}

/** Where the bar's button takes the person when the step is in the conversation. */
export type ChatTarget = "composer" | "approval" | "plan";

interface StepWords {
  /** The task's state in a few words: the same words as its row in the list. */
  readonly words: string;
  /** More, when there is room: the reason a task gave for waiting. */
  readonly detail?: string | undefined;
  readonly tone: RowTone;
}

/** What the bar above the message box shows. `null` is no bar. */
export type PhoneNextStep =
  /** Nothing to press: something is running, Meridian has the next step, or the task only waits for its pull
   *  request's checks. `meridian`: it is Meridian's step, and `detail` is the whole path. */
  | (StepWords & { readonly kind: "quiet"; readonly meridian?: boolean | undefined })
  /** One tap: the button presses the recommended button in Details. */
  | (StepWords & { readonly kind: "action"; readonly label: string; readonly disabled: boolean; readonly reason?: string | undefined; readonly section: DetailsSection | null })
  /** More than one tap: the button opens Details at the section. */
  | (StepWords & { readonly kind: "details"; readonly label: string; readonly section: DetailsSection | null })
  /** The step is in the conversation: reply, answer the approval, or use the plan's own controls. */
  | (StepWords & { readonly kind: "chat"; readonly label: string; readonly target: ChatTarget });

/** The recommended actions whose button does the whole step. The others need a choice made in Details. */
const ONE_TAP: ReadonlySet<ReviewNextAction> = new Set(["run_review", "re_review", "send_findings", "ship_merge", "resolve_conflicts", "inspect_checks", "send_failed_checks"]);

export { WAITING_FOR_ANSWER };

/**
 * The question a task is waiting on, when answering it is the next step; otherwise `null`. One rule for the
 * bar and for the task's row in the list, so the two say the same. Something running, an approval prompt, a
 * draft and a finished task come first: the answer is not what moves those.
 */
export function waitingForAnswer(row: ChatSessionSummary, status: Pick<TaskStatus, "kind"> = taskStatus(row)): string | null {
  if (isProjectChatSession(row) || row.draft || isTaskDone(row) || row.running || row.merging || row.needsAttention) return null;
  if (status.kind === "done" || status.kind === "draft" || status.kind === "merging" || status.kind === "reviewing" || status.kind === "working" || status.kind === "next") return null;
  return typeof row.waitingFor === "string" && row.waitingFor.trim() ? row.waitingFor.trim() : null;
}

/** The section a task's next step is in, from its row alone: used before Details has read the task. */
export function rowStepSection(row: ChatSessionSummary): DetailsSection | null {
  const open = row.pr?.state === "open" ? row.pr : null;
  if (row.commitFailure || row.offBranch || row.hasLocalConflicts || open?.conflicted || open?.mergeError) return "pr";
  // The same reduced input the row's own status is worked out from (`taskStatus`).
  const recommendation = recommendForTask({
    commits: row.commits, pr: open, review: row.latestReview, lane: row.reviewLaneOverride ?? row.suggestedLane,
    workUnknown: Boolean(row.workUnknown), hasUncommitted: row.hasUncommitted,
    repliedAfterSendBack: row.latestReview?.repliedAfterSendBack,
    mergeWaiting: mergeAwaitsChecks(row),
  });
  return recommendation ? recommendationSection(recommendation.action) : null;
}

/**
 * The next step of the open task, for a phone. The words are the task's status and the action is Details'
 * recommendation: this adds no state and no decision, it only says where the step is (one tap, in Details,
 * or in the conversation).
 */
export function phoneNextStep({ row, details = null }: {
  /** The task's row, with what Details read since merged in. */
  row: ChatSessionSummary | undefined;
  details?: DetailsStepFacts | null;
}): PhoneNextStep | null {
  if (!row || isProjectChatSession(row) || row.draft || isTaskDone(row)) return null;
  const status = taskStatus(row);
  if (status.kind === "done" || status.kind === "draft") return null;
  const said: StepWords = { words: taskStatusText(status, row.commits), tone: taskStatusTone(status) };
  if (status.kind === "next") return { kind: "quiet", ...said, detail: status.detail, meridian: true };
  if (status.kind === "merging" || status.kind === "reviewing") return { kind: "quiet", ...said };
  if (row.needsAttention) return { kind: "chat", ...said, label: "Answer", target: "approval" };
  if (status.kind === "working") {
    return details?.resolving ? { kind: "quiet", words: "Resolving conflicts…", tone: "active" } : null;
  }
  if (details?.busy) return { kind: "quiet", words: details.busy, tone: "active" };
  const asked = waitingForAnswer(row, status);
  if (asked) return { kind: "chat", words: WAITING_FOR_ANSWER, detail: asked, tone: "attention", label: "Reply", target: "composer" };
  // Work that waits for the person's OK to commit: the bar names the button and opens Details at it, because
  // the OK is for the exact files listed there and is not given without them on the screen.
  if (status.label === COMMIT_HOLD_LABEL) return { kind: "details", ...said, label: ALLOW_COMMIT_LABEL, section: "pr" };
  if (row.plan && row.plan.state !== "completed" && details?.planAction && details.button.present) {
    if (details.planError) return { kind: "details", ...said, label: "Open Details", section: "pr" };
    return { kind: "action", ...said, label: details.planAction, disabled: details.button.disabled, section: "pr" };
  }
  // While Details loads or its controls are folded, the track can still be opened.
  if (row.plan && row.plan.state !== "completed" && /^(Plan |Start plan)/.test(status.label)) {
    return { kind: "chat", ...said, label: "Show plan", target: "plan" };
  }
  // Automation is paused and the card in Details names a step that is the pause's own (resuming it, or the
  // accounts it stopped for): the bar names it too, and opens Details at the card, where it is pressed.
  const paused = row.automationPaused ? taskAnswer(row) : null;
  if (paused?.label && (paused.step === "resume_automation" || paused.step === "open_accounts")) {
    return { kind: "details", ...said, label: paused.label, section: null };
  }
  // Waiting only for the pull request's checks: nothing to press, here or in Details. The words stay amber.
  if (status.waitsOn === "checks") return { kind: "quiet", ...said };
  if (status.kind === "idle" || status.kind === "replied") return null;
  // The card sends this step's message itself, and so does the bar. A press that sent nothing says why here,
  // because the card that also says it is behind the Details tab.
  if (details?.ask) return { kind: "action", ...said, words: details.ask.error ?? said.words, label: details.ask.label, disabled: false, section: null };
  const recommendation = details?.recommendation ?? null;
  if (recommendation && details) {
    const { action, label, blocked } = recommendation;
    const section = details.section;
    // A failed review comes with a choice (run it again, or with another reviewer): that is made in Details.
    const oneTap = ONE_TAP.has(action) && !blocked && details.button.present && row.latestReview?.status !== "failed";
    if (oneTap) return { kind: "action", ...said, label, disabled: details.button.disabled, reason: details.button.reason, section, ...(action === "ship_merge" && details.checked ? { detail: details.checked } : {}) };
    // Checks that are overdue have no button of their own: Details shows them and what they are of.
    return { kind: "details", ...said, label: action === "decide" ? "Decide" : action === "wait_for_checks" || (ONE_TAP.has(action) && !blocked) ? "Open Details" : label, section };
  }
  return { kind: "details", ...said, label: "Open Details", section: details?.section ?? rowStepSection(row) };
}

/** Whether the step is behind the Details tab: what its badge says. */
export function stepInDetails(step: PhoneNextStep | null): boolean {
  return step?.kind === "action" || step?.kind === "details";
}

/** The pane a task opens on when it is picked from the list: Details when its next step is there. */
export function phoneOpenDestination(row: ChatSessionSummary | undefined): { pane: "chat" } | { pane: "details"; section: DetailsSection | null } {
  const step = phoneNextStep({ row });
  return step && step.kind === "details" ? { pane: "details", section: step.section } : { pane: "chat" };
}

/** Something that happened to the open task with nothing new to read in the chat. */
export interface PhoneArrival {
  readonly kind: "review" | "conflict" | "merge-failed";
  /** Where to land when Details shows no recommendation of its own. */
  readonly section: DetailsSection;
  /** Said to a screen reader when the pane is switched. */
  readonly announcement: string;
}

interface ArrivalFacts { reviewRunning: boolean; finishedReview: string | null; conflicted: boolean; mergeFailed: boolean }

function arrivalFacts(row: ChatSessionSummary): ArrivalFacts {
  const review = row.latestReview;
  const open = row.pr?.state === "open" ? row.pr : null;
  return {
    reviewRunning: review?.status === "running",
    // A question to a reviewer leaves the id and status alone, so it is not a finished review.
    finishedReview: review && review.status !== "running" ? `${review.id}:${review.status}` : null,
    conflicted: Boolean(open?.conflicted),
    mergeFailed: Boolean(open?.mergeError),
  };
}

/**
 * Notices a review finishing, and a pull request becoming conflicted or refusing to merge, on the task that
 * is open. `update` is given the open task each time its row changes:
 * - the first sight of a task only sets its baseline, so nothing that happened before the page was opened,
 *   or before this task was opened, is an event;
 * - each event is returned once. The caller switches the pane or does not; either way it is not offered again.
 */
export function createPhoneArrivalTracker(): { update: (taskKey: string | null, row: ChatSessionSummary | undefined) => PhoneArrival | null } {
  let seenKey: string | null = null;
  let seen: ArrivalFacts | null = null;
  return {
    update(taskKey, row) {
      if (!taskKey || !row || isProjectChatSession(row) || row.draft) {
        seenKey = null;
        seen = null;
        return null;
      }
      const now = arrivalFacts(row);
      const before = seenKey === taskKey ? seen : null;
      seenKey = taskKey;
      seen = now;
      if (!before) return null;
      // Only a review that was seen running finishes. A finished review that merely becomes known (Details
      // reads the task a moment after it is opened, and may know more than the list did) is old news.
      if (before.reviewRunning && now.finishedReview && now.finishedReview !== before.finishedReview) {
        return { kind: "review", section: "review", announcement: "Review finished. Showing Details." };
      }
      if (now.conflicted && !before.conflicted) {
        return { kind: "conflict", section: "pr", announcement: "The pull request has conflicts. Showing Details." };
      }
      if (now.mergeFailed && !before.mergeFailed) {
        return { kind: "merge-failed", section: "pr", announcement: "The pull request could not be merged. Showing Details." };
      }
      return null;
    },
  };
}

/** What the person is doing on the phone right now, as far as switching panes under them is concerned. */
export interface PhoneBusyProbe {
  /** Focus is in a text field, which on a phone also means the keyboard is up. */
  readonly typing: boolean;
  /** The message box holds text or files that were not sent. */
  readonly unsent: boolean;
  readonly keyboardOpen: boolean;
  /** A finger is down, or the page moved a moment ago. */
  readonly scrolling: boolean;
  /** Text is highlighted. */
  readonly selecting: boolean;
  /** A sheet, menu or dialog is open. */
  readonly overlay: boolean;
}

/** Why the pane must not be switched now, or `null` when the person would not be interrupted. */
export function phoneSwitchBlocked(probe: PhoneBusyProbe): keyof PhoneBusyProbe | null {
  const order: (keyof PhoneBusyProbe)[] = ["typing", "unsent", "keyboardOpen", "scrolling", "selecting", "overlay"];
  return order.find((key) => probe[key]) ?? null;
}

/** How long after the last touch or scroll the page still counts as being moved. */
export const PHONE_TOUCH_SETTLE_MS = 800;

/** Reads the probe from the page. `root` is the Tasks workspace. */
export function probePhoneBusy(root: ParentNode | null, opts: { keyboardOpen: boolean; touching: boolean; lastMovedAt: number; now?: number }): PhoneBusyProbe {
  const doc = typeof document === "undefined" ? null : document;
  const active = doc?.activeElement as (HTMLElement | null) | undefined;
  const tag = active?.tagName ?? "";
  const typing = Boolean(active && (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT" || active.isContentEditable));
  const box = root?.querySelector?.(".project-chat-shell textarea") as HTMLTextAreaElement | null | undefined;
  const unsent = Boolean(box?.value?.trim())
    || Boolean(root?.querySelector?.(".project-chat-composer-thumb, .project-chat-composer-file"));
  let selecting = false;
  try {
    const selection = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
    selecting = Boolean(selection && !selection.isCollapsed && selection.toString().trim());
  } catch {
    selecting = false;
  }
  const overlay = Boolean(doc?.querySelector?.('[aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"]'));
  const now = opts.now ?? Date.now();
  return {
    typing,
    unsent,
    keyboardOpen: opts.keyboardOpen,
    scrolling: opts.touching || now - opts.lastMovedAt < PHONE_TOUCH_SETTLE_MS,
    selecting,
    overlay,
  };
}
