import type { ResolvedAutomation, TaskAutomationPause, TaskAutomationStatus } from "./automation.js";
import type { TaskReviewLane, TaskReviewSummary } from "./review.js";

/** Same-origin, bearer-authenticated /project-chat API. Project is the registry key, never a client path. */
export interface ProjectChatAttachment {
  name: string;
  mediaType: string;
  base64: string;
}
/** An image of a message as a reader that asked for references gets it (`images=ref` on GET
 *  /project-chat/stream and GET /project-chat/earlier): everything but the bytes. `id` is the SHA-256 of the
 *  bytes, so one id is always the same picture; `url` is the path on the Bridge where GET returns them. */
export interface ProjectChatImageRef {
  name: string;
  mediaType: string;
  bytes: number;
  id: string;
  url: string;
}
/** An image as a page may be sent it: whole, or by reference when it asked for that. */
export type ProjectChatShownImage = ProjectChatAttachment | ProjectChatImageRef;
export interface ProjectChatFileRef {
  name: string;
  mediaType: string;
}
export interface ProjectChatSend {
  reviewId?: string;
  project: string;
  text: string;
  attachments: ProjectChatAttachment[];
}
export interface ProjectChatModel {
  id: string;
  label: string;
  /** Chat driver options, in display order. "default" explicitly restores an opaque provider default. */
  efforts?: readonly string[];
  /** Priority variant; references its ordinary picker row. */
  fastOf?: string;
  /** A concrete model variant whose id already selects this effort. */
  variantEffort?: string;
  /**
   * Set on a model that runs on a model server on the user's own computer.
   * `available` is false while that server is not running: the model is still
   * a valid choice, and a turn on it says to start the server.
   */
  local?: { endpointId: string; endpointName: string; available: boolean };
}
/** One part of what a permission request covers, as the tool sent it: the command, its folder, the files. */
export interface ProjectChatPermissionDetail {
  label: string;
  text: string;
  /** Characters left off the end of `text`, which the prompt must say. Absent when `text` is whole. */
  omitted?: number;
}
export interface ProjectChatPermission {
  id: string;
  title: string;
  /** What an answer covers, in full. Absent when the tool's driver has only a title to show. */
  details?: ProjectChatPermissionDetail[];
  options: { id: string; label: string; kind: string }[];
}
/** A tool row is one tool call in place in the transcript: `title` is the call, `text` its command,
 *  output or file diff, `status` is running, completed, failed, or interrupted. */
export interface ProjectChatMessage {
  id: string;
  /** `notice` is a line Meridian itself adds to a transcript (e.g. a task's changes were committed, the model was switched, or Bridge restarted mid-turn); `status: "failed"` reports a failure, `status: "started"` says work has begun (a parallel wave) and is drawn without the tick of a finished record, `status: "model"` marks a model switch, and `status: "interrupted"` marks a turn interrupted by a Bridge restart. */
  role: "user" | "assistant" | "tool" | "notice";
  text: string;
  title?: string;
  /** On a findings prompt, identifies the reviewed round. Its status tracks turn completion. */
  reviewId?: string;
  /** A `user` message Meridian wrote and sent in the person's place (failed checks, a refused commit, the
   *  request for a pull request). It is never read as something the person asked for. */
  automatic?: true;
  /** Reviewer notices use reviewer-question, reviewer-pending, reviewer-answer or reviewer-error.
   * They belong to this transcript but are never coding requests or author replies. */
  status?: string;
  /** Model id (`<provider>:<modelId>`) that produced an assistant message or was switched to in a model-switch notice. */
  model?: string;
  /** Tool rows only: how long the call ran, in milliseconds, from the Bridge first seeing it to its
   *  result. Absent while it runs, on an interrupted call, and on rows saved before the field existed. */
  durationMs?: number;
  images?: ProjectChatShownImage[];
  files?: ProjectChatFileRef[];
}
/** One earlier session of a Project Chat: the conversation Clear chat set aside. A snapshot lists them
 *  oldest first; GET /project-chat/earlier?project=KEY[&session=ID]&id=ID returns { ok, messages } for one. */
export interface ProjectChatEarlierSession {
  id: string;
  /** When Clear chat ended it. */
  endedAt: string;
  messageCount: number;
  /** The model it last ran on. */
  model?: string;
}
/** How much of the model's context window one session's CLI last reported in use. Per session, never per
 *  account: the account's quota is a separate reading (the usage strip). A session whose CLI has reported
 *  nothing yet has no reading (`null`); a number is never made up. */
