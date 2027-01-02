import { describe, expect, it } from "vitest";
import {
  ASK_TO_FINISH,
  ASK_TO_FIX_CONFLICTS,
  CLOSE_TASK_LABEL,
  DEFAULT_MAX_REVIEW_ROUNDS,
  MARK_DONE_LABEL,
  NOTHING_NEEDED,
  RESUME_AUTOMATION_LABEL,
  REVIEW_NEXT_ACTIONS,
  answerNextStep,
  checksFailedReason,
  failedChecksSentFor,
  fixableFailedChecks,
  isChecksFailedReason,
  knownFailedChecks,
  MAX_AUTOMATIC_CHECK_SENDS,
  SEND_FAILED_CHECKS_LABEL,
  recommendNextAction,
  recommendationStateForTask,
  stopStanding,
  type NextStepInput,
  type RecommendationReviewState,
  type RecommendationState,
  type TaskRecommendationInput,
} from "../../../shared/review-recommendation.js";

/** A task with commits, no pull request, nothing in flight. */
function state(overrides: Partial<RecommendationState> = {}): RecommendationState {
  return { commits: 2, pr: null, review: null, ...overrides };
}

function review(overrides: Partial<RecommendationReviewState> = {}): RecommendationReviewState {
  return { status: "completed", verdict: "approve", blockerCount: 0, warningCount: 0, nitCount: 0, stale: false, ...overrides };
}

const openPr = { state: "open" as const };
const conflictedPr = { state: "open" as const, conflicted: true };

