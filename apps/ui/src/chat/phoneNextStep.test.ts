import { describe, expect, it } from "vitest";
import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import { taskStatus, type ChatSessionSummary } from "./chatClient";
import { sidebarState } from "./needsYou";
import {
  createPhoneArrivalTracker, phoneNextStep, phoneOpenDestination, phoneSwitchBlocked, probePhoneBusy, rowStepSection, stepInDetails, waitingForAnswer,
  type DetailsStepFacts, type PhoneBusyProbe,
} from "./phoneNextStep";
import { recommendForTask, recommendationSection } from "./reviewRecommendation";

const KEY = "demo\u0000task-1";
const HEAD = "a".repeat(40);

function task(extra: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id: "task-1", title: "Add export", model: "claude:claude-opus-5-5", provider: "claude", kind: "task",
    branch: "task/add-export", folder: "/work/tasks/demo/add-export", running: false, commits: 2, pr: null, landed: false,
    latestReview: null, createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:05:00Z",
    ...extra,
  };
}

function review(extra: Partial<TaskReviewSummary> = {}): TaskReviewSummary {
  return {
    id: "review-1", revision: 1, commitSha: HEAD, headSha: HEAD, model: "codex:gpt", status: "completed", verdict: "approve",
    findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, stale: false, finishedAt: "2026-12-08T10:10:00Z",
    ...extra,
  } as TaskReviewSummary;
}

const PR = { number: 12, url: "https://example.com/demo/pull/12", state: "open" as const, base: "main" };

/** What Details would report for this row: its own recommendation, with the button drawn and enabled. */
function details(row: ChatSessionSummary, extra: Partial<DetailsStepFacts> = {}): DetailsStepFacts {
  const open = row.pr?.state === "open" ? row.pr : null;
  const recommendation = recommendForTask({
    commits: row.commits, pr: open, review: row.latestReview, lane: "standard", reviewerAvailable: true, sendAvailable: true,
    hasUncommitted: row.hasUncommitted, offBranch: Boolean(row.offBranch),
  });
  return {
    sessionKey: KEY,
    recommendation: recommendation ? { action: recommendation.action, label: recommendation.label, blocked: Boolean(recommendation.blocked) } : null,
    section: recommendation ? recommendationSection(recommendation.action, Boolean(row.offBranch)) : null,
    button: { present: true, disabled: false },
    busy: null,
    resolving: false,
    ...extra,
  };
}

describe("the bar's words and action for each recommendation", () => {
  const cases: Array<{ name: string; row: ChatSessionSummary; words: string; label: string; tone: string }> = [
    { name: "unreviewed commits", row: task(), words: "Not reviewed · 2 commits", label: "Run Review", tone: "attention" },
    {
      name: "blockers to send back",
      row: task({ latestReview: review({ verdict: "changes_requested", findingCount: 2, blockerCount: 2 }) }),
      words: "Changes requested", label: "Send findings to task", tone: "failed",
    },
    { name: "an approval", row: task({ latestReview: review() }), words: "Approved · ready to merge", label: "Ship & Merge", tone: "ready" },
    {
      name: "an approval with a mergeable pull request",
      row: task({ latestReview: review(), pr: { ...PR, mergeableHead: HEAD } }),
      words: "PR #12 · approved", label: "Merge PR", tone: "ready",
    },
    {
      name: "a conflicted pull request",
      row: task({ latestReview: review(), pr: { ...PR, conflicted: true } }),
      words: "PR #12 · conflict", label: "Resolve conflicts", tone: "failed",
    },
    {
      name: "new commits since the review",
      row: task({ latestReview: review({ stale: true }) }),
      words: "Review out of date · re-review", label: "Review again", tone: "attention",
    },
  ];
  for (const { name, row, words, label, tone } of cases) {
    it(`${name}: "${words}" and ${label}`, () => {
      const facts = details(row);
      expect(facts.recommendation?.label).toBe(label);
      const step = phoneNextStep({ row, details: facts });
      expect(step).toMatchObject({ kind: "action", words, label, tone, disabled: false, section: facts.section });
      expect(stepInDetails(step)).toBe(true);
      // The task's row in the list reads the same words, and is in Needs you.
      expect(sidebarState(row)).toBe("Needs you");
    });
  }

  it("repeats the Details button's disabled state and its reason", () => {
    const row = task();
    const step = phoneNextStep({ row, details: details(row, { button: { present: true, disabled: true, reason: "No reviewer model is set." } }) });
    expect(step).toMatchObject({ kind: "action", label: "Run Review", disabled: true, reason: "No reviewer model is set." });
  });

  it("is red only for a blocker or a real failure", () => {
    const warnings = task({ latestReview: review({ verdict: "comment", findingCount: 2, warningCount: 2 }) });
    expect(phoneNextStep({ row: warnings, details: details(warnings) })?.tone).toBe("attention");
    const failedReview = task({ latestReview: review({ status: "failed", verdict: null }) });
    expect(phoneNextStep({ row: failedReview, details: details(failedReview) })?.tone).toBe("failed");
  });
});

