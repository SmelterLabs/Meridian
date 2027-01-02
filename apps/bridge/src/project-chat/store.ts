import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { replaceFileAtomicSync } from "../atomic-file.js";
import type {
  ProjectChatAttachment,
  ProjectChatEarlierSession,
  ProjectChatFileRef,
  ProjectChatMessage,
  ProjectChatSessionKind,
  TaskCommitFailure,
  TaskOutsideMerge,
  TaskPlanRun,
} from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewLane } from "../../../../shared/contracts/review.js";
import type { AutomationOverrides, TaskAutomationPause } from "../../../../shared/contracts/automation.js";
import { readAutomationPause, readStoredAutomation } from "../../../../shared/automation-settings.js";
import { isAccountId, type AccountId } from "../account-types.js";
import { MAX_CHECKS_SENT_KEPT, type SeededFile, type TaskChecksSent, type TaskPullRequest } from "../sessions/worktree.js";
import { readDraftStart, readDraftWait, refreshDraftWaits, type DraftStartRecord, type DraftWait } from "./draft-dependencies.js";
import { readCommitSends, readKeptCommitFailure, type CommitSend, type KeptCommitFailure } from "./commit-refusal.js";
import { failUncommittedPlanStep, persistedPlanWasRunning, readPersistedPlanRun } from "./plan-run.js";
import { fields, limitedString } from "./acp.js";
import { clipCommitOutput, isCommitHold, waitingPlanStepIndex } from "../../../../shared/commit-failure.js";
import { parseProviderModel, type ChatProvider } from "./cli-drivers.js";
import { addRequests, planRequests, readRequestsEntry, requestsEntry, type KeptRequests } from "./requests.js";
import { parseContextUsage } from "../usage/context-usage.js";

export type PersistedMessage = ProjectChatMessage & { imageOrder?: number };

/** Lightweight per-session metadata stored in `project-chat.json` (no inline `messages` array). */
export interface PersistedSessionMeta {
  provider: ChatProvider;
  /** Account id whose credential home `sessionId` belongs to (for account-managed providers). */
  accountId?: AccountId | undefined;
  model: string;
  effort?: string | undefined;
  sessionId: string;
  /** What the CLI last said about the context window of `sessionId`. */
  context?: import("../../../../shared/contracts/project-chat.js").ProjectChatContextUsage | undefined;
  /** Number of persisted messages in this session's transcript file. */
  messageCount: number;
  /** ID of the latest assistant message in this session's transcript, or null. */
  lastAssistantMessageId: string | null;
  /** Task-session fields. A row without `project` is a pre-sessions row keyed by the project key. */
  project?: string;
  session?: string;
  kind?: ProjectChatSessionKind;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  /** What the task list is ordered by: when this session's latest turn started or ended, and until its first
   *  turn when it was created. Nothing that happens inside a turn writes it; `updatedAt` is the any-change stamp. */
  lastTurnAt?: string;
  /** A task's worktree, its branch, the project checkout both belong to (`root`), and the commit it started from. */
  root?: string;
  folder?: string;
  branch?: string;
  base?: string;
  baseBranch?: string;
  /** What task preparation put in the task's worktree: copied files with the hash they had then
   *  (`seeded`), and linked shared folders (`linked`). */
  seeded?: SeededFile[];
  linked?: string[];
  /** Which CLI session was given the task briefing, and which wording of it (`told`). */
  briefed?: string | undefined;
  /** True after a provider/account switch until the first turn on the new CLI completes with the prior-conversation handoff. */
  needsHandoff?: boolean | undefined;
  /** How many commits the task's branch has that the commit it started from does not, counted when a turn ends. */
  commits?: number;
  /** The task's pull request, once one has been opened. */
  pr?: TaskPullRequest;
  /** The task's pull request was merged, and its copy and its branch are deleted: what is left is the
   *  conversation, to read. The row's `folder` and `branch` name what is no longer there. */
  landed?: boolean;
  /** Marked done by the person (moves into Completed/Done without deleting the copy or branch). */
  done?: boolean;
  /** When the person marked the task done; removed when they un-mark it. The task's merge time
   *  (`pr.mergedAt`), when it has one, is what the Done list goes by instead. */
  doneAt?: string;
  /** Lightweight draft task saved in the sidebar with no worktree, branch, or CLI child yet. */
  draft?: boolean;
  /** Saved prompt for a draft task, sent automatically when started. */
  draftPrompt?: string;
  draftFiles?: (ProjectChatFileRef & { slot: number })[];
  draftDigest?: string;
  createRequest?: string;
  /** Resolve evidence only after the worker account is known. */
  quickContext?: boolean;
  /** Only an automatic draft title can be replaced by the refreshed brief. */
  quickTitle?: boolean;
  /** Legacy transcripts do not identify the account per message. */
  mixedAccounts?: boolean;
  draftWait?: DraftWait;
  /** Where a draft with explicit prerequisites stands on the way to starting by itself. */
  draftStart?: DraftStartRecord;
  /** The person's choice for this draft: `true` waits for them, `false` starts by itself. Absent: its title
   *  decides (`draftHold`). */
  draftHold?: boolean;
  /** A supplied, recovered or manually edited title is never a recovery candidate. */
  titleProtected?: boolean;
  /** Set on disk before a close deletes anything, and only after every check and agreement the close needs.
   *  After a restart, a marked row whose folder git no longer holds as a worktree is finished (branch deleted,
   *  row dropped); one git still holds is an ordinary task again. */
  closing?: boolean;
  /** Set on disk before git makes the task's worktree, cleared when the task is ready. A marked row that
   *  no create still owns is an unfinished create: it is undone and the row dropped. */
  creating?: boolean;
  /** True once the title is settled by creation, draft start, manual rename or the first reply. */
  autoTitled?: boolean;
  /** Model id (`<provider>:<modelId>`) that authored the task's latest committed changes. */
  lastCommitModel?: string;
  /** Commit SHA of the task's branch after the latest committed changes (for sidebar review-stale detection). */
  lastCommitSha?: string;
  /** Explicit per-task review lane override (`"fast"`, `"standard"`, or `"deep"`). */
  reviewLane?: TaskReviewLane;
  /** This task's own automation settings. A missing key inherits from the project, then the install. */
  automation?: AutomationOverrides;
  /** Automation is stopped for this task, with why and when, until it is resumed. */
  automationPaused?: TaskAutomationPause;
  /** What automation has already done for this task, one key per action and the state it acted on
   *  (`review:<commit>`, `send:<review id>`). An action whose key is here is never taken again. */
  automationActed?: string[];
  /** Conflict-resolution turns automation has started for this task. */
  automationResolves?: number;
  /** The commit whose pull request checks a merge is waiting for, and since when. `rerun`: its failed
   *  checks were asked to run once more on GitHub, at that time, which also starts the wait again; `runs` is
   *  how many runs GitHub accepted, 0 when none could be run again. It is there once per commit, so a
   *  failure is run again once and a Bridge restart does not ask twice. */
  automationWait?: { head: string; since: string; rerun?: TaskChecksRerun };
  /** How often automation has run failed checks again, and brought the base branch in, for one pull
   *  request (`pr`). Both are capped per pull request, and the counts are here so that a Bridge restart
   *  does not start them again. A new pull request starts from nothing. */
  automationRetries?: { pr: number; reruns: number; baseUpdates: number };
  /** A person pressed Ship & Merge, or chose to merge when the checks pass: the task's pull request is merged
   *  once the checks of `head` have passed, with nobody at the screen. `head` is the commit the press was
   *  for; it is absent only while the turn that opens the pull request is still running. */
  mergeWhenChecksPass?: { since: string; head?: string };
  /** How the task's last turn of its own ended. Absent on a row from before it was recorded. */
  lastTurn?: TaskLastTurn;
  /** Last error from a failed worktree cleanup (e.g. dirty copy, running process, or Windows file lock). */
  cleanupError?: string;
  /** The end-of-reply commit that was refused, with everything it wrote. Removed when a later commit goes
   *  through or the copy has no changes left. */
  lastCommitFailure?: KeptCommitFailure;
  /** Each time a refused commit was sent to the task since a commit last went through. Written before the
   *  message is sent, so a Bridge that stops in between neither forgets one nor sends it again. */
  commitSends?: CommitSend[];
  /** What `outsideHooks` said when the task's copy was made. */
  hooksAtStart?: string;
  /** Whether any turn of this task ran a tool that was held back: one that asks before every command, or one
   *  kept in a sandbox (`sandboxedWhenAutomatic`). Only such a tool gains anything by changing a commit check, so
   *  only then does a changed check wait for the person. Once true it stays true: switching the tool to
   *  automatic approval afterwards does not make an earlier change safe. Absent on a task saved before it was
   *  recorded, which is judged by the setting of the tool it runs now. */
  toolHeldBack?: boolean;
  /** The changes to the project's own commit checks the person allowed, as `ChangedChecks.stamp` has them. */
  allowedChecks?: string;
  /** A pull request for this branch merged outside Meridian without every commit on the branch. Removed
   *  when a later lookup no longer finds the gap or the task gets a pull request of its own. */
  outsideMerge?: TaskOutsideMerge;
  /** Present when this task is a Grouped Plan Run executing ordered steps on one shared branch. */
  plan?: TaskPlanRun;
  /** Set while a task's turn (`"task"`) or its Grouped Plan Run (`"plan"`) is in flight, and removed when that
   *  work ends. A row still carrying it when the Bridge starts was cut off by the Bridge stopping, and is
   *  resumed once. Never set for a Project Chat tab or for a turn that opens or merges a pull request. */
  resumeOnRestart?: RestartResume;
  /** The work now in flight was started by an automatic resume. Cut off again before it ends, it waits for
   *  the person: one interruption is resumed once, so a Bridge that keeps stopping cannot loop on a task. */
  restartResumed?: boolean;
  /** A Project Chat's earlier sessions, oldest first: each transcript that Clear chat set aside, kept in
   *  its own file under `project-chat-earlier/`. */
  earlier?: ProjectChatEarlierSession[];
}

