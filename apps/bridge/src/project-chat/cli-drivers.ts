import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { ProjectChatPermission, ProjectChatPermissionDetail } from "../../../../shared/contracts/project-chat.js";
import { LOOK_ONLY_SERVER, runLookOnlyTool } from "../look-only/tools.js";
import { acpApproval, permissionDetail, toolApproval } from "./approval-prompt.js";
import { accessOf, acpAccessMode, CODEX_LOOK_ONLY_TOOLS, codexAccess, lookOnlyServer, type ToolAccess } from "./tool-access.js";
import type { TokenCounts } from "../../../../shared/contracts/diagnostics.js";
import { CodexTurnUsage, turnCounts } from "../usage/cli-usage.js";
import {
  GrokModelWindows, acpGaugeContext, claudeContextWindow, claudeRequestContext, codexContext, grokRequestContext,
  type ContextReading,
} from "../usage/context-usage.js";
import { addCounts } from "../usage/tokens.js";
import {
  ChatBackendError, ChatExitError, JsonRpcStdio, OutputTail, configureAcpModel, describeCliExit, fields, limitedString,
  sanitizeCliDiagnostic, spawnAcp, spawnClaude, spawnCodex, terminateChildProcess, type Fields,
} from "./acp.js";

/** Every Meridian CLI can chat: Claude over stream-json, Codex over app-server,
 *  and the other four over the Agent Client Protocol (`agy acp`, `grok agent stdio`, `opencode acp`, `muse acp`). */
export type ChatProvider = import("../../../../shared/contracts/project-settings.js").ProjectCli;
export const CHAT_PROVIDERS: readonly ChatProvider[] = ["claude", "codex", "antigravity", "grok", "opencode", "muse"];
export type AcpProvider = Exclude<ChatProvider, "claude" | "codex">;

export function isChatProvider(value: string): value is ChatProvider {
  return (CHAT_PROVIDERS as readonly string[]).includes(value);
}

export interface PreparedAttachment {
  name: string;
  mediaType: string;
  base64: string;
  /** Temp file on disk when the driver needs a path (non-image files, or Codex localImage). */
  path?: string | undefined;
}

export interface ChatDriverCallbacks {
  onUsage?(counts: TokenCounts): void;
  /** What the CLI last said about this session's context window (`usage/context-usage.ts`). It can arrive
   *  several times in a turn, once per model request, and outside one. */
  onContext?(reading: ContextReading): void;
  onMessageDelta(replyKey: string, text: string, mode: "append" | "replace", opts?: { synthetic?: boolean | undefined }): void;
  onToolCall(toolId: string, title: string, status: string, text: string, opts?: { append?: boolean | undefined; editPath?: string | undefined }): void;
  onPermission(req: {
    /** A short label for logs and the review's checks. It can be cut, so a person never decides on it when
     *  there is a `prompt`. */
    title: string;
    toolId?: string | undefined;
    toolKind?: string | undefined;
    command?: string | undefined;
    /** The tool as its CLI names it, and what it was given. */
    toolName?: string | undefined;
    input?: Record<string, unknown> | undefined;
    /** What the person is shown before answering: the request itself, uncut. */
    prompt?: { title: string; details: ProjectChatPermissionDetail[] } | undefined;
    options: ProjectChatPermission["options"];
    respond: (optionId: string | null) => void;
  }): void;
  onSessionId(sessionId: string): void;
  /** The CLI is gone. `reason` says why when it ended on its own (see `describeCliExit`). `resumeRefused`:
   *  it would not resume the session it was started with, so that session id is of no further use. */
  onClose(reason?: string | undefined, info?: { resumeRefused?: boolean | undefined }): void;
  /** The CLI began a turn nobody asked it for: Claude does when a background command or agent it left running
   *  ends, and when a mid-turn message reached it too late for the turn it was meant for. Called before
   *  anything of that turn is passed on, and only while no `send` is waiting for its answer. `ended` settles
   *  as `send` does. */
  onOwnTurn?(ended: Promise<TurnOutcome>): void;
  /** Whether automatic approval is on for this CLI right now. A driver can start a process long after it was
   *  made; `false` starts that one asking, whatever `ChatSpawnRequest.autoApprove` said when it was made. */
  autoApproves?(): boolean;
}

/** `cut-short`: the CLI did not say the model ended the reply itself (it ran out of tokens or requests, it
 *  refused, or it gave no reason at all). A chat shows such a reply like any other; nothing is published from it. */
export type TurnOutcome = "finished" | "interrupted" | "cut-short";

export interface ChatDriver {
  readonly provider: ChatProvider;
  readonly exited: Promise<void>;
  send(text: string, attachments: PreparedAttachment[]): Promise<TurnOutcome>;
  steer(text: string): Promise<void>;
  cancel(): void;
  setModel(modelId: string, effort?: string): Promise<void>;
  close(): void;
}

export interface ChatSpawnRequest {
  provider: ChatProvider;
  cwd: string;
  env: NodeJS.ProcessEnv;
  modelId: string;
  effort?: string | undefined;
  resumeId?: string | undefined;
  readOnly?: boolean | undefined;
  /**
   * False starts the CLI asking before everything it does (`ask` in tool-access.ts), and its requests go to
   * the person. Anything else is the no-prompt start every caller used to get.
   */
  autoApprove?: boolean | undefined;
}

export type ChatSpawnFn = (req: ChatSpawnRequest) => ChildProcessWithoutNullStreams;

export function parseProviderModel(fullId: string): { provider: ChatProvider; modelId: string } | null {
  const colon = fullId.indexOf(":");
  if (colon <= 0) return null;
  const provider = fullId.slice(0, colon);
  const modelId = fullId.slice(colon + 1);
  if (!isChatProvider(provider) || !modelId) return null;
  return { provider, modelId };
}

export function defaultSpawnCli(req: ChatSpawnRequest): ChildProcessWithoutNullStreams {
  if (req.provider === "claude") return spawnClaude(req.cwd, req.env, req.modelId, req.resumeId, req.readOnly, req.effort, req.autoApprove);
  if (req.provider === "codex") return spawnCodex(req.cwd, req.env);
  return spawnAcp(req.provider, req.cwd, req.env, accessOf(req));
}

const FRAME_BYTES = 12 * 1024 * 1024;
const PROMPT_WAIT_MS = 6 * 60 * 60_000;

/** A command on one line: when it is longer than that, its start and its end with a mark between them. */
function shortCommand(command: string, limit: number): string {
  const line = command.trim().replace(/\s+/g, " ");
  if (line.length <= limit) return line;
  const end = Math.floor(limit / 3);
  return `${line.slice(0, limit - end - 3)} … ${line.slice(-end)}`;
}

function formatToolTitle(name: string, input: Fields): string {
  const cmd = typeof input.command === "string" ? input.command : typeof input.CommandLine === "string" ? input.CommandLine : "";
  if (cmd) return `${name}: ${shortCommand(cmd, 140)}`;
  const url = typeof input.url === "string" ? input.url : "";
  if (url) return `${name}: ${shortCommand(url, 140)}`;
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : "";
  if (path) return `${name}: ${path}`;
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (pattern) return `${name}: ${pattern}`;
  const role = typeof input.Role === "string" ? input.Role.trim()
    : typeof input.subagent_type === "string" ? input.subagent_type.trim()
      : typeof input.name === "string" ? input.name.trim()
        : "";
  const desc = typeof input.description === "string" ? input.description.trim()
    : typeof input.Prompt === "string" ? input.Prompt.trim()
      : typeof input.prompt === "string" ? input.prompt.trim()
        : "";
  if (role && desc) return `${name}: ${role} — ${desc.split(/\r?\n/)[0]!.slice(0, 120)}`;
  if (role) return `${name}: ${role.split(/\r?\n/)[0]!.slice(0, 140)}`;
  if (desc) return `${name}: ${desc.split(/\r?\n/)[0]!.slice(0, 140)}`;
  return name;
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const item of value.slice(0, 32)) {
    const obj = fields(item);
    if (obj?.type === "text" && typeof obj.text === "string") parts.push(obj.text);
  }
  return parts.join("\n");
}