describe("a step that is more than one tap opens Details at its section", () => {
  it("a decision", () => {
    const row = task({ latestReview: review({ verdict: "changes_requested", findingCount: 1, blockerCount: 1, round: 3 }) });
    const step = phoneNextStep({ row, details: { ...details(row), recommendation: { action: "decide", label: "Decide in chat", blocked: false }, section: "review", button: { present: false, disabled: false } } });
    expect(step).toMatchObject({ kind: "details", label: "Decide", section: "review", tone: "failed" });
  });

  it("a commit that waits for the person's OK, and one that was refused", () => {
    const hold = task({ commits: 0, commitFailure: { at: "2026-12-08T10:06:00Z", step: "checks-changed", reason: "The task changed a check.", files: 2 } });
    const held = phoneNextStep({ row: hold, details: { ...details(hold), recommendation: null, section: "pr", button: { present: false, disabled: false } } });
    expect(held).toMatchObject({ kind: "details", words: "Needs your OK", section: "pr", tone: "attention" });
    // The button is named as Details names it. It opens Details, where the files the OK is for are listed.
    expect(held).toMatchObject({ label: "Allow and commit" });
    expect(phoneNextStep({ row: hold })).toEqual(held);
    const refused = task({ commits: 0, commitFailure: { at: "2026-12-08T10:06:00Z", step: "pre-commit", reason: "refused", files: 1 } });
    expect(phoneNextStep({ row: refused })).toMatchObject({ kind: "details", words: "Commit blocked", section: "pr", tone: "failed" });
  });

  it.each(["failed", "paused"] as const)("a plan step that waits for the OK, in a %s plan: not the plan's own controls", (state) => {
    const row = task({
      commits: 1, commitFailure: { at: "2026-12-08T10:06:00Z", step: "checks-changed", reason: "The task changed a check.", files: 2 },
      plan: { state, currentStepIndex: 0, steps: [
        { id: "step-1", title: "Schema", prompt: "Do it.", status: "failed", commitWaiting: true },
        { id: "step-2", title: "Docs", prompt: "Do it.", status: "pending" },
      ] },
    });
    const wanted = { kind: "details", words: "Needs your OK", label: "Allow and commit", section: "pr", tone: "attention" };
    expect(phoneNextStep({ row })).toMatchObject(wanted);
    expect(phoneNextStep({ row, details: { ...details(row), recommendation: null, section: "pr", button: { present: true, disabled: false } } })).toMatchObject(wanted);
    expect(phoneOpenDestination(row)).toEqual({ pane: "details", section: "pr" });
    expect(sidebarState(row)).toBe("Needs you");
  });

  it("a failed review, which comes with a choice of reviewer", () => {
    const row = task({ latestReview: review({ status: "failed", verdict: null }) });
    const step = phoneNextStep({ row, details: details(row) });
    expect(step).toMatchObject({ kind: "details", words: "Review failed", section: "review" });
  });

  it("a copy off its branch, and a recommended button that is blocked", () => {
    const off = task({ offBranch: { on: "main" } });
    expect(phoneNextStep({ row: off, details: details(off) })).toMatchObject({ kind: "details", label: "Return to task branch", section: "pr" });
    const row = task();
    const blocked = phoneNextStep({ row, details: { ...details(row), recommendation: { action: "run_review", label: "Add a reviewer model", blocked: true } } });
    expect(blocked).toMatchObject({ kind: "details", label: "Add a reviewer model" });
  });

  it("before Details has read the task, the row alone says where", () => {
    expect(phoneNextStep({ row: task() })).toMatchObject({ kind: "details", label: "Open Details", section: "review", words: "Not reviewed · 2 commits" });
    expect(phoneNextStep({ row: task({ latestReview: review() }) })).toMatchObject({ kind: "details", section: "pr" });
    expect(rowStepSection(task({ pr: { ...PR, mergeError: "A required check failed." } }))).toBe("pr");
    // Facts for another task are the caller's to drop; none given is the same as not read.
    expect(phoneNextStep({ row: task(), details: null })?.kind).toBe("details");
  });
});