export interface ProjectChatContextUsage {
  /** Tokens in the context window. */
  used: number;
  /** The model's context window as the CLI reported it; null when it has not said. */
  window: number | null;
  /** The window is the one this CLI last reported for the same model, in an earlier reply or another
   *  session, and is not yet confirmed for this reading. */
  windowAssumed?: boolean;
  /** `request`: the whole input of the latest model request (uncached input, cache read and cache write).
   *  `gauge`: the CLI's own context figure, as it reported it. */
  basis: "request" | "gauge";
  /** The parts of a `request` reading. */
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** `<provider>:<modelId>` the session was set to when the CLI reported the reading. */
  model: string;
  /** ISO time of the reading. */
  at: string;
}
/** GET /project-chat/stream?project=KEY: UTF-8 NDJSON, one event per line. A snapshot always starts a stream.
 *  With `planSteps=1` the stream also carries `ProjectChatPlanStepEvent` lines, with `context=1`
 *  `ProjectChatContextEvent` lines, and with `localModels=1` `ProjectChatLocalModelEvent` lines. */
export type ProjectChatEvent =
  | { type: "snapshot"; messages: ProjectChatMessage[]; models: ProjectChatModel[]; model: string; effort?: string | undefined; turnId: string | null; interrupting: boolean; permission: ProjectChatPermission | null;
      /** The session's latest context reading. Absent from a Bridge older than the field. */
      context?: ProjectChatContextUsage | null;
      /** A Project Chat's earlier sessions, oldest first; absent when it has none. */
      earlier?: ProjectChatEarlierSession[] | undefined }
  | { type: "message"; message: ProjectChatMessage; mode: "append" | "replace" }
  | { type: "model"; model: string; effort?: string | undefined }
  | { type: "title"; title: string }
  | { type: "turn"; turnId: string; state: "running" | "interrupting" | "finished" | "interrupted" | "failed" }
  | { type: "permission"; permission: ProjectChatPermission | null }
  | { type: "error"; message: string };
/** POST /project-chat/send starts a turn. During a running turn it hands the text to that turn at once
 *  (steering): the agent sees it after its current step and keeps working. Text only then;
 *  attachments wait for the turn to end (409). All mutations respond JSON {ok:true} on acceptance. */
export interface ProjectChatInterrupt { project: string; turnId: string }
export interface ProjectChatPermissionChoice { project: string; id: string; optionId: string | null }
export interface ProjectChatModelChoice { project: string; model: string; effort?: string | undefined }
/** What GitHub's checks said of an open pull request's head commit at the last status read. Absent from a
 *  pull request means not read or not readable, which is never "passed". */
export interface ProjectChatPullRequestChecks {
  /** `none`: no check has reported. `pending`: at least one has not finished. `failed`: all finished and at
   *  least one did not succeed. */
  state: "none" | "passed" | "pending" | "failed";
  /** The commit the checks ran on: the pull request's head as GitHub had it. */
  headSha: string;
  /** Names of the checks that did not succeed. */
  failed: string[];
  /** Those of `failed` that ran to their end and failed the commit. A check that was cancelled, timed out,
   *  went stale, could not start or waits for someone is in `failed` and not here: it stops a merge, and it
   *  is not something a task can be asked to fix. */
  fixable?: string[];
  /** Only with `pending`: the checks of this commit have been unfinished for so long (half an hour) that
   *  waiting for them is no longer the whole step. The task's row then asks for a person. */
  overdue?: true;
}
/** One hand-over of a pull request's failed checks to its task (POST /project-chat/pr/checks/send). */
export interface ProjectChatChecksSent {
  /** The commit the checks failed on. */
  headSha: string;
  at: string;
  failed: string[];
  by: "person" | "automation";
  /** The message reached the task's conversation. Absent while it is on its way. */
  delivered?: true;
}
/** A task's pull request. `conflicted` is set when GitHub reports it cannot merge into its base (a refused
 *  merge, or `mergeable: CONFLICTING`); a push to it or a clean merge clears it. `mergeError` is the last refusal. */
