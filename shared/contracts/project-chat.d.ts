import type { TaskReviewLane, TaskReviewSummary } from "./review.js";

/** Same-origin, bearer-authenticated /project-chat API. Project is the registry key, never a client path. */
export interface ProjectChatAttachment {
  name: string;
  mediaType: string;
  base64: string;
}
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
export interface ProjectChatModel { id: string; label: string }
export interface ProjectChatPermission {
  id: string;
  title: string;
  options: { id: string; label: string; kind: string }[];
}
/** A tool row is one tool call in place in the transcript: `title` is the call, `text` its command,
 *  output or file diff, `status` is running, completed, failed, or interrupted. */
export interface ProjectChatMessage {
  id: string;
  /** `notice` is a line Meridian itself adds to a transcript (e.g. a task's changes were committed, the model was switched, or Bridge restarted mid-turn); `status: "failed"` reports a failure, `status: "model"` marks a model switch, and `status: "interrupted"` marks a turn interrupted by a Bridge restart. */
  role: "user" | "assistant" | "tool" | "notice";
  text: string;
  title?: string;
  /** On a findings prompt, identifies the reviewed round. Its status tracks turn completion. */
  reviewId?: string;
  /** Reviewer notices use reviewer-question, reviewer-pending, reviewer-answer or reviewer-error.
   * They belong to this transcript but are never coding requests or author replies. */
  status?: string;
  /** Model id (`<provider>:<modelId>`) that produced an assistant message or was switched to in a model-switch notice. */
  model?: string;
  images?: ProjectChatAttachment[];
  files?: ProjectChatFileRef[];
}
/** GET /project-chat/stream?project=KEY: UTF-8 NDJSON, one event per line. A snapshot always starts a stream. */
export type ProjectChatEvent =
  | { type: "snapshot"; messages: ProjectChatMessage[]; models: ProjectChatModel[]; model: string; turnId: string | null; interrupting: boolean; permission: ProjectChatPermission | null }
  | { type: "message"; message: ProjectChatMessage; mode: "append" | "replace" }
  | { type: "model"; model: string }
  | { type: "title"; title: string }
  | { type: "turn"; turnId: string; state: "running" | "interrupting" | "finished" | "interrupted" | "failed" }
  | { type: "permission"; permission: ProjectChatPermission | null }
  | { type: "error"; message: string };
/** POST /project-chat/send starts a turn. During a running turn it hands the text to that turn at once
 *  (Hermes steering): the agent sees it after its current step and keeps working. Text only then;
 *  attachments wait for the turn to end (409). All mutations respond JSON {ok:true} on acceptance. */
export interface ProjectChatInterrupt { project: string; turnId: string }
export interface ProjectChatPermissionChoice { project: string; id: string; optionId: string | null }
export interface ProjectChatModelChoice { project: string; model: string }
/** A task's pull request. `conflicted` is set when GitHub reports it cannot merge into its base (a refused
 *  merge, or `mergeable: CONFLICTING`); a push to it or a clean merge clears it. `mergeError` is the last refusal. */
