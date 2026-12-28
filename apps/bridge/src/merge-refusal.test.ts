import { describe, expect, it } from "vitest";
import {
  explainMergeRefusal, githubWords, MERGE_ATTEMPTS, MERGE_REFUSAL_KINDS, mergeHeldForChecks, mergeOverChecksQuestion, mergeWaitsForChecks,
  mergeRefusalLine, mergeRefusalMayBeConflict, mergeRefusalPasses, pullRequestChecksSaid,
} from "../../../shared/merge-refusal.js";
import { recommendationStateForTask, recommendNextAction } from "../../../shared/review-recommendation.js";

/** The rule's answer for an approved task with an open pull request whose checks are in `state`. */
function recommendForTaskState(state: "none" | "passed" | "pending" | "failed", checksHead: string, taskHead = checksHead) {
  return recommendNextAction(recommendationStateForTask({
    commits: 2,
    headSha: taskHead,
    pr: { state: "open", number: 7, checks: { state, headSha: checksHead, failed: state === "failed" ? ["semgrep"] : [] } },
    review: { id: "r1", status: "completed", verdict: "approve", blockerCount: 0, warningCount: 0, nitCount: 0, stale: false } as never,
  }));
}

const BASE_MODIFIED = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";

describe("a refused merge, in Meridian's words", () => {
  const cases: [string, string, RegExp, RegExp][] = [
    ["base_modified", BASE_MODIFIED, /still taking in a change/, /Press Merge PR again/],
    ["head_moved", "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)", /was not at the commit/, /press Merge PR again/],
    ["behind", "X Pull request #7 is not mergeable: the head branch is not up to date with the base branch.", /up to date with main/, /brings main into the branch first/],
    ["checks_failed", "GraphQL: Required status check \"semgrep\" is failing. (mergePullRequest)", /a check that main requires failed/, /Send the failed checks to the task/],
    ["checks_running", "GraphQL: Required status check \"semgrep\" is expected. (mergePullRequest)", /requires has not finished/, /when the checks have passed/],
    ["checks_running", "GraphQL: 2 of 3 required status checks are in progress. (mergePullRequest)", /has not finished/, /when the checks have passed/],
    ["conflict", "X Pull request #7 is not mergeable: the merge commit cannot be cleanly created.", /has merge conflicts with main/, /Resolve conflicts/],
    ["conflict", "The pull request has merge conflicts with main.", /has merge conflicts with main/, /Resolve conflicts/],
    ["not_mergeable", "GraphQL: Pull Request is not mergeable (mergePullRequest)", /did not say why/, /Open the pull request/],
    ["protected", "X Pull request #7 is not mergeable: the base branch policy prohibits the merge.", /a rule on main does not allow it yet/, /does not go round a branch rule/],
    ["protected", "GraphQL: At least 1 approving review is required by reviewers with write access. (mergePullRequest)", /an approving review is required/, /which rule/],
    ["protected", "GraphQL: Repository rule violations found (mergePullRequest)", /a rule on main/, /which rule/],
    ["push", "The synced branch could not be pushed: remote rejected (pre-receive hook declined)", /the push of that was refused/, /pre-receive hook declined/],
    ["other", "HTTP 502: Bad Gateway", /GitHub refused/, /Open the pull request to see why/],
  ];

  it.each(cases)("%s: %s", (kind, raw, said, next) => {
    const why = explainMergeRefusal(raw, { pr: 7, base: "main" });
    expect(why.kind).toBe(kind);
    expect(why.said).toMatch(said);
    expect(why.next).toMatch(next);
    expect(why.text).toBe(`${why.said} ${why.next}`);
    // Never GitHub's wrapping alone, and never a flag that would go round a rule.
    expect(why.text).not.toMatch(/GraphQL|mergePullRequest|--admin|--auto/);
    expect(why.text).toContain("#7");
    expect(why.row.length).toBeLessThanOrEqual(30);
  });

  it("has words for every kind and keeps what GitHub said beside them", () => {
    expect(new Set(cases.map(([kind]) => kind))).toEqual(new Set(MERGE_REFUSAL_KINDS));
    expect(explainMergeRefusal(BASE_MODIFIED).github).toBe("Base branch was modified. Review and try the merge again.");
    expect(githubWords("X GraphQL: Pull Request is not mergeable (mergePullRequest)")).toBe("Pull Request is not mergeable");
    // A refusal that was Meridian's own push has no words of GitHub's.
    expect(explainMergeRefusal("The synced branch could not be pushed: no").github).toBe("");
    // Without a number or a base it still reads as a sentence.
    expect(explainMergeRefusal(BASE_MODIFIED).said).toMatch(/^The pull request was not merged: .* or to its base when/);
  });

  it("calls it a conflict when GitHub confirmed one, however the refusal was worded", () => {
    expect(explainMergeRefusal("GraphQL: Pull Request is not mergeable (mergePullRequest)", { pr: 7, base: "main", conflicted: true }).kind).toBe("conflict");
  });

  it("reads the reason out of what gh printed and never its advice about flags", () => {
    const blocked = [
      "X Pull request o/r#7 is not mergeable: the base branch policy prohibits the merge.",
      "To have the pull request merged after all the requirements have been met, add the `--auto` flag.",
      "To use administrator privileges to immediately merge the pull request, add the `--admin` flag.",
    ].join("\n");
    expect(mergeRefusalLine(blocked)).toBe("X Pull request o/r#7 is not mergeable: the base branch policy prohibits the merge.");
    expect(mergeRefusalLine(`${BASE_MODIFIED}\n`)).toBe(BASE_MODIFIED);
    expect(mergeRefusalLine("warning: something\nfatal: could not reach GitHub")).toBe("fatal: could not reach GitHub");
    expect(mergeRefusalLine("")).toBe("no reason was given.");
    expect(mergeRefusalLine("add the `--admin` flag.")).toBe("no reason was given.");
  });

  it("takes only a conflict's wording for a possible conflict", () => {
    expect(mergeRefusalMayBeConflict("Pull request #7 is not mergeable: the merge commit cannot be cleanly created.")).toBe(true);
    expect(mergeRefusalMayBeConflict("GraphQL: Pull Request is not mergeable (mergePullRequest)")).toBe(true);
    expect(mergeRefusalMayBeConflict("Pull request #7 is not mergeable: the base branch policy prohibits the merge.")).toBe(false);
    expect(mergeRefusalMayBeConflict(BASE_MODIFIED)).toBe(false);
    expect(mergeRefusalMayBeConflict("GraphQL: Required status check \"semgrep\" is failing. (mergePullRequest)")).toBe(false);
  });

  it("asks again only for a refusal that passes by itself", () => {
    expect(MERGE_ATTEMPTS).toBe(3);
    expect(mergeRefusalPasses(BASE_MODIFIED)).toBe(true);
    expect(mergeRefusalPasses("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)")).toBe(false);
    expect(mergeRefusalPasses("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)", { pushed: true })).toBe(true);
    for (const final of [
      "GraphQL: Required status check \"semgrep\" is failing. (mergePullRequest)",
      "Pull request #7 is not mergeable: the base branch policy prohibits the merge.",
      "GraphQL: At least 1 approving review is required by reviewers with write access. (mergePullRequest)",
      "HTTP 502: Bad Gateway",
    ]) expect(mergeRefusalPasses(final, { pushed: true })).toBe(false);
  });
});

