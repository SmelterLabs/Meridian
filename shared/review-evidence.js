// @ts-check
/**
 * What a task's review rounds say when they are read together: which findings came back, whether the
 * task disputed one, whether the newest round looked at work an earlier one had already seen, and the
 * message that hands a round's findings to the task. Used by the cockpit, which shows it, and by the
 * Bridge, which acts on it when a task's automation is on. One copy, so the two cannot disagree about
 * whether a review needs a person.
 *
 * Plain JavaScript with a hand-written `review-evidence.d.ts` beside it, like
 * `review-recommendation.js`. No model call and nothing that acts.
 */

import {
  DEFAULT_MAX_REVIEW_ROUNDS, REVIEW_REPEAT_NOTE, REVIEW_REPEAT_TAG, reviewSendBackHeader,
} from "./review-recommendation.js";

/** @typedef {import("./contracts/review.js").TaskReviewFinding} Finding */
/** @typedef {import("./contracts/review.js").TaskReviewRun} Run */

/** @param {readonly Finding[]} findings */
export function countActionableFindings(findings) {
  let blockerCount = 0;
  let warningCount = 0;
  let nitCount = 0;
  for (const finding of findings) {
    if (finding.severity === "blocker") blockerCount += 1;
    else if (finding.severity === "warning") warningCount += 1;
    else nitCount += 1;
  }
  return { blockerCount, warningCount, nitCount, actionableCount: blockerCount + warningCount };
}

/** @param {readonly Finding[]} findings @returns {Finding[]} */
export function actionableFindings(findings) {
  return findings.filter((finding) => finding.severity === "blocker" || finding.severity === "warning");
}

/** @param {Run} run @param {readonly Run[]} history @param {number} indexInHistory */
export function runRoundNumber(run, history, indexInHistory) {
  if (run.round && run.round > 0) return run.round;
  return Math.max(1, history.length - indexInHistory);
}

const DEADLOCK_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "still",
  "should", "must", "need", "needs", "does", "not", "are", "was", "were", "has",
  "have", "had", "can", "could", "would", "will", "but", "all", "any",
  "one", "two", "use", "used", "using", "file", "code", "line", "test", "tests",
]);

/** @param {string} text @returns {Set<string>} */
export function normalizeFindingTokens(text) {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((word) => word.length >= 3 && !DEADLOCK_STOP_WORDS.has(word)),
  );
}

/** @param {string | undefined} file */
function normalizeFindingFile(file) {
  return file ? file.replace(/\\/g, "/").trim().toLowerCase() : "";
}

/**
 * Two findings are the same point when their files do not differ and their titles are alike.
 * @param {Finding} a @param {Finding} b
 */
export function findingsOverlap(a, b) {
  const titleA = a.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const titleB = b.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  // Proximity alone is not evidence. Two defects can share a line, file and reproduction steps.
  const fileA = normalizeFindingFile(a.file);
  const fileB = normalizeFindingFile(b.file);
  if (fileA && fileB && fileA !== fileB) return false;
  if (titleA && titleA === titleB) return true;
  const titleTokensA = normalizeFindingTokens(a.title);
  const titleTokensB = normalizeFindingTokens(b.title);
  let titleShared = 0;
  for (const token of titleTokensA) {
    if (titleTokensB.has(token)) titleShared += 1;
  }
  const unionSize = titleTokensA.size + titleTokensB.size - titleShared;
  return titleShared >= 2 && unionSize > 0 && titleShared / unionSize >= 0.65;
}

/**
 * True when two review rounds looked at the same work: the same commit, or the same feature diff (a head
 * that moved only by merging the base in).
 * @param {Pick<Run, "commitSha" | "diffHash">} a @param {Pick<Run, "commitSha" | "diffHash">} b
 */
export function reviewedSameWork(a, b) {
  return a.commitSha === b.commitSha || Boolean(a.diffHash && a.diffHash === b.diffHash);
}

