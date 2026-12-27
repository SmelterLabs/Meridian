import type { ProjectChatMessage } from "./project-chat.js";
import type { ReviewerRecommendation } from "../review-recommendation.js";
import type { AutomationSettings } from "./automation.js";

export type { ReviewNextAction, ReviewerRecommendation } from "../review-recommendation.js";

export type TaskReviewBrowserMode = "headless" | "visible";

export type TaskReviewEffort = "standard" | "deep";

export type TaskReviewLane = "fast" | "standard" | "deep";

/** A run that is not an ordinary round. `conflict_check`: an approved task was re-reviewed for the
 *  way a merge of its base was resolved, and for nothing else. It has the round number of the review
 *  it follows and does not count towards the round cap. */
export type TaskReviewKind = "conflict_check";

/** Persisted reviewer preferences (appData `review-settings.json`, served at `/review/settings`). */
export interface ReviewSettings {
  /** Ordered list of `<provider>:<modelId>` reviewer candidates, highest priority first. */
  rankedModels: string[];
  /** When true, prefer a reviewer from a different provider than the task's author model. */
  excludeAuthorProvider: boolean;
  /** When true, run isolated Playwright live UI verification on diffs that touch frontend files. */
  verifyUiByDefault: boolean;
  /** Default Playwright browser mode for live UI verification (defaults to `"visible"`). */
  uiVerifyMode?: TaskReviewBrowserMode;
  /** Optional custom instructions appended to every automated review prompt. */
  instructions: string;
  /** Install-wide automation of a task's finish; every key off (holds on) until saved. `GET` always
   *  returns all six keys. A `PUT` may send some of them, or leave the field out to keep what is saved. */
  automation?: AutomationSettings;
}

export type TaskReviewVerdict = "approve" | "changes_requested" | "comment";

export type TaskReviewRiskLevel = "low" | "medium" | "high";

export interface TaskReviewChangeGroup {
  title: string;
  summary: string;
  files?: string[];
}

export interface TaskReviewFinding {
  severity: "blocker" | "warning" | "nit";
  file?: string;
  line?: number;
  title: string;
  detail: string;
  suggestedFix?: string;
}

export interface TaskReviewScreenshot {
  name: string;
  caption?: string;
  mediaType: string;
  base64: string;
}

export interface TaskReviewRun {
  id: string;
  /** Increases on follow-ups and send-back so delayed responses cannot revert the same round. */
  revision?: number;
  /** User message that actually handed this round back to the task. */
  sentBackMessageId?: string;
  /** Bounded reply to the preceding handoff, captured when this review started. */
  coderReply?: string;
  /** Unavailable history and a known prompt without a finished reply are different states. */
  coderReplyStatus?: "answered" | "unanswered" | "unavailable";
  /** Monotonically increasing 1-indexed review round number for this task (survives the 5-run history cap).
   *  A conflict check keeps the number of the round it follows. */
  round?: number;
  /** Absent for an ordinary round. */
  kind?: TaskReviewKind;
  commitSha: string;
  /** SHA-256 fingerprint of the PR's effective feature diff (`<diffBase>...HEAD`) when reviewed. */
  diffHash?: string | null;
  /** Most recent HEAD SHA verified to have the same effective `diffHash` as `commitSha` (survives Bridge restart). */
  verifiedHeadSha?: string | null;
  /** The verified head passed clean merge reconstruction, not just legacy diff comparison. */
  cleanMergeVerified?: boolean;
  model: string;
  authorModel: string | null;
  status: "running" | "completed" | "failed" | "canceled";
  /** A read-only question is active. In a summary this covers any round of the task. */
  followUpRunning?: boolean;
  verdict: TaskReviewVerdict | null;
  /** A completed response with no usable decision. Distinct from a deliberate comment. */
  resultIssue?: string;
  summary: string;
  findings: TaskReviewFinding[];
  /** Plain-English risk assessment (`low` | `medium` | `high`) reported by the reviewer. */
  riskLevel?: TaskReviewRiskLevel;
  /** Plain-English logical groupings of changes for non-developer review. */
  changeGroups?: TaskReviewChangeGroup[];
  /** Deterministic pre-review integrity warnings (deleted tests, modified CI/hooks/gates, newly skipped tests). */
  tamperWarnings?: string[];
  /** The reviewer's own suggested next action and one-sentence reason, validated by the Bridge.
   *  Absent when the reviewer gave none or it contradicted the review's own findings. */
  recommendation?: ReviewerRecommendation;
  uiVerified?: boolean;
  uiChecks?: string[];
  /** Requested Playwright browser mode when live UI verification is enabled (defaults to `"visible"`). */
  uiVerifyMode?: TaskReviewBrowserMode;
  /** Review effort level used for this run (`"standard"` or `"deep"`). */
  effort?: TaskReviewEffort;
  /** Review lane active when this run started (`"fast"`, `"standard"`, or `"deep"`). */
  lane?: TaskReviewLane;
  screenshots: TaskReviewScreenshot[];
  messages: ProjectChatMessage[];
  /** Only in the short form (`transcript=lazy`): how many messages were left out of the front of `messages`,
   *  the reviewer's own transcript before the first follow-up question. Absent when `messages` is the whole
   *  run. `GET /project-chat/review/transcript` returns them all. Never stored. */
  messagesOmitted?: number;
  /** With `messagesOmitted`: a fingerprint of the messages left out (`reviewTranscriptKey`), so a reader that
   *  already holds them can tell they are still the same ones. Never stored. */
  messagesOmittedKey?: string;
  startedAt: string;
  finishedAt: string | null;
  error?: string | null;
  /** A quiet note about the copy: files that were uncommitted before the review started. */
  dirtyWarning?: string | null;
  /** The copy changed while this review ran, so the review is of `commitSha` and out of date whatever the
   *  copy is on now: it is never an approval of anything, and nothing carries it over to a newer commit.
   *  `task`: Meridian was at work in the copy meanwhile (a turn, a plan step, its own commit, sync or
   *  merge). `files`: something Meridian did not start changed it. */
  changedDuring?: "task" | "files";
  /** Set when this round re-checked a prior review instead of reviewing the whole task again: the
   *  commit that prior review covered. The reviewer saw the prior findings and the changes since. A
   *  conflict check saw only how the merges since that commit were resolved. */
  incrementalFrom?: string | null;
  /** CLI session/thread id captured during the review for follow-up continuation. */
  cliSessionId?: string | null;
  /** Only resume the review thread under the account that opened it. */
  cliAccountId?: string | null;
  /** Next eligible model from the ranked ladder when a review fails due to quota/startup refusal. */
  nextFallbackModel?: string | null;
  /** ISO timestamp when this review was posted as a GitHub PR comment. */
  postedAt?: string | null;
  /** URL of the posted GitHub PR comment (or PR URL fallback). */
  postedUrl?: string | null;
  /** ISO timestamp when findings from this review round were sent back to the task. */
  sentBackAt?: string | null;
  /** HEAD commit SHA at the moment findings were sent back to the task. */
  sentBackCommit?: string | null;
}