export interface ProjectChatPullRequest {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  base?: string;
  /** Last open PR head GitHub explicitly reported as mergeable. Absent while unknown. */
  mergeableHead?: string;
  conflicted?: boolean;
  mergeError?: string;
  checks?: ProjectChatPullRequestChecks;
  /** The failed checks of this pull request already sent to the task, oldest first, one per commit. */
  checksSent?: ProjectChatChecksSent[];
  /** The failed checks of the head that Meridian found failing on the base branch as well. */
  checksOnBase?: ProjectChatChecksOnBase;
  /** When it merged: GitHub's merge time, or when the merge was first seen. Absent on tasks merged before
   *  the field existed. */
  mergedAt?: string;
  /** The merge or squash commit SHA on the base branch, used by Undo ship to create a clean revert PR. */
  mergeCommitSha?: string;
  /** ISO timestamp when this merged PR was reverted via Undo ship. */
  revertedAt?: string;
  /** Number of the merged revert pull request, once Undo ship completes. */
  revertPrNumber?: number;
  /** URL of the merged revert pull request, once Undo ship completes. */
  revertPrUrl?: string;
}
/** Failed checks of a pull request's head that fail on its base branch too: they were failing before the
 *  task's work, so they are not the task's to fix. Means something only for `headSha`. */
export interface ProjectChatChecksOnBase {
  /** The pull request's head the checks failed on. */
  headSha: string;
  /** The base branch they also fail on. */
  base: string;
  failed: string[];
  /** Since when (ISO) Meridian has been waiting for the base branch on this task's behalf: every failure of
   *  the code is the base's, so nothing is asked of the task or of a person. Absent when it is not waiting. */
  waiting?: string;
  /** With `waiting`: the base has stayed failing past the limit, so the project says so, once for all its
   *  waiting tasks. */
  overdue?: true;
  /** The base was seen to pass again and the merge is a person's: Merge PR brings the base in. */
  basePassed?: true;
  /** The base commit whose failed runs Meridian asked GitHub to run once more. */
  rerunBase?: string;
}
/** The task's copy has something other than the task's own branch checked out. */
export interface TaskOffBranch {
  /** The branch the copy is on; null on a detached HEAD. */
  on: string | null;
}
/** A pull request for the task's branch that merged outside Meridian without every commit on the branch.
 *  The task stays open and nothing is cleaned up. */
export interface TaskOutsideMerge {
  number: number;
  url: string;
  /** Commits on the task's branch that the merged pull request does not hold, newest first (at most 20). */
  missing: Array<{ sha: string; subject: string }>;
  missingCount: number;
}
export type ProjectChatSessionKind = "task" | "project-chat";
export type TaskPlanStepStatus = "pending" | "running" | "done" | "failed" | "skipped";
export type TaskPlanState = "idle" | "running" | "paused" | "completed" | "failed";
export interface TaskPlanStepInput {
  /** Optional stable step id (e.g. "1a", "1b", "2"); defaults to "step-1", "step-2", ... */
  id?: string;
  title: string;
  prompt: string;
  /** Optional step IDs that must finish (done or skipped) before this step can start.
   *  When any step specifies `dependsOn`, steps with satisfied dependencies run in parallel waves. */
  dependsOn?: string[];
}
export interface TaskPlanStep {
  id: string;
  title: string;
  prompt: string;
  status: TaskPlanStepStatus;
  /** Step IDs that must finish before this step can start (undefined = legacy sequential order). */
  dependsOn?: string[];
  /** Commit SHA after this step completed, when it produced commits. */
  commitSha?: string;
  /** Failure reason when status is "failed". */
  error?: string;
  /** With status "failed": the step's own session said it could not complete the step, and `error` is the
   *  one-line reason it gave. Nothing went wrong with the turn itself. Absent on plans saved before the field. */
  blocked?: boolean;
  /** With status "failed": the step's reply finished cleanly and all that is left is the person's OK to commit
   *  its changes (the task's `commitFailure` is the question). It is not a failure: POST
   *  /project-chat/checks/allow commits them, marks the step done and carries the plan on, and the plan's
   *  start, retry, skip and done are refused (409) meanwhile. The status stays "failed" and `error` says it
   *  waits, so that a page or a Bridge from before the field still reads the plan. */
  commitWaiting?: boolean;
  /** With status "failed": the step's reply finished cleanly and the only thing wrong is that its commit was
   *  refused (the task's `commitFailure` says by what). The commit that goes through afterwards marks the step
   *  done and carries the plan on, whoever sent the refusal to the task. Absent on a step with any other fault. */
  commitRefused?: boolean;
}
/** Ordered multi-step plan (with optional parallel waves via `dependsOn`) executed on one task's shared branch. */
export interface TaskPlanRun {
  state: TaskPlanState;
  /** 0-based index of the active or next step, or `steps.length` when completed. */
  currentStepIndex: number;
  steps: TaskPlanStep[];
}
/** How a step's latest attempt ended. `interrupted` leaves the step `pending` (stopped, paused or Bridge restart). */
export type TaskPlanStepOutcome = "done" | "failed" | "interrupted";
/** Everything known about one step of a Grouped Plan Run: what it was asked and, once it has run, what its
 *  latest attempt said and did. Returned by GET /project-chat/plan/step?project=KEY&session=ID&step=N as
 *  `{ ok: true, step }`, and carried by `ProjectChatPlanStepEvent`. A step that never ran has no `messages`. */