describe("what a pull request's checks say", () => {
  const head = "1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d";
  const pr = (state: "none" | "passed" | "pending" | "failed", failed: string[] = []) => ({ state: "open", number: 7, checks: { state, headSha: head, failed } });

  it("names the failed check and the commit, says when checks are running or passed, and nothing when nothing is known", () => {
    expect(pullRequestChecksSaid(pr("failed", ["security mistakes (semgrep)"]), head)).toEqual({
      state: "failed", commit: "1a2b3c4", names: ["security mistakes (semgrep)"], pill: "Check failed",
      text: "Checks failed on commit 1a2b3c4: security mistakes (semgrep).",
    });
    expect(pullRequestChecksSaid(pr("failed", ["a", "b", "c", "d", "e", "f", "g"]))).toMatchObject({
      pill: "7 checks failed", text: "Checks failed on commit 1a2b3c4: a, b, c, d, e and 2 more.",
    });
    expect(pullRequestChecksSaid(pr("pending"), head)).toMatchObject({ state: "pending", pill: "Checks running", text: "Checks are still running on commit 1a2b3c4." });
    expect(pullRequestChecksSaid(pr("passed"), head)).toMatchObject({ state: "passed", text: "Checks passed on commit 1a2b3c4." });
    expect(pullRequestChecksSaid(pr("none"), head)).toBeNull();
    // Checks of another commit say nothing about this one; neither does a pull request that is not open.
    expect(pullRequestChecksSaid(pr("failed", ["semgrep"]), "ffff")).toBeNull();
    expect(pullRequestChecksSaid({ ...pr("failed", ["semgrep"]), state: "merged" }, head)).toBeNull();
    expect(pullRequestChecksSaid({ state: "open" }, head)).toBeNull();
    expect(pullRequestChecksSaid(null)).toBeNull();
  });

  it("asks before a merge over failed or unfinished checks, naming the check, and not over passed ones", () => {
    const failed = mergeOverChecksQuestion(pullRequestChecksSaid(pr("failed", ["semgrep"]), head));
    expect(failed).toMatchObject({ title: "A check failed", confirmLabel: "Merge anyway", cancelLabel: "Go back" });
    expect(failed?.detail).toContain("Checks failed on commit 1a2b3c4: semgrep.");
    expect(failed?.detail).toContain("send the failed checks to the task");
    expect(mergeOverChecksQuestion(pullRequestChecksSaid(pr("failed", ["a", "b"]), head))?.title).toBe("2 checks failed");
    const running = mergeOverChecksQuestion(pullRequestChecksSaid(pr("pending"), head));
    // Running checks have a third answer, offered first: Meridian merges when they pass.
    expect(running).toMatchObject({ title: "Checks are still running", confirmLabel: "Merge anyway", cancelLabel: "Go back", waitLabel: "Merge when checks pass" });
    expect(running?.detail).toContain("commit 1a2b3c4");
    expect(running?.detail).toContain("Meridian can merge this by itself when they pass.");
    // A failed check is never waited on.
    expect(failed).not.toHaveProperty("waitLabel");
    expect(mergeOverChecksQuestion(pullRequestChecksSaid(pr("passed"), head))).toBeNull();
    expect(mergeOverChecksQuestion(null)).toBeNull();
  });

  it("says why Meridian held a merge back, with the next step", () => {
    expect(mergeHeldForChecks("failed", { pr: 7, head, failed: ["semgrep"] }))
      .toBe("Pull request #7 was not merged: its checks failed on commit 1a2b3c4 (semgrep). Send the failed checks to the task, or press Merge PR again and choose to merge anyway.");
    expect(mergeHeldForChecks("pending", { pr: 7, head })).toMatch(/checks are still running on commit 1a2b3c4\. Press Merge PR again when they finish/);
    expect(mergeHeldForChecks("restarted", { pr: 7, head, base: "main", synced: true }))
      .toBe("Pull request #7 was not merged: Meridian brought main into the task's branch and pushed it as commit 1a2b3c4, so GitHub's checks start again on that commit. Press Merge PR again when they finish.");
    expect(mergeHeldForChecks("restarted", { pr: 7, head })).toMatch(/Meridian pushed the task's latest commit \(1a2b3c4\), so GitHub's checks start again/);
    expect(mergeHeldForChecks("unseen", { pr: 7, head, base: "main", synced: true })).toMatch(/GitHub has not taken that push in yet\. Press Merge PR again in a moment\./);
  });
});