/** The completed round before the one at `index` (history is newest first).
 *  @param {readonly Run[]} history @param {number} index @returns {Run | null} */
export function previousCompletedRound(history, index) {
  if (index < 0) return null;
  return history.slice(index + 1).find((run) => run.status === "completed") ?? null;
}

/**
 * The newest review is a completed one that looked at work an earlier completed round had already
 * reviewed: nothing was committed in between (the task's turn failed, or it has not acted on the findings
 * yet). Its findings repeat the earlier round's because the code is the same, which is not a deadlock.
 * @param {readonly Run[]} history
 */
export function detectNoNewCommits(history) {
  const latest = history[0];
  if (!latest || latest.status !== "completed") return null;
  /** @type {Run | null} */
  let since = null;
  for (let index = 1; index < history.length; index++) {
    const run = /** @type {Run} */ (history[index]);
    if (run.status !== "completed") continue;
    if (!reviewedSameWork(run, latest)) break;
    since = run;
  }
  if (!since) return null;
  return {
    round: runRoundNumber(latest, history, 0),
    sinceRound: runRoundNumber(since, history, history.indexOf(since)),
  };
}

/**
 * Detects when review rounds are deadlocked:
 * - 2+ consecutive completed `changes_requested` rounds with overlapping/repeating blockers, OR
 * - 3+ consecutive completed `changes_requested` rounds.
 *
 * Only a round on new work counts. A round that reviewed the same commit (or the same feature diff) as
 * the completed round before it repeats that round's findings because nothing changed, so it neither
 * opens a deadlock nor adds to the count: `detectNoNewCommits` reports that case instead.
 * @param {readonly Run[]} history
 */
export function detectReviewDeadlock(history) {
  if (history.length === 0) return null;
  const latest = /** @type {Run} */ (history[0]);
  if (latest.status !== "completed" || latest.verdict !== "changes_requested") return null;

  const everyCompleted = history.filter((run) => run.status === "completed");
  if (everyCompleted.length === 0 || /** @type {Run} */ (everyCompleted[0]).id !== latest.id) return null;
  if (everyCompleted.length > 1 && reviewedSameWork(latest, /** @type {Run} */ (everyCompleted[1]))) return null;
  const completed = everyCompleted.filter((run, index) => index === 0 || !reviewedSameWork(run, /** @type {Run} */ (everyCompleted[index - 1])));

  let consecutiveRounds = 0;
  for (const run of completed) {
    if (run.verdict === "changes_requested") consecutiveRounds += 1;
    else break;
  }

  const round = runRoundNumber(latest, history, 0);
  /** @type {string[]} */
  const overlappingTitles = [];

  if (consecutiveRounds >= 2) {
    const latestSet = actionableFindings(latest.findings);
    const prevSet = actionableFindings(/** @type {Run} */ (completed[1]).findings);
    for (const current of latestSet) {
      if (prevSet.some((prev) => findingsOverlap(current, prev))) {
        if (!overlappingTitles.includes(current.title)) {
          overlappingTitles.push(current.title);
        }
      }
    }
  }

  if (consecutiveRounds >= 2 && overlappingTitles.length > 0) {
    return { round, consecutiveRounds, overlappingTitles, reason: /** @type {const} */ ("repeating_blockers") };
  }
  if (consecutiveRounds >= 3) {
    return { round, consecutiveRounds, overlappingTitles, reason: /** @type {const} */ ("repeated_rounds") };
  }
  return null;
}

/** @param {string | undefined} text @param {number} limit */
export function excerpt(text, limit) {
  const clean = text?.replace(/\s+/g, " ").trim() ?? "";
  return clean.length <= limit ? clean : clean.slice(0, limit - 1).trimEnd() + "…";
}

/**
 * What the latest round means for the next step, read from the whole history. Quotes the task's response
 * to this handoff only: a different finding is not evidence of disagreement. `finding` is the one the
 * evidence is about, for a caller that wants to describe the rounds around it.
 * @param {Pick<import("./contracts/review.js").TaskReviewSnapshot, "latest" | "history" | "stale">} snapshot
 * @returns {{ evidence: import("./review-evidence.js").ReviewDecisionEvidence, finding?: Finding }}
 */