export interface TaskPlanStepLog {
  /** 0-based position in `plan.steps`. */
  stepIndex: number;
  stepId: string;
  title: string;
  /** The step's status in the plan right now. */
  status: TaskPlanStepStatus;
  /** The step's own instructions as written in the plan. */
  prompt: string;
  /** The full framed text the CLI was sent for the latest attempt (step header, guidance, any project context). */
  sentPrompt?: string;
  /** Replies, tool calls and mid-step messages of the latest attempt, oldest first. Bounded: see `truncated`. */
  messages: ProjectChatMessage[];
  /** The latest attempt's closing reply, shortened at a word boundary. */
  summary?: string;
  commitSha?: string;
  error?: string;
  /** True while this attempt is running and its output is still arriving on the stream. */
  live: boolean;
  /** How many times the step has been started; 0 when it never ran. */
  attempt: number;
  /** True when the latest attempt ran in a parallel wave (its own sub-worktree, merged back afterwards). */
  parallel?: boolean;
  outcome?: TaskPlanStepOutcome;
  startedAt?: string;
  finishedAt?: string;
  /** Older rows of a very long attempt were dropped to keep the log bounded. */
  truncated?: boolean;
}
/** Step-scoped events on GET /project-chat/stream, sent only to a stream opened with `planSteps=1` (a client
 *  that does not ask never sees an event type it does not know). Right after the snapshot such a stream gets
 *  one `plan-step` per step running at that moment, with the output so far. */
export type ProjectChatPlanStepEvent =
  /** A step attempt started, or is running as the stream opens: replaces what the client holds for the step. */
  | { type: "plan-step"; step: TaskPlanStepLog }
  /** One row of a running step's output, with the same `append`/`replace` meaning as a transcript `message`. */
  | { type: "plan-step-message"; stepIndex: number; stepId: string; message: ProjectChatMessage; mode: "append" | "replace" }
  /** The attempt ended. `messages` is left out: the client already holds them. */
  | { type: "plan-step-settled"; step: Omit<TaskPlanStepLog, "messages"> };
/** Sent only to a stream opened with `localModels=1`: one phase of a model being loaded, swapped or unloaded
 *  on a local server, whichever chat or setting asked for it. */
export type ProjectChatLocalModelEvent = { type: "local-model"; progress: import("./local-model-lifecycle.js").LocalModelProgress };
/** A new context reading, or `null` when the session's CLI session was replaced and the old reading no
 *  longer describes it. Sent only to a stream opened with `context=1`, for the same reason plan step events
 *  are opt-in. */
export type ProjectChatContextEvent = { type: "context"; context: ProjectChatContextUsage | null };
/** Sent only to a stream opened with `list=1`: a session row changed (in `project` when known, or across
 *  projects when omitted), so a hidden tab listening for the "Needs you" ding can re-read at once instead of
 *  polling on a short timer or waiting for its minute heartbeat. */
export type ProjectChatListChangedEvent = { type: "list-changed"; project?: string };
/** Every line a stream can carry once it has asked for the opt-in kinds. */
export type ProjectChatStreamEvent =
  | ProjectChatEvent
  | ProjectChatPlanStepEvent
  | ProjectChatContextEvent
  | ProjectChatLocalModelEvent
  | ProjectChatListChangedEvent;