export type RestartResume = "task" | "plan";

/** The reruns asked of GitHub for the failed checks of one commit. */
export interface TaskChecksRerun {
  /** When the latest one was asked for. */
  at: string;
  /** How many runs GitHub accepted then; 0 when none could be run again. */
  runs: number;
  /** How many times this commit's failed checks were run again. Absent means once. */
  times?: number;
  /** The checks that had failed when the latest rerun was asked for, by name: one of them passing on the
   *  same commit afterwards is a check that is unreliable. */
  checks?: string[];
}

/** How a task's last turn ended, as far as automation needs it. */
export interface TaskLastTurn {
  /** `finished`: the reply ended by itself. `stopped`: the person pressed Stop. `failed`: anything else. */
  outcome: "finished" | "stopped" | "failed";
  at: string;
  /** The session's own closing line said the work is not finished, and why. */
  waiting?: string;
  /** The turn failed on an account's usage limit: the notice that names the account. */
  usageLimit?: string;
  /** `failed` only: why, as the chat said it when the turn ended. One line; absent when nothing was known. */
  failure?: string;
  /** The commit this turn left the task's copy on, when the turn itself moved it there: it committed
   *  changes, or its own work (a merge of the base, say) moved the head. Absent when the head stayed where
   *  it was, and on a turn saved before this was recorded. */
  commit?: string;
  /** `failed` only because the reply's changes waited for the person's OK to commit: nothing else went wrong. */
  commitHeld?: boolean;
}

/** How many action keys a row keeps. The oldest go first; a task does not live through this many states. */
export const MAX_AUTOMATION_ACTED = 60;

export const MAX_MESSAGE = 64 * 1024;
export const MAX_PERSISTED_MESSAGES = 200;
/** Characters of text a conversation holds, in memory and saved, before its oldest messages are dropped. */
export const MAX_HISTORY = 2 * 1024 * 1024;
/** Per-session image budget before oldest persisted images in that session are evicted. */
export const MAX_SESSION_IMAGE_BYTES = 8 * 1024 * 1024;
/** Generous per-session transcript cap (replaces the old 32 MiB monolithic global cap). */
export const MAX_SESSION_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
/** Safety cap for the lightweight metadata index (`project-chat.json`). */
export const MAX_INDEX_BYTES = 32 * 1024 * 1024;
/** Generous read cap when migrating a legacy monolithic `project-chat.json` that already grew large. */
const MAX_LEGACY_READ_BYTES = 128 * 1024 * 1024;
/** Cap on individual tool-call output strings once a task has landed/archived. */
export const MAX_ARCHIVED_TOOL_TEXT = 2 * 1024;
export const ARCHIVE_TRIM_SUFFIX = "\n… (trimmed on archive)";
export const TRANSCRIPTS_DIR_NAME = "project-chat-messages";
export const STEP_LOGS_DIR_NAME = "project-chat-step-logs";
export const EARLIER_DIR_NAME = "project-chat-earlier";
/** How many earlier sessions one chat lists. Past it Clear chat is refused; nothing is dropped to make room. */
export const MAX_EARLIER_SESSIONS = 200;
const EARLIER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Ceiling for one plan step's log file; the log itself is bounded well below this in characters. */
export const MAX_STEP_LOG_BYTES = 4 * 1024 * 1024;
export const RESTART_NOTICE = "Interrupted by Bridge restart. Send a message or click Resume to continue where this left off.";

export function appendRestartNoticeIfMissing(messages: ProjectChatMessage[]): void {
  const last = messages.at(-1);
  if (!(last?.role === "notice" && last.status === "interrupted")) {
    messages.push({
      id: randomUUID(),
      role: "notice",
      status: "interrupted",
      text: RESTART_NOTICE,
    });
  }
}

/** Normalizes any tool call left stuck in `running`/`pending` (from a forced kill or crash before
 *  `dispose()` ran) to `interrupted` and appends the restart notice if not already at the end. */