export interface ProjectChatPullRequest {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  base?: string;
  conflicted?: boolean;
  mergeError?: string;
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
}
/** Ordered multi-step plan (with optional parallel waves via `dependsOn`) executed on one task's shared branch. */
export interface TaskPlanRun {
  state: TaskPlanState;
  /** 0-based index of the active or next step, or `steps.length` when completed. */
  currentStepIndex: number;
  steps: TaskPlanStep[];
}
/** One session returned by GET /project-chat/sessions or POST /project-chat/session/create. */
export interface ProjectChatSessionSummary {
  id: string;
  title: string;
  model: string;
  provider: string;
  /** `"project-chat"` for `id === "main"` or any tab created with `projectChat: true`; `"task"` for worktree tasks. */
  kind?: ProjectChatSessionKind;
  branch: string | null;
  folder: string | null;
  running: boolean;
  /** True while Ship & Merge (`openPr` with `merge: true`) or `landMergedTask` is actively running for this task. */
  merging?: boolean;
  /** True while this session's active turn is paused waiting for a user permission/approval response. */
  needsAttention?: boolean;
  /** Commits on the task's branch since it started; 0 for the project chat. */
  commits: number;
  pr: ProjectChatPullRequest | null;
  /** Its pull request was merged and its copy and branch are deleted: only the conversation is left. */
  landed: boolean;
  /** Marked done by the person. `false` on newly landed tasks until checked off; `undefined` on legacy landed rows (treated as done). */
  done?: boolean;
  /** True for a lightweight draft task saved in the sidebar with no worktree, branch, or CLI process yet. */
  draft?: boolean;
  /** Saved prompt for a draft task, dispatched automatically when the user starts it. */
  draftPrompt?: string;
  /** The project context brief saved with a draft created with `context: true`. Sent after the prompt in
   *  the opening turn when the draft is started. */
  draftContext?: string;
  /** Advisory, resolved against the entire project before sidebar filtering. */
  draftDependency?: string | undefined;
  messageCount?: number;
  /** ID of the latest assistant message in this session's transcript, used by the UI to detect new unread replies. */
  lastAssistantMessageId?: string | null;
  /** Model id (`<provider>:<modelId>`) that authored the task's latest committed changes. */
  lastCommitModel?: string | null;
  /** Compact summary of the task's latest automated PR review, when one exists. */
  latestReview?: TaskReviewSummary | null;
  /** Explicit per-task review lane override, when set. */
  reviewLaneOverride?: TaskReviewLane | null;
  /** Visible error when post-merge or scheduled worktree cleanup could not remove the task's copy. */
  cleanupError?: string;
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
/** POST /project-chat/session/create. With neither `projectChat` nor `draft` it creates a live task in its own
 *  worktree; the opening turn then comes from POST /project-chat/send unless `start` is set. Responds
 *  `{ ok: true, session: ProjectChatSessionSummary }`. */
export interface ProjectChatSessionCreate {
  project: string;
  /** Up to 120 characters; a live task without one is titled from its first turn. */
  title?: string;
  /** `<provider>:<modelId>`; the default model when omitted. */
  model?: string;
  /** Open another Project Chat tab instead of a task. */
  projectChat?: boolean;
  /** Save a draft: no worktree, branch or CLI process until it is started. */
  draft?: boolean;
  /** The draft's saved prompt, or the opening prompt when `start` is set. Up to 32768 characters. */
  prompt?: string;
  /** Drafts only: task session ids whose merge this draft waits for (advisory). */
  after?: string[];
  /** Drafts only: an extra requirement in plain words, up to 512 characters. */
  condition?: string;
  /** Give the task the project context brief (see `ProjectChatContextBrief`). Needs `start` or `draft`:
   *  a started task gets it after the prompt in its opening turn, a draft keeps it as `draftContext`. */
  context?: boolean;
  /** Live tasks only: send `prompt` as the opening turn before responding, so the returned session is
   *  already running. Needs a non-blank `prompt` (or `planSteps`). */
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
/** GET /project-chat/context?project=KEY: the brief a task created with `context: true` would inherit now.
 *  It holds pointers to the project's guide documents and the tail of its most recently used Project Chat,
 *  and is never longer than `maxBytes` of UTF-8. Empty when the project has neither. */
export interface ProjectChatContextBrief {
  context: string;
  bytes: number;
  maxBytes: number;
}
/** POST /project-chat/pr: `{ merge: false }` opens a PR through a turn; `{ merge: true }` (default) ships and
 *  merges, or merges an already-open PR directly without a chat turn; `{ resolveConflicts: true }` starts a
 *  turn in which the task's CLI merges its base and resolves the conflicts. */
export interface ProjectChatPrAction { project: string; session: string; merge?: boolean; resolveConflicts?: boolean }
/** POST /project-chat/pr/revert: reverts a merged task's pull request via a revert PR on a new revert/* branch. */
export interface ProjectChatPrRevertRequest { project: string; session: string }
export interface ProjectChatPrRevertResponse {
  ok: true;
  status: "reverted" | "conflict";
  revertPr?: ProjectChatPullRequest;
  conflictTask?: ProjectChatSessionSummary;
  message: string;
}
/** Live progress while a conflict-resolution turn is running for a task. */
export interface ProjectChatConflictResolution {
  active: boolean;
  step: string;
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
  } | null;
}
/** POST /project-chat/new takes { project }, followed by a fresh snapshot on the open stream. */