/** One session returned by GET /project-chat/sessions or POST /project-chat/session/create. */
export interface ProjectChatSessionSummary {
  /** Main chat only. The resolved project task model, when a task CLI or model is configured. */
  defaultTaskModel?: string;
  defaultTaskEffort?: string | undefined;
  /** Main chat only. The default for new chat tabs, independent of the open session. */
  defaultProjectChatModel?: string;
  defaultProjectChatEffort?: string | undefined;
  id: string;
  title: string;
  model: string;
  effort?: string | undefined;
  provider: string;
  /** `"project-chat"` for `id === "main"` or any tab created with `projectChat: true`; `"task"` for worktree tasks. */
  kind?: ProjectChatSessionKind;
  /** Live only: a test command in this task’s copy holds a test slot. Never set together with `waitingForTests`. */
  runningTests?: boolean;
  /** Live only: a test command in this task’s copy is waiting for capacity, and none of its commands holds a slot. */
  waitingForTests?: boolean;
  /** Live only, with `waitingForTests`: how many slots are held, by any folder, out of the limit. */
  testSlots?: { inUse: number; limit: number };
  branch: string | null;
  folder: string | null;
  running: boolean;
  /** True while Ship & Merge (`openPr` with `merge: true`) or `landMergedTask` is actively running for this task. */
  merging?: boolean;
  /** True while this session's active turn is paused waiting for a user permission/approval response. */
  needsAttention?: boolean;
  /** The reason the task's last reply gave for waiting for the person (its closing `MERIDIAN-TASK-WAITING`
   *  line), while no turn has run since. Absent when the last reply finished the work or a turn is running. */
  waitingFor?: string;
  /** Tasks only: how the last reply ended when it did not finish, while no turn has run since. */
  lastReplyEnded?: "stopped" | "failed";
  /** Commits on the task's branch since it started; 0 for the project chat. */
  commits: number;
  pr: ProjectChatPullRequest | null;
  /** Its pull request was merged and its copy and branch are deleted: only the conversation is left. */
  landed: boolean;
  /** Marked done by the person. `false` on newly landed tasks until checked off; `undefined` on legacy landed rows (treated as done). */
  done?: boolean;
  /** True for a lightweight draft task saved in the sidebar with no worktree, branch, or CLI process yet. */
  draft?: boolean;
  /** Quick Task drafts resolve their saved model against the live catalogue at start. */
  quickContext?: boolean;
  /** Saved prompt for a draft task, dispatched when the draft is started. */
  draftPrompt?: string;
  /** Stable slots in the draft's private attachment file. Never poll the bytes. */
  draftFiles?: (ProjectChatFileRef & { slot: number })[];
  /** Legacy draft snapshot. New drafts resolve evidence when started. */
  draftContext?: string;
  /** Advisory, resolved against the entire project before sidebar filtering. */
  draftDependency?: string | undefined;
  /** Drafts that wait for something: what decides whether it starts by itself. `draftStart()` in
   *  `shared/draft-start.js` turns it, with the row's automation settings, into the one sentence to show. */
  draftStart?: ProjectChatDraftStart | undefined;
  messageCount?: number;
  /** ID of the latest assistant message in this session's transcript, used by the UI to detect new unread replies. */
  lastAssistantMessageId?: string | null;
  /** Model id (`<provider>:<modelId>`) that authored the task's latest committed changes. */
  lastCommitModel?: string | null;
  /** Compact summary of the task's latest automated PR review, when one exists. */
  latestReview?: TaskReviewSummary | null;
  /** Explicit per-task review lane override, when set. */
  reviewLaneOverride?: TaskReviewLane | null;
  /** Suggested lane before the first review, when no override is set. */
  suggestedLane?: TaskReviewLane;
  /** Tasks and drafts in GET /project-chat/sessions: each automation setting as it applies to this
   *  task, and which level set it. */
  automation?: ResolvedAutomation;
  /** Automation is stopped for this task until it is resumed. */
  automationPaused?: TaskAutomationPause;
  /** What automation is doing or waiting for, when it is. */
  automationStatus?: TaskAutomationStatus;
  /** A person asked for this task to be merged when its pull request's checks pass, and it has not merged
   *  yet. Saved with the task, so it is there after a Bridge restart. */
  mergeWhenChecksPass?: TaskMergeWhenChecksPass;
  /** Current copy checks used by the task list. */
  workUnknown?: boolean;
  hasUncommitted?: boolean;
  hasLocalConflicts?: boolean;
  /** Visible error when post-merge or scheduled worktree cleanup could not remove the task's copy. */
  cleanupError?: string;
  /** The last commit of the task's changes was refused and the changes are still loose in its copy. Sent
   *  without `output`, which only GET /project-chat/status carries. */
  commitFailure?: TaskCommitFailure;
  /** The copy is not on the task's branch (seen at the last list read of a task with work to act on). */
  offBranch?: TaskOffBranch;
  /** A pull request merged outside Meridian that left commits of this branch out. */
  outsideMerge?: TaskOutsideMerge;
  /** Present when this task is a Grouped Plan Run executing ordered steps on one shared branch. */
  plan?: TaskPlanRun;
  createdAt: string | null;
  /** When anything about the session last changed, mid-turn saves included. Not what the list is ordered by. */
  updatedAt: string | null;
  /** What the task list is ordered by: when the session's latest turn started or ended (its creation time until
   *  the first turn). Unchanged by anything inside a turn. Absent or null on a session saved before the field
   *  existed: order those by `updatedAt`, then `createdAt`. */
  lastTurnAt?: string | null;
  /** When the task finished: when its pull request merged, else when it was marked done. What the Done
   *  sections and the Merged group are ordered by (newest first), whatever ordering is selected. Absent or
   *  null on a task finished before the field existed: order those by `lastTurnAt`, `updatedAt`, `createdAt`. */
  completedAt?: string | null;
}
/** Why a draft that became ready was left to the person: the setting was off, the draft was held, its automation
 *  was paused, it was being edited, or the start was tried and failed. */