/** What a transcript shows for a command Codex ran: the inner command, when the whole of it is one shell
 *  started on one quoted command (`"...bash.exe" -lc "..."` on Windows). Anything before, after or around
 *  that is part of what ran, so such a command is shown as it is. */
export function cleanCodexShellCommand(command: string): string {
  const match = /^\s*(?:"[^"]*?[\\/]?(?:bash|zsh|sh|cmd|powershell|pwsh)(?:\.exe)?"|(?:[^\s"'&|;<>()$`]*[\\/])?(?:bash|zsh|sh|cmd|powershell|pwsh)(?:\.exe)?)\s+(?:-lc|-c|\/c|-Command)\s+(["'])([\s\S]*)\1\s*$/i.exec(command);
  if (!match) return command;
  const [, quote, inner] = match;
  // A quote of the same kind inside, not escaped, ends the quoted command early.
  return (quote === "'" ? /(?:^|[^\\])'/ : /(?:^|[^\\])"/).test(inner!) ? command : inner!;
}

/** Every file a Codex `fileChange` item touches, one per line, with what happens to it. */
function codexFileList(item: Fields | undefined): string {
  const changes: unknown[] = Array.isArray(item?.changes) ? item.changes : [];
  return changes.map((value) => {
    const change = fields(value);
    const kind = fields(change?.kind);
    const verb = kind?.type === "add" ? "Add" : kind?.type === "delete" ? "Delete" : "Change";
    const path = typeof change?.path === "string" ? change.path : "a file Codex did not name";
    return `${verb} ${path}${typeof kind?.move_path === "string" ? ` and move it to ${kind.move_path}` : ""}`;
  }).join("\n");
}

const CODEX_900K_WINDOW = 872_000;

/** Meridian's `-900k` Codex suffix is a launch config flag, never a provider model id (see runtime/src/harness/codex.rs). */
export function resolveCodexModel(modelId: string): { model: string; extended: boolean; fast?: boolean } {
  const base = modelId.replace(/@fast$/, "");
  const extended = /-900k$/i.test(base);
  return { model: base.replace(/-900k$/i, ""), extended, ...(base !== modelId ? { fast: true } : {}) };
}

/* ------------------------------------------------------------------ */
/*  Claude Code (stream-json bidirectional NDJSON)                     */
/* ------------------------------------------------------------------ */

/** Retrying without the session ID cannot add missing CLI capabilities. */
export class ClaudeReviewOptionsError extends ChatExitError {
  constructor() {
    super("Update Claude Code and try again. Read-only reviews and reviewer questions require --restricted and --permission-mode manual.");
  }
}