describe("a step that is one message to the task", () => {
  const row = task({ hasUncommitted: true });
  const facts = (ask: DetailsStepFacts["ask"]) => details(row, { ask, button: { present: false, disabled: false } });

  it("is pressed from the bar, with the card's own button name", () => {
    const step = phoneNextStep({ row, details: facts({ label: "Ask the task to finish" }) });
    expect(step).toMatchObject({ kind: "action", words: "Uncommitted edits · ask to finish", label: "Ask the task to finish", disabled: false });
    expect(details(row).recommendation?.label).toBe("Ask the task to finish");
  });

  it("is quiet while the message is sent, and says why a press sent nothing", () => {
    expect(phoneNextStep({ row, details: { ...facts({ label: "Ask the task to finish" }), busy: "Asking the task to finish…" } }))
      .toMatchObject({ kind: "quiet", words: "Asking the task to finish…" });
    expect(phoneNextStep({ row, details: facts({ label: "Ask the task to finish", error: "This task is closing." }) }))
      .toMatchObject({ kind: "action", words: "This task is closing.", label: "Ask the task to finish" });
  });
});

describe("a step that is in the conversation", () => {
  it("an approval prompt is answered there", () => {
    const step = phoneNextStep({ row: task({ running: true, needsAttention: true }) });
    expect(step).toMatchObject({ kind: "chat", words: "Needs approval", label: "Answer", target: "approval" });
    expect(stepInDetails(step)).toBe(false);
  });

  it("a task that asked something is replied to, whatever else is pending", () => {
    const row = task({ waitingFor: "Which carrier's rates should the estimate use?" });
    const step = phoneNextStep({ row, details: details(row) });
    expect(step).toMatchObject({ kind: "chat", words: "Waiting for your answer", detail: "Which carrier's rates should the estimate use?", label: "Reply", target: "composer" });
    expect(phoneOpenDestination(row)).toEqual({ pane: "chat" });
    // One rule for the bar and the row, on every width: the row says it too, with the question as its tooltip.
    expect(waitingForAnswer(row)).toBe("Which carrier's rates should the estimate use?");
    expect(taskStatus(row)).toEqual({ kind: "waiting", label: "Waiting for your answer", detail: "Which carrier's rates should the estimate use?" });
    // Something running, an approval prompt, a draft and a finished task come first.
    for (const busy of [
      { running: true }, { merging: true }, { running: true, needsAttention: true }, { draft: true }, { done: true },
      { latestReview: review({ status: "running", verdict: null, finishedAt: null }) },
    ]) {
      expect(waitingForAnswer({ ...row, ...busy })).toBeNull();
    }
    expect(waitingForAnswer(task({ waitingFor: "   " }))).toBeNull();
    // With no commits either: the task is waiting for the person, not idle.
    expect(phoneNextStep({ row: task({ commits: 0, waitingFor: "Which one?" }) })?.kind).toBe("chat");
    expect(taskStatus(task({ commits: 0, waitingFor: "Which one?" })).label).toBe("Waiting for your answer");
  });

  it("a plan that failed, is blocked, is paused or was not started is settled with the plan's own controls", () => {
    const steps = [{ id: "1", title: "One", prompt: "One.", status: "done" as const }, { id: "2", title: "Two", prompt: "Two.", status: "failed" as const, error: "It failed." }];
    expect(phoneNextStep({ row: task({ plan: { state: "failed", currentStepIndex: 1, steps } }) }))
      .toMatchObject({ kind: "chat", words: "Plan step failed", label: "Show plan", target: "plan", tone: "failed" });
    expect(phoneNextStep({ row: task({ plan: { state: "failed", currentStepIndex: 1, steps: [steps[0]!, { ...steps[1]!, blocked: true }] } }) }))
      .toMatchObject({ kind: "chat", words: "Plan step blocked", target: "plan" });
    const pending = [steps[0]!, { ...steps[1]!, status: "pending" as const, error: undefined }];
    for (const [state, label] of [["failed", "Retry step"], ["paused", "Resume"], ["idle", "Start plan"]] as const) {
      const row = task({ plan: { state, currentStepIndex: 1, steps: state === "failed" ? steps : pending } });
      const facts = details(row, { planAction: label, recommendation: null, section: "pr" });
      expect(phoneNextStep({ row, details: facts })).toMatchObject({ kind: "action", section: "pr", label, disabled: false });
      expect(phoneNextStep({ row, details: { ...facts, planError: "Try again" } })).toMatchObject({ kind: "details", section: "pr" });
    }
  });
});