describe("what is said when a merge is remembered instead of made", () => {
  const head = "1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d";

  it("says the merge is waiting for checks, never that it merged, and that nothing is needed", () => {
    const then = "Meridian merges it when they pass; nothing is needed from you.";
    expect(mergeWaitsForChecks("opening", {})).toBe(`Waiting for checks: a pull request is being opened, and its checks start when it is. ${then}`);
    expect(mergeWaitsForChecks("pending", { pr: 7, head })).toBe(`Waiting for checks: the checks of pull request #7 are still running on commit 1a2b3c4. ${then}`);
    expect(mergeWaitsForChecks("restarted", { pr: 7, head, base: "main", synced: true }))
      .toBe(`Waiting for checks: Meridian brought main into the task's branch and pushed it as commit 1a2b3c4, so the checks of pull request #7 start again on that commit. ${then}`);
    expect(mergeWaitsForChecks("unseen", { pr: 7, head })).toMatch(/^Waiting for checks: Meridian pushed the task's latest commit \(1a2b3c4\)/);
    for (const why of ["opening", "pending", "restarted", "unseen"] as const) {
      expect(mergeWaitsForChecks(why, { pr: 7, head })).not.toMatch(/was merged|Press Merge PR/);
    }
  });
});

describe("the recommendation while checks have not finished", () => {
  const head = "1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d";

  it("is to wait, never to merge, and is to merge again once they pass", () => {
    const running = recommendForTaskState("pending", head);
    expect(running).toMatchObject({ action: "wait_for_checks", source: "rule", reason: "Checks are still running on commit 1a2b3c4. Merge when they have passed." });
    expect(recommendForTaskState("passed", head)?.action).toBe("ship_merge");
    expect(recommendForTaskState("none", head)?.action).toBe("ship_merge");
    // Running on another commit than the one the task is on says nothing about what would merge.
    expect(recommendForTaskState("pending", head, "ffff")?.action).toBe("ship_merge");
    // A failed check still outranks: it is sent or looked at, as before.
    expect(recommendForTaskState("failed", head)?.action).toBe("inspect_checks");
  });
});
