import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  REVIEW_NEXT_ACTIONS,
  checksFailedReason,
  isChecksFailedReason,
  knownFailedChecks,
  recommendNextAction,
  recommendationStateForTask,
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
      reason: "The task answered without a new commit. Check its reply against the open findings.",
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
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: { ...open, checks: { state: "pending", headSha: "aaa1111", failed: [] } } }))?.action).toBe("ship_merge");
    expect(recommendNextAction(recommendationStateForTask({ ...input, pr: open }))?.action).toBe("ship_merge");
  });
});