function rejectsReviewOptions(diagnostic: string): boolean {
  return /\b(?:unknown|unsupported|unrecognized|invalid) (?:option|flag|argument)s?:?\s+['"]?--(?:restricted|strict-mcp-config|tools|permission-mode)\b/i.test(diagnostic) ||
    (/\bmanual\b/i.test(diagnostic) && /(?:--permission-mode|\bpermission mode\b)/i.test(diagnostic) &&
      /\b(?:invalid|unsupported|unknown|not allowed|must be one of)\b/i.test(diagnostic));
}

/** How long Claude may stay silent when it owes a turn that has not begun. Its next turn begins within
 *  milliseconds of the last one's result, so this only ends a wait for something that is not coming. */
export const CLAUDE_OWED_TURN_MS = 60_000;

interface ClaudeTurn {
  resolve: (r: TurnOutcome) => void;
  reject: (e: Error) => void;
  interrupted: boolean;
}

/** The turn of a message Meridian sent. */
interface ClaudeSentTurn extends ClaudeTurn {
  /** The id the message was sent with. Claude names it on what answers the message. */
  id: string;
  /** Claude has begun on the message: in a turn of its own, or taken into the one that was running. */
  taken: boolean;
  /** Stop took the message out of Claude's queue before it was begun: no result will name it. */
  withdrawn: boolean;
}

/** Whether a frame says it belongs to the message with this id. */
function namesMessage(frame: Fields, id: string): boolean {
  return frame.user_message_uuid === id || (Array.isArray(frame.user_message_uuids) && frame.user_message_uuids.includes(id));
}

export class ClaudeDriver implements ChatDriver {
  readonly provider = "claude" as const;
  readonly exited: Promise<void>;
  private child: ChildProcessWithoutNullStreams | null = null;
  private childClosed: Promise<void> | undefined;
  private readonly pendingKills = new Set<Promise<void>>();
  private closed = false;
  private sessionId: string | undefined;
  private modelId: string;
  private currentTurn: ClaudeSentTurn | null = null;
  /** The turn Claude started by itself, while the caller follows it (`onOwnTurn`). */
  private ownTurn: ClaudeTurn | null = null;
  /** Claude's main loop is in a turn, whoever started it: its result has yet to come. */
  private working = false;
  /** This CLI says when it queues, begins and drops a message (`command_lifecycle`). */
  private reportsMessages = false;
  private owedTimer: ReturnType<typeof setTimeout> | null = null;
  private currentReplyKey = "";
  private streamedReplies = new Set<string>();
  private resolveExited!: () => void;
  /** The running process: whether it was started with `--resume`, whether it has sent any frame but a
   *  failed result, and whether it said it would not resume. */
  private launch = { resumed: false, spoke: false, refused: false };
  /** The latest main-loop request's context reading, the model that served it, and the window Claude last
   *  named for this session's model. */
  private contextRequest: ContextReading | null = null;
  private contextModel: string | undefined;
  private contextWindow: number | null = null;

  constructor(
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv,
    modelId: string,
    resumeId: string | undefined,
    private readonly spawnCli: ChatSpawnFn,
    private readonly cb: ChatDriverCallbacks,
    private readonly readOnly?: boolean,
    private effort?: string,
    private readonly autoApprove?: boolean,
  ) {
    this.modelId = modelId;
    this.sessionId = resumeId;
    this.exited = new Promise((resolve) => { this.resolveExited = resolve; });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.closed) throw new Error("Claude chat is closed.");
    if (this.child) return this.child;
    // The first message and the one after a model change start a process: the person may have chosen to be
    // asked since the chat was opened.
    const autoApprove = this.cb.autoApproves?.() === false ? false : this.autoApprove;
    const child = this.spawnCli({
      provider: "claude",
      cwd: this.cwd,
      env: this.env,
      modelId: this.modelId,
      effort: this.effort,
      resumeId: this.sessionId,
      ...(this.readOnly !== undefined ? { readOnly: this.readOnly } : {}),
      ...(autoApprove !== undefined ? { autoApprove } : {}),
    });
    this.child = child;
    const childClosed = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once("close", finish);
      child.once("error", () => { if (child.pid === undefined) finish(); });
    });
    this.childClosed = childClosed;
    let fragments: Buffer[] = [];
    let frameBytes = 0;
    const stderrTail = new OutputTail();
    this.launch = { resumed: Boolean(this.sessionId), spoke: false, refused: false };
    const launch = this.launch;
    const handleExit = (ended: { code?: number | null; signal?: string | null; spawnError?: string }) => {
      if (this.child !== child) return;
      this.child = null;
      this.childClosed = undefined;
      // A resumed process that ends with an error code without one frame of output, or after saying it has
      // no such session, never took the session up: starting it again with the same id would end the same
      // way. A process that could not be started, or was killed by a signal, says nothing about the
      // session, which is kept.
      const exitedWithError = ended.spawnError === undefined && typeof ended.code === "number" && ended.code !== 0;
      const diagnostic = describeCliExit("Claude", { ...ended, stderr: stderrTail.toString() });
      const failure = this.readOnly && !launch.spoke && exitedWithError && rejectsReviewOptions(diagnostic)
        ? new ClaudeReviewOptionsError()
        : new ChatExitError(diagnostic, launch.refused || (launch.resumed && !launch.spoke && exitedWithError));
      const { said, resumeRefused } = failure;
      this.dropTurns(failure);
      if (!this.closed) {
        this.closed = true;
        this.cb.onClose(said, { resumeRefused });
        void Promise.allSettled([...this.pendingKills]).finally(() => this.resolveExited());
      }
    };
    child.once("error", (error: unknown) => handleExit({ spawnError: error instanceof Error ? error.message : String(error) }));
    child.once("close", (code: number | null, signal: string | null) => handleExit({ code, signal }));
    child.stdin.on("error", () => this.killChild(child, childClosed));
    child.stderr.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => stderrTail.push(chunk));
    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      while (this.child === child && start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        frameBytes += end - start;
        if (frameBytes > FRAME_BYTES) { this.killChild(child, childClosed); return; }
        if (end > start) fragments.push(chunk.subarray(start, end));
        if (newline === -1) return;
        const line = Buffer.concat(fragments, frameBytes).toString("utf8").trim();
        fragments = [];
        frameBytes = 0;
        start = end + 1;
        if (!line.startsWith("{")) continue;
        let frame: Fields | undefined;
        try { frame = fields(JSON.parse(line)); } catch { continue; }
        if (frame) this.onFrame(child, frame);
      }
    });
    return child;
  }

  private killChild(child: ChildProcessWithoutNullStreams, childClosed?: Promise<void>): Promise<void> {
    const done = terminateChildProcess(child, childClosed);
    this.pendingKills.add(done);
    void done.finally(() => this.pendingKills.delete(done));
    return done;
  }

  private write(child: ChildProcessWithoutNullStreams, frame: Fields): void {
    if (this.child !== child || !child.stdin.writable) return;
    child.stdin.write(JSON.stringify(frame) + "\n");
  }

  /** The process is gone or let go of: whatever was waiting for its answer gets none. */
  private dropTurns(error: Error): void {
    this.clearOwed();
    this.working = false;
    const turns = [this.currentTurn, this.ownTurn];
    this.currentTurn = null;
    this.ownTurn = null;
    for (const turn of turns) turn?.reject(error);
  }

  private clearOwed(): void {
    if (this.owedTimer) clearTimeout(this.owedTimer);
    this.owedTimer = null;
  }

  /** Nothing is running and something is still waited for. If Claude begins nothing, the wait ends: a turn
   *  never hangs on a result that is not coming. What Claude says after that opens a turn of its own. */
  private expectTurn(): void {
    this.clearOwed();
    this.owedTimer = setTimeout(() => {
      this.owedTimer = null;
      const { currentTurn: sent, ownTurn: own } = this;
      this.currentTurn = null;
      this.ownTurn = null;
      sent?.resolve(sent.interrupted ? "interrupted" : "cut-short");
      own?.resolve(own.interrupted ? "interrupted" : "finished");
    }, CLAUDE_OWED_TURN_MS);
    this.owedTimer.unref();
  }

  /** Follows whose turn is running, before the frame itself is passed on. */
  private noteTurn(frame: Fields): void {
    const sent = this.currentTurn;
    if (sent && namesMessage(frame, sent.id)) sent.taken = true;
    const { type } = frame;
    // A subagent's frames (`parent_tool_use_id`) can come while the main loop is at rest.
    const main = frame.parent_tool_use_id === null || frame.parent_tool_use_id === undefined;
    const init = type === "system" && frame.subtype === "init";
    const speaks = main && (type === "assistant" || (type === "stream_event" && fields(frame.event)?.type === "message_start"));
    const asks = type === "control_request" && fields(frame.request)?.subtype === "can_use_tool";
    if (init || speaks) {
      this.working = true;
      this.clearOwed();
    }
    if ((init || speaks || asks) && !sent && !this.ownTurn && this.cb.onOwnTurn) {
      const ended = new Promise<TurnOutcome>((resolve, reject) => { this.ownTurn = { resolve, reject, interrupted: false }; });
      ended.catch(() => {});
      this.cb.onOwnTurn(ended);
      if (init) this.expectTurn();
    }
    // A background agent asked for something and all background work has since ended: Claude reports on it
    // in a turn, which begins at once or not at all.
    if (type === "system" && frame.subtype === "background_tasks_changed" && Array.isArray(frame.tasks) && !frame.tasks.length &&
        this.ownTurn && !this.working) this.expectTurn();
  }

  /** What Claude says about a message in its queue. */
  private onMessageState(child: ChildProcessWithoutNullStreams, frame: Fields): void {
    this.reportsMessages = true;
    const sent = this.currentTurn;
    if (!sent || frame.command_uuid !== sent.id) return;
    if (frame.state === "started") {
      sent.taken = true;
      this.clearOwed();
      // Stop reached a CLI that cannot withdraw a queued message, and it has now begun on it.
      if (sent.interrupted) this.interrupt(child);
    } else if (frame.state === "cancelled") {
      sent.withdrawn = true;
      if (this.working) return;
      this.currentTurn = null;
      this.clearOwed();
      sent.resolve("interrupted");
    }
  }

  /** Whether a result ends the turn of the message Meridian sent. Claude starts turns by itself (a background
   *  command's notice) and each ends with a result too. A message that arrives during such a turn is taken
   *  into it, and then the one result, which still says `origin: task-notification`, answers both: so what
   *  the result names decides, and its origin only when it names nothing. */
  private answersSent(frame: Fields, sent: ClaudeSentTurn): boolean {
    if (sent.withdrawn) return true;
    if (Array.isArray(frame.user_message_uuids) && frame.user_message_uuids.length) return namesMessage(frame, sent.id);
    const origin = fields(frame.origin)?.kind;
    if (typeof origin !== "string" || origin === "human") return true;
    return sent.taken || (sent.interrupted && !this.reportsMessages);
  }

  private onFrame(child: ChildProcessWithoutNullStreams, frame: Fields): void {
    const type = frame.type;
    // About the message queue only: it says nothing about whether the session was resumed.
    if (type === "command_lifecycle") {
      this.onMessageState(child, frame);
      return;
    }
    if (type !== "result") {
      this.launch.spoke = true;
      this.noteTurn(frame);
    }
    if (type === "system" && frame.subtype === "init" && limitedString(frame.session_id, 256)) {
      this.sessionId = frame.session_id;
      this.cb.onSessionId(frame.session_id);
      return;
    }
    if (type === "stream_event") {
      const event = fields(frame.event);
      if (!event) return;
      if (event.type === "message_start") {
        const msg = fields(event.message);
        this.currentReplyKey = limitedString(msg?.id, 256) ? msg.id : randomUUID();
        return;
      }
      if (event.type === "content_block_start") {
        const block = fields(event.content_block);
        if (block?.type === "tool_use" && limitedString(block.id, 256) && limitedString(block.name, 256)) {
          this.cb.onToolCall(block.id, block.name, "running", "");
        }
        return;
      }
      if (event.type === "content_block_delta") {
        const delta = fields(event.delta);
        if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          const key = limitedString(frame.api_message_id, 256) ? frame.api_message_id : (this.currentReplyKey || randomUUID());
          this.currentReplyKey = key;
          this.streamedReplies.add(key);
          this.cb.onMessageDelta(key, delta.text, "append");
        }
      }
      return;
    }
    if (type === "assistant") {
      const msg = fields(frame.message);
      const content = Array.isArray(msg?.content) ? msg.content : [];
      const msgId = limitedString(msg?.id, 256) ? msg.id : randomUUID();
      const synthetic =
        msg?.model === "<synthetic>" ||
        frame.is_api_error_message === true ||
        frame.isApiErrorMessage === true ||
        typeof frame.error === "string";
      // A subagent's request (`parent_tool_use_id`) fills the subagent's window, not this session's.
      if (frame.parent_tool_use_id === null || frame.parent_tool_use_id === undefined) {
        const reading = claudeRequestContext(msg?.usage, this.contextWindow);
        if (reading) {
          this.contextRequest = reading;
          this.contextModel = limitedString(msg?.model, 256) ? msg.model : undefined;
          this.cb.onContext?.(reading);
        }
      }
      for (const raw of content) {
        const block = fields(raw);
        if (!block) continue;
        if (block.type === "tool_use" && limitedString(block.id, 256) && limitedString(block.name, 256)) {
          const input = fields(block.input) ?? {};
          const title = formatToolTitle(block.name, input);
          const start = block.name === "Bash" && typeof input.command === "string"
            ? `$ ${input.command}`
            : typeof input.prompt === "string" && (block.name === "Agent" || block.name === "Task")
              ? input.prompt
              : "";
          const isEdit = block.name === "Edit" || block.name === "Write" || block.name === "MultiEdit";
          const editPath = isEdit && limitedString(input.file_path, 4096) ? input.file_path : undefined;
          this.cb.onToolCall(block.id, title, "running", start, { editPath });
        } else if (block.type === "text" && typeof block.text === "string" && block.text && !this.streamedReplies.has(msgId)) {
          this.cb.onMessageDelta(msgId, block.text, "replace", synthetic ? { synthetic: true } : undefined);
        }
      }
      return;
    }
    if (type === "user") {
      const msg = fields(frame.message);
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const raw of content) {
        const block = fields(raw);
        if (block?.type === "tool_result" && limitedString(block.tool_use_id, 256)) {
          const text = extractTextContent(block.content);
          this.cb.onToolCall(block.tool_use_id, "", block.is_error ? "failed" : "completed", text);
        }
      }
      return;
    }
    if (type === "control_request" && limitedString(frame.request_id, 256)) {
      const requestId = frame.request_id;
      const req = fields(frame.request);
      if (req?.subtype === "can_use_tool") {
        const toolName = limitedString(req.tool_name, 256) ? req.tool_name : "Tool";
        const input = fields(req.input) ?? {};
        const title = formatToolTitle(toolName, input);
        const command = typeof input.command === "string"
          ? input.command
          : typeof input.CommandLine === "string"
            ? input.CommandLine
            : undefined;
        const toolKind = /^(?:Write|Edit|MultiEdit|NotebookEdit|DeleteFile|FileWrite|FileEdit)$/i.test(toolName)
          ? "edit"
          : /^(?:(?:Enter|Exit)PlanMode|(?:enter|exit)_plan_mode)$/i.test(toolName)
            ? "switch_mode"
            : undefined;
        this.cb.onPermission({
          title,
          ...(limitedString(req.tool_use_id, 256) ? { toolId: req.tool_use_id } : {}),
          toolKind,
          command,
          toolName,
          input,
          prompt: toolApproval(toolName, input),
          options: [
            { id: "allow", label: "Allow once", kind: "allow_once" },
            { id: "deny", label: "Deny", kind: "reject_once" },
          ],
          respond: (optionId) => {
            const response = optionId === "allow"
              ? { behavior: "allow", updatedInput: input }
              : { behavior: "deny", message: this.readOnly
                  ? `Denied by Meridian: a review may only look. Carry on with the ${LOOK_ONLY_SERVER} tools and finish what you were asked for in text, without requesting plan approval.`
                  : optionId === null ? "Denied by Meridian." : "Denied by user." };
            this.write(child, { type: "control_response", response: { subtype: "success", request_id: requestId, response } });
          },
        });
      } else {
        this.write(child, { type: "control_response", response: { subtype: "error", request_id: requestId, error: "Unsupported control request." } });
      }
      return;
    }
    if (type === "result") {
      // What Claude says went wrong: its result sentence, else the errors it lists (a start-up failure
      // such as "No conversation found with session ID: ..." has no result sentence).
      const failed = frame.is_error === true;
      const listed = Array.isArray(frame.errors)
        ? frame.errors.filter((entry): entry is string => typeof entry === "string" && Boolean(entry)).slice(0, 4).join(" ")
        : "";
      const said = failed
        ? sanitizeCliDiagnostic(typeof frame.result === "string" && frame.result ? frame.result : listed)
        : "";
      const unsupported = this.readOnly && !this.launch.spoke && rejectsReviewOptions(said);
      // Claude answers a `--resume` it cannot honour with a failed result before any other frame, then exits.
      const refused = failed && !unsupported && this.launch.resumed && !this.launch.spoke &&
        (limitedString(frame.startup_failure_reason, 256) || /no conversation found/i.test(said));
      if (refused) {
        this.launch.refused = true;
      } else if (!unsupported && limitedString(frame.session_id, 256)) {
        // A refused resume names the session it was asked for: that id is not this conversation's any more.
        this.sessionId = frame.session_id;
        this.cb.onSessionId(frame.session_id);
      }
      // Any other result, failed or not, is the process speaking about something else (a quota, a sign-in):
      // its exit afterwards is not a refused resume.
      if (!refused) this.launch.spoke = true;
      this.working = false;
      this.clearOwed();
      this.streamedReplies.clear();
      const sent = this.currentTurn;
      const answered = sent !== null && this.answersSent(frame, sent);
      const own = this.ownTurn;
      this.ownTurn = null;
      if (answered) this.currentTurn = null;
      else if (sent) this.expectTurn();
      // In streaming input mode result.usage is per turn, whoever started it. modelUsage is session-wide.
      const usage = turnCounts(frame.usage);
      // A result with no turn open repeats one already counted; a notice that asked the model nothing used nothing.
      if (usage && !refused && (answered || ((sent || own) && usage.total !== 0))) this.cb.onUsage?.(usage);
      // Claude names the model's window only here, when the reply ends: the request it belongs to came earlier.
      const window = refused ? null : claudeContextWindow(frame.modelUsage, this.contextModel);
      if (window !== null) {
        this.contextWindow = window;
        if (this.contextRequest) this.cb.onContext?.({ ...this.contextRequest, window });
      }
      for (const turn of [answered ? sent : null, own]) {
        if (!turn) continue;
        if (failed && !turn.interrupted) {
          const reason = said || "Claude turn failed.";
          if (unsupported) turn.reject(new ClaudeReviewOptionsError());
          else turn.reject(refused ? new ChatExitError(reason, true) : new ChatBackendError(reason, {
            // How Claude classifies an API refusal: a lapsed subscription is 403 `oauth_not_allowed_for_organization`.
            status: typeof frame.api_error_status === "number" ? frame.api_error_status : undefined,
            code: limitedString(frame.api_error_code, 128) ? frame.api_error_code : undefined,
            type: limitedString(frame.api_error_type, 128) ? frame.api_error_type : undefined,
          }));
        } else {
          const incomplete = this.readOnly && typeof frame.stop_reason === "string" && frame.stop_reason !== "end_turn";
          turn.resolve(turn.interrupted ? "interrupted" : incomplete ? "cut-short" : "finished");
        }
      }
    }
  }

  async send(text: string, attachments: PreparedAttachment[]): Promise<"finished" | "interrupted" | "cut-short"> {
    const child = this.ensureChild();
    let content: unknown = text;
    if (attachments.length) {
      const blocks: Fields[] = [];
      if (text) blocks.push({ type: "text", text });
      for (const att of attachments) {
        if (att.mediaType.startsWith("image/")) {
          blocks.push({ type: "image", source: { type: "base64", media_type: att.mediaType, data: att.base64 } });
        } else if (att.path) {
          blocks.push({ type: "text", text: `Attached file "${att.name}" (${att.mediaType}): ${att.path}` });
        }
      }
      content = blocks;
    }
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      this.currentTurn = { id, resolve, reject, interrupted: false, taken: false, withdrawn: false };
      this.write(child, { type: "user", uuid: id, message: { role: "user", content } });
    });
  }

  async steer(text: string): Promise<void> {
    if (!this.child || !(this.currentTurn ?? this.ownTurn)) throw new Error("No active Claude turn.");
    // Named too, so the result of a turn this message ends up in is never read as another message's.
    this.write(this.child, { type: "user", uuid: randomUUID(), message: { role: "user", content: text } });
  }

  cancel(): void {
    const turn = this.currentTurn ?? this.ownTurn;
    if (!this.child || !turn) return;
    turn.interrupted = true;
    this.interrupt(this.child);
    // A turn Claude started may have ended or not have begun: then the interrupt is answered with nothing.
    if (turn === this.ownTurn) this.expectTurn();
  }

  /** Stops what is running. `cancel_queued` drops the messages still waiting behind it as well: without it
   *  Claude goes on to the next one after the person pressed Stop. An older CLI ignores the field. */
  private interrupt(child: ChildProcessWithoutNullStreams): void {
    this.write(child, {
      type: "control_request",
      request_id: randomUUID(),
      request: { subtype: "interrupt", cancel_queued: true },
    });
  }

  async setModel(modelId: string, effort?: string): Promise<void> {
    // Another model has another window, which the next reply's result names. The last request was the old
    // model's: it must not be sent again paired with the new model's window.
    if (modelId !== this.modelId) {
      this.contextWindow = null;
      this.contextRequest = null;
      this.contextModel = undefined;
    }
    this.modelId = modelId;
    this.effort = effort;
    // Restart idle child so the next turn launches with --model <modelId> --resume <sessionId>.
    const old = this.child;
    const oldClosed = this.childClosed;
    if (old) {
      this.child = null;
      this.childClosed = undefined;
      this.dropTurns(new Error("Claude's model was changed."));
      void this.killChild(old, oldClosed);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const old = this.child;
    const oldClosed = this.childClosed;
    this.child = null;
    this.childClosed = undefined;
    this.dropTurns(new Error("Claude chat closed."));
    if (old) {
      this.killChild(old, oldClosed);
    }
    // Exited means every spawned process tree is gone: Windows keeps its working folder locked until then.
    void Promise.allSettled([...this.pendingKills]).finally(() => this.resolveExited());
  }
}