/**
 * How the hand-off of a round's findings stands, read by the Bridge from recorded facts only: the message
 * that carried the findings (linked to the round by `sentBackMessageId`), that message's status, how the
 * task's last turn ended and whether a turn is running. Never from the words of a reply or from elapsed time.
 * - `working`: a turn of the task is running, or a turn a restart cut off is about to be resumed.
 * - `answered`: a finished reply follows the findings.
 * - `stopped`: the turn that carried the findings failed or was stopped, and no turn has finished since.
 *   The findings may be sent again.
 * - `idle`: the task is at rest and none of the above can be shown.
 */
export interface TaskSendBackStanding {
  state: "working" | "answered" | "stopped" | "idle";
  /** The `sentBackAt` this was read for: a standing for an earlier send says nothing about a later one. */
  at: string;
  /** `stopped` only: the person pressed Stop, or the turn failed. */
  how?: "failed" | "stopped";
  /** `stopped` only: why the turn failed, when that was recorded. One line. */
  cause?: string;
}

/** Compact advisory summary embedded in `ProjectChatSessionSummary.latestReview`. */
export interface TaskReviewSummary {
  /** Actual worktree HEAD used for this comparison. */
  headSha?: string | null;
  sameCommitRereview?: boolean;
  repliedAfterSendBack?: boolean;
  /** Present while the latest round's findings are sent back. */
  sendBack?: TaskSendBackStanding;
  revision?: number;
  id: string;
  commitSha: string;
  model: string;
  status: TaskReviewRun["status"];
  /** A read-only question is active. In a summary this covers any round of the task. */
  followUpRunning?: boolean;
  verdict: TaskReviewVerdict | null;
  /** Count of actionable findings (blockers + warnings; nits excluded). */
  findingCount: number;
  blockerCount?: number;
  warningCount?: number;
  nitCount?: number;
  /** The reviewer's validated suggestion for the next action (see `TaskReviewRun.recommendation`). */
  recommendation?: ReviewerRecommendation;
  /** Set by the cockpit from the round history: consecutive rounds keep raising the same points. */
  repeatedFindings?: boolean;
  /** 1-indexed review round number (total review runs for this task). */
  round?: number;
  /** Absent for an ordinary round. */
  kind?: TaskReviewKind;
  /** See `TaskReviewRun.changedDuring`. Such a review is always `stale`. */
  changedDuring?: "task" | "files";
  stale: boolean;
  /** True when HEAD advanced past `commitSha` only via a clean base-branch merge that preserved `diffHash`. */
  syncedWithBase?: boolean;
  finishedAt: string | null;
  sentBackAt?: string | null;
  sentBackCommit?: string | null;
}