describe("recommendNextAction: the deterministic rule for every state", () => {
  it("shows nothing when there is nothing to decide", () => {
    // No commits yet: every decision button is off.
    expect(recommendNextAction(state({ commits: 0 }))).toBeNull();
    // A review is running.
    expect(recommendNextAction(state({ review: review({ status: "running", verdict: null }) }))).toBeNull();
    // Already merged, by pull request state or by the task's own flag.
    expect(recommendNextAction(state({ merged: true, review: review() }))).toBeNull();
    expect(recommendNextAction(state({ pr: { state: "merged" }, review: review() }))).toBeNull();
    // A task turn, a merge or a conflict resolution is in flight.
    expect(recommendNextAction(state({ taskRunning: true }))).toBeNull();
    expect(recommendNextAction(state({ merging: true, review: review() }))).toBeNull();
    expect(recommendNextAction(state({ resolvingConflicts: true, pr: conflictedPr }))).toBeNull();
    // Findings were sent and the task has not answered: the next move is the task's.
    expect(recommendNextAction(state({
      review: review({ verdict: "changes_requested", blockerCount: 1, sentBack: true }),
    }))).toBeNull();
  });

  it("never reviewed: Run review", () => {
    expect(recommendNextAction(state())).toEqual({
      action: "run_review",
      reason: "This task has changes that have never been reviewed.",
      source: "rule",
    });
    // The same with an open, mergeable pull request.
    expect(recommendNextAction(state({ pr: openPr }))?.action).toBe("run_review");
  });

  it("approved and up to date with main: Ship & Merge", () => {
    expect(recommendNextAction(state({ review: review(), behindCount: 0 }))).toEqual({
      action: "ship_merge",
      reason: "The review approved and the branch is up to date with main.",
      source: "rule",
    });
    // Unknown distance from main: the sentence claims nothing about it.
    expect(recommendNextAction(state({ review: review() }))?.reason).toBe("The review approved.");
    // A base branch other than main is named as it is.
    expect(recommendNextAction(state({ review: review(), behindCount: 0, baseBranch: "develop" }))?.reason)
      .toBe("The review approved and the branch is up to date with develop.");
  });

  it("approved with only nits: Ship & Merge, and says so", () => {
    expect(recommendNextAction(state({ review: review({ nitCount: 2 }), behindCount: 0 }))).toMatchObject({
      action: "ship_merge",
      reason: "The review approved with only minor notes and the branch is up to date with main.",
    });
  });

  it("an incomplete or comment-only review with nothing to fix: Re-review, never Ship & Merge", () => {
    expect(recommendNextAction(state({ review: review({ verdict: "comment" }), behindCount: 0 }))).toEqual({
      action: "re_review",
      reason: "The last review could not be completed, so these changes still need a full check.",
      source: "rule",
    });
    expect(recommendNextAction(state({ review: review({ verdict: null }), behindCount: 0 }))).toEqual({
      action: "re_review",
      reason: "The last review could not be completed, so these changes still need a full check.",
      source: "rule",
    });
    // Even if a stored suggestion asked to merge, an incomplete review must be re-reviewed.
    expect(recommendNextAction(state({
      review: review({
        verdict: "comment",
        recommendation: { action: "ship_merge", reason: "Looks fine." },
      }),
      behindCount: 0,
    }))?.action).toBe("re_review");
  });

  it("behind main but cleanly syncable: still Ship & Merge, and says the merge catches it up", () => {
    expect(recommendNextAction(state({ review: review(), behindCount: 3 }))).toMatchObject({
      action: "ship_merge",
      reason: "The review approved. Merging brings in newer work from main first.",
      source: "rule",
    });
    // Overrides a saved reviewer reason claiming the branch is up to date.
    expect(recommendNextAction(state({
      review: review({
        recommendation: { action: "ship_merge", reason: "The branch is up to date with main." },
      }),
      behindCount: 2,
    }))).toEqual({
      action: "ship_merge",
      reason: "The review approved. Merging brings in newer work from main first.",
      source: "rule",
    });
  });

  it("changes requested with blockers: Send findings to task, with the count", () => {
    expect(recommendNextAction(state({
      review: review({ verdict: "changes_requested", blockerCount: 2, warningCount: 1 }),
    }))).toEqual({
      action: "send_findings",
      reason: "2 blockers need fixing before this can merge.",
      source: "rule",
    });
    expect(recommendNextAction(state({
      review: review({ verdict: "changes_requested", blockerCount: 1 }),
    }))?.reason).toBe("1 blocker needs fixing before this can merge.");
  });

  it("warnings only: Send findings to task", () => {
    expect(recommendNextAction(state({
      review: review({ verdict: "changes_requested", warningCount: 2 }),
    }))).toMatchObject({ action: "send_findings", reason: "2 warnings are worth fixing before this merges." });
    expect(recommendNextAction(state({
      review: review({ verdict: "comment", warningCount: 1 }),
    }))).toMatchObject({ action: "send_findings", reason: "1 warning is worth fixing before this merges." });
    // "Changes requested" with no listed finding still has something to send.
    expect(recommendNextAction(state({ review: review({ verdict: "changes_requested" }) })))
      .toMatchObject({ action: "send_findings", reason: "The reviewer asked for changes before this merges." });
  });

  it("asks for a decision after the third round, not the second", () => {
    const open = (round: number, extra: Partial<RecommendationReviewState> = {}) =>
      review({ verdict: "changes_requested", blockerCount: 1, issue: "Missing fallback", round, ...extra });
    expect(DEFAULT_MAX_REVIEW_ROUNDS).toBe(3);
    expect(recommendNextAction(state({ review: open(1) }))?.action).toBe("send_findings");
    expect(recommendNextAction(state({ review: open(2) }))).toMatchObject({
      action: "send_findings", reason: "Round 2 flags “Missing fallback” for correction.",
    });
    expect(recommendNextAction(state({ review: open(3) }))).toMatchObject({
      action: "decide", reason: "Still unresolved after 3 rounds (“Missing fallback”). Choose the next step below.",
    });
    expect(recommendNextAction(state({ review: open(4) }))?.action).toBe("decide");
    // A second look at the same commit is not a round.
    expect(recommendNextAction(state({ review: open(3, { sameCommitRereview: true }) }))?.action).toBe("send_findings");
    // Nor is a conflict check: it carries the number of the round it follows and never reaches the cap.
    expect(recommendNextAction(state({ review: open(3, { conflictCheck: true }) }))).toMatchObject({
      action: "send_findings", reason: "The conflict check flags “Missing fallback” for correction.",
    });
    expect(recommendNextAction(state({ review: open(5, { conflictCheck: true, repeatedFindings: true }) }))?.action).toBe("send_findings");
    // A caller's own cap still applies.
    expect(recommendNextAction(state({ maxRounds: 2, review: open(2) }))?.action).toBe("decide");
  });

  it("sends a finding repeated in round 2 back once more, and asks at round 3", () => {
    const repeat = (round: number, extra: Partial<RecommendationReviewState> = {}) =>
      review({ verdict: "changes_requested", blockerCount: 1, issue: "Missing fallback", round, repeatedFindings: true, ...extra });
    const second = recommendNextAction(state({ review: repeat(2) }));
    expect(second).toEqual({
      action: "send_findings",
      reason: "Round 2: the reviewer still sees “Missing fallback” after the fix. Send it back so the task looks for a different cause.",
      source: "rule",
    });
    // The same when the cockpit names the decision itself, and whatever the reviewer suggested.
    expect(recommendNextAction(state({ review: repeat(2, { repeatedFindings: false, decision: "repeat" }) }))).toEqual(second);
    expect(recommendNextAction(state({
      review: repeat(2, { recommendation: { action: "send_findings", reason: "Resend the list." } }),
    }))).toEqual(second);
    expect(recommendNextAction(state({
      review: review({ verdict: "changes_requested", blockerCount: 1, round: 2, repeatedFindings: true }),
    }))?.reason)
      .toBe("Round 2: the reviewer still sees the same problem after the fix. Send it back so the task looks for a different cause.");
    // With nowhere to send, it is still not a decision.
    expect(recommendNextAction(state({ sendAvailable: false, review: repeat(2) }))?.action).toBe("check_work");

    expect(recommendNextAction(state({ review: repeat(3) }))).toMatchObject({
      action: "decide", reason: expect.stringContaining("Round 3 still flags “Missing fallback”"),
    });
    expect(recommendNextAction(state({ review: repeat(3, { repeatedFindings: false, decision: "repeat" }) }))?.action).toBe("decide");
    // A re-review of the same commit repeats its findings because nothing changed: not a round, not a decision.
    expect(recommendNextAction(state({ review: repeat(3, { sameCommitRereview: true }) }))?.action).toBe("send_findings");
  });

  it("asks at once when the task disputes a finding, and keeps verify and changed as supplied", () => {
    const at = (round: number, decision: RecommendationReviewState["decision"], extra: Partial<RecommendationReviewState> = {}) =>
      review({ verdict: "changes_requested", blockerCount: 1, issue: "Missing fallback", round, ...(decision ? { decision } : {}), ...extra });
    expect(recommendNextAction(state({ review: at(2, "dispute", { repeatedFindings: true }) }))).toMatchObject({
      action: "decide", reason: expect.stringContaining("Check the disputed behavior"),
    });
    expect(recommendNextAction(state({ review: at(2, "verify") }))?.reason).toContain("Verify the exact trigger");
    expect(recommendNextAction(state({ review: at(2, "changed") }))?.reason).toContain("raised a different issue");
    // Neither fires just because a finding came back once.
    const repeated = recommendNextAction(state({ review: at(2, undefined, { repeatedFindings: true }) }));
    expect(repeated?.action).toBe("send_findings");
    expect(repeated?.reason).not.toContain("Verify");
  });

  it("puts a decision ahead of another send-back and drops it when superseded", () => {
    const repeated = review({ verdict: "changes_requested", blockerCount: 1, repeatedFindings: true, issue: "Missing fallback", round: 4 });
    expect(recommendNextAction(state({ review: repeated }))).toMatchObject({
      action: "decide",
      reason: expect.stringContaining("Round 4 still flags “Missing fallback”"),
    });
    expect(recommendNextAction(state({ review: { ...repeated, sentBack: true } }))).toBeNull();
    expect(recommendNextAction(state({ review: { ...repeated, stale: true } }))?.action).toBe("re_review");
    expect(recommendNextAction(state({ review: review(), hasUncommitted: true }))?.action).toBe("check_work");
    expect(recommendNextAction(state({ review: review(), workUnknown: true }))?.action).toBe("check_work");
    // An open pull request with no commit of the task's own used to have no next step at all.
    expect(recommendNextAction(state({ commits: 0, pr: openPr }))).toMatchObject({
      action: "check_work", reason: expect.stringContaining("no commits of its own"),
    });
    expect(recommendNextAction(state({ commits: 0, pr: { state: "closed" } }))).toBeNull();
  });

  it("the copy changed while the review ran: Re-review, whatever it found and wherever the copy is now", () => {
    const task = recommendNextAction(state({ review: review({ stale: true, changedDuring: "task" }) }));
    expect(task).toMatchObject({ action: "re_review", reason: "The task changed while the last review ran, so its latest work has not been checked." });
    const files = recommendNextAction(state({ review: review({ stale: true, changedDuring: "files" }) }));
    expect(files).toMatchObject({ action: "re_review", reason: "The files changed while the last review ran, so it may not match what the copy holds now." });
    // Findings of an older state are not sent, and an approval of one is not a reason to merge.
    for (const found of [
      review({ stale: true, changedDuring: "task", verdict: "changes_requested", blockerCount: 2 }),
      review({ stale: true, changedDuring: "task", warningCount: 1 }),
    ]) expect(recommendNextAction(state({ review: found, pr: openPr }))?.action).toBe("re_review");
    // Still on the commit it covered: it is not "compared with something else".
    const same = recommendationStateForTask({
      commits: 2,
      review: { id: "r", commitSha: "abc", headSha: "abc", model: "m", status: "completed", verdict: "approve", findingCount: 0, stale: true, changedDuring: "task", finishedAt: null },
    });
    expect(same.review).toMatchObject({ stale: true, changedDuring: "task" });
    expect(same.review?.comparedElsewhere).toBeUndefined();
  });

  it("review stale because the code changed: Re-review", () => {
    expect(recommendNextAction(state({ review: review({ stale: true }) }))).toEqual({
      action: "re_review",
      reason: "The code changed since the last approved review.",
      source: "rule",
    });
    expect(recommendNextAction(state({
      review: review({ verdict: "changes_requested", blockerCount: 1, stale: true }),
    }))).toMatchObject({ action: "re_review", reason: "The code changed since the last review." });
  });

  it("review failed, timed out or was stopped: Re-review", () => {
    expect(recommendNextAction(state({ review: review({ status: "failed", verdict: null }) }))).toMatchObject({
      action: "re_review",
      reason: "The last review did not finish, so these changes are still unchecked.",
    });
    expect(recommendNextAction(state({ review: review({ status: "canceled", verdict: null }) }))).toMatchObject({
      action: "re_review",
      reason: "The last review was stopped before it finished, so these changes are still unchecked.",
    });
  });

  it("findings sent and not worked on: Send findings again, with the cause when it is known", () => {
    const sent = { verdict: "changes_requested" as const, blockerCount: 1, sentBack: true };
    const at = "2026-12-08T10:10:00Z";
    const stopped = (extra: object = {}) => review({ ...sent, sendBack: { state: "stopped", at, how: "failed", ...extra } });
    expect(recommendNextAction(state({ review: stopped() }))).toEqual({
      action: "send_findings", resend: true, source: "rule",
      reason: "The task stopped before it worked on the findings.",
    });
    expect(recommendNextAction(state({ review: stopped({ cause: "The plan of this account has ended." }) }))?.reason)
      .toBe("The task stopped before it worked on the findings: The plan of this account has ended.");
    expect(recommendNextAction(state({ review: stopped({ how: "stopped", cause: "ignored" }) }))?.reason)
      .toBe("The task was stopped before it worked on the findings.");
    // A long cause is one line and cut short.
    const long = recommendNextAction(state({ review: stopped({ cause: "x ".repeat(400) + "\nsecond line" }) }))!.reason;
    expect(long).not.toContain("\n");
    expect(long.length).toBeLessThan(260);
    expect(long.endsWith("…")).toBe(true);
    // The same round however many rounds there were: it is not the cap and not a repeated finding.
    expect(recommendNextAction(state({ review: { ...stopped(), round: 3, repeatedFindings: true, decision: "repeat" } })))
      .toMatchObject({ action: "send_findings", resend: true });
    // Anything in flight, and a state that comes first, still comes first.
    expect(recommendNextAction(state({ review: stopped(), taskRunning: true }))).toBeNull();
    expect(recommendNextAction(state({ review: stopped(), hasUncommitted: true }))?.action).toBe("check_work");
    expect(recommendNextAction(state({ review: { ...stopped(), stale: true } }))).toMatchObject({ action: "re_review" });
    expect(recommendNextAction(state({ review: stopped(), repliedAfterSendBack: true }))).toMatchObject({ action: "re_review" });
    expect(recommendNextAction(state({ review: stopped(), pr: conflictedPr }))?.action).toBe("resolve_conflicts");
    // Nowhere to send from: said, with no button that would do nothing.
    expect(recommendNextAction(state({ review: stopped(), sendAvailable: false }))).toMatchObject({
      action: "check_work", reason: expect.stringContaining("Sending them again is unavailable here."),
    });
    // Compared with the wrong base: the review does not cover the task, so it is reviewed again, not re-sent.
    expect(recommendNextAction(state({ review: { ...stopped(), stale: true, comparedElsewhere: true } }))).toMatchObject({
      action: "re_review", reason: expect.stringContaining("compared with something other"),
    });
  });

  it("findings sent, the task at rest with no commit and no reply: Re-review", () => {
    const sent = { verdict: "changes_requested" as const, blockerCount: 1, sentBack: true };
    const at = "2026-12-08T10:10:00Z";
    expect(recommendNextAction(state({ review: review({ ...sent, sendBack: { state: "idle", at } }) }))).toEqual({
      action: "re_review", source: "rule",
      reason: "The task is no longer working on the findings and made no new commit. Check its reply against the open findings.",
    });
    // The task is working on them, or an older Bridge did not say: the next move is the task's.
    expect(recommendNextAction(state({ review: review({ ...sent, sendBack: { state: "working", at } }) }))).toBeNull();
    expect(recommendNextAction(state({ review: review(sent) }))).toBeNull();
  });

  it("carries the hand-off's standing from the task's summary into the rule", () => {
    const at = "2026-12-08T10:10:00Z";
    const summary = {
      id: "r1", commitSha: "a".repeat(40), model: "m", status: "completed" as const, verdict: "changes_requested" as const,
      findingCount: 1, blockerCount: 1, warningCount: 0, stale: false, finishedAt: at, sentBackAt: at,
      sendBack: { state: "stopped" as const, at, how: "failed" as const },
    };
    expect(recommendNextAction(recommendationStateForTask({ commits: 1, review: summary }))).toMatchObject({ action: "send_findings", resend: true });
    // Without `sentBackAt` a standing means nothing.
    const { sentBackAt: _sent, ...unsent } = summary;
    expect(recommendNextAction(recommendationStateForTask({ commits: 1, review: unsent }))).toMatchObject({ action: "send_findings" });
    expect(recommendNextAction(recommendationStateForTask({ commits: 1, review: unsent }))?.resend).toBeUndefined();
  });

  it("after findings were sent back: Re-review once the task has answered", () => {
    const sent = { verdict: "changes_requested" as const, blockerCount: 1, sentBack: true };
    expect(recommendNextAction(state({ review: review({ ...sent, stale: true }) }))).toMatchObject({
      action: "re_review",
      reason: "The task changed its work after the findings were sent back, and the new version has not been checked.",
    });
    expect(recommendNextAction(state({
      review: review(sent), hasUncommitted: true, repliedAfterSendBack: true,
    }))?.action).toBe("check_work");
    expect(recommendNextAction(state({ review: review(sent), repliedAfterSendBack: true }))).toMatchObject({
      action: "re_review",
      reason: "The task answered the findings without a new commit. Check its reply against the open findings.",
    });
  });

  it("merge conflict with main: Resolve conflicts, ahead of a review or a merge", () => {
    const expected = {
      action: "resolve_conflicts",
      reason: "This task's changes clash with main, and it cannot merge until that is sorted out.",
      source: "rule",
    };
    expect(recommendNextAction(state({ pr: conflictedPr }))).toEqual(expected);
    expect(recommendNextAction(state({ pr: conflictedPr, review: review() }))).toEqual(expected);
    expect(recommendNextAction(state({ pr: conflictedPr, review: review({ stale: true }) }))).toEqual(expected);
    expect(recommendNextAction(state({ pr: conflictedPr, review: review({ status: "failed", verdict: null }) })))
      .toEqual(expected);
  });

  it("a conflict and unsent findings: the findings go first, while they can still be sent", () => {
    expect(recommendNextAction(state({
      pr: conflictedPr,
      review: review({ verdict: "changes_requested", blockerCount: 1 }),
    }))?.action).toBe("send_findings");
  });

  it("local unresolved conflicts before opening a PR: never recommends Ship & Merge", () => {
    expect(recommendNextAction(state({
      hasLocalConflicts: true,
      review: review({ recommendation: { action: "ship_merge", reason: "Looks good." } }),
      behindCount: 0,
    }))).toEqual({
      action: "resolve_conflicts",
      reason: "This task's copy has unresolved merge conflicts; ask the task in chat to finish resolving them before merging.",
      source: "rule",
      blocked: true,
    });
  });

  it("no reviewer model available: marks review actions blocked and explains what is needed", () => {
    expect(recommendNextAction(state({ reviewerAvailable: false }))).toEqual({
      action: "run_review",
      reason: "Make a reviewer model available in Settings before reviewing these changes.",
      source: "rule",
      blocked: true,
    });
    expect(recommendNextAction(state({
      review: review({ stale: true }),
      reviewerAvailable: false,
    }))).toEqual({
      action: "re_review",
      reason: "Make a reviewer model available in Settings before re-reviewing these changes.",
      source: "rule",
      blocked: true,
    });
    // Non-review actions (like Ship & Merge on an approved review) are unaffected.
    expect(recommendNextAction(state({ review: review(), behindCount: 0, reviewerAvailable: false }))).toEqual({
      action: "ship_merge",
      reason: "The review approved and the branch is up to date with main.",
      source: "rule",
    });
  });

  it("only ever names a real button, in one sentence with no identifiers", () => {
    const reviews: (RecommendationReviewState | null)[] = [
      null,
      review(),
      review({ nitCount: 1 }),
      review({ verdict: "comment" }),
      review({ verdict: "changes_requested", blockerCount: 1 }),
      review({ verdict: "changes_requested", warningCount: 1 }),
      review({ stale: true }),
      review({ status: "failed", verdict: null }),
      review({ status: "canceled", verdict: null }),
      review({ verdict: "changes_requested", blockerCount: 1, sentBack: true, stale: true }),
    ];
    const prs = [null, openPr, conflictedPr];
    for (const r of reviews) {
      for (const pr of prs) {
        for (const behindCount of [undefined, 0, 4]) {
          for (const hasLocalConflicts of [false, true]) {
            for (const reviewerAvailable of [true, false]) {
              const got = recommendNextAction(state({ review: r, pr, behindCount, hasLocalConflicts, reviewerAvailable }));
              expect(got).not.toBeNull();
              expect(REVIEW_NEXT_ACTIONS).toContain(got!.action);
              expect(got!.reason).toMatch(/^[A-Z0-9].*\.$/);
              expect(got!.reason).not.toMatch(/[`\n]|[0-9a-f]{7,}/);
              expect(got!.reason.length).toBeLessThanOrEqual(150);
              // The state never contradicts the advice.
              if (got!.action === "ship_merge") {
                expect(r?.status).toBe("completed");
                expect(r?.verdict).toBe("approve");
                expect(r?.stale ?? false).toBe(false);
                expect(r?.blockerCount ?? 0).toBe(0);
                expect(pr === conflictedPr).toBe(false);
                expect(hasLocalConflicts).toBe(false);
              }
              if ((got!.action === "run_review" || got!.action === "re_review") && !reviewerAvailable) {
                expect(got!.blocked).toBe(true);
              }
            }
          }
        }
      }
    }
  });
});

describe("a pull request whose checks failed", () => {
  const failing = (extra: Record<string, unknown> = {}) => ({ state: "open" as const, number: 7, failedChecks: ["semgrep", "unit tests"], ...extra });
  const SAID = "Checks failed on pull request #7: semgrep, unit tests. Open the pull request to see why. Merge once they pass: ask the task for a fix, or run them again on GitHub.";

  it("is never recommended for merging: the step is to look at the checks", () => {
    expect(recommendNextAction(state({ pr: failing(), review: review(), behindCount: 0 }))).toEqual({ action: "inspect_checks", reason: SAID, source: "rule" });
    // Whatever would have said "merge": warnings judged safe, a reviewer's own wording, the Fast lane, a branch behind its base.
    const merges: RecommendationState[] = [
      state({ review: review({ warningCount: 2 }) }),
      state({ review: review({ recommendation: { action: "ship_merge", reason: "Small and safe." } }) }),
      state({ review: review({ verdict: "approve", warningCount: 1, recommendation: { action: "ship_merge" } }) }),
      state({ lane: "fast" }),
      state({ lane: "fast", visualProof: true }),
      state({ review: review(), behindCount: 3 }),
    ];
    for (const merge of merges) {
      expect(recommendNextAction({ ...merge, pr: { state: "open", number: 7 } })?.action).toBe("ship_merge");
      expect(recommendNextAction({ ...merge, pr: failing() })).toMatchObject({ action: "inspect_checks", reason: SAID });
    }
  });

  it("changes nothing that was not a merge", () => {
    // Not reviewed, findings to send, a stale review, a conflict, uncommitted work, a merge in flight.
    expect(recommendNextAction(state({ pr: failing() }))?.action).toBe("run_review");
    expect(recommendNextAction(state({ pr: failing(), review: review({ verdict: "changes_requested", blockerCount: 1 }) }))?.action).toBe("send_findings");
    expect(recommendNextAction(state({ pr: failing(), review: review({ stale: true }) }))?.action).toBe("re_review");
    expect(recommendNextAction(state({ pr: failing({ conflicted: true }), review: review() }))?.action).toBe("resolve_conflicts");
    expect(recommendNextAction(state({ pr: failing(), review: review(), hasLocalConflicts: true }))).toMatchObject({ action: "resolve_conflicts", blocked: true });
    expect(recommendNextAction(state({ pr: failing(), review: review(), hasUncommitted: true }))?.action).toBe("check_work");
    expect(recommendNextAction(state({ pr: failing(), review: review(), merging: true }))).toBeNull();
    expect(recommendNextAction(state({ pr: { ...failing(), state: "merged" }, review: review() }))).toBeNull();
  });

  it("names five checks and counts the rest", () => {
    expect(checksFailedReason(7, ["a", "b", "c", "d", "e", "f", "g"])).toBe("Checks failed on pull request #7: a, b, c, d, e and 2 more.");
    expect(checksFailedReason(7, [])).toBe("Checks failed on pull request #7.");
    expect(isChecksFailedReason(checksFailedReason(12, ["lint"]))).toBe(true);
    expect(isChecksFailedReason("Could not merge pull request #7: Pull request #7 has merge conflicts.")).toBe(false);
    expect(isChecksFailedReason(undefined)).toBe(false);
  });

  it("counts as failed only what GitHub was read to say, of the commit the task is on", () => {
    const pr = (checks: unknown) => ({ state: "open" as const, number: 7, checks }) as Parameters<typeof knownFailedChecks>[0];
    const failed = { state: "failed", headSha: "aaa1111", failed: ["semgrep"] };
    expect(knownFailedChecks(pr(failed), "aaa1111")).toEqual(["semgrep"]);
    // The caller does not know the copy's commit (a row in the list): the pull request's own head stands.
    expect(knownFailedChecks(pr(failed), undefined)).toEqual(["semgrep"]);
    // Another commit, still running, none, passed, not read, malformed: none of these is a known failure.
    expect(knownFailedChecks(pr(failed), "bbb2222")).toBeNull();
    for (const state of ["pending", "none", "passed"]) expect(knownFailedChecks(pr({ ...failed, state }), "aaa1111")).toBeNull();
    expect(knownFailedChecks(pr(undefined), "aaa1111")).toBeNull();
    expect(knownFailedChecks(pr({ state: "failed", headSha: "aaa1111" }), "aaa1111")).toBeNull();
    expect(knownFailedChecks({ ...pr(failed), state: "closed" }, "aaa1111")).toBeNull();
    expect(knownFailedChecks(null, "aaa1111")).toBeNull();

    const input = { commits: 2, headSha: "aaa1111", review: { id: "r", commitSha: "aaa1111", model: "m", status: "completed", verdict: "approve", findingCount: 0, stale: false } as NonNullable<TaskRecommendationInput["review"]> };
    const open = { state: "open" as const, number: 7, url: "https://example.test/pull/7" };
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: { ...open, checks: { state: "failed", headSha: "aaa1111", failed: ["semgrep"] } } }))?.action).toBe("inspect_checks");
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: { ...open, checks: { state: "failed", headSha: "bbb2222", failed: ["semgrep"] } } }))?.action).toBe("ship_merge");
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: { ...open, checks: { state: "pending", headSha: "aaa1111", failed: [] } } }))?.action).toBe("wait_for_checks");
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: open }))?.action).toBe("ship_merge");
  });
});

describe("failed checks a task can be asked to fix", () => {
  const HEAD = "aaa1111";
  const SAID = "Checks failed on pull request #7: semgrep, build.";
  const fixable = (extra: Record<string, unknown> = {}) =>
    ({ state: "open" as const, number: 7, failedChecks: ["semgrep", "build"], fixableChecks: ["semgrep"], ...extra });

  it("are sent to the task, once per commit, and only where a merge would have been the advice", () => {
    expect(recommendNextAction(state({ pr: fixable(), review: review(), behindCount: 0 }))).toEqual({
      action: "send_failed_checks", source: "rule",
      reason: `${SAID} Send them to the task: it fixes the cause, the checks run again on the new commit, and the fix is reviewed before it merges.`,
    });
    // Sent for this commit and still failing: the step is to look, and the reason says what was tried.
    expect(recommendNextAction(state({ pr: fixable({ checksSentHere: true }), review: review() }))).toEqual({
      action: "inspect_checks", source: "rule",
      reason: `${SAID} They were sent to the task for this commit and it made no new commit. Open the pull request to see why, then tell the task what to do, or run them again on GitHub.`,
    });
    // Nothing that failed is a verdict on the code.
    expect(recommendNextAction(state({ pr: fixable({ fixableChecks: [] }), review: review() }))?.action).toBe("inspect_checks");
    expect(recommendNextAction(state({ pr: { state: "open", number: 7, failedChecks: ["build"] }, review: review() }))?.action).toBe("inspect_checks");
    // Never ahead of a review, findings, a conflict, uncommitted work or something in flight.
    expect(recommendNextAction(state({ pr: fixable() }))?.action).toBe("run_review");
    expect(recommendNextAction(state({ pr: fixable(), review: review({ verdict: "changes_requested", blockerCount: 1 }) }))?.action).toBe("send_findings");
    expect(recommendNextAction(state({ pr: fixable(), review: review({ stale: true }) }))?.action).toBe("re_review");
    expect(recommendNextAction(state({ pr: fixable({ conflicted: true }), review: review() }))?.action).toBe("resolve_conflicts");
    expect(recommendNextAction(state({ pr: fixable(), review: review(), hasUncommitted: true }))?.action).toBe("check_work");
    expect(recommendNextAction(state({ pr: fixable(), review: review(), taskRunning: true }))).toBeNull();
    expect(recommendNextAction(state({ pr: fixable(), review: review(), merging: true }))).toBeNull();
    expect(REVIEW_NEXT_ACTIONS).toContain("send_failed_checks");
    expect(REVIEW_NEXT_ACTIONS).toContain("wait_for_checks");
    expect(SEND_FAILED_CHECKS_LABEL).toBe("Send failed checks to task");
    expect(MAX_AUTOMATIC_CHECK_SENDS).toBe(2);
  });

  it("are not the task's when they fail on the base branch too: the advice is to look, and says where they fail", () => {
    const head = "aaa1111";
    const open = { state: "open" as const, number: 7, checks: { state: "failed" as const, headSha: head, failed: ["semgrep", "build"], fixable: ["semgrep", "build"] } };
    const input = { commits: 1, headSha: head, behindCount: 0, review: { id: "r", commitSha: head, model: "m", status: "completed", verdict: "approve", findingCount: 0, stale: false } as NonNullable<TaskRecommendationInput["review"]> };
    // Both fail on main: nothing is left for the task.
    const all = recommendationStateForTask({ ...input, pr: { ...open, checksOnBase: { headSha: head, base: "main", failed: ["semgrep", "build"] } } });
    expect(all.pr).toMatchObject({ failedChecks: ["semgrep", "build"], checksOnBase: "main" });
    expect(all.pr?.fixableChecks).toBeUndefined();
    expect(recommendNextAction(all)).toEqual({
      action: "inspect_checks", source: "rule",
      reason: `${SAID} The same failure is on main, so it is not this task's to fix and was not sent to it. Merge anyway, or merge once main is fixed and the checks pass here.`,
    });
    // One of them is the task's own: that one is still sent.
    const some = recommendationStateForTask({ ...input, pr: { ...open, checksOnBase: { headSha: head, base: "main", failed: ["build"] } } });
    expect(some.pr?.fixableChecks).toEqual(["semgrep"]);
    expect(some.pr?.checksOnBase).toBeUndefined();
    expect(recommendNextAction(some)?.action).toBe("send_failed_checks");
    // What was found for another commit says nothing about this one.
    const old = recommendationStateForTask({ ...input, pr: { ...open, checksOnBase: { headSha: "bbb2222", base: "main", failed: ["semgrep", "build"] } } });
    expect(recommendNextAction(old)?.action).toBe("send_failed_checks");
  });

  it("need the task's commit known and the same as the one the checks ran on", () => {
    const pr = (checks: unknown, extra: Record<string, unknown> = {}) => ({ state: "open" as const, number: 7, checks, ...extra }) as Parameters<typeof fixableFailedChecks>[0];
    const failed = { state: "failed", headSha: HEAD, failed: ["semgrep", "build"], fixable: ["semgrep"] };
    expect(fixableFailedChecks(pr(failed), HEAD)).toEqual(["semgrep"]);
    // A row in the list does not know the copy's commit: it can say the checks failed, never send for them.
    expect(knownFailedChecks(pr(failed), undefined)).toEqual(["semgrep", "build"]);
    expect(fixableFailedChecks(pr(failed), undefined)).toBeNull();
    expect(fixableFailedChecks(pr(failed), null)).toBeNull();
    expect(fixableFailedChecks(pr(failed), "bbb2222")).toBeNull();
    // Running, none, passed, unread, a closed pull request, a Bridge that did not say which are fixable.
    for (const state of ["pending", "none", "passed"]) expect(fixableFailedChecks(pr({ ...failed, state }), HEAD)).toBeNull();
    expect(fixableFailedChecks(pr(undefined), HEAD)).toBeNull();
    expect(fixableFailedChecks({ ...pr(failed), state: "closed" }, HEAD)).toBeNull();
    expect(fixableFailedChecks(pr({ state: "failed", headSha: HEAD, failed: ["semgrep"] }), HEAD)).toBeNull();
    expect(fixableFailedChecks(pr({ ...failed, fixable: [] }), HEAD)).toBeNull();
    // Only names that are among the failed ones count.
    expect(fixableFailedChecks(pr({ ...failed, fixable: ["something else", 7, "build"] }), HEAD)).toEqual(["build"]);

    const sent = (headSha: string, delivered?: boolean) => ({ checksSent: [{ headSha, ...(delivered ? { delivered: true } : {}) }] });
    expect(failedChecksSentFor(sent(HEAD, true), HEAD)).toBe(true);
    // One still on its way, one for another commit, none, and an unknown commit are not "sent for this commit".
    expect(failedChecksSentFor(sent(HEAD), HEAD)).toBe(false);
    expect(failedChecksSentFor(sent("bbb2222", true), HEAD)).toBe(false);
    expect(failedChecksSentFor({}, HEAD)).toBe(false);
    expect(failedChecksSentFor(sent(HEAD, true), null)).toBe(false);

    const input = { commits: 2, headSha: HEAD, review: { id: "r", commitSha: HEAD, model: "m", status: "completed", verdict: "approve", findingCount: 0, stale: false } as NonNullable<TaskRecommendationInput["review"]> };
    const open = { state: "open" as const, number: 7 };
    const built = (pr: object, headSha: string | null = HEAD) => recommendationStateForTask({ ...input, headSha, pr: { ...open, ...pr } as never });
    expect(built({ checks: failed }).pr).toEqual({ state: "open", conflicted: false, number: 7, failedChecks: ["semgrep", "build"], fixableChecks: ["semgrep"] });
    expect(built({ checks: failed, checksSent: [{ headSha: HEAD, at: "2026-12-01T10:00:00.000Z", failed: ["semgrep"], by: "person", delivered: true }] }).pr)
      .toMatchObject({ fixableChecks: ["semgrep"], checksSentHere: true });
    expect(recommendNextAction(built({ checks: failed }))?.action).toBe("send_failed_checks");
    expect(recommendNextAction(built({ checks: failed }, null))?.action).toBe("inspect_checks");
    expect(recommendNextAction(built({ checks: failed }, "bbb2222"))?.action).toBe("ship_merge");
    expect(recommendNextAction(built({ checks: { ...failed, state: "passed", failed: [], fixable: [] } }))?.action).toBe("ship_merge");
  });
});

describe("stopStanding and answerNextStep for a checks_timeout stop", () => {
  const HEAD = "aaaaaaa1111111111111111111111111111111111";
  const NEXT = "bbbbbbb2222222222222222222222222222222222";
  const pause = {
    reason: "The checks of pull request #7 had not finished after 30 minutes.",
    at: "2026-12-01T12:30:00.000Z",
    by: "automation" as const,
    cause: { kind: "checks_timeout" as const, pr: 7, head: HEAD },
  };
  const approvedReview = { id: "r", commitSha: HEAD, headSha: HEAD, model: "m", status: "completed" as const, verdict: "approve" as const, findingCount: 0, stale: false, finishedAt: "2026-12-01T12:00:00.000Z" };

  it("stays active while checks are pending or failed on the same commit, and turns stale when they pass or the commit moves", () => {
    expect(stopStanding(pause, { headSha: HEAD, pr: { state: "open", number: 7, checks: { state: "pending", headSha: HEAD } } }))
      .toEqual({ by: "automation", reason: pause.reason, kind: "checks_timeout", aboutChecks: true, stale: false, commit: HEAD });
    expect(stopStanding(pause, { headSha: HEAD, pr: { state: "open", number: 7, checks: { state: "failed", headSha: HEAD } } })?.stale).toBe(false);
    expect(stopStanding(pause, { headSha: HEAD, pr: { state: "open", number: 7, checks: { state: "passed", headSha: HEAD } } })?.stale).toBe(true);
    expect(stopStanding(pause, { headSha: NEXT, pr: { state: "open", number: 7, checks: { state: "pending", headSha: NEXT } } })?.stale).toBe(true);
    expect(stopStanding(pause, { headSha: HEAD, pr: { state: "open", number: 8, checks: { state: "pending", headSha: HEAD } } })?.stale).toBe(true);
    expect(stopStanding(pause, { headSha: HEAD, pr: { state: "closed", number: 7 } })?.stale).toBe(true);
    // A human pause is never stale.
    expect(stopStanding({ reason: "Paused by you.", at: pause.at }, { headSha: HEAD, pr: { state: "open", number: 7, checks: { state: "passed", headSha: HEAD } } }))
      .toEqual({ by: "person", reason: "Paused by you.", kind: null, stale: false });
  });

  it("guides the person cleanly while pending, overdue, failed, or already passed", () => {
    const build = (checks: { state: "pending" | "failed" | "passed"; headSha: string; failed: string[]; fixable?: string[] }, opts: { overdue?: boolean } = {}) => {
      const pr = { state: "open" as const, number: 7, checks };
      const state = recommendationStateForTask({ commits: 1, headSha: HEAD, pr, review: approvedReview });
      const recommendation = recommendNextAction(state);
      return answerNextStep({
        state,
        recommendation,
        label: recommendation?.action === "send_failed_checks" ? SEND_FAILED_CHECKS_LABEL : recommendation?.action === "ship_merge" ? "Merge PR" : null,
        pause,
        headSha: HEAD,
        pr,
        checksOverdue: Boolean(opts.overdue),
        automation: { anyOn: true, merge: false },
      });
    };

    const pending = build({ state: "pending", headSha: HEAD, failed: [] });
    expect(pending).toMatchObject({
      needsYou: true,
      step: "resume_automation",
      label: RESUME_AUTOMATION_LABEL,
      where: "resume",
      happened: pause.reason,
    });
    expect(pending.needed).toContain(RESUME_AUTOMATION_LABEL);
    expect(pending.after).toContain("carries on by itself once the checks pass");

    const overdue = build({ state: "pending", headSha: HEAD, failed: [] }, { overdue: true });
    expect(overdue).toMatchObject({ needsYou: true, step: "view_checks", label: "View checks", where: "link" });
    expect(overdue.after).toBe("When the checks pass, Meridian carries on by itself.");

    const failed = build({ state: "failed", headSha: HEAD, failed: ["unit tests"], fixable: ["unit tests"] });
    expect(failed).toMatchObject({ needsYou: true, step: "send_failed_checks", label: SEND_FAILED_CHECKS_LABEL });
    expect(failed.happened).toContain("unit tests");
    expect(failed.after).toContain("When the checks pass, Meridian carries on by itself.");

    const passed = build({ state: "passed", headSha: HEAD, failed: [] });
    expect(passed).toMatchObject({ needsYou: true, step: "ship_merge", label: "Merge PR" });
    expect(passed.happened).not.toContain("30 minutes");
    expect(passed.detail.some((line) => line.includes("30 minutes"))).toBe(true);
  });
});

describe("stopStanding and answerNextStep for a stop because no checks ran", () => {
  const HEAD = "aaaaaaa1111111111111111111111111111111111";
  const NEXT = "bbbbbbb2222222222222222222222222222222222";
  const pause = {
    reason: "No checks ran on pull request #7, so Meridian did not merge it.", at: "2026-12-01T12:30:00.000Z",
    by: "automation" as const, cause: { kind: "no_checks" as const, pr: 7, head: HEAD },
  };
  const approved = { id: "r", commitSha: HEAD, headSha: HEAD, model: "m", status: "completed" as const, verdict: "approve" as const, findingCount: 0, stale: false, finishedAt: "2026-12-01T12:00:00.000Z" };
  const pr = (state?: "none" | "pending" | "passed" | "failed", headSha = HEAD) => ({ state: "open" as const, number: 7, ...(state ? { checks: { state, headSha, failed: [] } } : {}) });

  it("stands while GitHub shows no checks at its commit, and is over once it shows any or the commit moved", () => {
    for (const state of [undefined, "none"] as const) {
      expect(stopStanding(pause, { headSha: HEAD, pr: pr(state) }), String(state)).toMatchObject({ kind: "no_checks", stale: false, commit: HEAD });
    }
    for (const state of ["pending", "passed", "failed"] as const) expect(stopStanding(pause, { headSha: HEAD, pr: pr(state) })?.stale, state).toBe(true);
    expect(stopStanding(pause, { headSha: NEXT, pr: pr("none", NEXT) })?.stale).toBe(true);
  });

  it("says no checks ran and leaves the merge to the person, with one button", () => {
    for (const automation of [{ anyOn: true, merge: true }, { anyOn: false, merge: false }]) {
      const state = recommendationStateForTask({ commits: 1, headSha: HEAD, pr: pr("none"), review: approved });
      const answer = answerNextStep({ state, recommendation: recommendNextAction(state), label: "Merge PR", pause, headSha: HEAD, pr: pr("none"), automation });
      expect(answer).toMatchObject({ needsYou: true, step: "ship_merge", label: "Merge PR", where: "button", needed: "Press Merge PR." });
      expect(answer.happened.startsWith(pause.reason)).toBe(true);
      expect(answer.after).toBe("The pull request is merged into main and the task is finished.");
      expect(answer.detail.some((line) => line.includes("“Merge when no checks run”"))).toBe(true);
    }
  });

  it("offers the merge beside the recommended step when the work was not reviewed", () => {
    const state = recommendationStateForTask({ commits: 1, headSha: HEAD, pr: pr("none"), review: null });
    const answer = answerNextStep({ state, recommendation: recommendNextAction(state), label: "Run Review", pause, headSha: HEAD, pr: pr("none"), automation: {} });
    expect(answer).toMatchObject({ step: "run_review" });
    expect(answer.happened).toContain("No checks ran");
    expect(answer.alternatives.map((choice) => choice.step)).toContain("merge_now");
  });
});

describe("answerNextStep for a step in the conversation", () => {
  const answerFor = (overrides: Partial<TaskRecommendationInput> = {}, block: NextStepInput["block"] = null) => {
    const recState = recommendationStateForTask({ commits: 2, ...overrides });
    return answerNextStep({ state: recState, recommendation: recommendNextAction(recState), block });
  };

  it("asks the task itself where nobody has to decide anything", () => {
    const finish = answerFor({ hasUncommitted: true });
    expect(finish).toMatchObject({ needsYou: true, step: "check_work", where: "send", ...ASK_TO_FINISH });
    const conflicts = answerFor({ hasLocalConflicts: true });
    expect(conflicts).toMatchObject({ needsYou: true, step: "resolve_conflicts", where: "send", ...ASK_TO_FIX_CONFLICTS });
    // The same conflicts, when an unfinished plan holds the recommendation back: the same words.
    const held = answerFor({}, { kind: "local_conflicts" });
    for (const part of ["step", "label", "where", "message", "happened", "needed", "after"] as const) expect(held[part]).toEqual(conflicts[part]);
    for (const answer of [finish, conflicts]) {
      expect(answer.needed).toBe(`Press ${answer.label}.`);
      expect(answer.chat).toBeUndefined();
    }
  });

  it("leaves what only the person can answer to them, with no message made up for it", () => {
    for (const [kind, chat] of [["question", "composer"], ["approval", "approval"], ["plan", "plan"]] as const) {
      const answer = answerFor({ hasUncommitted: true }, { kind });
      expect(answer).toMatchObject({ where: "chat", chat });
      expect(answer.message).toBeUndefined();
    }
  });

  it("keeps Resume automation beside a message, which does not end a pause", () => {
    const recState = recommendationStateForTask({ commits: 2, hasUncommitted: true });
    const answer = answerNextStep({
      state: recState, recommendation: recommendNextAction(recState), automation: { anyOn: true },
      pause: { reason: "Paused by you.", at: "2026-12-08T10:00:00Z", by: "person" } as never,
    });
    expect(answer).toMatchObject({ where: "send", label: ASK_TO_FINISH.label });
    expect(answer.alternatives.map((choice) => choice.step)).toEqual(["resume_automation"]);
  });
});

describe("answerNextStep for 0-commit tasks", () => {
  const answerFor = (overrides: Partial<TaskRecommendationInput> = {}) => {
    const recState = recommendationStateForTask({ commits: 0, ...overrides });
    return answerNextStep({
      state: recState,
      recommendation: recommendNextAction(recState),
    });
  };

  it("explains a finished 0-commit reply and offers Mark done and Close task while staying out of Needs you", () => {
    const answer = answerFor({ replied: true });
    expect(answer).toMatchObject({
      needsYou: false,
      step: null,
      label: null,
      where: "none",
      needed: NOTHING_NEEDED,
      happened: "Finished without committing code changes.",
      after: "Mark it done or close it if the task is complete, or reply to continue.",
      alternatives: [
        { step: "mark_done", label: MARK_DONE_LABEL, consequence: "moves the task to Done" },
        { step: "close_task", label: CLOSE_TASK_LABEL, consequence: "deletes its copy and branch" },
      ],
    });
  });

  it("keeps the original copy when a 0-commit task has not replied yet", () => {
    for (const overrides of [{}, { replied: false }]) {
      const answer = answerFor(overrides);
      expect(answer).toMatchObject({
        needsYou: false,
        needed: NOTHING_NEEDED,
        happened: "This task has not committed any work yet.",
        after: "Tell it what to do in the conversation whenever you like.",
        alternatives: [],
      });
    }
  });

  it("does not offer Mark done again when the task is already marked done", () => {
    const answer = answerFor({ replied: true, done: true });
    expect(answer).toMatchObject({
      needsYou: false,
      needed: NOTHING_NEEDED,
      happened: "Finished without committing code changes.",
      after: "This task is marked done. Close it to remove its copy and branch, or reply to continue.",
      alternatives: [
        { step: "close_task", label: CLOSE_TASK_LABEL, consequence: "deletes its copy and branch" },
      ],
    });
  });

  it.each(["stopped", "failed"] as const)("says that the last reply %s, and does not call the task finished", (lastReplyEnded) => {
    const happened = lastReplyEnded === "stopped"
      ? "The last reply was stopped before it committed anything." : "The last reply failed before it committed anything.";
    for (const replied of [true, false]) {
      expect(answerFor({ replied, lastReplyEnded })).toMatchObject({
        needsYou: false, step: null, label: null, where: "none", needed: NOTHING_NEEDED, happened,
        after: "Tell it what to do in the conversation whenever you like.", alternatives: [],
      });
    }
    // Marked done by the person all the same: closing it is still the next thing there is.
    expect(answerFor({ replied: true, lastReplyEnded, done: true })).toMatchObject({
      needsYou: false, happened,
      after: "This task is marked done. Close it to remove its copy and branch, or reply to continue.",
      alternatives: [{ step: "close_task", label: CLOSE_TASK_LABEL }],
    });
    // Anything else there is to say comes first, as for a reply that finished.
    expect(answerFor({ replied: true, lastReplyEnded, taskRunning: true }).happened).toBe("The task is working.");
    expect(answerFor({ replied: true, lastReplyEnded, commits: 2 })).toMatchObject({ needsYou: true, step: "run_review" });
  });

  it("leaves running, uncommitted, open-PR, merged, and committed tasks unchanged", () => {
    expect(answerFor({ replied: true, taskRunning: true })).toMatchObject({
      needsYou: false,
      happened: "The task is working.",
      alternatives: [],
    });
    expect(answerFor({ replied: true, hasUncommitted: true })).toMatchObject({
      needsYou: true,
      step: "check_work",
      label: ASK_TO_FINISH.label,
      happened: "The task has edits it has not committed, and a review only checks committed work.",
      alternatives: [],
    });
    expect(answerFor({ replied: true, pr: { state: "open", number: 4 } })).toMatchObject({
      needsYou: true,
      step: "check_work",
      label: "View PR",
      alternatives: [],
    });
    expect(answerFor({ replied: true, merged: true })).toMatchObject({
      needsYou: false,
      happened: "This task has not committed any work yet.",
      alternatives: [],
    });
    expect(answerFor({ commits: 2, replied: true })).toMatchObject({
      needsYou: true,
      step: "run_review",
      alternatives: [],
    });
  });

  it("does not promise a review before merge for a merge the person already asked for", () => {
    const HEAD = "aaaaaaa1111111111111111111111111111111111";
    const pr = {
      state: "open" as const,
      number: 9,
      checks: { state: "failed" as const, headSha: HEAD, failed: ["unit tests"], fixable: ["unit tests"] },
    };
    const requestedState = recommendationStateForTask({ commits: 1, headSha: HEAD, pr, mergeWaiting: true });
    const requestedRec = recommendNextAction(requestedState);
    expect(requestedRec?.action).toBe("send_failed_checks");
    expect(requestedRec?.reason).not.toContain("reviewed before");
    expect(requestedRec?.reason).toContain("merges it once they pass");
    const requestedAnswer = answerNextStep({
      state: requestedState,
      recommendation: requestedRec,
      label: SEND_FAILED_CHECKS_LABEL,
    });
    expect(requestedAnswer.after).not.toContain("reviewed before");
    expect(requestedAnswer.after).toContain("merges it once they pass");

    const normalState = recommendationStateForTask({
      commits: 1,
      headSha: HEAD,
      pr,
      review: { id: "r1", commitSha: HEAD, headSha: HEAD, model: "m", status: "completed", verdict: "approve", findingCount: 0, stale: false, finishedAt: "2026-12-01T12:00:00.000Z" },
    });
    const normalRec = recommendNextAction(normalState);
    expect(normalRec?.reason).toContain("reviewed before it merges");
    const normalAnswer = answerNextStep({
      state: normalState,
      recommendation: normalRec,
      label: SEND_FAILED_CHECKS_LABEL,
    });
    expect(normalAnswer.after).toContain("reviewed before it merges");

    const conflictState = recommendationStateForTask({
      commits: 1,
      headSha: HEAD,
      pr: { state: "open", number: 9, conflicted: true },
      mergeWaiting: true,
    });
    const conflictAnswer = answerNextStep({
      state: conflictState,
      recommendation: recommendNextAction(conflictState),
      label: "Resolve conflicts",
    });
    expect(conflictAnswer.after).not.toContain("checked before anything merges");
    expect(conflictAnswer.after).toContain("merges it once the checks pass");
  });

  it("distinguishes refused commits on a task with earlier commits from one with none", () => {
    const withCommits = answerNextStep({
      state: recommendationStateForTask({ commits: 2 }),
      recommendation: null,
      block: { kind: "commit_refused", said: "pre-commit failed." },
    });
    expect(withCommits.after).not.toContain("nothing can be reviewed");
    expect(withCommits.after).toContain("earlier commits can still be reviewed");

    const withoutCommits = answerNextStep({
      state: recommendationStateForTask({ commits: 0 }),
      recommendation: null,
      block: { kind: "commit_refused", said: "pre-commit failed." },
    });
    expect(withoutCommits.after).toContain("nothing can be reviewed or merged until then");
  });
});

describe("answerNextStep for a person pause", () => {
  const HEAD = "aaaaaaa1111111111111111111111111111111111";
  const approvedReview = {
    id: "r", commitSha: HEAD, headSha: HEAD, model: "m", status: "completed" as const,
    verdict: "approve" as const, findingCount: 0, stale: false, finishedAt: "2026-12-01T12:00:00.000Z",
  };
  const pendingPr = { state: "open" as const, number: 7, checks: { state: "pending" as const, headSha: HEAD, failed: [] } };
  const auto = { anyOn: true, review: false, send: false, merge: false };

  const pressableAllow = (reason: string) => {
    const state = recommendationStateForTask({ commits: 2 });
    return answerNextStep({
      state,
      recommendation: recommendNextAction(state),
      block: { kind: "commit_hold", label: "Allow and commit" },
      pause: { reason, at: "2026-12-01T12:00:00.000Z" },
      automation: auto,
    });
  };

  const restingChecks = (reason: string) => {
    const state = recommendationStateForTask({ commits: 2, headSha: HEAD, pr: pendingPr, review: approvedReview });
    return answerNextStep({
      state,
      recommendation: recommendNextAction(state),
      pause: { reason, at: "2026-12-01T12:00:00.000Z" },
      headSha: HEAD,
      pr: pendingPr,
      automation: auto,
    });
  };

  it.each(["Paused by you.", "Paused.", "You paused automation for this task."])(
    "keeps 'You paused automation for this task.' when the reason is %j",
    (reason) => {
      const pressable = pressableAllow(reason);
      expect(pressable.needsYou).toBe(true);
      expect(pressable.label).toBe("Allow and commit");
      expect(pressable.happened).toBe(
        "You paused automation for this task. The task changed a script that runs when it commits, so its work has not been committed yet.",
      );
      expect(pressable.alternatives.map((c) => c.step)).toContain("resume_automation");

      const resting = restingChecks(reason);
      expect(resting.needsYou).toBe(false);
      expect(resting.needed).toBe(NOTHING_NEEDED);
      expect(resting.happened).toBe("You paused automation for this task. Waiting for this pull request's checks.");
      expect(resting.after).toBe(`Meridian carries on when you press ${RESUME_AUTOMATION_LABEL}.`);
      expect(resting.alternatives.map((c) => c.step)).toContain("resume_automation");
    },
  );

  it("says 'You stopped the task, so automation is paused.' instead of claiming the user clicked Pause", () => {
    const pressable = pressableAllow("You stopped the task.");
    expect(pressable.happened).toBe(
      "You stopped the task, so automation is paused. The task changed a script that runs when it commits, so its work has not been committed yet.",
    );
    expect(pressable.happened).not.toContain("You paused automation");
    expect(pressable.detail).toContain("Automation is paused for this task: You stopped the task.");
    expect(pressable.detail).not.toContain("You paused automation for this task: You stopped the task.");

    const resting = restingChecks("You stopped the task.");
    expect(resting.needsYou).toBe(false);
    expect(resting.happened).toBe("You stopped the task, so automation is paused. Waiting for this pull request's checks.");
    expect(resting.detail).toContain("Automation is paused for this task: You stopped the task.");
    expect(resting.detail).not.toContain("You paused automation for this task: You stopped the task.");
  });

  it("surfaces a custom person-pause reason directly in the lead sentence", () => {
    const pressable = pressableAllow("Waiting on design feedback.");
    expect(pressable.happened).toBe(
      "Automation is paused for this task: Waiting on design feedback. The task changed a script that runs when it commits, so its work has not been committed yet.",
    );
    expect(pressable.detail).toContain("Automation is paused for this task: Waiting on design feedback.");

    const resting = restingChecks("Waiting on design feedback.");
    expect(resting.needsYou).toBe(false);
    expect(resting.happened).toBe("Automation is paused for this task: Waiting on design feedback. Waiting for this pull request's checks.");
    expect(resting.detail).toContain("Automation is paused for this task: Waiting on design feedback.");
  });
});