/* ------------------------------------------------------------------ */
/*  Codex (codex app-server --stdio JSON-RPC 2.0)                      */
/* ------------------------------------------------------------------ */

export class CodexDriver implements ChatDriver {
  private readonly usage = new CodexTurnUsage();
  readonly provider = "codex" as const;
  readonly exited: Promise<void>;
  private readonly rpc: JsonRpcStdio;
  private readonly cwd: string;
  private threadId = "";
  private modelId: string;
  private extended: boolean;
  private effort: string | undefined;
  private access: ToolAccess = "auto";
  /** The person's own servers, which a review does without. */
  private servers: string[] = [];
  private activeTurn: { turnId: string; resolve: (r: "finished" | "interrupted") => void; reject: (e: Error) => void; interrupted: boolean } | null = null;
  private streamedReplies = new Set<string>();
  /** Commands and edits that started and have not finished. An approval request for an edit names only the
   *  item; the files are in the item itself, which Codex announces first. */
  private readonly openItems = new Map<string, Fields>();

  private constructor(
    child: ChildProcessWithoutNullStreams,
    cwd: string,
    modelId: string,
    private readonly cb: ChatDriverCallbacks,
  ) {
    this.cwd = cwd;
    this.modelId = modelId;
    this.extended = resolveCodexModel(modelId).extended;
    this.rpc = new JsonRpcStdio(
      child,
      (method, params) => this.onNotification(method, params),
      (id, method, params) => this.onRequest(id, method, params),
      (exit) => {
        if (this.activeTurn) {
          const turn = this.activeTurn;
          this.activeTurn = null;
          turn.reject(exit ?? new Error("Codex connection closed."));
        }
        this.cb.onClose(exit?.said || "Codex connection closed.");
      },
      "Codex",
    );
    this.exited = this.rpc.exited;
  }