export function recoverOrphanedRunningTools(messages: PersistedMessage[]): boolean {
  let recovered = false;
  let reviewerInterrupted = false;
  for (const message of messages) {
    if (message.role === "notice" && message.status === "reviewer-pending") {
      message.status = "reviewer-error";
      message.text = "The Bridge restarted before the reviewer finished answering.";
      reviewerInterrupted = true;
    }
    if (message.role === "tool" && (message.status === "running" || message.status === "pending")) {
      message.status = "interrupted";
      recovered = true;
    }
  }
  if (recovered) {
    appendRestartNoticeIfMissing(messages);
    if (messages.length > MAX_PERSISTED_MESSAGES) {
      messages.splice(0, messages.length - MAX_PERSISTED_MESSAGES);
    }
  }
  return recovered || reviewerInterrupted;
}

/** Deterministic, filesystem-safe, collision-free filename for a session's transcript JSON file. */
export function transcriptFileName(key: string): string {
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
  const safePrefix = key
    .replace(/\u0000/g, "__")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 64) || "session";
  return `${safePrefix}-${hash}.json`;
}

/** Longest tool call a row records: a day. A larger value is a clock change, not a call. */
const MAX_TOOL_DURATION_MS = 24 * 60 * 60 * 1000;

/** Records on a tool row how long the call ran, once: the first time it is seen completed or failed. */
export function settleToolDuration(message: ProjectChatMessage, startedAt: number, now = Date.now()): void {
  if (message.durationMs !== undefined) return;
  if (message.status !== "completed" && message.status !== "failed") return;
  message.durationMs = Math.min(MAX_TOOL_DURATION_MS, Math.max(0, Math.round(now - startedAt)));
}

export function parsePersistedMessages(raw: unknown): PersistedMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: PersistedMessage[] = [];
  for (const item of raw.slice(-MAX_PERSISTED_MESSAGES)) {
    const obj = fields(item);
    if (!obj || !limitedString(obj.id, 256) || typeof obj.text !== "string") continue;
    if (obj.role !== "user" && obj.role !== "assistant" && obj.role !== "tool" && obj.role !== "notice") continue;
    const msg: PersistedMessage = { id: obj.id, role: obj.role, text: obj.text.slice(0, MAX_MESSAGE) };
    if (typeof obj.title === "string") msg.title = obj.title.slice(0, 1024);
    if (typeof obj.status === "string") msg.status = obj.status.slice(0, 64);
    if (msg.role === "tool" && typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs) &&
        obj.durationMs >= 0 && obj.durationMs <= MAX_TOOL_DURATION_MS) {
      msg.durationMs = Math.round(obj.durationMs);
    }
    if (msg.role === "user" && limitedString(obj.reviewId, 128)) msg.reviewId = obj.reviewId;
    if (msg.role === "user" && obj.automatic === true) msg.automatic = true;
    if (limitedString(obj.model, 512)) msg.model = obj.model;
    if (msg.role === "user" && Array.isArray(obj.images)) {
      const images: ProjectChatAttachment[] = [];
      for (const value of obj.images.slice(0, 6)) {
        const { name, mediaType, base64 } = fields(value) ?? {};
        if (limitedString(name, 200) && limitedString(mediaType, 128) && mediaType.startsWith("image/") &&
            typeof base64 === "string" && base64.length > 0) {
          images.push({ name, mediaType, base64 });
        }
      }
      if (images.length) {
        msg.images = images;
        if (typeof obj.imageOrder === "number" && Number.isSafeInteger(obj.imageOrder) && obj.imageOrder > 0) {
          msg.imageOrder = obj.imageOrder;
        }
      }
    }
    if (msg.role === "user" && Array.isArray(obj.files)) {
      const files: ProjectChatFileRef[] = [];
      for (const value of obj.files.slice(0, 6)) {
        const { name, mediaType } = fields(value) ?? {};
        if (limitedString(name, 200) && limitedString(mediaType, 128)) {
          files.push({ name, mediaType });
        }
      }
      if (files.length) msg.files = files;
    }
    out.push(msg);
  }
  return out;
}

/** What a saved transcript says by itself about its task's requests. Its first message is the one the task
 *  began with only while it is short of both ceilings; at either, older messages may have been dropped. */
function requestsOf(messages: readonly PersistedMessage[]): KeptRequests {
  const chars = messages.reduce((total, message) => total + message.text.length, 0);
  const whole = messages.length < MAX_PERSISTED_MESSAGES && chars < MAX_HISTORY - MAX_MESSAGE;
  return addRequests(whole ? { later: [] } : { openingLost: true, later: [] }, messages);
}

/** Whether a row is a task's. Only a task's requests are kept: nothing reads a Project Chat's. */
function isTaskRow(key: string, row: Pick<PersistedSessionMeta, "kind"> | undefined): boolean {
  return key.includes("\u0000") && row?.kind !== "project-chat";
}

export function summarizeMessages(messages: readonly PersistedMessage[]): {
  messageCount: number;
  lastAssistantMessageId: string | null;
} {
  let lastAssistantMessageId: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      lastAssistantMessageId = messages[i]!.id;
      break;
    }
  }
  return { messageCount: messages.length, lastAssistantMessageId };
}

/** Trims oversized raw tool-call outputs on landed/archived tasks while keeping user messages,
 *  assistant replies, notices, tool titles, and tool statuses intact. */
export function compactLandedMessages<T extends ProjectChatMessage>(
  messages: readonly T[],
  maxToolChars = MAX_ARCHIVED_TOOL_TEXT,
): T[] {
  const keepChars = Math.max(0, maxToolChars - ARCHIVE_TRIM_SUFFIX.length);
  return messages.map((message) => {
    if (message.role !== "tool" || message.text.length <= maxToolChars) {
      return { ...message };
    }
    return {
      ...message,
      text: `${message.text.slice(0, keepChars)}${ARCHIVE_TRIM_SUFFIX}`,
    };
  });
}

function cloneMessage(message: PersistedMessage): PersistedMessage {
  return {
    ...message,
    ...(message.images ? { images: message.images.map((img) => ({ ...img })) } : {}),
    ...(message.files ? { files: message.files.map((file) => ({ ...file })) } : {}),
  };
}

function atomicWriteFile(targetPath: string, content: string): void {
  replaceFileAtomicSync(targetPath, content, {
    tmpPath: join(dirname(targetPath), `.tmp-${randomUUID()}.tmp`), ensureDir: true, write: { flag: "wx", mode: 0o600 },
  });
}

function serializeTranscript(
  messages: readonly PersistedMessage[],
  opts: { maxImageBytes?: number; maxBytes?: number; requests?: KeptRequests | undefined } = {},
): { json: string; persisted: PersistedMessage[] } | null {
  const maxImageBytes = opts.maxImageBytes ?? MAX_SESSION_IMAGE_BYTES;
  const maxBytes = opts.maxBytes ?? MAX_SESSION_TRANSCRIPT_BYTES;
  const persisted = messages.slice(-MAX_PERSISTED_MESSAGES).map(cloneMessage);
  let json = JSON.stringify(persisted);
  let bytes = Buffer.byteLength(json);
  if (bytes > maxImageBytes) {
    const oldestFirst = persisted
      .filter((message) => Boolean(message.images))
      .sort((a, b) => (a.imageOrder ?? 0) - (b.imageOrder ?? 0));
    for (const message of oldestFirst) {
      bytes -= Buffer.byteLength(JSON.stringify({ images: message.images, imageOrder: message.imageOrder })) - 1;
      delete message.images;
      delete message.imageOrder;
      if (bytes <= maxImageBytes) break;
    }
    json = JSON.stringify(persisted);
    bytes = Buffer.byteLength(json);
  }
  // Written only when the messages do not say it themselves, so most transcripts are their messages alone.
  if (opts.requests && !isDeepStrictEqual(requestsOf(persisted), opts.requests)) {
    json = JSON.stringify([requestsEntry(opts.requests), ...persisted]);
    bytes = Buffer.byteLength(json);
  }
  if (bytes > maxBytes) return null;
  return { json, persisted };
}