describe("while something runs, and when nothing is needed", () => {
  it("says a review, a merge and a conflict fix quietly, with no button", () => {
    expect(phoneNextStep({ row: task({ latestReview: review({ status: "running", verdict: null, finishedAt: null }) }) }))
      .toEqual({ kind: "quiet", words: "Reviewing…", tone: "active" });
    expect(phoneNextStep({ row: task({ merging: true, pr: PR }) })).toEqual({ kind: "quiet", words: "Merging PR #12…", tone: "active" });
    const fixing = task({ running: true, pr: { ...PR, conflicted: true } });
    expect(phoneNextStep({ row: fixing, details: details(fixing, { resolving: true }) })).toEqual({ kind: "quiet", words: "Resolving conflicts…", tone: "active" });
    // A pull request action in flight, before the list says so.
    const row = task({ latestReview: review() });
    expect(phoneNextStep({ row, details: details(row, { busy: "Shipping…" }) })).toEqual({ kind: "quiet", words: "Shipping…", tone: "active" });
  });

  it("shows nothing for a working turn, an idle task, a draft, a merged task and Project Chat", () => {
    expect(phoneNextStep({ row: task({ running: true }) })).toBeNull();
    expect(phoneNextStep({ row: task({ commits: 0 }) })).toBeNull();
    expect(phoneNextStep({ row: task({ draft: true }) })).toBeNull();
    expect(phoneNextStep({ row: task({ landed: true, done: true, pr: { ...PR, state: "merged" } }) })).toBeNull();
    expect(phoneNextStep({ row: task({ id: "main", kind: "project-chat", commits: 0 }) })).toBeNull();
    expect(phoneNextStep({ row: undefined })).toBeNull();
  });
});

describe("where a task opens from the list", () => {
  it("goes to Details at the action when the next step is there", () => {
    expect(phoneOpenDestination(task())).toEqual({ pane: "details", section: "review" });
    expect(phoneOpenDestination(task({ latestReview: review() }))).toEqual({ pane: "details", section: "pr" });
    expect(phoneOpenDestination(task({ latestReview: review(), pr: { ...PR, conflicted: true } }))).toEqual({ pane: "details", section: "pr" });
  });

  it("goes to the conversation otherwise", () => {
    for (const row of [
      task({ commits: 0 }), task({ running: true }), task({ running: true, needsAttention: true }),
      task({ latestReview: review({ status: "running", verdict: null, finishedAt: null }) }), task({ draft: true }), undefined,
    ]) {
      expect(phoneOpenDestination(row)).toEqual({ pane: "chat" });
    }
  });
});