export function reviewDecisionEvidence(snapshot) {
  const run = snapshot.latest;
  if (!run || run.status !== "completed" || snapshot.stale || run.sentBackAt) return { evidence: {} };
  const open = actionableFindings(run.findings);
  const deadlock = detectReviewDeadlock(snapshot.history);
  const sameCommitRereview = Boolean(detectNoNewCommits(snapshot.history));
  const round = runRoundNumber(run, snapshot.history, 0);
  const hasBlocker = open.some((item) => item.severity === "blocker") || run.verdict === "changes_requested";
  // A conflict check is not a round: a blocker in the resolution is sent back like a first finding.
  const capReached = !sameCommitRereview && run.kind !== "conflict_check" && round >= DEFAULT_MAX_REVIEW_ROUNDS;
  const capped = capReached && hasBlocker;
  const repeated = open.find((item) => deadlock?.overlappingTitles.includes(item.title));
  const finding = repeated ?? open.find((item) => item.severity === "blocker") ?? open[0];
  const issue = excerpt(finding?.title || finding?.detail || (run.verdict === "changes_requested" ? run.summary : ""), 80);
  const plain = { issue, ...(sameCommitRereview ? { sameCommitRereview: true } : {}), ...(repeated ? { repeated: true } : {}) };
  const found = finding ? { finding } : {};
  if (!deadlock && !capped) return { evidence: plain, ...found };
  const tokens = normalizeFindingTokens(finding?.title ?? "");
  const sentences = (run.coderReply ?? "").split(/(?<=[.!?;])\s+|\n+|,\s+(?:but|while|although)\s+/i)
    .map((line) => line.replace(/^[#>*\s-]+/, "").replace(/[`*]/g, "").trim())
    .filter(Boolean);
  /** @param {string} line */
  const result = (line) => /\b(fixed|changed|added|updated|removed|resolved|prevented|implemented|now|already|kept|deferred|unable|cannot|failed|couldn't|didn't)\b/i.test(line);
  const matches = repeated ? sentences.filter((line) => {
    const words = normalizeFindingTokens(line);
    return tokens.size >= 2 && [...tokens].every((word) => words.has(word));
  }) : [];
  const dispute = matches.find((line) =>
    /\b(?:i disagree|false positive|by design|working as intended|not a (?:bug|defect)|cannot reproduce)\b/i.test(line));
  const matched = dispute || matches.find(result) || matches[0];
  const details = sentences.filter((line) => !/^(?:summary|changes|result|done|fixed|verification|tests)[:.!]?$/i.test(line));
  const summary = matched || details.find(result) || details[0] || sentences[0];
  // A finding repeated below the round cap is sent back once more (the shared rule words it); only a
  // reply that disputes it needs the person at once. At the cap it is a decision like any other.
  if (deadlock && repeated && !dispute && !capReached) return { evidence: plain, ...found };
  return {
    evidence: {
      issue,
      ...(repeated ? { repeated: true } : {}),
      decision: deadlock
        ? (dispute ? "dispute" : repeated ? "repeat" : finding ? "changed" : "verify")
        : "cap",
      coder: excerpt(summary, 160),
      priorOnly: !matched,
      unanswered: run.coderReplyStatus === "unanswered",
      reviewer: excerpt(finding ? [finding.title, finding.detail].filter(Boolean).join(" — ") : run.summary, 160),
    },
    ...found,
  };
}

/** @param {Finding} finding */
export function findingLocation(finding) {
  if (!finding.file) return finding.line ? `Line ${finding.line}` : "";
  return finding.line ? `${finding.file}:${finding.line}` : finding.file;
}

/** @param {readonly Finding[]} findings @param {readonly Finding[]} [repeated] @returns {string[]} */
export function findingLines(findings, repeated = []) {
  return findings.flatMap((finding, index) => {
    const loc = findingLocation(finding);
    const tag = repeated.includes(finding) ? ` ${REVIEW_REPEAT_TAG}` : "";
    const lines = [`${index + 1}. [${finding.severity.toUpperCase()}]${loc ? ` (${loc})` : ""} ${finding.title}${tag}`];
    if (finding.detail.trim() && finding.detail.trim() !== finding.title.trim()) lines.push(`   ${finding.detail.trim()}`);
    if (finding.suggestedFix) lines.push(`   Suggested fix: ${finding.suggestedFix}`);
    return lines;
  });
}

/**
 * The message that hands a round's findings to the task. `previous` is the completed round before it:
 * a finding that round also raised, on work that has changed since, is marked and the task is told to
 * look for a different cause, because the fix it made did not work.
 * @param {Run} run @param {Run | null} [previous]
 */
export function formatFindingsForTask(run, previous) {
  const lines = [reviewSendBackHeader(run)];
  if (run.summary.trim()) {
    lines.push("", `Summary: ${run.summary.trim()}`);
  }
  const actionable = actionableFindings(run.findings);
  const earlier = previous && previous.status === "completed" && !reviewedSameWork(run, previous)
    ? actionableFindings(previous.findings) : [];
  const repeated = actionable.filter((finding) => earlier.some((prior) => findingsOverlap(finding, prior)));
  if (actionable.length > 0) {
    lines.push("", "Findings:");
    lines.push(...findingLines(actionable, repeated));
  }
  if (repeated.length > 0) lines.push("", REVIEW_REPEAT_NOTE);
  return lines.join("\n");
}

/**
 * The compact summary of a task's latest review, built from the full snapshot. It is what the rule reads,
 * so the cockpit's Details pane and the Bridge build it the same way.
 * @param {import("./contracts/review.js").TaskReviewSnapshot | null} snapshot
 * @returns {import("./contracts/review.js").TaskReviewSummary | null}
 */
export function summaryFromSnapshot(snapshot) {
  const latest = snapshot?.latest ?? snapshot?.history[0];
  if (!snapshot || !latest) return null;
  const counts = countActionableFindings(latest.findings);
  return {
    id: latest.id,
    ...(latest.revision !== undefined ? { revision: latest.revision } : {}),
    headSha: snapshot.headSha,
    ...(detectNoNewCommits(snapshot.history) ? { sameCommitRereview: true } : {}),
    ...(latest.kind ? { kind: latest.kind } : {}),
    ...(latest.changedDuring && latest.status === "completed" ? { changedDuring: latest.changedDuring } : {}),
    ...(latest.sentBackAt ? { repliedAfterSendBack: Boolean(snapshot.repliedAfterSendBack) } : {}),
    // A standing read for an earlier send says nothing about findings that were sent again since.
    ...(latest.sentBackAt && snapshot.sendBack?.at === latest.sentBackAt ? { sendBack: snapshot.sendBack } : {}),
    commitSha: latest.commitSha,
    model: latest.model,
    status: latest.status,
    ...(snapshot.history.some((run) => run.followUpRunning) ? { followUpRunning: true } : {}),
    verdict: latest.verdict,
    findingCount: counts.actionableCount,
    blockerCount: counts.blockerCount,
    warningCount: counts.warningCount,
    nitCount: counts.nitCount,
    ...(latest.status === "completed" && !snapshot.stale && !latest.sentBackAt && latest.recommendation ? { recommendation: latest.recommendation } : {}),
    round: runRoundNumber(latest, snapshot.history, 0),
    stale: Boolean(snapshot.stale),
    ...(snapshot.syncedWithBase ? { syncedWithBase: true } : {}),
    finishedAt: latest.finishedAt,
    ...(latest.sentBackAt ? { sentBackAt: latest.sentBackAt } : {}),
    ...(latest.sentBackCommit ? { sentBackCommit: latest.sentBackCommit } : {}),
  };
}