/** Split storage for Project Chat & Task sessions:
 *  - `project-chat.json`: lightweight metadata index (no inline `messages` arrays).
 *  - `project-chat-messages/<safe-key>.json`: per-session transcript files, loaded lazily and written individually.
 *  Legacy monolithic `project-chat.json` files with inline `messages` are migrated automatically on first load. */
export type StoreLoadState = "unloaded" | "loaded" | "missing" | "error";

export class ProjectChatStore {
  private index: Map<string, PersistedSessionMeta> | undefined;
  private readonly transcriptCache = new Map<string, PersistedMessage[]>();
  /** Each task's requests (`requests`), from its transcript file and every save since. */
  private readonly requestsCache = new Map<string, KeptRequests>();
  private maxImageOrder = 0;
  private _loadState: StoreLoadState = "unloaded";
  /** Sticky flag: true ONLY when an existing `project-chat.json` loaded cleanly at startup with zero
   *  malformed/dropped rows. A missing, corrupt, or oversized load (or any dropped row) can NEVER be
   *  upgraded to clean by a later `saveIndex()`. */
  private _loadedCleanly = false;
  private _loadFault: string | null = null;

  get loadState(): StoreLoadState {
    return this._loadState;
  }

  get loadedCleanly(): boolean {
    return this._loadedCleanly;
  }

  get loadFault(): string | null {
    return this._loadFault;
  }

  constructor(
    readonly dataDir: string,
    private readonly opts: {
      log?: ((message: string) => void) | undefined;
      maxSessionImageBytes?: number | undefined;
      maxSessionTranscriptBytes?: number | undefined;
      maxIndexBytes?: number | undefined;
      /** Told after the index reached disk, with everything `refreshDraftWaits` changed in it. */
      onIndexSaved?: (() => void) | undefined;
    } = {},
  ) {}

  get indexPath(): string {
    return join(this.dataDir, "project-chat.json");
  }

  get transcriptsDir(): string {
    return join(this.dataDir, TRANSCRIPTS_DIR_NAME);
  }

  transcriptPath(key: string): string {
    return join(this.transcriptsDir, transcriptFileName(key));
  }

  private draftFilePath(key: string) {
    return join(this.dataDir, "project-chat-draft-files", transcriptFileName(key));
  }

  saveDraftFiles(key: string, attachments: ProjectChatAttachment[]): string {
    const json = JSON.stringify(attachments);
    atomicWriteFile(this.draftFilePath(key), json);
    return createHash("sha256").update(json).digest("hex");
  }

  readDraftFiles(key: string, digest: string | undefined): unknown {
    const path = this.draftFilePath(key);
    if (statSync(path).size > 8 * 1024 * 1024) throw new Error("Oversized draft files.");
    const json = readFileSync(path, "utf8");
    if (createHash("sha256").update(json).digest("hex") !== digest) throw new Error("Damaged draft files.");
    return JSON.parse(json);
  }

  deleteDraftFiles(key: string): void {
    try { rmSync(this.draftFilePath(key), { force: true }); } catch { /* Best effort after commit. */ }
  }

  get lastImageOrder(): number {
    return this.maxImageOrder;
  }

  nextImageOrder(): number {
    return ++this.maxImageOrder;
  }

  private trackImageOrders(messages: readonly PersistedMessage[]): void {
    for (const message of messages) {
      if (message.imageOrder !== undefined && message.imageOrder > this.maxImageOrder) {
        this.maxImageOrder = message.imageOrder;
      }
    }
  }

