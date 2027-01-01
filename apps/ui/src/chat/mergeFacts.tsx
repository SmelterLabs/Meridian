import type { TaskReviewSummary } from "../../../../shared/contracts/review";
import type { TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof";
import { shortSha } from "../../../../shared/merge-refusal.js";
import { reviewFindingCounts } from "./reviewStatus";
import type { TaskPullRequest } from "./chatClient";

/** `good` is kept for a pass: an approval of this commit, or checks that passed on it. Nothing else is green. */
export type MergeFactTone = "good" | "bad" | "open" | "none";

export interface MergeFact {
  readonly key: "review" | "checks" | "screenshots";
  readonly name: string;
  readonly said: string;
  /** The same in two or three words, for the phone's bar. */
  readonly short: string;
  readonly tone: MergeFactTone;
}

export interface MergeFactsInput {
  readonly review: TaskReviewSummary | null | undefined;
  readonly pr: TaskPullRequest | null | undefined;
  /** The commit the task is on, when it is known now. */
  readonly headSha?: string | null | undefined;
  /** Meridian still expects checks to start: none so far does not mean none ran. */
  readonly checksExpected?: boolean | undefined;
  /** `null` until they have been read. */
  readonly screenshots: TaskVisualProofStatus | null | undefined;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** How many screenshots are named before the rest are counted. */
const MAX_NAMED = 2;

function reviewFact(review: MergeFactsInput["review"]): MergeFact {
  const fact = (said: string, short: string, tone: MergeFactTone): MergeFact => ({ key: "review", name: "Review", said, short, tone });
  if (!review) return fact("No review has run", "No review", "none");
  const commit = shortSha(review.commitSha);
  if (review.status === "running") return fact(`Still reviewing commit ${commit}`, "Review running", "open");
  if (review.status !== "completed") {
    return review.status === "failed"
      ? fact(`The review of commit ${commit} failed`, "Review failed", "bad")
      : fact(`The review of commit ${commit} was stopped`, "Review stopped", "none");
  }
  const { blockerCount, warningCount } = reviewFindingCounts(review);
  const found = [blockerCount ? plural(blockerCount, "blocker") : "", warningCount ? plural(warningCount, "warning") : ""].filter(Boolean).join(" and ");
  // A round that only looked at how a conflict was settled did not look at the rest of the work again.
  const only = review.kind === "conflict_check" ? " (only how its conflict was settled)" : "";
  const since = review.stale ? ". The work has changed since" : "";
  const old = review.stale ? "an older commit" : commit;
  switch (review.verdict) {
    case "approve":
      return fact(`Approved commit ${commit}${only}${found ? `, with ${found}` : ""}${since}`, `Approved ${old}`, review.stale ? "open" : "good");
    case "changes_requested":
      return fact(`Asked for changes to commit ${commit}${only}${found ? `: ${found}` : ""}${since}`, `Changes asked on ${old}`, review.stale ? "open" : "bad");
    case "comment":
      return fact(`Commented on commit ${commit}${only} without approving it${found ? `: ${found}` : ""}${since}`, `Not approved, ${old}`, "open");
    default:
      return fact(`Gave no verdict on commit ${commit}${since}`, "No verdict", "none");
  }
}

function checksFact({ pr, headSha, checksExpected }: MergeFactsInput): MergeFact {
  const fact = (said: string, short: string, tone: MergeFactTone): MergeFact => ({ key: "checks", name: "GitHub checks", said, short, tone });
  if (pr?.state !== "open") return fact("No checks ran: there is no pull request yet", "No checks ran", "none");
  const checks = pr.checks;
  // Checks of another commit say nothing about this one.
  if (!checks?.headSha || (headSha && checks.headSha !== headSha)) {
    const commit = shortSha(headSha);
    return fact(commit ? `Not known yet for commit ${commit}` : "Not known yet", "Checks not known", "none");
  }
  const commit = shortSha(checks.headSha);
  switch (checks.state) {
    case "passed": return fact(`Passed on commit ${commit}`, "Checks passed", "good");
    case "failed": return fact(`Failed on commit ${commit}`, "Checks failed", "bad");
    case "pending": return fact(`Still running on commit ${commit}`, "Checks running", "open");
    case "none": return checksExpected
      ? fact(`No checks have started yet on commit ${commit}`, "No checks yet", "open")
      : fact(`No checks ran on commit ${commit}`, "No checks ran", "none");
    default: return fact(`Not known yet for commit ${commit}`, "Checks not known", "none");
  }
}

function screenshotsFact(status: MergeFactsInput["screenshots"]): MergeFact {
  const fact = (said: string, short: string): MergeFact => ({ key: "screenshots", name: "Screenshots", said, short, tone: "none" });
  if (!status) return fact("Not read yet", "Screenshots not read");
  const capture = status.capture;
  const count = capture?.shots.length ?? 0;
  if (!capture || !count) return fact("None", "No screenshots");
  const named = capture.shots.slice(0, MAX_NAMED).map((shot) => shot.caption).join(", ");
  const more = count > MAX_NAMED ? ` and ${count - MAX_NAMED} more` : "";
  const of = `${count} of ${capture.stale ? "older " : ""}commit ${shortSha(capture.commitSha)}`;
  return fact(`${of}: ${named}${more}`, capture.stale ? "Older screenshots" : plural(count, "screenshot"));
}

/**
 * What was really checked, as three facts that never stand in for each other: what the reviewer said and of
 * which commit, what GitHub's checks came to, and which screenshots exist. They say what the screen has read
 * already; they ask nothing and recommend nothing.
 */
export function mergeFacts(input: MergeFactsInput): readonly MergeFact[] {
  return [reviewFact(input.review), checksFact(input), screenshotsFact(input.screenshots)];
}

/** The three facts on one line, for the phone's bar. */
export function mergeFactsLine(facts: readonly MergeFact[]): string {
  return facts.map((fact) => fact.short).join(" · ");
}

const MARKS: Record<MergeFactTone, string> = { good: "✓", bad: "!", open: "…", none: "–" };

/** Drawn wherever the merge button is: on the answer card, or in Pull Request when the card asks for something else. */
export function MergeFacts({ facts }: { facts: readonly MergeFact[] }) {
  return (
    <dl className="merge-facts" data-testid="merge-facts" aria-label="What was checked">
      {facts.map((fact) => (
        <div key={fact.key} className="merge-fact" data-testid={`merge-fact-${fact.key}`} data-tone={fact.tone}>
          <dt>{fact.name}</dt>
          <dd><span className="merge-fact-mark" aria-hidden="true">{MARKS[fact.tone]}</span><span>{fact.said}</span></dd>
        </div>
      ))}
    </dl>
  );
}