describe("events that switch the pane", () => {
  const running = task({ latestReview: review({ status: "running", verdict: null, finishedAt: null }) });
  const finished = task({ latestReview: review() });

  it("a review that finishes is an event once", () => {
    const tracker = createPhoneArrivalTracker();
    expect(tracker.update(KEY, running)).toBeNull();
    expect(tracker.update(KEY, finished)).toMatchObject({ kind: "review", section: "review" });
    // The same finished review, seen again by every later poll, is not offered again.
    expect(tracker.update(KEY, finished)).toBeNull();
    expect(tracker.update(KEY, { ...finished, lastTurnAt: "2026-12-08T10:20:00Z" })).toBeNull();
    // A question to the reviewer leaves the verdict alone and is not a finished review.
    expect(tracker.update(KEY, task({ latestReview: review({ followUpRunning: true }) }))).toBeNull();
    // The next round is a new event.
    expect(tracker.update(KEY, task({ latestReview: review({ id: "review-2", status: "running", verdict: null }) }))).toBeNull();
    expect(tracker.update(KEY, task({ latestReview: review({ id: "review-2", verdict: "changes_requested", blockerCount: 1 }) }))?.kind).toBe("review");
  });

  it("a pull request that becomes conflicted, or that refuses to merge, is an event once", () => {
    const tracker = createPhoneArrivalTracker();
    const open = task({ latestReview: review(), pr: PR });
    expect(tracker.update(KEY, open)).toBeNull();
    const conflicted = { ...open, pr: { ...PR, conflicted: true } };
    expect(tracker.update(KEY, conflicted)).toMatchObject({ kind: "conflict", section: "pr" });
    expect(tracker.update(KEY, conflicted)).toBeNull();
    expect(tracker.update(KEY, open)).toBeNull();
    expect(tracker.update(KEY, { ...open, pr: { ...PR, mergeError: "A required check failed." } })).toMatchObject({ kind: "merge-failed", section: "pr" });
  });

  it("nothing that happened before the task was opened, or on another task, is an event", () => {
    const tracker = createPhoneArrivalTracker();
    // A finished review that only becomes known after the task is opened was never seen running.
    const late = createPhoneArrivalTracker();
    expect(late.update(KEY, task())).toBeNull();
    expect(late.update(KEY, finished)).toBeNull();
    // Opened already finished, already conflicted: the baseline.
    expect(tracker.update(KEY, task({ latestReview: review(), pr: { ...PR, conflicted: true } }))).toBeNull();
    // Another task finishing its review while this one is open never reaches the tracker under this key;
    // coming back to a task is a fresh baseline, so what finished meanwhile is not an event.
    const tracker2 = createPhoneArrivalTracker();
    expect(tracker2.update(KEY, running)).toBeNull();
    expect(tracker2.update("demo\u0000other", task({ id: "other" }))).toBeNull();
    expect(tracker2.update(KEY, finished)).toBeNull();
    // The task list, the new-task composer and Project Chat have no open task.
    expect(tracker2.update(null, undefined)).toBeNull();
    expect(tracker2.update(KEY, finished)).toBeNull();
  });

  it("a reply that finishes is not an event", () => {
    const tracker = createPhoneArrivalTracker();
    expect(tracker.update(KEY, task({ running: true, commits: 0 }))).toBeNull();
    expect(tracker.update(KEY, task({ running: false, commits: 2, lastTurnAt: "2026-12-08T10:30:00Z" }))).toBeNull();
  });
});

describe("when the pane must not be switched", () => {
  const idle: PhoneBusyProbe = { typing: false, unsent: false, keyboardOpen: false, scrolling: false, selecting: false, overlay: false };

  it("switches only when the person would not be interrupted", () => {
    expect(phoneSwitchBlocked(idle)).toBeNull();
    for (const key of Object.keys(idle) as (keyof PhoneBusyProbe)[]) {
      expect(phoneSwitchBlocked({ ...idle, [key]: true })).toBe(key);
    }
  });

  it("reads unsent text, a finger on the screen and the keyboard from the page", () => {
    const root = (text: string, files = false) => ({
      querySelector: (selector: string) => selector.includes("textarea") ? { value: text } : files ? {} : null,
    }) as unknown as ParentNode;
    const still = { keyboardOpen: false, touching: false, lastMovedAt: 0, now: 10_000 };
    expect(phoneSwitchBlocked(probePhoneBusy(root(""), still))).toBeNull();
    expect(phoneSwitchBlocked(probePhoneBusy(root("   "), still))).toBeNull();
    expect(phoneSwitchBlocked(probePhoneBusy(root("half a message"), still))).toBe("unsent");
    expect(phoneSwitchBlocked(probePhoneBusy(root("", true), still))).toBe("unsent");
    expect(phoneSwitchBlocked(probePhoneBusy(root(""), { ...still, keyboardOpen: true }))).toBe("keyboardOpen");
    expect(phoneSwitchBlocked(probePhoneBusy(root(""), { ...still, touching: true }))).toBe("scrolling");
    // A scroll that ended a moment ago still counts; one that ended a while ago does not.
    expect(phoneSwitchBlocked(probePhoneBusy(root(""), { ...still, lastMovedAt: 9_600 }))).toBe("scrolling");
    expect(phoneSwitchBlocked(probePhoneBusy(root(""), { ...still, lastMovedAt: 9_000 }))).toBeNull();
  });
});