  load(): Map<string, PersistedSessionMeta> {
    if (this.index) return this.index;
    const map = new Map<string, PersistedSessionMeta>();
    const legacyTranscripts = new Map<string, PersistedMessage[]>();
    let hasInlineMessages = false;

    if (!existsSync(this.indexPath)) {
      this._loadState = "missing";
      this._loadedCleanly = false;
      this._loadFault = null;
    } else {
      try {
        if (statSync(this.indexPath).size > MAX_LEGACY_READ_BYTES) {
          this._loadState = "error";
          this._loadedCleanly = false;
          this._loadFault = "project-chat store exceeded size limit on load";
        } else {
          const rows = fields(JSON.parse(readFileSync(this.indexPath, "utf8")));
          if (!rows) {
            this._loadState = "error";
            this._loadedCleanly = false;
            this._loadFault = "project-chat store was not a JSON object on load";
          } else {
            this._loadState = "loaded";
            let droppedRows = 0;
            for (const [key, raw] of Object.entries(rows)) {
              const obj = fields(raw);
              if (!obj || !limitedString(obj.model, 512)) { droppedRows++; continue; }
              const parsed = parseProviderModel(obj.model);
              if (!parsed || obj.provider !== parsed.provider) { droppedRows++; continue; }
              const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.slice(0, 256) : "";

              let messageCount = typeof obj.messageCount === "number" && Number.isInteger(obj.messageCount) && obj.messageCount >= 0
                ? obj.messageCount
                : 0;
              let lastAssistantMessageId: string | null = limitedString(obj.lastAssistantMessageId, 256)
                ? obj.lastAssistantMessageId
                : null;

              if (Array.isArray(obj.messages)) {
                hasInlineMessages = true;
                const migrated = parsePersistedMessages(obj.messages);
                if (isTaskRow(key, { kind: obj.kind === "project-chat" ? "project-chat" : "task" })) {
                  this.requestsCache.set(key, requestsOf(migrated));
                }
                recoverOrphanedRunningTools(migrated);
                this.trackImageOrders(migrated);
                const stats = summarizeMessages(migrated);
                messageCount = stats.messageCount;
                lastAssistantMessageId = stats.lastAssistantMessageId;
                legacyTranscripts.set(key, migrated);
                this.transcriptCache.set(key, migrated);
              }

              const row: PersistedSessionMeta = {
                provider: parsed.provider,
                model: obj.model,
                effort: limitedString(obj.effort, 64) ? obj.effort : undefined,
                sessionId,
                messageCount,
                lastAssistantMessageId,
              };
              if (obj.mixedAccounts === true) row.mixedAccounts = true;
              const context = sessionId ? parseContextUsage(obj.context) : undefined;
              if (context) row.context = context;
              if (typeof obj.accountId === "string" && isAccountId(obj.accountId)) row.accountId = obj.accountId;
              for (const field of [
                "project", "session", "createRequest", "title", "createdAt", "updatedAt", "lastTurnAt", "doneAt",
                "root", "folder", "branch", "base", "baseBranch", "briefed", "lastCommitModel", "lastCommitSha", "cleanupError",
              ] as const) {
                const value = obj[field];
                if (limitedString(value, 4096)) row[field] = value;
              }
              if (obj.kind === "task" || obj.kind === "project-chat") row.kind = obj.kind;
              if (obj.reviewLane === "fast" || obj.reviewLane === "standard" || obj.reviewLane === "deep") {
                row.reviewLane = obj.reviewLane;
              }
              // A row from before these settings has neither field. A damaged override is kept as the
              // safe value, never dropped, so it cannot inherit "on" from the project.
              const automation = readStoredAutomation(obj.automation);
              if (Object.keys(automation).length) row.automation = automation;
              const paused = readAutomationPause(obj.automationPaused);
              if (paused) row.automationPaused = paused;
              // A pause that cannot be read is still a pause: resuming is the person's call.
              else if (obj.automationPaused != null) row.automationPaused = { reason: "Paused.", at: new Date(0).toISOString() };
              if (Array.isArray(obj.automationActed)) {
                const acted = obj.automationActed.filter((item): item is string => limitedString(item, 200)).slice(-MAX_AUTOMATION_ACTED);
                if (acted.length) row.automationActed = acted;
              }
              if (typeof obj.automationResolves === "number" && Number.isInteger(obj.automationResolves) && obj.automationResolves > 0) {
                row.automationResolves = obj.automationResolves;
              }
              const wait = fields(obj.automationWait);
              if (wait && limitedString(wait.head, 64) && limitedString(wait.since, 64) && !Number.isNaN(Date.parse(wait.since))) {
                row.automationWait = { head: wait.head, since: wait.since };
                // A rerun record that cannot be read is taken as made: the failure is never run again twice.
                const rerun = fields(wait.rerun);
                if (wait.rerun != null) {
                  row.automationWait.rerun = rerun && limitedString(rerun.at, 64) && !Number.isNaN(Date.parse(rerun.at)) &&
                    typeof rerun.runs === "number" && Number.isInteger(rerun.runs) && rerun.runs >= 0 && rerun.runs <= 100
                    ? {
                      at: rerun.at, runs: rerun.runs,
                      ...(typeof rerun.times === "number" && Number.isInteger(rerun.times) && rerun.times > 1 && rerun.times <= 10 ? { times: rerun.times } : {}),
                      ...(Array.isArray(rerun.checks) && rerun.checks.length <= 100 && rerun.checks.every((name) => limitedString(name, 200)) && rerun.checks.length
                        ? { checks: [...rerun.checks] as string[] } : {}),
                    }
                    // Unreadable: taken as every rerun this commit may have, so nothing is asked again.
                    : { at: wait.since, runs: 0, times: 10 };
                }
              }
              // Counts that cannot be read are taken as used up: a cap is never reopened by a damaged record.
              const retries = fields(obj.automationRetries);
              if (obj.automationRetries != null) {
                const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : 1000;
                row.automationRetries = {
                  pr: retries && typeof retries.pr === "number" && Number.isInteger(retries.pr) ? retries.pr : 0,
                  reruns: count(retries?.reruns), baseUpdates: count(retries?.baseUpdates),
                };
              }
              // A damaged record is dropped, never guessed at: nothing merges on what cannot be read.
              const ship = fields(obj.mergeWhenChecksPass);
              if (ship && limitedString(ship.since, 64) && !Number.isNaN(Date.parse(ship.since)) &&
                  (ship.head === undefined || (limitedString(ship.head, 64) && /^[0-9a-f]{7,64}$/.test(ship.head)))) {
                row.mergeWhenChecksPass = { since: ship.since, ...(ship.head ? { head: ship.head } : {}) };
              }
              const lastTurn = fields(obj.lastTurn);
              if (lastTurn && limitedString(lastTurn.at, 64) &&
                  (lastTurn.outcome === "finished" || lastTurn.outcome === "stopped" || lastTurn.outcome === "failed")) {
                row.lastTurn = {
                  outcome: lastTurn.outcome, at: lastTurn.at,
                  ...(limitedString(lastTurn.waiting, 400) ? { waiting: lastTurn.waiting } : {}),
                  ...(limitedString(lastTurn.usageLimit, 1000) ? { usageLimit: lastTurn.usageLimit } : {}),
                  ...(limitedString(lastTurn.failure, 300) ? { failure: lastTurn.failure } : {}),
                  ...(limitedString(lastTurn.commit, 64) && /^[0-9a-f]{7,64}$/.test(lastTurn.commit) ? { commit: lastTurn.commit } : {}),
                  ...(lastTurn.commitHeld === true ? { commitHeld: true } : {}),
                };
              }
              if (typeof obj.commits === "number" && Number.isInteger(obj.commits) && obj.commits >= 0) row.commits = obj.commits;
              const pr = fields(obj.pr);
              if (pr && typeof pr.number === "number" && limitedString(pr.url, 2048) &&
                  (pr.state === "open" || pr.state === "merged" || pr.state === "closed")) {
                row.pr = { number: pr.number, url: pr.url, state: pr.state };
                if (limitedString(pr.base, 256)) row.pr.base = pr.base;
                if (limitedString(pr.headSha, 128)) row.pr.headSha = pr.headSha;
                // The commit GitHub last called mergeable; without it a ready pull request asks for a check again
                // after every restart. It is about that commit only: when the pull request's known head is
                // another, it is not read, or a review of the old commit would show a moved pull request as ready.
                if (limitedString(pr.mergeableHead, 128) && (!row.pr.headSha || row.pr.headSha === pr.mergeableHead)) row.pr.mergeableHead = pr.mergeableHead;
                if (pr.conflicted === true) row.pr.conflicted = true;
                if (limitedString(pr.mergeError, 2048)) row.pr.mergeError = pr.mergeError;
                // What the checks said of one commit. Read only for the pull request's known head, like the mark above.
                const checks = fields(pr.checks);
                if (checks && (checks.state === "none" || checks.state === "passed" || checks.state === "pending" || checks.state === "failed") &&
                    limitedString(checks.headSha, 128) && (!row.pr.headSha || row.pr.headSha === checks.headSha) &&
                    Array.isArray(checks.failed) && checks.failed.length <= 100 && checks.failed.every((name) => limitedString(name, 200))) {
                  const failed = [...checks.failed] as string[];
                  const fixable = Array.isArray(checks.fixable)
                    ? checks.fixable.filter((name): name is string => typeof name === "string" && failed.includes(name)) : [];
                  row.pr.checks = { state: checks.state, headSha: checks.headSha, failed, ...(fixable.length ? { fixable } : {}) };
                  if (Array.isArray(checks.succeeded) && checks.succeeded.length <= 100 && checks.succeeded.every((name) => limitedString(name, 200))) {
                    row.pr.checks.succeeded = [...checks.succeeded] as string[];
                  }
                  if (checks.state === "pending" && checks.overdue === true) row.pr.checks.overdue = true;
                }
                // Failed checks already handed to the task. An entry that cannot be read is dropped, which
                // can only mean one more hand-over, never one fewer check.
                if (row.pr.state === "open" && Array.isArray(pr.checksSent)) {
                  const sent: TaskChecksSent[] = [];
                  for (const item of pr.checksSent.slice(-MAX_CHECKS_SENT_KEPT)) {
                    const entry = fields(item);
                    if (!entry || !limitedString(entry.headSha, 128) || !limitedString(entry.at, 64) || Number.isNaN(Date.parse(entry.at)) ||
                        !Array.isArray(entry.failed) || entry.failed.length > 100 || !entry.failed.every((name) => limitedString(name, 200))) continue;
                    sent.push({
                      headSha: entry.headSha, at: entry.at, failed: [...entry.failed] as string[],
                      by: entry.by === "automation" ? "automation" : "person",
                      ...(entry.delivered === true ? { delivered: true as const } : {}),
                    });
                  }
                  if (sent.length) row.pr.checksSent = sent;
                }
                // Checks found failing on the base branch too. Unreadable, it is dropped: the failure is
                // then judged again, never taken for the base's on a guess.
                const onBase = fields(pr.checksOnBase);
                if (row.pr.state === "open" && onBase && limitedString(onBase.headSha, 128) && limitedString(onBase.base, 250) &&
                    Array.isArray(onBase.failed) && onBase.failed.length > 0 && onBase.failed.length <= 100 &&
                    onBase.failed.every((name) => limitedString(name, 200))) {
                  row.pr.checksOnBase = {
                    headSha: onBase.headSha, base: onBase.base, failed: [...onBase.failed] as string[],
                    // A wait that cannot be read is no wait: the failure is judged again from the start.
                    ...(limitedString(onBase.waiting, 64) && !Number.isNaN(Date.parse(onBase.waiting)) ? { waiting: onBase.waiting } : {}),
                    ...(onBase.overdue === true ? { overdue: true as const } : {}),
                    ...(onBase.basePassed === true ? { basePassed: true as const } : {}),
                    ...(limitedString(onBase.rerunBase, 128) ? { rerunBase: onBase.rerunBase } : {}),
                  };
                }
                if (limitedString(pr.mergedAt, 64)) row.pr.mergedAt = pr.mergedAt;
                if (limitedString(pr.mergeCommitSha, 128)) row.pr.mergeCommitSha = pr.mergeCommitSha;
                if (limitedString(pr.revertedAt, 64)) row.pr.revertedAt = pr.revertedAt;
                if (typeof pr.revertPrNumber === "number" && Number.isInteger(pr.revertPrNumber) && pr.revertPrNumber > 0) row.pr.revertPrNumber = pr.revertPrNumber;
                if (limitedString(pr.revertPrUrl, 2048)) row.pr.revertPrUrl = pr.revertPrUrl;
              }
              if (obj.landed === true) row.landed = true;
              if (typeof obj.done === "boolean") row.done = obj.done;
              if (obj.draft === true) {
                row.draft = true;
                if (obj.draftFiles !== undefined || obj.draftDigest !== undefined) {
                  // Invalid metadata must block launch rather than silently omit a file.
                  row.draftFiles = [];
                  if (Array.isArray(obj.draftFiles) && obj.draftFiles.length <= 6) {
                    for (const value of obj.draftFiles) {
                      const { name, mediaType, slot } = fields(value) ?? {};
                      if (!limitedString(name, 200) || !limitedString(mediaType, 128) ||
                          typeof slot !== "number" || !Number.isInteger(slot) || slot < 0 || slot > 5 ||
                          row.draftFiles.some(file => file.slot === slot)) break;
                      row.draftFiles.push({ name, mediaType, slot });
                    }
                    if (row.draftFiles.length === obj.draftFiles.length && limitedString(obj.draftDigest, 64)) {
                      row.draftDigest = obj.draftDigest;
                    }
                  }
                }
                if (obj.draftWait !== undefined) row.draftWait = readDraftWait(obj.draftWait);
                if (obj.draftStart !== undefined) row.draftStart = readDraftStart(obj.draftStart);
                // A choice that cannot be read holds the draft: it never starts on a guess.
                if (obj.draftHold !== undefined) row.draftHold = obj.draftHold !== false;
                if (obj.quickContext === true || (typeof obj.draftContext === "string" && obj.draftContext)) {
                  row.quickContext = true;
                  if (obj.quickTitle === true) row.quickTitle = true;
                }
              }
              // "" is an answer of its own: the task began with no hooks outside its files.
              if (typeof obj.hooksAtStart === "string" && /^(?:[0-9a-f]{64})?$/.test(obj.hooksAtStart)) row.hooksAtStart = obj.hooksAtStart;
              if (typeof obj.toolHeldBack === "boolean") row.toolHeldBack = obj.toolHeldBack;
              if (typeof obj.allowedChecks === "string" && /^[0-9a-f]{64}$/.test(obj.allowedChecks)) row.allowedChecks = obj.allowedChecks;
              const refused = fields(obj.lastCommitFailure);
              const checks = fields(refused?.checks);
              if (refused && limitedString(refused.at, 64) && limitedString(refused.reason, 4096) &&
                  (refused.step === "pre-commit" || refused.step === "commit-msg" || refused.step === "left-changed" || refused.step === "checks-changed" || refused.step === "other") &&
                  typeof refused.files === "number" && Number.isInteger(refused.files) && refused.files >= 0) {
                row.lastCommitFailure = {
                  at: refused.at, step: refused.step, reason: refused.reason, files: refused.files,
                  ...(typeof refused.output === "string" && refused.output ? { output: clipCommitOutput(refused.output) } : {}),
                  ...readKeptCommitFailure(refused),
                  ...(checks && typeof checks.stamp === "string" && /^[0-9a-f]{64}$/.test(checks.stamp) && Array.isArray(checks.files)
                    ? { checks: {
                        stamp: checks.stamp, files: checks.files.filter((file): file is string => typeof file === "string").slice(0, 400),
                        ...(Array.isArray(checks.lines) && checks.lines.length === checks.files.length && checks.lines.every((line) => typeof line === "string")
                          ? { lines: (checks.lines as string[]).map((line) => line.slice(0, 2000)) } : {}),
                      } } : {}),
                };
              }
              const commitSends = readCommitSends(obj.commitSends);
              if (commitSends) row.commitSends = commitSends;
              const outside = fields(obj.outsideMerge);
              if (outside && typeof outside.number === "number" && Number.isInteger(outside.number) && limitedString(outside.url, 1024) &&
                  typeof outside.missingCount === "number" && Number.isInteger(outside.missingCount) && outside.missingCount > 0 &&
                  Array.isArray(outside.missing)) {
                const missing: TaskOutsideMerge["missing"] = [];
                for (const item of outside.missing.slice(0, 20)) {
                  const commit = fields(item);
                  if (commit && limitedString(commit.sha, 64) && typeof commit.subject === "string") {
                    missing.push({ sha: commit.sha, subject: commit.subject.slice(0, 200) });
                  }
                }
                row.outsideMerge = { number: outside.number, url: outside.url, missingCount: outside.missingCount, missing };
              }
              if (obj.titleProtected === true) row.titleProtected = true;
              if (typeof obj.draftPrompt === "string") row.draftPrompt = obj.draftPrompt.slice(0, 32_768);
              if (obj.closing === true) row.closing = true;
              if (obj.creating === true) row.creating = true;
              if (obj.autoTitled === true) row.autoTitled = true;
              if (obj.needsHandoff === true) row.needsHandoff = true;
              if (Array.isArray(obj.linked)) {
                row.linked = obj.linked.filter((item): item is string => limitedString(item, 1024)).slice(0, 256);
              }
              if (Array.isArray(obj.seeded)) {
                row.seeded = obj.seeded.flatMap((item) => {
                  const seed = fields(item);
                  return limitedString(seed?.path, 1024) && limitedString(seed?.sha256, 64)
                    ? [{ path: seed.path, sha256: seed.sha256 }] : [];
                }).slice(0, 4000);
              }
              if (obj.plan !== undefined) {
                const plan = readPersistedPlanRun(obj.plan);
                if (plan) row.plan = plan;
                // A step lacks only its commit while the question or the refusal that says so is there.
                if (isCommitHold(row.lastCommitFailure) !== (waitingPlanStepIndex(row.plan) !== -1) || !row.lastCommitFailure) {
                  failUncommittedPlanStep(row.plan);
                }
              }
              if (obj.restartResumed === true) row.restartResumed = true;
              if (Array.isArray(obj.earlier)) {
                const earlier = obj.earlier.flatMap((item): ProjectChatEarlierSession[] => {
                  const entry = fields(item);
                  if (!entry || typeof entry.id !== "string" || !EARLIER_ID.test(entry.id) || !limitedString(entry.endedAt, 64) ||
                      typeof entry.messageCount !== "number" || !Number.isInteger(entry.messageCount) || entry.messageCount < 0) return [];
                  return [{
                    id: entry.id, endedAt: entry.endedAt, messageCount: entry.messageCount,
                    ...(limitedString(entry.model, 512) ? { model: entry.model } : {}),
                  }];
                }).slice(-MAX_EARLIER_SESSIONS);
                if (earlier.length) row.earlier = earlier;
              }
              if (obj.resumeOnRestart === "task" || (obj.resumeOnRestart === "plan" && row.plan)) {
                row.resumeOnRestart = obj.resumeOnRestart;
              }
              // A Bridge that was killed never got to mark the row: a plan saved as running says the same thing.
              if (row.plan && persistedPlanWasRunning(obj.plan) && row.kind !== "project-chat" && !row.draft &&
                  !row.landed && row.done !== true && !row.restartResumed) {
                row.resumeOnRestart = "plan";
              }
              map.set(key, row);
            }
            if (droppedRows > 0) {
              this._loadedCleanly = false;
              this._loadFault = `project-chat store skipped ${droppedRows} malformed row(s) on load`;
            } else {
              this._loadedCleanly = true;
              this._loadFault = null;
            }
          }
        }
      } catch {
        this._loadState = "error";
        this._loadedCleanly = false;
        this._loadFault = "project-chat store could not be parsed on load";
      }
    }

    this.index = map;

    // Seamless zero-loss migration: write every legacy session's transcript file first, and only strip
    // inline `messages` from `project-chat.json` once every per-session transcript write has succeeded.
    if (hasInlineMessages) {
      let allMigrated = true;
      for (const [key, messages] of legacyTranscripts) {
        if (messages.length === 0) continue;
        if (!this.trySaveMessages(key, messages)) {
          allMigrated = false;
        }
      }
      if (allMigrated) {
        if (!this.trySaveIndex()) {
          this.opts.log?.("[project-chat] migrated per-session transcripts, but could not rewrite project-chat.json index yet");
        }
      } else {
        this.opts.log?.("[project-chat] partial transcript migration: keeping inline messages in project-chat.json until next save");
      }
    }

    return map;
  }