  static async create(
    cwd: string,
    env: NodeJS.ProcessEnv,
    modelId: string,
    resumeId: string | undefined,
    spawnCli: ChatSpawnFn,
    cb: ChatDriverCallbacks,
    readOnly?: boolean,
    effort?: string,
    autoApprove?: boolean,
  ): Promise<CodexDriver> {
    const child = spawnCli({
      provider: "codex",
      ...(effort ? { effort } : {}),
      cwd,
      env,
      modelId,
      resumeId,
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(autoApprove !== undefined ? { autoApprove } : {}),
    });
    const driver = new CodexDriver(child, cwd, modelId, cb);
    driver.effort = effort;
    driver.access = accessOf({ readOnly, autoApprove });
    try {
      await driver.rpc.request("initialize", {
        clientInfo: { name: "meridian", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      driver.rpc.notify("initialized", {});
      if (driver.access === "look") {
        const read = fields(await driver.rpc.request("config/read", { cwd, includeLayers: false }).catch(() => {
          throw new ChatBackendError("Codex could not say which servers it starts, so the review was not started. Update Codex and try again.");
        }));
        driver.servers = Object.keys(fields(fields(read?.config)?.mcp_servers) ?? {});
      }
      const resolved = resolveCodexModel(modelId);
      const threadBase = driver.threadFields(resolved);
      let threadRes: Fields | undefined;
      if (resumeId) {
        try {
          threadRes = fields(await driver.rpc.request("thread/resume", { threadId: resumeId, ...threadBase }));
        } catch {
          threadRes = undefined;
        }
      }
      if (!threadRes) {
        threadRes = fields(await driver.rpc.request("thread/start", {
          ...threadBase, ...(driver.access === "look" ? { environments: [], dynamicTools: CODEX_LOOK_ONLY_TOOLS } : {}),
        }));
      }
      const thread = fields(threadRes?.thread);
      if (!limitedString(thread?.id, 256)) throw new Error("Codex did not return a thread id.");
      driver.threadId = thread.id;
      cb.onSessionId(thread.id);
      return driver;
    } catch (error) {
      driver.close();
      await driver.exited.catch(() => {});
      throw error;
    }
  }

  private onNotification(method: string, params: Fields): void {
    if (method === "thread/tokenUsage/updated") {
      if (params.threadId !== this.threadId) return;
      const reading = codexContext(params.tokenUsage);
      if (reading) this.cb.onContext?.(reading);
      if (!limitedString(params.turnId, 256)) return;
      if (this.activeTurn?.turnId && this.activeTurn.turnId !== params.turnId) return;
      this.usage.update(params.turnId, params.tokenUsage, !!this.activeTurn);
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (limitedString(params.itemId, 256) && typeof params.delta === "string" && params.delta) {
        this.streamedReplies.add(params.itemId);
        this.cb.onMessageDelta(params.itemId, params.delta, "append");
      }
      return;
    }
    if (method === "item/commandExecution/outputDelta") {
      if (limitedString(params.itemId, 256) && typeof params.delta === "string" && params.delta) {
        this.cb.onToolCall(params.itemId, "", "running", params.delta, { append: true });
      }
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = fields(params.item);
      if (!item || !limitedString(item.id, 256)) return;
      const done = method === "item/completed";
      if (done) this.openItems.delete(item.id);
      else if (item.type === "commandExecution" || item.type === "fileChange") this.openItems.set(item.id, item);
      if (item.type === "agentMessage" && done && typeof item.text === "string" && item.text && !this.streamedReplies.has(item.id)) {
        this.cb.onMessageDelta(item.id, item.text, "replace");
      } else if (item.type === "commandExecution") {
        const cmd = typeof item.command === "string" ? cleanCodexShellCommand(item.command) : "command";
        const title = `shell: ${shortCommand(cmd, 140)}`;
        if (!done) {
          this.cb.onToolCall(item.id, title, "running", `$ ${cmd}`);
        } else {
          const status = item.status === "failed" || item.status === "declined" ? "failed" : "completed";
          const exit = typeof item.exitCode === "number" && item.exitCode !== 0 ? `\n[exit ${item.exitCode}]` : "";
          const out = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
          this.cb.onToolCall(item.id, title, status, `$ ${cmd}${out ? "\n" + out.trimEnd() : ""}${exit}`);
        }
      } else if (item.type === "fileChange") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes.map((c) => fields(c)?.path).filter((p): p is string => typeof p === "string");
        const title = paths.length ? `edit: ${paths.join(", ").slice(0, 140)}` : "edit files";
        const diffs = changes.map((c) => fields(c)?.diff).filter((d): d is string => typeof d === "string").join("\n");
        const status = !done ? "running" : (item.status === "failed" || item.status === "declined" ? "failed" : "completed");
        this.cb.onToolCall(item.id, title, status, diffs);
      } else if (item.type === "mcpToolCall") {
        const title = `${typeof item.server === "string" ? item.server : "mcp"}: ${typeof item.tool === "string" ? item.tool : "call"}`;
        const status = !done ? "running" : (item.status === "failed" ? "failed" : "completed");
        this.cb.onToolCall(item.id, title, status, "");
      }
      return;
    }
    if (method === "turn/completed") {
      const turnObj = fields(params.turn);
      const turn = this.activeTurn;
      if (!turn) return;
      if (params.threadId && params.threadId !== this.threadId) return;
      if (turn.turnId && turnObj?.id && turnObj.id !== turn.turnId) return;
      this.activeTurn = null;
      const usage = this.usage.finish(turnObj?.id ?? turn.turnId) ?? turnCounts(turnObj?.usage);
      if (usage) this.cb.onUsage?.(usage);
      this.streamedReplies.clear();
      this.openItems.clear();
      const status = turnObj?.status;
      if (status === "failed" && !turn.interrupted) {
        const errObj = fields(turnObj?.error);
        const message = typeof errObj?.message === "string" ? sanitizeCliDiagnostic(errObj.message) : "";
        // Codex names the kind of failure in `codexErrorInfo`: a word, or an object keyed by it that can
        // carry the HTTP status.
        const info = errObj?.codexErrorInfo ?? errObj?.codex_error_info;
        const infoFields = fields(info);
        const code = typeof info === "string" ? info : infoFields ? Object.keys(infoFields)[0] : undefined;
        const inner = infoFields && code ? fields(infoFields[code]) : undefined;
        const status = inner?.httpStatusCode ?? inner?.http_status_code;
        turn.reject(new ChatBackendError(message || "Codex turn failed.", {
          code: limitedString(code, 128) ? code : undefined,
          status: typeof status === "number" ? status : undefined,
        }));
        return;
      }
      turn.resolve(turn.interrupted || status === "interrupted" ? "interrupted" : "finished");
    }
  }

  /** Everything an approval would allow, as Codex sent it: the command with the shell it is wrapped in (which
   *  `cleanCodexShellCommand` drops along with whatever precedes it), or every file, and any wider access.
   *  What Codex left out is said, never passed over. */
  private approvalPrompt(isCmd: boolean, params: Fields): { title: string; details: ProjectChatPermissionDetail[] } {
    const item = typeof params.itemId === "string" ? this.openItems.get(params.itemId) : undefined;
    const details: ProjectChatPermissionDetail[] = [];
    const add = (label: string, value: unknown) => {
      if (value !== undefined && value !== null && value !== "") details.push(permissionDetail(label, value));
    };
    if (isCmd) {
      add("Command", params.command || item?.command || "Codex did not say which command.");
      add("Folder", params.cwd || item?.cwd);
    } else {
      add("Files", codexFileList(item) || "Codex did not say which files.");
    }
    add("Also asks to write anywhere in", params.grantRoot);
    add("Also asks for this access", params.additionalPermissions);
    add("Network access", params.networkApprovalContext);
    add("Codex's reason", params.reason);
    return { title: isCmd ? "Codex asks to run a command" : "Codex asks to change files", details };
  }

  private onRequest(id: number | string, method: string, params: Fields): void {
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const isCmd = method === "item/commandExecution/requestApproval";
      const cmd = typeof params.command === "string" ? cleanCodexShellCommand(params.command) : "";
      const reason = typeof params.reason === "string" ? params.reason : "";
      const title = isCmd ? (cmd ? `Run: ${shortCommand(cmd, 200)}` : reason || "Approve command") : (reason || "Approve file edit");
      const toolId = limitedString(params.itemId, 256) ? params.itemId : undefined;
      const toolKind = isCmd ? "execute" : "edit";
      this.cb.onPermission({
        title,
        toolId,
        toolKind,
        command: isCmd && cmd ? cmd : undefined,
        prompt: this.approvalPrompt(isCmd, params),
        options: [
          { id: "accept", label: "Allow once", kind: "allow_once" },
          { id: "acceptForSession", label: "Allow for session", kind: "allow_always" },
          { id: "decline", label: "Deny", kind: "reject_once" },
        ],
        respond: (optionId) => {
          this.rpc.respond(id, { decision: optionId ?? "cancel" });
        },
      });
      return;
    }
    if (method === "item/tool/call" && this.access === "look" && params.threadId === this.threadId) {
      const name = limitedString(params.tool, 100) ? params.tool : "";
      const callId = limitedString(params.callId, 256) ? params.callId : name;
      this.cb.onToolCall(callId, formatToolTitle(name, fields(params.arguments) ?? {}), "running", "");
      void runLookOnlyTool(this.cwd, name, params.arguments).then(({ text, failed }) => {
        this.cb.onToolCall(callId, "", failed ? "failed" : "completed", text);
        this.rpc.respond(id, { contentItems: [{ type: "inputText", text }], success: !failed });
      });
      return;
    }
    this.rpc.respondError(id, -32601, "Unsupported Codex callback.");
  }

  async send(text: string, attachments: PreparedAttachment[]): Promise<"finished" | "interrupted"> {
    const input: Fields[] = [];
    if (text) input.push({ type: "text", text });
    for (const att of attachments) {
      if (att.mediaType.startsWith("image/") && att.path) {
        input.push({ type: "localImage", path: att.path });
      } else if (att.path) {
        input.push({ type: "text", text: `Attached file "${att.name}" (${att.mediaType}): ${att.path}` });
      }
    }
    const done = new Promise<"finished" | "interrupted">((resolve, reject) => {
      this.activeTurn = { turnId: "", resolve, reject, interrupted: false };
    });
    const resolved = resolveCodexModel(this.modelId);
    // Either RPC rejection or process exit may arrive first. Observe both promises,
    // including when the server refuses a model/effort before assigning a turn id.
    void done.catch(() => {});
    const res = fields(await this.rpc.request("turn/start", {
      threadId: this.threadId, input, model: resolved.model, effort: this.effort,
      // Never persist a billed tier on the thread. Ordinary turns keep their previous behavior.
      ...(resolved.fast ? { serviceTierForTurn: "priority" } : {}),
      // No environment is no shell, whatever the thread was opened with.
      ...(this.access === "look" ? { environments: [] } : {}),
    }).catch((error: unknown) => {
      this.activeTurn = null;
      throw error;
    }));
    const turnObj = fields(res?.turn);
    if (this.activeTurn && limitedString(turnObj?.id, 256)) {
      this.activeTurn.turnId = turnObj.id;
      if (this.activeTurn.interrupted) {
        void this.rpc.request("turn/interrupt", {
          threadId: this.threadId,
          turnId: turnObj.id,
        }).catch(() => {});
      }
    }
    return done;
  }

  async steer(text: string): Promise<void> {
    if (!this.activeTurn?.turnId) throw new Error("No active Codex turn.");
    await this.rpc.request("turn/steer", {
      threadId: this.threadId,
      expectedTurnId: this.activeTurn.turnId,
      input: [{ type: "text", text }],
    });
  }

  cancel(): void {
    if (!this.activeTurn) return;
    this.activeTurn.interrupted = true;
    if (!this.activeTurn.turnId) return;
    void this.rpc.request("turn/interrupt", {
      threadId: this.threadId,
      turnId: this.activeTurn.turnId,
    }).catch(() => {});
  }

  /** What every start and reopening of the thread says: the folder, the model, and what Codex may do by itself. */
  private threadFields(resolved: { model: string; extended: boolean }): Fields {
    const { thread, config } = codexAccess(this.access, this.cwd, this.servers);
    const settings = { ...config, ...(resolved.extended ? { model_context_window: CODEX_900K_WINDOW } : {}) };
    return { cwd: this.cwd, ...thread, model: resolved.model, ...(Object.keys(settings).length ? { config: settings } : {}) };
  }

  async setModel(modelId: string, effort?: string): Promise<void> {
    const next = resolveCodexModel(modelId);
    const windowChanged = next.extended !== this.extended;
    if (windowChanged && this.threadId) {
      await this.rpc.request("thread/resume", {
        threadId: this.threadId,
        ...this.threadFields(next),
      });
    }
    this.modelId = modelId;
    this.extended = next.extended;
    this.effort = effort;
  }

  close(): void {
    this.rpc.close();
  }
}

/* ------------------------------------------------------------------ */
/*  Agent Client Protocol: Antigravity, Grok, OpenCode, Muse           */
/* ------------------------------------------------------------------ */

const ACP_LABELS: Record<AcpProvider, string> = {
  antigravity: "Antigravity", grok: "Grok", opencode: "OpenCode", muse: "Muse",
};
/** Each CLI names its "never ask" mode differently; the first one it accepts wins. Used only with automatic approval. */
const ACP_MODES: Record<AcpProvider, readonly string[]> = {
  antigravity: ["auto"],
  grok: ["always-approve", "alwaysApprove", "auto", "yolo"],
  opencode: ["build"],
  muse: ["allowAll"],
};

/** The fields a message about a tool call carries a value for: a later one names only what changed. */
function given(call: Fields): Fields {
  return Object.fromEntries(Object.entries(call).filter(([name, value]) => name !== "sessionUpdate" && value !== null && value !== undefined));
}

export class AcpDriver implements ChatDriver {
  private usage: TokenCounts | null = null;
  readonly exited: Promise<void>;
  private readonly rpc: JsonRpcStdio;
  private sessionId = "";
  private readonly steers = new Set<Promise<void>>();
  /** What each tool call said about itself. A request for approval can name the call and nothing else. */
  private readonly calls = new Map<string, Fields>();
  private replySegment = 0;
  private replyEmitted = false;
  /** Grok reports context its own way: a request's tokens in one notice, each model's window in another. */
  private readonly grokWindows = new GrokModelWindows();