export type DraftStayedReason = "off" | "held" | "paused" | "edited" | "failed";
/** What decides whether a waiting draft starts by itself (`shared/draft-start.js`). */
export interface ProjectChatDraftStart {
  /** It names the tasks it waits for, asks for nothing else, and each of them has merged or still can. Only
   *  such a draft ever starts by itself. */
  able: boolean;
  /** The tasks it waits for, by title, with whether each has merged. */
  after?: { title: string; session?: string; merged: boolean }[];
  /** Something other than a merge stands in the way, which only a person can settle: a condition, or a task that
   *  closed without merging, is missing or cannot be told apart. `draftDependency` says what. */
  check?: boolean;
  /** It waits for the person even once it is ready. */
  hold: boolean;
  /** `choice`: said when it was filed, or changed on the draft. `title`: nobody said, so its title decides. */
  holdBy: "choice" | "title";
  /** `starting`: everything has merged and Meridian is starting it. `ready`: the start is the person's. */
  state: "waiting" | "starting" | "ready";
  /** Only with `ready`: why Meridian did not start it. Absent when it was ready before it could be asked.
   *  `reason`: only with `failed`, one plain sentence. */
  stayed?: { why: DraftStayedReason; at: string; reason?: string };
}
/** POST /project-chat/session/draft: changes a saved draft. A field left out is unchanged. */
export interface ProjectChatDraftUpdate {
  project: string;
  session: string;
  title?: string;
  prompt?: string;
  model?: string;
  effort?: string | undefined;
  /** The slot of a saved attachment to remove. */
  removeAttachment?: number;
  /** `true`: wait for me. `false`: start by itself once everything it waits for has merged. */
  hold?: boolean;
  /** The draft is open with changes that are not saved yet. Nothing is changed by this alone: for the next
   *  `DRAFT_EDIT_MS` (`shared/draft-start.js`) the draft is not started by itself. Sent again while it holds. */
  editing?: true;
}
/** POST /project-chat/session/create. With neither `projectChat` nor `draft` it creates a live task in its own
 *  worktree; the opening turn then comes from POST /project-chat/send unless `start` is set. Responds
 *  `{ ok: true, session: ProjectChatSessionSummary }`. */
export interface ProjectChatSessionCreate {
  project: string;
  /** Up to 120 characters; a live task without one is titled from its first turn. */
  title?: string;
  /** `<provider>:<modelId>`; the default model when omitted. */
  model?: string;
  effort?: string | undefined;
  /** Open another Project Chat tab instead of a task. */
  projectChat?: boolean;
  /** Save a draft: no worktree, branch or worker until it is started. */
  draft?: boolean;
  /** The draft's saved prompt, or the opening prompt when `start` is set. Up to 32768 characters. */
  prompt?: string;
  attachments?: ProjectChatAttachment[];
  /** Reuse on retry of the same Quick Task or attachment create after a lost reply. */
  requestId?: string;
  /** Drafts only: task session ids whose merge this draft waits for (advisory). */
  after?: string[];
  /** Drafts only: an extra requirement in plain words, up to 512 characters. */
  condition?: string;
  /** Drafts only: `true` waits for the person even once everything it waits for has merged, `false` starts by
   *  itself where the setting is on. Left out, a title that says release or deploy holds it. */
  hold?: boolean;
  /** Plan a single Quick Task from its request, attachments and project evidence. Needs `start` or `draft`:
   *  a started task gets it after the prompt in its opening turn, a draft records the opt-in and resolves evidence on start. */
  context?: boolean;
  /** Live tasks only: send `prompt` as the opening turn before responding, so the returned session is
   *  already running. Needs a non-blank `prompt`, attachments or `planSteps`. */
  start?: boolean;
  /** Optional ordered steps (2–24) turning this task into a Grouped Plan Run on one shared branch. */
  planSteps?: TaskPlanStepInput[];
}
/** POST /project-chat/plan/start | pause | retry | skip. */
export interface ProjectChatPlanAction {
  project: string;
  session: string;
  /** Optional 0-based step index for `/project-chat/plan/retry`. */
  stepIndex?: number;
}
/** GET /project-chat/context?project=KEY&prompt=TEXT&model=MODEL. Model is optional.
 *  Relevant evidence within maxBytes of UTF-8. Empty without a request or matches. */