  /** Read migration evidence without populating the live cache or rewriting a transcript. */
  readHistory(key: string): PersistedMessage[] {
    return this.transcriptCache.get(key)?.map(cloneMessage) ?? this.readTranscript(key).messages;
  }

  /** A transcript file's messages, and the requests it stands for. `missing`: there is no file. */
  private readTranscript(key: string): { messages: PersistedMessage[]; requests: KeptRequests; missing?: true } {
    const filePath = this.transcriptPath(key);
    try {
      const maxRead = Math.max(
        this.opts.maxSessionTranscriptBytes ?? MAX_SESSION_TRANSCRIPT_BYTES,
        MAX_SESSION_TRANSCRIPT_BYTES,
      );
      if (statSync(filePath).size <= maxRead) {
        const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
        const messages = parsePersistedMessages(raw);
        const kept = readRequestsEntry(raw);
        return { messages, requests: kept ? addRequests(kept, messages) : requestsOf(messages) };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { messages: [], requests: { later: [] }, missing: true };
    }
    // There was a conversation and it cannot be read, so what comes next is not how the task began.
    return { messages: [], requests: { openingLost: true, later: [] } };
  }

  /** What the person asked a task for: its opening request and the later ones, however long its conversation
   *  has become since. For a Grouped Plan Run, includes the brief of every step that ran (sequentially or in
   *  parallel, and for plans saved before this change) in step order ahead of any follow-up messages. */
  requests(key: string): KeptRequests {
    if (!this.requestsCache.has(key)) this.getMessages(key);
    const kept = this.requestsCache.get(key) ?? { later: [] };
    const plan = this.load().get(key)?.plan;
    if (!plan) return kept;
    const logged = new Set<number>();
    for (let i = 0; i < plan.steps.length; i++) {
      if (existsSync(this.stepLogPath(key, i))) logged.add(i);
    }
    return planRequests(kept, plan, logged);
  }

  /** Lazily reads and caches a session's transcript messages. Missing or corrupt files fall back to `[]`. */
  getMessages(key: string): PersistedMessage[] {
    this.load();
    const cached = this.transcriptCache.get(key);
    if (cached) return cached.map(cloneMessage);

    const { messages: loaded, requests, missing } = this.readTranscript(key);
    const row = this.index?.get(key);
    if (isTaskRow(key, row) && !this.requestsCache.has(key)) {
      // A row that counts messages had a transcript: without its file the beginning is gone too.
      this.requestsCache.set(key, missing && row?.messageCount ? { openingLost: true, later: [] } : requests);
    }
    const recovered = recoverOrphanedRunningTools(loaded);
    this.trackImageOrders(loaded);
    this.transcriptCache.set(key, loaded);
    if (recovered) {
      if (this.trySaveMessages(key, loaded)) {
        this.trySaveIndex();
      } else {
        this.opts.log?.("[project-chat] failed to persist recovered transcript");
      }
    }
    return loaded.map(cloneMessage);
  }

  /** Writes one session's transcript file atomically and updates its index summary fields in memory.
   *  Returns `false` if the transcript exceeds the per-session ceiling or cannot be written. */
  saveMessages(key: string, messages: readonly PersistedMessage[]): boolean {
    const row = this.load().get(key);
    // Noted before anything can be refused or cut: what the person asked is held whether or not this save goes through.
    const requests = isTaskRow(key, row)
      ? addRequests(this.requestsCache.get(key) ?? this.readTranscript(key).requests, messages) : undefined;
    if (requests) this.requestsCache.set(key, requests);
    const serialized = serializeTranscript(messages, {
      requests,
      ...(this.opts.maxSessionImageBytes !== undefined ? { maxImageBytes: this.opts.maxSessionImageBytes } : {}),
      ...(this.opts.maxSessionTranscriptBytes !== undefined ? { maxBytes: this.opts.maxSessionTranscriptBytes } : {}),
    });
    if (!serialized) return false;

    const { json, persisted } = serialized;
    const filePath = this.transcriptPath(key);
    if (json === "[]") {
      rmSync(filePath, { force: true });
    } else {
      atomicWriteFile(filePath, json);
    }

    this.trackImageOrders(persisted);
    this.transcriptCache.set(key, persisted);
    if (row) {
      const stats = summarizeMessages(persisted);
      row.messageCount = stats.messageCount;
      row.lastAssistantMessageId = stats.lastAssistantMessageId;
    }
    return true;
  }

  trySaveMessages(key: string, messages: readonly PersistedMessage[]): boolean {
    try {
      return this.saveMessages(key, messages);
    } catch {
      return false;
    }
  }

  /** Writes the lightweight metadata index (`project-chat.json`) atomically. Never includes `messages`. */
  saveIndex(): boolean {
    if (!this.index) return true;
    const maxIndex = this.opts.maxIndexBytes ?? MAX_INDEX_BYTES;
    refreshDraftWaits(this.index);
    const rows = Object.fromEntries(this.index);
    const json = JSON.stringify(rows);
    if (Buffer.byteLength(json) > maxIndex) return false;
    atomicWriteFile(this.indexPath, json);
    this.opts.onIndexSaved?.();
    // Keep `_loadedCleanly` strictly tied to startup load: a store that started from a missing, corrupt,
    // or partially dropped file never upgrades to `loadedCleanly` on save, so rowless sweeping stays fail-closed.
    return true;
  }

  trySaveIndex(): boolean {
    try {
      return this.saveIndex();
    } catch {
      return false;
    }
  }

  /** Removes a session from the index, persists the index, and deletes its per-session transcript file.
   *  If the index cannot be saved, restores the row in memory and leaves the transcript file intact. */
  deleteSession(key: string): boolean {
    const index = this.load();
    const previous = index.get(key);
    refreshDraftWaits(index);
    index.delete(key);
    if (!this.trySaveIndex()) {
      if (previous) index.set(key, previous);
      return false;
    }
    this.deleteTranscriptFile(key);
    return true;
  }

  /** Where a chat's earlier sessions are kept, one file each: `project-chat-earlier/<session>/<id>.json`. */
  earlierDir(key: string): string {
    return join(this.dataDir, EARLIER_DIR_NAME, transcriptFileName(key).replace(/\.json$/, ""));
  }

  /** Sets a transcript aside as an earlier session of its chat: written to its own file, then listed on the
   *  chat's row in memory (the caller saves the index). Returns undefined, with nothing listed, when the chat
   *  has no row, already lists the most it may, or the file cannot be written. */
  archiveEarlier(key: string, messages: readonly PersistedMessage[], model: string): ProjectChatEarlierSession | undefined {
    const row = this.load().get(key);
    if (!row || (row.earlier?.length ?? 0) >= MAX_EARLIER_SESSIONS) return undefined;
    const serialized = serializeTranscript(messages, {
      ...(this.opts.maxSessionImageBytes !== undefined ? { maxImageBytes: this.opts.maxSessionImageBytes } : {}),
      ...(this.opts.maxSessionTranscriptBytes !== undefined ? { maxBytes: this.opts.maxSessionTranscriptBytes } : {}),
    });
    if (!serialized) return undefined;
    const entry: ProjectChatEarlierSession = {
      id: randomUUID(), endedAt: new Date().toISOString(), messageCount: serialized.persisted.length, model,
    };
    try {
      atomicWriteFile(join(this.earlierDir(key), `${entry.id}.json`), serialized.json);
    } catch {
      return undefined;
    }
    row.earlier = [...(row.earlier ?? []), entry];
    return entry;
  }

  /** Takes back an earlier session whose Clear chat did not go through: the conversation it copied is
   *  still the chat's own, so only a duplicate is removed. The caller saves the index. */
  unarchiveEarlier(key: string, id: string): void {
    const row = this.load().get(key);
    if (!row?.earlier?.some((entry) => entry.id === id)) return;
    const rest = row.earlier.filter((entry) => entry.id !== id);
    if (rest.length) row.earlier = rest;
    else delete row.earlier;
    try { rmSync(join(this.earlierDir(key), `${id}.json`), { force: true }); } catch { /* A leftover copy is harmless. */ }
  }

  /** The messages of one earlier session the chat's row lists, or undefined when it lists no such session
   *  or its file cannot be read. Only a listed id is ever turned into a path. */
  readEarlier(key: string, id: string): PersistedMessage[] | undefined {
    if (!this.load().get(key)?.earlier?.some((entry) => entry.id === id)) return undefined;
    const filePath = join(this.earlierDir(key), `${id}.json`);
    try {
      const maxRead = Math.max(this.opts.maxSessionTranscriptBytes ?? MAX_SESSION_TRANSCRIPT_BYTES, MAX_SESSION_TRANSCRIPT_BYTES);
      if (statSync(filePath).size > maxRead) return undefined;
      return parsePersistedMessages(JSON.parse(readFileSync(filePath, "utf8")));
    } catch {
      return undefined;
    }
  }

  /** Deletes the per-session transcript file, its cache entry, the session's plan step logs and its earlier
   *  sessions (ignoring ENOENT). */
  deleteTranscriptFile(key: string): void {
    this.transcriptCache.delete(key);
    this.requestsCache.delete(key);
    this.deleteDraftFiles(key);
    try {
      rmSync(this.earlierDir(key), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the earlier sessions.
    }
    try {
      rmSync(this.transcriptPath(key), { force: true });
    } catch {
      // Best-effort cleanup of the transcript file.
    }
    try {
      rmSync(this.stepLogDir(key), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the step logs.
    }
  }

  /** Where a Grouped Plan Run keeps one file per step: `project-chat-step-logs/<session>/step-<index>.json`.
   *  The file is named by position, never by step id: an id may be `..` or differ from another only by case. */
  stepLogDir(key: string): string {
    return join(this.dataDir, STEP_LOGS_DIR_NAME, transcriptFileName(key).replace(/\.json$/, ""));
  }

  stepLogPath(key: string, stepIndex: number): string {
    return join(this.stepLogDir(key), `step-${stepIndex}.json`);
  }

  /** The saved log of one plan step as parsed JSON, or undefined when there is none that can be read. */
  readStepLog(key: string, stepIndex: number): unknown {
    const filePath = this.stepLogPath(key, stepIndex);
    try {
      if (statSync(filePath).size > MAX_STEP_LOG_BYTES) return undefined;
      return JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      return undefined;
    }
  }

  /** Writes one plan step's log atomically. Returns `false` when it is too large or cannot be written. */
  trySaveStepLog(key: string, stepIndex: number, log: unknown): boolean {
    try {
      const json = JSON.stringify(log);
      if (Buffer.byteLength(json) > MAX_STEP_LOG_BYTES) return false;
      atomicWriteFile(this.stepLogPath(key, stepIndex), json);
      return true;
    } catch {
      return false;
    }
  }
}