/**
 * Returned by `GET /project-chat/review?project=KEY&session=ID`.
 *
 * With `&transcript=lazy` it comes in its short form, for a reader that draws the Review section: every run
 * is there with everything but the reviewer's own transcript (`TaskReviewRun.messagesOmitted`), a run that is
 * still reviewing keeps all its messages, and `latest` is null because the newest run is `history[0]`.
 * Without the parameter the answer is whole, as it always was.
 */
export interface TaskReviewSnapshot {
  /** A failed history read cannot establish that the task has never been reviewed. */
  historyUnavailable?: boolean;
  /** Whether a completed coder reply matches the latest round's sent message. */
  repliedAfterSendBack?: boolean;
  /** Present while the latest round's findings are sent back. */
  sendBack?: TaskSendBackStanding;
  latest: TaskReviewRun | null;
  history: TaskReviewRun[];
  suggestedModel: string | null;
  authorModel: string | null;
  headSha: string | null;
  uiFilesTouched: boolean;
  /** The latest review does not cover what the task would merge now: the task has moved on, or the review was
   *  compared with something other than what `origin` has for the branch the task goes into. */
  stale: boolean;
  /** `origin` confirmed that what the latest review was shown is what its commit would merge. An automatic
   *  merge needs it; false whenever that could not be checked. */
  comparisonConfirmed?: boolean;
  /** True when HEAD advanced past `latest.commitSha` only via a clean base-branch merge that preserved `diffHash`. */
  syncedWithBase?: boolean;
  /** Next eligible fallback model when the latest review failed due to quota/rate-limit/startup refusal. */
  nextFallbackModel?: string | null;
  /** Recommended review effort level based on changed paths and diff size. */
  suggestedEffort?: TaskReviewEffort;
  /** Short plain-English explanation when `suggestedEffort` is `"deep"`. */
  suggestedEffortReason?: string | null;
  /** Deterministic diff-based review lane (`"fast"`, `"standard"`, or `"deep"`). */
  suggestedLane?: TaskReviewLane;
  /** Short plain-English explanation for `suggestedLane`, when noteworthy. */
  suggestedLaneReason?: string | null;
  /** Explicit per-task lane override set by the user, or `null` when automatic. */
  laneOverride?: TaskReviewLane | null;
  /** Effective review lane (`laneOverride ?? suggestedLane`). */
  lane?: TaskReviewLane;
}

/** Returned by `GET /project-chat/review/transcript?project=KEY&session=ID&review=RUN`: every message of one run. */
export interface TaskReviewTranscriptResponse {
  reviewId: string;
  messages: ProjectChatMessage[];
}

/**
 * `GET /project-chat/review/stream?project=KEY&session=ID`: UTF-8 NDJSON events. With `&transcript=lazy`
 * every `snapshot` event is in the short form (see `TaskReviewSnapshot`); the other events are unchanged.
 */
export type TaskReviewStreamEvent =
  | { type: "snapshot"; snapshot: TaskReviewSnapshot }
  | { type: "message"; reviewId: string; message: ProjectChatMessage; mode: "append" | "replace" }
  | { type: "status"; reviewId: string; status: TaskReviewRun["status"]; run?: TaskReviewRun }
  | { type: "error"; reviewId?: string; message: string };

export interface TaskReviewStartRequest {
  project: string;
  session: string;
  model?: string;
  verifyUi?: boolean;
  uiVerifyMode?: TaskReviewBrowserMode;
  effort?: TaskReviewEffort;
  lane?: TaskReviewLane;
}

export interface TaskReviewStartResponse {
  ok: true;
  reviewId: string;
  model: string;
}

export interface TaskReviewCancelRequest {
  project: string;
  session: string;
}

export interface TaskReviewReplyRequest {
  project: string;
  session: string;
  reviewId: string;
  text: string;
}

export interface TaskReviewReplyResponse {
  ok: true;
  reviewId: string;
}

export interface TaskReviewPostPrRequest {
  project: string;
  session: string;
  reviewId: string;
}

export interface TaskReviewPostPrResponse {
  ok: true;
  reviewId: string;
  postedAt: string;
  postedUrl: string | null;
}

export interface TaskReviewSendBackRequest {
  project: string;
  session: string;
  reviewId?: string;
}

export interface TaskReviewSendBackResponse {
  ok: true;
  run: TaskReviewRun;
}

export interface TaskReviewLaneRequest {
  project: string;
  session: string;
  lane: TaskReviewLane | null;
}

export interface TaskReviewLaneResponse {
  ok: true;
  laneOverride: TaskReviewLane | null;
  lane: TaskReviewLane;
  suggestedLane: TaskReviewLane;
  suggestedLaneReason: string | null;
}