export interface ProjectChatContextBrief {
  context: string;
  bytes: number;
  maxBytes: number;
}
/** A merge a person asked for that waits for the pull request's checks. `head` is the commit it is for:
 *  absent while the turn that opens the pull request is still running. */
export interface TaskMergeWhenChecksPass { since: string; head?: string }
/** POST /project-chat/pr: `{ merge: false }` opens a PR through a turn; `{ merge: true }` (default) asks for
 *  the task to be merged: with no pull request yet, a turn opens one and the merge is made by itself once its
 *  checks have passed; an open pull request whose checks have passed (or that has none) is merged at once,
 *  without a chat turn, and one whose checks are running is merged when they pass. `{ resolveConflicts: true }`
 *  starts a turn in which the task's CLI merges its base and resolves the conflicts. */
export interface ProjectChatPrAction {
  project: string; session: string; merge?: boolean; resolveConflicts?: boolean;
  /** The person was asked about checks that failed or have not finished on the pull request's head and chose
   *  to merge now. Without it a merge over checks that are running is remembered and made when they pass
   *  (`waitingForChecks` in the answer), and one over checks that failed is held back: 409 with `mergeHeld:
   *  "failed"`. A merge GitHub refuses answers 409 with `mergeRefusal`, the kind `explainMergeRefusal` read
   *  it as. */
  overChecks?: boolean;
}
/** The answer to POST /project-chat/pr. `waitingForChecks`: nothing merged in this request; the merge is
 *  remembered on the task and made when the pull request's checks pass. `message` says so in words. */
export interface ProjectChatPrResponse { ok: true; waitingForChecks?: true; message?: string }
/** POST /project-chat/pr/merge/cancel: forgets a merge that is waiting for checks. `cancelled` is false
 *  when none was waiting. */
export interface ProjectChatPrMergeCancel { project: string; session: string }
/** POST /project-chat/branch/return: checks the task's own branch out again in its copy. Refused (409) while
 *  the copy has uncommitted changes, or a detached HEAD holds commits no branch has. Never done unasked. */
export interface ProjectChatBranchReturn { project: string; session: string }
/** POST /project-chat/pr/revert: reverts a merged task's pull request via a revert PR on a new revert/* branch. */
export interface ProjectChatPrRevertRequest { project: string; session: string }
export interface ProjectChatPrRevertResponse {
  ok: true;
  status: "reverted" | "conflict";
  revertPr?: ProjectChatPullRequest;
  conflictTask?: ProjectChatSessionSummary;
  message: string;
}
/** Where a conflict-resolution turn stands, as confirmed in the task's copy. `starting`: the task's session
 *  has not acted yet. `merging`: it is working, and no conflict has been seen. `resolving`: unmerged files are
 *  in the copy. `resolved`: this turn's merge of the base has no unmerged file left, or is committed.
 *  `committing` and `pushing`: the turn is over and Meridian is committing, then pushing, the branch. */