  protected constructor(
    readonly provider: AcpProvider,
    cwd: string,
    child: ChildProcessWithoutNullStreams,
    private readonly cb: ChatDriverCallbacks,
  ) {
    this.rpc = new JsonRpcStdio(
      child,
      (method, params) => {
        if (method === "session/update") this.onUpdate(params);
        else if (provider === "grok") this.onGrokNotice(method, params);
      },
      (id, method, params) => this.onRequest(id, method, params),
      (exit) => this.cb.onClose(exit?.said || `${ACP_LABELS[provider]} connection closed.`),
      ACP_LABELS[provider],
      cwd,
    );
    this.exited = this.rpc.exited;
  }

  static async create(
    provider: AcpProvider,
    cwd: string,
    env: NodeJS.ProcessEnv,
    modelId: string,
    resumeId: string | undefined,
    spawnCli: ChatSpawnFn,
    cb: ChatDriverCallbacks,
    readOnly?: boolean,
    effort?: string,
    autoApprove?: boolean,
  ): Promise<AcpDriver> {
    const child = spawnCli({
      provider,
      cwd,
      env,
      modelId,
      resumeId,
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(autoApprove !== undefined ? { autoApprove } : {}),
    });
    const driver = new AcpDriver(provider, cwd, child, cb);
    const access = accessOf({ readOnly, autoApprove });
    const mcpServers = access === "look" ? [{ name: LOOK_ONLY_SERVER, ...lookOnlyServer(cwd), env: [] }] : [];
    try {
      const init = fields(await driver.rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} }));
      if (init?.protocolVersion !== 1) throw new Error("Unsupported ACP version.");
      let sid = "";
      if (resumeId) {
        try {
          const loaded = fields(await driver.rpc.request("session/load", { cwd, mcpServers, sessionId: resumeId }));
          sid = resumeId;
          // A resumed session names its models here too; it may send no separate model notice.
          driver.grokWindows.update(loaded?.models);
        } catch {
          sid = "";
        }
      }
      if (!sid) {
        const created = fields(await driver.rpc.request("session/new", { cwd, mcpServers }));
        if (!limitedString(created?.sessionId, 256)) throw new Error(`${ACP_LABELS[provider]} did not return a session id.`);
        sid = created.sessionId;
        driver.grokWindows.update(created.models);
      }
      driver.sessionId = sid;
      cb.onSessionId(sid);
      if (access === "auto") {
        for (const modeId of ACP_MODES[provider]) {
          const ok = await driver.rpc.request("session/set_mode", { sessionId: sid, modeId }).then(() => true, () => false);
          if (ok) break;
        }
      } else {
        const modeId = acpAccessMode(provider, access);
        if (modeId) {
          await driver.rpc.request("session/set_mode", { sessionId: sid, modeId }).catch(() => {
            throw new ChatBackendError(`${ACP_LABELS[provider]} could not be set to ask first, so it was not started. Update it and try again.`);
          });
        }
      }
      await driver.setModel(modelId, effort);
      return driver;
    } catch (error) {
      driver.close();
      await driver.exited.catch(() => {});
      throw error;
    }
  }

  private advanceReplySegment(): void {
    if (this.replyEmitted) {
      this.replySegment++;
      this.replyEmitted = false;
    }
  }

  private onUpdate(params: Fields): void {
    if (params.sessionId !== this.sessionId) return;
    const update = fields(params.update);
    if (!update) return;
    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      const reading = acpGaugeContext(update);
      if (reading) this.cb.onContext?.(reading);
      return;
    }
    if (kind === "agent_message_chunk") {
      const content = fields(update.content);
      if (content?.type === "text" && typeof content.text === "string" && content.text) {
        const key = limitedString(update.messageId, 256) ? update.messageId : `agy-reply-${this.replySegment}`;
        this.replyEmitted = true;
        this.cb.onMessageDelta(key, content.text, "append");
      }
      return;
    }
    if ((kind === "tool_call" || kind === "tool_call_update") && limitedString(update.toolCallId, 256)) {
      this.advanceReplySegment();
      if (update.status === "completed" || update.status === "failed") this.calls.delete(update.toolCallId);
      else this.calls.set(update.toolCallId, { ...this.calls.get(update.toolCallId), ...given(update) });
      const status = limitedString(update.status, 64) ? (update.status === "in_progress" ? "running" : update.status) : "running";
      const args = fields(update.args) ?? {};
      const name = limitedString(update.name, 256) ? update.name : "";
      const title = limitedString(update.title, 1024)
        ? update.title
        : name ? formatToolTitle(name, args) : "";
      let said = "";
      if (Array.isArray(update.content)) {
        for (const value of update.content.slice(0, 32)) {
          const content = fields(fields(value)?.content);
          if (content?.type === "text" && typeof content.text === "string") said += (said ? "\n" : "") + content.text;
        }
      }
      if (!said && kind === "tool_call") {
        if (typeof args.CommandLine === "string") said = `$ ${args.CommandLine}`;
        else if (typeof args.Prompt === "string") said = args.Prompt;
      }
      const location = Array.isArray(update.locations) ? fields(update.locations[0]) : undefined;
      const editPath = update.kind === "edit" && limitedString(location?.path, 4096) ? location.path : undefined;
      this.cb.onToolCall(update.toolCallId, title, status, said, { editPath });
    }
  }

  /** Grok sends no `usage_update`. Its vendor notices carry the same two facts apart. */
  private onGrokNotice(method: string, params: Fields): void {
    if (method === "_x.ai/models/update") {
      this.grokWindows.update(params);
      return;
    }
    if (method !== "_x.ai/session_notification" || params.sessionId !== this.sessionId) return;
    const update = fields(params.update);
    if (update?.sessionUpdate === "model_changed") {
      this.grokWindows.select(update.model_id);
      return;
    }
    const reading = grokRequestContext(update, this.grokWindows.window());
    if (reading) this.cb.onContext?.(reading);
  }

  private onRequest(id: number | string, method: string, params: Fields): void {
    // Vendor extension calls (Grok's `_x.ai/...`) are notices that expect an empty answer.
    if (method.startsWith("_")) {
      this.rpc.respond(id, null);
      return;
    }
    if (method !== "session/request_permission" || params.sessionId !== this.sessionId) {
      this.rpc.respondError(id, -32601, "Unsupported ACP callback.");
      return;
    }
    const asked = fields(params.toolCall);
    const known = typeof asked?.toolCallId === "string" ? this.calls.get(asked.toolCallId) : undefined;
    const toolCall = asked && { ...known, ...given(asked) };
    const options: ProjectChatPermission["options"] = [];
    if (Array.isArray(params.options) && params.options.length <= 16) {
      for (const value of params.options) {
        const option = fields(value);
        if (!limitedString(option?.optionId, 256) || !limitedString(option?.name, 256) || !limitedString(option?.kind, 64)) continue;
        options.push({ id: option.optionId, label: option.name, kind: option.kind });
      }
    }
    if (!options.length || !toolCall) {
      this.rpc.respond(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const rawInput = fields(toolCall.rawInput) ?? fields(toolCall.args);
    const command = typeof rawInput?.command === "string"
      ? rawInput.command
      : typeof rawInput?.CommandLine === "string"
        ? rawInput.CommandLine
        : undefined;
    this.cb.onPermission({
      title: typeof toolCall.title === "string" ? toolCall.title.slice(0, 1024) : "Permission requested",
      toolId: limitedString(toolCall.toolCallId, 256) ? toolCall.toolCallId : undefined,
      toolKind: limitedString(toolCall.kind, 64) ? toolCall.kind : undefined,
      command,
      toolName: limitedString(toolCall.name, 256) ? toolCall.name : undefined,
      input: rawInput,
      prompt: acpApproval(toolCall),
      options,
      respond: (optionId) => {
        const outcome = optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId };
        this.rpc.respond(id, { outcome });
      },
    });
  }

  async send(text: string, attachments: PreparedAttachment[]): Promise<"finished" | "interrupted" | "cut-short"> {
    this.usage = null;
    this.replySegment++;
    this.replyEmitted = false;
    const prompt: Fields[] = [];
    if (text) prompt.push({ type: "text", text });
    for (const att of attachments) {
      if (att.mediaType.startsWith("image/")) {
        prompt.push({ type: "image", mimeType: att.mediaType, data: att.base64 });
      } else if (att.path) {
        prompt.push({ type: "resource_link", uri: pathToFileURL(att.path).href, name: att.name, mimeType: att.mediaType });
      }
    }
    const result = fields(await this.rpc.request(
      "session/prompt",
      { sessionId: this.sessionId, prompt },
      PROMPT_WAIT_MS,
      () => this.advanceReplySegment(),
    ));
    while (this.steers.size) await Promise.all(this.steers);
    // Only completed prompt usage counts. A session/update context gauge is not a token bill.
    const main = turnCounts(result?.usage);
    const usage = main ? addCounts(this.usage, main) : this.usage;
    if (usage) this.cb.onUsage?.(usage);
    if (result?.stopReason === "cancelled") return "interrupted";
    return result?.stopReason === "end_turn" ? "finished" : "cut-short";
  }

  async steer(text: string): Promise<void> {
    const sent = this.rpc.request(
      "session/prompt",
      { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      PROMPT_WAIT_MS,
      () => this.advanceReplySegment(),
    );
    // `send` waits for this prompt however it ends; a CLI that refuses it tells the caller, which says so in the chat.
    const settled = sent.then((response) => {
      const counts = turnCounts(fields(response)?.usage);
      if (counts) this.usage = addCounts(this.usage, counts);
    }, () => {}).finally(() => this.steers.delete(settled));
    this.steers.add(settled);
    await sent;
  }

  cancel(): void {
    this.rpc.notify("session/cancel", { sessionId: this.sessionId });
  }

  async setModel(modelId: string, effort?: string): Promise<void> {
    await configureAcpModel(this.rpc, this.provider, this.sessionId, modelId, effort);
  }

  close(): void {
    this.rpc.close();
  }
}

export async function createChatDriver(
  req: ChatSpawnRequest,
  spawnCli: ChatSpawnFn,
  cb: ChatDriverCallbacks,
): Promise<ChatDriver> {
  if (req.provider === "claude") {
    return new ClaudeDriver(req.cwd, req.env, req.modelId, req.resumeId, spawnCli, cb, req.readOnly, req.effort, req.autoApprove);
  }
  if (req.provider === "codex") {
    return CodexDriver.create(req.cwd, req.env, req.modelId, req.resumeId, spawnCli, cb, req.readOnly, req.effort, req.autoApprove);
  }
  return AcpDriver.create(req.provider, req.cwd, req.env, req.modelId, req.resumeId, spawnCli, cb, req.readOnly, req.effort, req.autoApprove);
}