export type ProjectChatConflictPhase = "starting" | "merging" | "resolving" | "resolved" | "committing" | "pushing";
/** Live progress while a conflict-resolution turn is running for a task. */
export interface ProjectChatConflictResolution {
  active: boolean;
  /** Only `resolved` says the conflicts are gone: an empty `remainingFiles` alone never does. */
  phase: ProjectChatConflictPhase;
  step: string;
  /** Files still unmerged in the task's copy. Empty before the merge starts as well as after it is resolved. */
  remainingFiles: string[];
}
/** Read-only snapshot returned by GET /project-chat/status for the right-side Details drawer. */
export interface ProjectChatStatus {
  project: {
    key: string;
    folder: string;
    branch: string | null;
    uncommitted: string[];
    uncommittedCount: number;
    leftBehind: string[];
  };
  task: {
    id: string;
    title: string;
    branch: string | null;
    folder: string | null;
    landed: boolean;
    pr: ProjectChatPullRequest | null;
    /** HEAD at status read, null if the copy or its state could not be checked. */
    headSha?: string | null;
    /** The project has no remote named origin, so a pull request cannot be opened for the task. Absent when it
     *  has one, when it is not known, and while the task has a pull request. */
    noRemote?: true;
    commits: Array<{ sha: string; subject: string }>;
    changedFiles: Array<{ status: string; path: string }>;
    uncommitted: string[];
    /** Commits `origin/<base>` is ahead of the task branch (`HEAD..origin/<base>`). */
    behindCount?: number;
    /** Exact conflicting file paths when the PR has merge conflicts or a merge conflict is active. */
    conflictingFiles?: string[];
    /** Populated while a conflict-resolution turn is running for this task. */
    resolvingConflicts?: ProjectChatConflictResolution | null;
    /** Visible error when post-merge or scheduled worktree cleanup could not remove the task's copy. */
    cleanupError?: string | null;
    /** The refused commit the task's changes are waiting behind, with what the commit wrote. */
    commitFailure?: TaskCommitFailure | null;
    /** The copy is not on the task's branch: where it is instead. */
    offBranch?: TaskOffBranch | null;
    /** GitHub was still being asked about the task's pull request when this was answered, so what it says of
     *  the pull request is what was known before: read again shortly. */
    githubPending?: boolean;
    /** A pull request merged outside Meridian that left commits of this branch out. */
    outsideMerge?: TaskOutsideMerge | null;
    /** Each automation setting as it applies to this task, and which level set it. */
    automation?: ResolvedAutomation;
    /** Automation is stopped for this task until it is resumed. */
    automationPaused?: TaskAutomationPause | null;
    /** What automation is doing or waiting for, when it is. */
    automationStatus?: TaskAutomationStatus;
    /** The merge a person asked for is waiting for the pull request's checks. */
    mergeWhenChecksPass?: TaskMergeWhenChecksPass;
  } | null;
}
/** What stopped the commit Meridian makes when a task's reply ends. `pre-commit` and `commit-msg` are the
 *  project's own commit hooks; `left-changed` is a commit that went through and left files changed after it
 *  (a hook that rewrites files once they are staged); `checks-changed` is not a refusal but a question: the
 *  commit was not made yet, because the task changed those checks and the person has not allowed it; `other` is anything else git said. */
export type TaskCommitFailureStep = "pre-commit" | "commit-msg" | "left-changed" | "checks-changed" | "other";
/** A refused end-of-reply commit, kept on the task until a later commit goes through or its copy has no
 *  changes left. */
export interface TaskCommitFailure {
  /** ISO time of the refused commit. */
  at: string;
  step: TaskCommitFailureStep;
  /** The last line git or the hook wrote: the short form shown under the reply. */
  reason: string;
  /** Changed files in the task's copy that are not on its branch; 0 when they could not be counted. */
  files: number;
  /** Everything the commit wrote, standard output and error together, cut to a bounded length. */
  output?: string;
  /** With `checks-changed`: the changed files, for each the check that leads to it (`lines`, in the same
   *  order; absent on a record saved before it was kept), and what stands for them as they are now.
   *  POST /project-chat/checks/allow takes { project, session, stamp }: allows exactly these and commits. When
   *  a plan step was waiting for it (`TaskPlanStep.commitWaiting`), the step is then done and the plan goes on.
   *  POST /project-chat/checks/diff takes { project, session, file, stamp } with one of `files` and answers
   *  { ok, diff }: what the task changed in it. Refused (409) when `stamp` is no longer the current one. */
  checks?: { files: string[]; lines?: string[]; stamp: string };
  /** What stopped the commit is not about the task's changes, so changing files cannot settle it. Only on a
   *  clear sign of it; a refusal that could be either has none. */
  fault?: TaskCommitFault;
  /** POST /project-chat/commit/send takes { project, session, at }, with this record's `at`, and sends the refusal
   *  to the task as a message. Refused (409) when it waits for the person's OK or is no longer the current one.
   *
   *  `automatic`: everything but the settings is right for automation to send this refusal to the task itself:
   *  the reply had finished, the work has changed since the last send, and the limit is not reached. */
  automatic?: true;
}
/** `timeout`: the commit was stopped for taking too long. `missing-program`: the check needs `program`, which is
 *  not on this computer; without a name, the check itself could not be started. `crashed`: the check was ended by
 *  a crash. `identity`: Git has no name or email for commits. */
export interface TaskCommitFault {
  kind: "timeout" | "missing-program" | "crashed" | "identity";
  program?: string;
}
/** POST /project-chat/new takes { project } and an optional Project Chat tab `session`: Clear chat. The
 *  conversation is archived as an earlier session and the CLI starts with an empty context, followed by a
 *  fresh snapshot on the open stream. Refused (409) during a turn and for a task. */
