import type { AutomationPatch, TaskAutomationResponse } from "../../../../shared/contracts/automation";
import { automationPauseWords, automationRecoveryText, automationStopReason, automationStopRowLabel } from "../automation/automationText";
import type {
  ProjectChatAttachment, ProjectChatConflictResolution, ProjectChatContextUsage, ProjectChatDraftStart, ProjectChatEarlierSession, ProjectChatFileRef,
  ProjectChatInterrupt,
  ProjectChatMessage, ProjectChatModel, ProjectChatModelChoice, ProjectChatPermission, ProjectChatPermissionChoice, ProjectChatShownImage,
  ProjectChatPrRevertResponse, ProjectChatPullRequest, ProjectChatSend, ProjectChatSessionSummary, ProjectChatStatus,
  ProjectChatStreamEvent, TaskPlanRun, TaskPlanStep, TaskPlanStepInput, TaskPlanStepLog, TaskOffBranch, TaskOutsideMerge,
} from "../../../../shared/contracts/project-chat";
import type { TaskReviewLane, TaskReviewSummary } from "../../../../shared/contracts/review";
export type { ProjectChatConflictResolution, ProjectChatStatus };
import { meridianPath } from "../appPath";
import { recommendForTask, type ShownRecommendation } from "./reviewRecommendation";
import { planCommitWait, planCommitWaitSentence } from "../../../../shared/commit-failure.js";
import { COMMIT_FIXING_LABEL, commitRefusedDetail, isRefusedStep, planHasRefusedStep } from "./commitRefusal";
import { mergeAwaitsChecks, taskTurn } from "../../../../shared/task-turn.js";
import { answerLine, meridianStep, rowStopStanding, stalledReason, taskAnswer } from "./taskAnswer";
import { RESUME_AUTOMATION_LABEL } from "../../../../shared/review-recommendation.js";
import { countNoun, describeReviewStatus, reviewComparedElsewhere, reviewFindingCounts, reviewSeverity, type ReviewSeverity } from "./reviewStatus";
import { isDocumentVisible } from "../visibility";
import { COMMIT_BLOCKED_LABEL, COMMIT_HOLD_LABEL, isCommitFailure, isCommitHold } from "./commitBlocked";
import { OFF_BRANCH_LABEL, blockedStepLabel } from "../../../../shared/task-branch.js";
import { STATUS_READ_TIMEOUT_MS, requestBridge } from "../transport/http";
import { openLiveStream } from "../transport/liveStreamSocket";
import { LiveStream, bridgeRefusal, type LiveStreamAttempt, type LiveStreamEnv } from "../transport/liveStream";
import { HttpTransportError } from "../transport/types";
import { explainMergeRefusal, pullRequestChecksSaid, WAITING_FOR_CHECKS_LABEL } from "../../../../shared/merge-refusal.js";

/** The pre-sessions chat of each project, in the project folder itself. */
export const MAIN_SESSION = "main";

const string = (value: unknown): value is string => typeof value === "string";
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/** An image whole, as every Bridge sends it to a page that did not ask otherwise, or by reference. */
const image = (value: unknown): value is ProjectChatShownImage =>
  object(value) && string(value.name) && string(value.mediaType) && value.mediaType.startsWith("image/") &&
  (string(value.base64) || (string(value.id) && string(value.url) && typeof value.bytes === "number"));
const fileRef = (value: unknown): value is ProjectChatFileRef =>
  object(value) && string(value.name) && string(value.mediaType);
const message = (value: unknown): value is ProjectChatMessage =>
  object(value) && string(value.id) && string(value.text) &&
  (value.role === "user" || value.role === "assistant" || value.role === "tool" || value.role === "notice") &&
  (value.title === undefined || string(value.title)) && (value.status === undefined || string(value.status)) &&
  (value.model === undefined || string(value.model)) &&
  (value.images === undefined || (Array.isArray(value.images) && value.images.every(image))) &&
  (value.files === undefined || (Array.isArray(value.files) && value.files.every(fileRef)));
/** An append adds text to the message; its attachments and model stay when a later append omits them. */
const appended = (previous: ProjectChatMessage, next: ProjectChatMessage): ProjectChatMessage => {
  const images = next.images ?? previous.images;
  const files = next.files ?? previous.files;
  const model = next.model ?? previous.model;
  return {
    ...next,
    text: previous.text + next.text,
    ...(model ? { model } : {}),
    ...(images ? { images } : {}),
    ...(files ? { files } : {}),
  };
};
/** One earlier session as a snapshot lists it. An entry that does not read as one is left out, not fatal. */
const earlierSession = (value: unknown): value is ProjectChatEarlierSession =>
  object(value) && string(value.id) && string(value.endedAt) && typeof value.messageCount === "number" &&
  (value.model === undefined || string(value.model));
const model = (value: unknown): value is ProjectChatModel =>
  object(value) && string(value.id) && string(value.label) &&
  (value.efforts === undefined || (Array.isArray(value.efforts) && value.efforts.every(string))) &&
  (value.variantEffort === undefined || string(value.variantEffort)) &&
  (value.local === undefined || (object(value.local) && string(value.local.endpointId) && string(value.local.endpointName) &&
    typeof value.local.available === "boolean"));
const permission = (value: unknown): value is ProjectChatPermission | null =>
  value === null || (object(value) && string(value.id) && string(value.title) &&
    (value.details === undefined || (Array.isArray(value.details) && value.details.every((detail) =>
      object(detail) && string(detail.label) && string(detail.text) &&
      (detail.omitted === undefined || typeof detail.omitted === "number")))) &&
    Array.isArray(value.options) && value.options.every((option) =>
      object(option) && string(option.id) && string(option.label) && string(option.kind)));

const STEP_STATUSES = ["pending", "running", "done", "failed", "skipped"];
/** A plan step as the Bridge describes it; `messages` is absent on a `plan-step-settled` event. */
function planStepLog(value: unknown, withMessages: boolean): boolean {
  return object(value) && typeof value.stepIndex === "number" && Number.isInteger(value.stepIndex) && value.stepIndex >= 0 &&
    string(value.stepId) && string(value.title) && string(value.status) && STEP_STATUSES.includes(value.status) &&
    string(value.prompt) && typeof value.live === "boolean" && typeof value.attempt === "number" &&
    (!withMessages || (Array.isArray(value.messages) && value.messages.every(message)));
}

/** A context reading as the Bridge sends it. */
function contextUsage(value: unknown): value is ProjectChatContextUsage {
  const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return object(value) && count(value.used) && (value.window === null || (count(value.window) && (value.window as number) > 0)) &&
    (value.basis === "request" || value.basis === "gauge") && string(value.model) && string(value.at) &&
    [value.input, value.cacheRead, value.cacheWrite].every((part) => part === undefined || count(part)) &&
    (value.windowAssumed === undefined || typeof value.windowAssumed === "boolean");
}

function isChatEvent(value: unknown): value is ProjectChatStreamEvent {
  if (!object(value)) return false;
  switch (value.type) {
    case "context":
      return value.context === null || contextUsage(value.context);
    case "list-changed":
      return value.project === undefined || string(value.project);
    case "plan-step":
      return planStepLog(value.step, true);
    case "plan-step-settled":
      return planStepLog(value.step, false);
    case "plan-step-message":
      return typeof value.stepIndex === "number" && string(value.stepId) && message(value.message) &&
        (value.mode === "append" || value.mode === "replace");
    case "snapshot":
      return Array.isArray(value.messages) && value.messages.every(message) &&
        Array.isArray(value.models) && value.models.every(model) && string(value.model) &&
        (value.effort === undefined || string(value.effort)) &&
        (value.turnId === null || string(value.turnId)) &&
        typeof value.interrupting === "boolean" && permission(value.permission) &&
        (value.context === undefined || value.context === null || contextUsage(value.context));
    case "message":
      return message(value.message) && (value.mode === "append" || value.mode === "replace");
    case "model":
      return string(value.model) && (value.effort === undefined || string(value.effort));
    case "title":
      return string(value.title);
    case "turn":
      return string(value.turnId) && string(value.state) &&
        ["running", "interrupting", "finished", "interrupted", "failed"].includes(value.state);
    case "permission":
      return permission(value.permission);
    case "error":
      return string(value.message);
    default:
      return false;
  }
}

const MID_TURN_REFUSED = "The CLI did not take the message you sent mid-turn. Send it again when this turn ends.";
/** Errors that carry what a CLI said or did, which a turn ending must not wipe or replace. */
function saidByCli(error: string | null): error is string {
  return error === MID_TURN_REFUSED || Boolean(error?.startsWith("Could not complete the turn: "));
}

/** The stream answered, but not in the chat protocol: opening it again would get the same answer. */
class InvalidChatStream extends Error {
  constructor() { super("Invalid chat stream"); }
}

/**
 * Splits the stream into its lines as the chunks arrive. Only the new chunk is searched for a line end, and
 * the unfinished line is kept as the pieces it came in and joined once, when it ends: joining and splitting
 * everything received so far on every chunk made one long line (a whole conversation is one line) cost time
 * in proportion to the square of its length.
 */
export class ChatLineReader {
  private readonly decoder = new TextDecoder();
  private pieces: string[] = [];

  /** The lines completed by this chunk, in order. At the end of the stream what is left is the last line. */
  read(chunk: Uint8Array | undefined, done: boolean): string[] {
    const text = this.decoder.decode(chunk, { stream: !done });
    const lines: string[] = [];
    let from = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", from)) {
      this.pieces.push(text.slice(from, end));
      lines.push(this.pieces.length === 1 ? this.pieces[0]! : this.pieces.join(""));
      this.pieces = [];
      from = end + 1;
    }
    if (from < text.length) this.pieces.push(from ? text.slice(from) : text);
    if (done) {
      lines.push(this.pieces.join(""));
      this.pieces = [];
    }
    return lines;
  }
}

/** How long the chat reconnects quietly before it shows the "Chat disconnected" bar and its button. */
export const RECONNECT_GRACE_MS = 15_000;

/** `beat` is called for every chunk read, with `true` when it held one of the Bridge's keep-alive lines (an
 *  empty line, which carries no event). */
async function readChat(
  project: string,
  session: string,
  signal: AbortSignal,
  apply: (events: ProjectChatStreamEvent[]) => void,
  recover = false,
  beat: (keepAlive: boolean) => void = () => {},
  list = false,
): Promise<void> {
  // Only a task can hold a Grouped Plan Run: its stream also asks for each running step's own output.
  const query = new URLSearchParams(session === MAIN_SESSION ? { project } : { project, session, planSteps: "1" });
  // Context readings and task-list change hints are asked for by name: older pages must not receive unknown events.
  query.set("context", "1");
  if (list) query.set("list", "1");
  // Images come by reference, each read once from its own address, where the stream sent every image again
  // on each open. A Bridge from before references ignores this and sends them whole, which still draws.
  query.set("images", "ref");
  // Reconnect asks the Bridge to start a failed chat's CLI again, not only to send the stream again.
  if (recover) query.set("recover", "1");
  const response = await openLiveStream(`${meridianPath("/project-chat/stream")}?${query}`, signal);
  if (!response.body) throw new Error("Missing chat stream");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const lineReader = new ChatLineReader();
  let hasSnapshot = false;
  signal.addEventListener("abort", cancel);
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      const lines = lineReader.read(value, done);
      if (!done) beat(lines.some((line) => !line.trim()));
      const events: ProjectChatStreamEvent[] = [];
      try {
        for (const line of lines) {
          if (!line.trim()) continue;
          let event: unknown;
          try {
            event = JSON.parse(line);
          } catch {
            throw new InvalidChatStream();
          }
          if (!isChatEvent(event) || (!hasSnapshot && event.type !== "snapshot")) {
            throw new InvalidChatStream();
          }
          hasSnapshot = true;
          const previous = events.at(-1);
          if (event.type === "message" && event.mode === "append" &&
              previous?.type === "message" && previous.mode === "append" &&
              previous.message.id === event.message.id && previous.message.role === event.message.role) {
            previous.message = appended(previous.message, event.message);
          } else {
            events.push(event);
          }
        }
      } finally {
        // Preserve the valid prefix of a read before reporting a malformed stream.
        if (events.length) apply(events);
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

type ChatCommand =
  | { route: "send"; body: Omit<ProjectChatSend, "project"> }
  | { route: "model"; body: Omit<ProjectChatModelChoice, "project"> }
  | { route: "new" }
  | { route: "permission"; body: Omit<ProjectChatPermissionChoice, "project"> }
  | { route: "cancel"; body: Omit<ProjectChatInterrupt, "project"> };

const actionError = {
  send: "Couldn’t send the message. Try again.",
  model: "Couldn’t change the model or reasoning effort. Try again.",
  new: "Couldn’t start a new session. The conversation is unchanged. Try again.",
  permission: "Couldn’t submit the choice. Try again.",
  cancel: "Couldn’t stop this turn. Try again.",
};

type Pending = { route: "send" | "new" | "model" };
const initialState = {
  // `reconnecting`: the stream dropped and is being reopened; the transcript stays as it was.
  connection: "loading" as "loading" | "connected" | "reconnecting" | "disconnected",
  messages: [] as ProjectChatMessage[],
  /** The chat's earlier sessions, oldest first: conversations Clear chat set aside, read on demand. */
  earlier: [] as ProjectChatEarlierSession[],
  models: [] as ProjectChatModel[],
  model: "",
  effort: undefined as string | undefined,
  title: null as string | null,
  turnId: null as string | null,
  // Identity stays stable while a live suffix grows. Snapshot text starts fully visible.
  streaming: null as { id: string; initialLength: number } | null,
  interrupting: false,
  permission: null as ProjectChatPermission | null,
  pendingPermission: null as string | null,
  pending: null as Pending | null,
  error: null as string | null,
  turnNotice: null as string | null,
  /** Plan steps this stream has seen run, by step index: the latest attempt's output, live while it runs. */
  planSteps: {} as Record<number, TaskPlanStepLog>,
  /** What the session's CLI last said about its context window: `null` when it has said nothing yet,
   *  `undefined` until a snapshot arrives and from a Bridge that does not send the field. */
  context: undefined as ProjectChatContextUsage | null | undefined,
};

/**
 * One mounted project's browser connection. The Bridge owns the conversation and turn, and every stream it
 * opens starts with the whole conversation, so the stream reopens by itself whenever it drops (`LiveStream`:
 * a phone or tablet cuts it each time the app is backgrounded). The "Chat disconnected" bar appears only when
 * that has not worked for `RECONNECT_GRACE_MS`, or at once when the Bridge refused the stream and said why.
 */
export class ChatSession {
  private state = initialState;
  private listeners = new Set<() => void>();
  /** Open from `connect()` until `close()`: commands sent on it outlive any one stream. */
  private lifetime?: AbortController;
  private cancelAttempt?: object;
  private readonly stream: LiveStream;
  /** The next stream opened is the Reconnect button's: it asks the Bridge to restart a failed CLI. */
  private recoverNext = false;
  /** A conversation is on screen, so a reopen is shown as `reconnecting`, not as a first load. */
  private hasSnapshot = false;
  private graceTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly project: string,
    private readonly isSelected: () => boolean,
    private readonly session: string = MAIN_SESSION,
    private readonly env?: LiveStreamEnv,
    private readonly onListChanged?: ((project?: string) => void) | undefined,
  ) {
    this.stream = new LiveStream({
      open: (signal, beat) => {
        const recover = this.recoverNext;
        this.recoverNext = false;
        return readChat(this.project, this.session, signal, (events) => {
          if (signal.aborted || !this.isSelected()) return;
          let state = this.state;
          for (const event of events) {
            if (event.type === "list-changed") {
              this.onListChanged?.(event.project);
              continue;
            }
            const patch = this.apply(event, state);
            if (patch) state = { ...state, ...patch };
          }
          if (state !== this.state) this.publish(state);
        }, recover, beat, Boolean(this.onListChanged));
      },
      onDrop: (failure) => this.dropped(failure),
      onAttempt: (kind) => this.reopening(kind),
    }, env);
  }

  getState = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<typeof initialState>) {
    this.publish({ ...this.state, ...patch });
  }

  private publish(state: typeof initialState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  connect = () => this.open(false);

  /** The Reconnect button: reopens the stream and has the Bridge restart the CLI of a chat whose last turn failed.
   *  Only a person asks for that; the automatic reopens never do. */
  reconnect = () => this.open(true);

  private open(recover: boolean) {
    this.close();
    if (!this.isSelected()) return;
    this.lifetime = new AbortController();
    this.recoverNext = recover;
    this.hasSnapshot = false;
    this.update({ connection: "loading", pending: null, pendingPermission: null, error: null });
    this.stream.start();
  }

  close = () => {
    this.stream.stop();
    this.clearGrace();
    this.lifetime?.abort();
    this.lifetime = undefined;
    this.cancelAttempt = undefined;
  };

  private clearGrace() {
    if (this.graceTimer !== undefined) clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
  }

  /** Starts the quiet period, if it is not already running: when it ends with no stream, the bar appears. */
  private armGrace() {
    if (this.graceTimer !== undefined) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      // Nobody is looking and nothing is being retried: the return to the page starts a new quiet period.
      if (!(this.env?.isVisible ?? isDocumentVisible)()) return;
      const { connection } = this.state;
      // No reason is known. An older error would read as if it were one.
      if (connection === "loading" || connection === "reconnecting") this.update({ connection: "disconnected", error: null });
    }, RECONNECT_GRACE_MS);
  }

  /** A stream ended or failed without being closed on purpose. True keeps the timed reopens going. */
  private dropped(failure: unknown): boolean {
    if (!this.isSelected()) return false;
    // A stream the Bridge refused to open says why (the CLI could not be started, say): show its sentence and
    // stop, because asking again gets the same answer.
    const said = bridgeRefusal(failure);
    if (said || failure instanceof InvalidChatStream) {
      this.clearGrace();
      this.update({ connection: "disconnected", error: said || null });
      return false;
    }
    // Anything else is the network: the connection was cut, or the Bridge is not answering yet.
    if (this.state.connection !== "disconnected") {
      this.update({ connection: this.hasSnapshot ? "reconnecting" : "loading" });
      this.armGrace();
    }
    return true;
  }

  private reopening(kind: LiveStreamAttempt) {
    if (kind === "start" || kind === "retry") return;
    // The person is back on the page, or the open stream went silent: a fresh quiet period for this attempt.
    this.clearGrace();
    const refused = this.state.connection === "disconnected";
    this.update({ connection: this.hasSnapshot ? "reconnecting" : "loading", ...(refused ? { error: null } : {}) });
    this.armGrace();
  }

  private apply(event: ProjectChatStreamEvent, state: typeof initialState): Partial<typeof initialState> | undefined {
    switch (event.type) {
      case "context":
        return { context: event.context };
      case "plan-step":
        return { planSteps: { ...state.planSteps, [event.step.stepIndex]: event.step } };
      case "plan-step-message": {
        const held = state.planSteps[event.stepIndex];
        if (!held || held.stepId !== event.stepId) return;
        const previous = held.messages.find((row) => row.id === event.message.id);
        const next = previous && event.mode === "append" ? appended(previous, event.message) : event.message;
        const messages = previous ? held.messages.map((row) => row === previous ? next : row) : [...held.messages, next];
        return { planSteps: { ...state.planSteps, [event.stepIndex]: { ...held, messages } } };
      }
      case "plan-step-settled": {
        const held = state.planSteps[event.step.stepIndex];
        // An attempt this stream never saw start has no rows here: the inspector reads it from the Bridge.
        if (!held || held.stepId !== event.step.stepId || held.attempt !== event.step.attempt) {
          const { [event.step.stepIndex]: _gone, ...rest } = state.planSteps;
          return { planSteps: rest };
        }
        // Nothing of an ended attempt is still running: the Bridge marks such tool calls the same way in the
        // saved log, and the rows held here must not go on showing them as running.
        const messages = held.messages.map((row) =>
          row.role === "tool" && (row.status === "running" || row.status === "pending") ? { ...row, status: "interrupted" } : row);
        return { planSteps: { ...state.planSteps, [event.step.stepIndex]: { ...event.step, messages } } };
      }
      case "snapshot": {
        this.cancelAttempt = undefined;
        this.clearGrace();
        this.hasSnapshot = true;
        // A quiet reopen replaces the conversation with the same conversation, caught up.
        const quiet = state.connection === "reconnecting";
        return {
          connection: "connected", messages: Array.from(new Map(event.messages.map((row) => [row.id, row])).values()),
          earlier: Array.isArray(event.earlier) ? event.earlier.filter(earlierSession) : [],
          models: event.models, model: event.model, effort: event.effort, turnId: event.turnId, streaming: null,
          interrupting: event.interrupting, permission: event.permission, pendingPermission: null,
          pending: null, context: event.context,
          // Every step running now is sent again after the snapshot; one that ended meanwhile is read on demand.
          planSteps: {},
          // What the CLI said about this turn is not in the snapshot: a quiet reopen must not wipe it.
          error: quiet && event.turnId === state.turnId && saidByCli(state.error) ? state.error : null,
          turnNotice: quiet ? (event.turnId === state.turnId ? state.turnNotice : null)
            : state.connection !== "connected" && state.turnId !== null && event.turnId === null
              ? "Chat disconnected during the previous turn. Check the conversation before continuing."
              : null,
        };
      }
      case "message": {
        const previous = state.messages.find((row) => row.id === event.message.id);
        const next = previous && event.mode === "append" ? appended(previous, event.message) : event.message;
        const messages = previous ? state.messages.map((row) => row === previous ? next : row) : [...state.messages, next];
        if (messages.at(-1) !== next) return { messages };
        let streaming = state.streaming?.id === next.id ? state.streaming : null;
        if (state.turnId === null || next.role !== "assistant") {
          streaming = null;
        } else if (next.text !== (previous?.text ?? "")) {
          const prefix = previous?.text ?? "";
          // A replacement can revise text that has already been shown. Commit that revision in full.
          streaming = next.text.startsWith(prefix)
            ? (streaming ?? { id: next.id, initialLength: prefix.length })
            : { id: next.id, initialLength: next.text.length };
        }
        return { messages, streaming };
      }
      case "turn":
        if (event.state === "running") {
          if (state.turnId !== event.turnId) {
            this.cancelAttempt = undefined;
            return {
              turnId: event.turnId, streaming: null, interrupting: false, permission: null, pendingPermission: null,
              pending: null, error: null, turnNotice: null,
            };
          } else if (state.interrupting) {
            this.cancelAttempt = undefined;
            return { interrupting: false, error: actionError.cancel };
          }
        } else if (event.turnId === state.turnId) {
          if (event.state === "interrupting") {
            return { interrupting: true };
          } else {
            this.cancelAttempt = undefined;
            return {
              turnId: null, streaming: null, interrupting: false, permission: null, pendingPermission: null,
              // What the CLI itself said stays up after the turn ends; the next turn clears it.
              error: saidByCli(state.error) ? state.error
                : event.state === "failed" ? "The turn failed. You can send another message." : null,
              turnNotice: event.state === "interrupted" ? "Stopped." : null,
            };
          }
        }
        return;
      case "permission":
        return {
          permission: event.permission,
          pendingPermission: event.permission?.id === state.pendingPermission ? state.pendingPermission : null,
        };
      case "model":
        return { model: event.model, effort: event.effort, pending: state.pending?.route === "model" ? null : state.pending };
      case "title":
        return { title: event.title };
      case "error":
        this.cancelAttempt = undefined;
        return {
          interrupting: false,
          error: state.interrupting
            ? "Couldn’t confirm the stop. Try again."
            : event.message === "Could not send mid-turn message." ? MID_TURN_REFUSED
              // The Bridge's sentence is shown as sent: it carries why (what the CLI said, how its process
              // ended, a sign-in or quota refusal). A generic line here hid every one of those.
              : event.message,
        };
    }
  }

  /** Resolves false only when the current command failed and the caller may restore its draft. */
  async act(command: ChatCommand): Promise<boolean> {
    const signal = this.lifetime?.signal;
    const state = this.state;
    if (!signal || signal.aborted || !this.isSelected() || state.connection !== "connected") return false;

    const { route } = command;
    let pending: Pending | undefined;
    let cancelAttempt: object | undefined;
    if (route === "cancel") {
      if (state.turnId !== command.body.turnId || state.interrupting) return false;
      cancelAttempt = this.cancelAttempt = {};
      this.update({ interrupting: true, error: null });
    } else if (route === "permission") {
      const { id, optionId } = command.body;
      if (state.permission?.id !== id || state.pendingPermission ||
          (optionId !== null && !state.permission.options.some((option) => option.id === optionId))) return false;
      this.update({ pendingPermission: id, error: null });
    } else {
      // A message may be sent while a turn runs: the Bridge hands it to that turn.
      if (state.pending || state.interrupting ||
          (route !== "send" && (state.turnId !== null || state.permission))) return false;
      if (route === "model" && ((command.body.model === state.model && (command.body.effort ?? state.effort) === state.effort) ||
          !state.models.some((entry) => entry.id === command.body.model))) return false;
      pending = { route };
      this.update({ pending, error: null, turnNotice: null });
    }

    try {
      const result = await requestBridge(meridianPath(`/project-chat/${route}`), {
        method: "POST",
        // Never abort an in-flight message send when the user switches tasks; let it finish cleanly.
        ...(route === "send" ? {} : { signal }),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: this.project,
          ...(this.session === MAIN_SESSION ? {} : { session: this.session }),
          ...("body" in command ? command.body : {}),
        }),
      });
      const reply: unknown = await result.json();
      if (!object(reply) || reply.ok !== true) throw new Error("Chat action was not accepted");
      // The Bridge has the message. A mid-turn send starts no turn, so no stream event would release it.
      if (route === "send" && this.state.pending === pending) this.update({ pending: null });
    } catch (failure) {
      // The Bridge's own sentence says why a message, a model change or a new session was refused.
      const error = (route === "send" || route === "model" || route === "new") && failure instanceof HttpTransportError && !failure.message.startsWith("Daemon HTTP")
        ? failure.message : actionError[route];
      if (route === "send") {
        if (pending && this.state.pending === pending) this.update({ pending: null, error });
        return false;
      }
      if (signal.aborted || !this.isSelected()) return true;
      if (route === "cancel" && this.cancelAttempt === cancelAttempt) {
        this.cancelAttempt = undefined;
        this.update({ interrupting: false, error });
      } else if (route === "permission" && this.state.pendingPermission === command.body.id) {
        this.update({ pendingPermission: null, error });
      } else if (pending && this.state.pending === pending) {
        this.update({ pending: null, error });
        return false;
      }
    }
    return true;
  }
}

/* ------------------------------------------------------------------ */
/*  Task sessions                                                      */
/* ------------------------------------------------------------------ */

export type ChatSessionSummary = ProjectChatSessionSummary;

export function isProjectChatSession(row: Pick<ChatSessionSummary, "id" | "kind">): boolean {
  return row.id === MAIN_SESSION || row.kind === "project-chat";
}

/** A task belongs in Done when explicitly checked off (`done: true`) or when it is a legacy landed task
 *  (`landed: true` with `done` omitted). Newly merged tasks set `done: false` so they stay in the active
 *  list until checked off by hand. */
export function isTaskDone(row: Pick<ChatSessionSummary, "landed" | "done">): boolean {
  return row.done === true || (Boolean(row.landed) && row.done !== false);
}

type FinishedTaskTimes = Pick<ChatSessionSummary, "completedAt" | "lastTurnAt" | "updatedAt" | "createdAt">;

/** When a finished task finished, in ms (0 when nothing is known): its `completedAt` (merge time, else the
 *  time it was marked done). A task finished before that was recorded falls back to its last turn, then its
 *  last change, then its creation, so old rows still land in a sensible place. */
export function taskFinishedAt(row: FinishedTaskTimes): number {
  const ts = Date.parse(row.completedAt ?? row.lastTurnAt ?? row.updatedAt ?? row.createdAt ?? "");
  return Number.isFinite(ts) ? ts : 0;
}

/** Orders finished tasks (the Done sections and the Merged group) newest-finished first, whatever ordering
 *  is selected for active tasks. The title only breaks an exact tie. */
export function compareFinishedTasks(a: FinishedTaskTimes & Pick<ChatSessionSummary, "title">, b: FinishedTaskTimes & Pick<ChatSessionSummary, "title">): number {
  return taskFinishedAt(b) - taskFinishedAt(a) || a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
}

/** True once a task's pull request has merged or its worktree has been landed/cleaned up. */
export function isTaskMerged(
  row: Pick<ChatSessionSummary, "landed" | "pr"> | null | undefined,
): boolean {
  return Boolean(row?.landed || row?.pr?.state === "merged");
}

/** Keep intentional retention distinct from operational failures, including older Bridge warnings. */
export function retainedFiles(error: string): boolean {
  return error.startsWith("Files retained for review.") || error === "its copy holds ignored files that are not in git";
}

export function cleanupNotice(error: string): string {
  if (error.startsWith("Files retained for review.")) return "Merged. " + error;
  if (error === "its copy holds ignored files that are not in git") return "Merged. Files retained for review. Cleanup retries automatically.";
  return "Worktree cleanup failed: " + error;
}

/** A task has an automated PR/commit review actively running. */
export function isTaskReviewing(row: Pick<ChatSessionSummary, "latestReview">): boolean {
  return row.latestReview?.status === "running";
}

/** `conflicted`: GitHub reports the open pull request cannot merge into its base; `mergeError` is why the last
 *  merge was refused. */
export type TaskPullRequest = ProjectChatPullRequest;

// The address becomes a link, so it is only ever a web address.
const pullRequest = (value: unknown): value is TaskPullRequest =>
  object(value) && typeof value.number === "number" && string(value.url) && value.url.startsWith("https://") &&
  (value.state === "open" || value.state === "merged" || value.state === "closed") &&
  (value.conflicted === undefined || typeof value.conflicted === "boolean") &&
  (value.revertPrUrl === undefined || (string(value.revertPrUrl) && value.revertPrUrl.startsWith("https://")));

const taskReviewSummary = (value: unknown): value is TaskReviewSummary =>
  object(value) &&
  string(value.id) &&
  string(value.commitSha) &&
  string(value.model) &&
  (value.status === "running" || value.status === "completed" || value.status === "failed" || value.status === "canceled") &&
  (value.verdict === null || value.verdict === "approve" || value.verdict === "changes_requested" || value.verdict === "comment") &&
  typeof value.findingCount === "number" &&
  typeof value.stale === "boolean" &&
  (value.finishedAt === null || string(value.finishedAt));

const sessionSummary = (value: unknown): value is ChatSessionSummary =>
  object(value) && string(value.id) && string(value.title) && string(value.model) && string(value.provider) &&
  (value.effort === undefined || string(value.effort)) &&
  (value.kind === undefined || value.kind === "task" || value.kind === "project-chat") &&
  (value.branch === null || string(value.branch)) && (value.folder === null || string(value.folder)) &&
  typeof value.running === "boolean" && (value.merging === undefined || typeof value.merging === "boolean") &&
  (value.needsAttention === undefined || typeof value.needsAttention === "boolean") &&
  typeof value.commits === "number" && (value.pr === null || pullRequest(value.pr)) &&
  typeof value.landed === "boolean" && (value.done === undefined || typeof value.done === "boolean") &&
  (value.draft === undefined || typeof value.draft === "boolean") &&
  (value.draftDependency === undefined || string(value.draftDependency)) &&
  (value.draftFiles === undefined || (Array.isArray(value.draftFiles) &&
    value.draftFiles.every(file => fileRef(file) && "slot" in file && Number.isInteger(file.slot)))) &&
  (value.quickContext === undefined || typeof value.quickContext === "boolean") &&
  (value.draftPrompt === undefined || string(value.draftPrompt)) &&
  (value.messageCount === undefined || typeof value.messageCount === "number") &&
  (value.lastAssistantMessageId === undefined || value.lastAssistantMessageId === null || string(value.lastAssistantMessageId)) &&
  (value.lastCommitModel === undefined || value.lastCommitModel === null || string(value.lastCommitModel)) &&
  (value.cleanupError === undefined || string(value.cleanupError));

const taskPlanStep = (value: unknown): value is TaskPlanStep =>
  object(value) && string(value.id) && string(value.title) && string(value.prompt) &&
  (value.status === "pending" || value.status === "running" || value.status === "done" || value.status === "failed" || value.status === "skipped") &&
  (value.commitSha === undefined || string(value.commitSha)) &&
  (value.error === undefined || string(value.error)) &&
  (value.blocked === undefined || typeof value.blocked === "boolean") &&
  (value.commitWaiting === undefined || typeof value.commitWaiting === "boolean") &&
  (value.commitRefused === undefined || typeof value.commitRefused === "boolean");

/** Where a task's copy is when it is not on its own branch, as the Bridge sends it. */
export function isOffBranch(value: unknown): value is TaskOffBranch {
  return object(value) && (value.on === null || string(value.on));
}

/** A pull request merged outside Meridian that left commits out, as the Bridge sends it. */
export function isOutsideMerge(value: unknown): value is TaskOutsideMerge {
  return object(value) && typeof value.number === "number" && string(value.url) && value.url.startsWith("https://") &&
    typeof value.missingCount === "number" && Array.isArray(value.missing) &&
    value.missing.every((commit) => object(commit) && string(commit.sha) && typeof commit.subject === "string");
}

const taskPlanRun = (value: unknown): value is TaskPlanRun =>
  object(value) &&
  (value.state === "idle" || value.state === "running" || value.state === "paused" || value.state === "completed" || value.state === "failed") &&
  typeof value.currentStepIndex === "number" && Number.isInteger(value.currentStepIndex) &&
  Array.isArray(value.steps) && value.steps.every(taskPlanStep);

const draftStartSummary = (value: unknown): value is ProjectChatDraftStart =>
  object(value) && typeof value.able === "boolean" && typeof value.hold === "boolean" &&
  (value.state === "waiting" || value.state === "starting" || value.state === "ready") &&
  (value.after === undefined || (Array.isArray(value.after) && value.after.every((task) => object(task) && typeof task.title === "string"))) &&
  (value.stayed === undefined || (object(value.stayed) && string(value.stayed.why) && (value.stayed.reason === undefined || typeof value.stayed.reason === "string")));

/** Advisory `latestReview` and `plan` payloads from a newer Bridge may carry shapes this tab does not
 *  know yet; normalize unrecognized shapes rather than rejecting the entire session list. */
function normalizeSessionSummary(row: ChatSessionSummary): ChatSessionSummary {
  let next = row;
  if (next.latestReview !== undefined && next.latestReview !== null && !taskReviewSummary(next.latestReview)) {
    next = { ...next, latestReview: null };
  }
  if (next.plan !== undefined && !taskPlanRun(next.plan)) {
    const { plan: _dropped, ...rest } = next;
    next = rest;
  }
  if (next.draftStart !== undefined && !draftStartSummary(next.draftStart)) {
    const { draftStart: _dropped, ...rest } = next;
    next = rest;
  }
  if (next.commitFailure !== undefined && !isCommitFailure(next.commitFailure)) {
    const { commitFailure: _dropped, ...rest } = next;
    next = rest;
  }
  if (next.lastReplyEnded !== undefined && next.lastReplyEnded !== "stopped" && next.lastReplyEnded !== "failed") {
    const { lastReplyEnded: _dropped, ...rest } = next;
    next = rest;
  }
  if (next.offBranch !== undefined && !isOffBranch(next.offBranch)) {
    const { offBranch: _dropped, ...rest } = next;
    next = rest;
  }
  if (next.outsideMerge !== undefined && !isOutsideMerge(next.outsideMerge)) {
    const { outsideMerge: _dropped, ...rest } = next;
    next = rest;
  }
  return next;
}

/** The counts of a parallel wave in flight (two or more steps running at once), or null outside one. */
export function planParallelProgress(plan: TaskPlanRun): { running: number; completed: number; total: number } | null {
  if (plan.state !== "running") return null;
  const running = plan.steps.filter((s) => s.status === "running").length;
  if (running < 2) return null;
  const completed = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  return { running, completed, total: plan.steps.length };
}

/** Compact step progress label for a Grouped Plan Run (e.g. `2/4`). During a parallel wave it is the running
 *  count, then done/total (`4 · 0/7`); the pill draws a spinner before it, and `planProgressTitle` spells it out. */
export function planProgressLabel(plan: TaskPlanRun): string {
  const total = plan.steps.length;
  if (!total) return "0/0";
  if (plan.state === "completed") return `${total}/${total}`;
  const parallel = planParallelProgress(plan);
  if (parallel) return `${parallel.running} · ${parallel.completed}/${total}`;
  if (plan.state === "running") {
    const active = Math.min(total, Math.max(1, plan.currentStepIndex + 1));
    return `${active}/${total}`;
  }
  const completed = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  return `${completed}/${total}`;
}

/** A step's status as it is shown. One that only waits for the person's OK to commit is kept as `failed` with a
 *  flag, and is shown as waiting: nothing failed. One whose commit was refused is shown as running while that is
 *  being put right (`fixing`, see `commitBeingFixed`). */
export type ShownPlanStepStatus = TaskPlanStep["status"] | "waiting";
export function shownPlanStepStatus(step: Pick<TaskPlanStep, "status" | "commitWaiting" | "commitRefused">, fixing = false): ShownPlanStepStatus {
  if (isRefusedStep(step)) return fixing ? "running" : "failed";
  return step.status === "failed" && step.commitWaiting ? "waiting" : step.status;
}
/** A plan's state as it is shown: waiting while one of its steps waits for that OK. A refused commit that needs
 *  the person is said before that the plan is paused; one that is being put right is not. */
export function shownPlanState(plan: TaskPlanRun, fixing = false): TaskPlanRun["state"] | "waiting" {
  if (planHasRefusedStep(plan)) return !fixing ? "failed" : plan.state === "paused" ? "paused" : "running";
  return planCommitWait(plan) ? "waiting" : plan.state;
}

/** The progress pill in words, for its tooltip and screen readers. */
export function planProgressTitle(plan: TaskPlanRun, fixing = false): string {
  const parallel = planParallelProgress(plan);
  if (parallel) return `${parallel.running} running in parallel · ${parallel.completed} of ${parallel.total} done`;
  const state = planHasRefusedStep(plan) ? (fixing ? COMMIT_FIXING_LABEL : COMMIT_BLOCKED_LABEL).toLowerCase()
    : planCommitWait(plan) ? "needs your OK" : plan.state;
  return `Plan: ${planProgressLabel(plan)} (${state})`;
}

/** Where a task's work stands: a word or two for its row, a sentence for the Pull Request rail, and what the
 *  rail offers (ship & merge, merge the open PR, resolve its conflicts, or view the merged pull request).
 *  Nothing at all for a task with no commits. A pull request that was closed without merging counts as none. */
export function taskProgress(
  { commits, pr, landed, latestReview, lane }: Pick<ChatSessionSummary, "commits" | "pr"> &
    Partial<Pick<ChatSessionSummary, "landed" | "latestReview">> &
    { lane?: TaskReviewLane | null },
): { label: string; sentence: string; action: "ship" | "merge" | "resolve" | "view" | null } {
  if (pr && pr.state !== "closed") {
    if (pr.state === "merged") {
      if (pr.revertedAt && pr.revertPrNumber) {
        return {
          label: `PR #${pr.number} reverted`,
          sentence: `Pull request #${pr.number} was reverted by pull request #${pr.revertPrNumber}.`,
          action: "view",
        };
      }
      const merged = `Pull request #${pr.number} was merged.`;
      return {
        label: `PR #${pr.number} merged`,
        sentence: landed ? `${merged} This task's copy is deleted.` : merged,
        action: "view",
      };
    }
    if (pr.conflicted) {
      return {
        label: `PR #${pr.number} · conflict`,
        sentence: `Pull request #${pr.number} has merge conflicts with ${pr.base || "its base"}.`,
        action: "resolve",
      };
    }
    return {
      label: `PR #${pr.number} open`,
      sentence: `Pull request #${pr.number} is open.`,
      action: "merge",
    };
  }
  if (commits <= 0) return { label: "", sentence: "", action: null };
  const count = commitLabel(commits);
  if (latestReview?.status === "running") {
    return { label: count, sentence: `${count} — review in progress.`, action: "ship" };
  }
  if (latestReview !== undefined || lane !== undefined) {
    const review = taskReviewState(latestReview ?? null);
    if (review.state === "changes" || review.state === "decision") {
      return { label: count, sentence: `${count} — changes requested in review.`, action: "ship" };
    }
    if (review.state === "stale") {
      return {
        label: count,
        sentence: latestReview?.changedDuring ? `${count} — the last review is out of date.`
          : latestReview && reviewComparedElsewhere(latestReview)
          ? `${count} — the last review does not cover what would merge.` : `${count} — new commits since last review.`,
        action: "ship",
      };
    }
    if (review.state === "failed") {
      return { label: count, sentence: `${count} — last review failed.`, action: "ship" };
    }
    if (review.state === "approved") {
      return { label: count, sentence: `${count} approved and ready to ship.`, action: "ship" };
    }
    if (review.state !== "none") {
      return { label: count, sentence: `${count} — ${review.label}.`, action: "ship" };
    }
    if (lane === "fast") {
      return { label: count, sentence: `${count} ready to ship (Fast lane).`, action: "ship" };
    }
    if (lane === "standard" || lane === "deep") {
      return { label: count, sentence: `${count} waiting for review.`, action: "ship" };
    }
  }
  return { label: count, sentence: `${count} ready to ship.`, action: "ship" };
}

/** `next`: Meridian has the next step and takes it by itself. */
export type TaskStatusKind = "merging" | "working" | "reviewing" | "next" | "waiting" | "pr" | "replied" | "draft" | "done" | "idle" | "failed";
export type TaskReviewState = "none" | "approved" | "advisory" | "changes" | "stale" | "warnings" | "reviewed" | "failed"
  | "decision" | "reply" | "sent" | "unworked" | "canceled" | "fast" | "check";
export type RowTone = "ready" | "attention" | "failed" | "active" | "rest";
export function planStepTone(status: ShownPlanStepStatus): RowTone {
  return status === "running" ? "active" : status === "failed" ? "failed" : status === "waiting" ? "attention" : "rest";
}

export type TaskStatus = {
  kind: TaskStatusKind; label: string; review?: TaskReviewState; cleanupFailed?: boolean;
  /** Set to `blocker` while the latest review round has an open blocker: the row is drawn red. */
  severity?: ReviewSeverity;
  /** The label with its reason, for the row's tooltip, where the row itself has no room for it. */
  detail?: string;
  /** The label says automation is not going on for the task: it stopped itself, or a person paused it. */
  automation?: "stopped" | "paused";
  /** The task's only next step is its pull request's checks finishing: there is nothing for a person to
   *  press, so its row is not in "Needs you" (`sidebarState`). The words and the colour stay the row's own. */
  waitsOn?: "checks";
};

export function taskReviewState(
  latestReview: ChatSessionSummary["latestReview"],
  recommendation: ShownRecommendation | null = recommendForTask({
    commits: 1, review: latestReview, repliedAfterSendBack: latestReview?.repliedAfterSendBack,
  }),
): { state: TaskReviewState; label: string; severity?: ReviewSeverity } {
  const badge = describeReviewStatus(latestReview);
  const action = recommendation?.action;
  if (action === "decide") {
    if (reviewSeverity(latestReview) !== "blocker") return { state: "decision", label: "Changes requested · decide" };
    const blockers = latestReview ? reviewFindingCounts(latestReview).blockerCount : 0;
    return { state: "decision", label: `${blockers > 1 ? countNoun(blockers, "blocker") : "Blocker"} · decide`, severity: "blocker" };
  }
  switch (badge?.kind) {
    case "approved": return { state: "approved", label: "Approved" };
    case "advisory": return { state: "advisory", label: badge.shortLabel };
    case "stale": return { state: "stale", label: "Review out of date · re-review" };
    case "fixes_ready": return { state: "stale", label: "Fixes ready · re-review" };
    case "issues": return badge.severity === "blocker"
      ? { state: "changes", label: "Changes requested", severity: "blocker" }
      : { state: "changes", label: "Changes requested" };
    case "unworked": {
      // Sent, at rest, and still open. The words say what is open and what to press; the colour is amber.
      const blockers = latestReview ? reviewFindingCounts(latestReview).blockerCount : 0;
      if (latestReview?.sendBack?.state !== "stopped") return { state: "reply", label: "No fix committed · re-review" };
      return {
        state: "unworked",
        label: blockers ? `Stopped · ${countNoun(blockers, "blocker")} · send again` : "Stopped · send findings again",
      };
    }
    case "sent_back": return action === "re_review"
      ? { state: "reply", label: "Task replied · re-review" }
      : { state: "sent", label: "Sent back to task" };
    case "failed": return { state: "failed", label: "Review failed" };
    case "canceled": return { state: "canceled", label: "Review canceled · retry" };
    case "warnings":
      return latestReview?.verdict === "changes_requested"
        ? { state: "changes", label: "Changes requested" }
        : { state: "warnings", label: badge.shortLabel };
    case "comment": return { state: "reviewed", label: `${badge.shortLabel} · re-review` };
    default: return { state: "none", label: "Not reviewed" };
  }
}

/** One semantic colour for every status-bearing element, including PR and step chips. A review's colour is
 *  the worst finding it left open: red for a blocker, amber otherwise. */
export function taskStatusTone({ kind, review, cleanupFailed, severity }: TaskStatus): RowTone {
  if (kind === "working" || kind === "reviewing" || kind === "merging" || kind === "next") return "active";
  if (cleanupFailed || kind === "failed" || review === "failed" || (kind === "pr" && !review)) return "failed";
  if (severity === "blocker") return "failed";
  if (kind === "done" || kind === "draft" || kind === "idle" || review === "sent") return "rest";
  if (review === "approved" || review === "fast") return "ready";
  return "attention";
}

/** "3 of 3 in use": how full the shared test slots are, so a waiting task is seen to wait on other runs. */
function testSlotUsage(slots: ChatSessionSummary["testSlots"]): string {
  return slots && slots.limit > 0 ? `${slots.inUse} of ${slots.limit} in use` : "";
}

/** The waiting row's tooltip and the line above the task's message box. */
export function waitingForTestsText(slots: ChatSessionSummary["testSlots"]): string {
  const usage = testSlotUsage(slots);
  return `Waiting for a test slot${usage ? `: ${usage} by other test runs` : ""}. Tests start automatically when one opens.`;
}

/** What a task's row, the phone's bar and the card say when its last reply asked the person something. */
export const WAITING_FOR_ANSWER = "Waiting for your answer";

/** What a row says while its task waits for the base branch to pass: "waiting on main". */
export function waitingOnBaseLabel(base: string | null | undefined): string {
  const name = (base ?? "").replace(/\s+/g, " ").trim();
  return `waiting on ${name.length > 24 ? `${name.slice(0, 23)}…` : name || "the base branch"}`;
}

/** What a row says of a task at rest over edits it has not committed: the card's button asks it to finish. */
export const UNCOMMITTED_EDITS_LABEL = "Uncommitted edits · ask to finish";

/** What a row says once its pull request's checks have been unfinished for half an hour. */
export const CHECKS_OVERDUE_LABEL = "checks still running";
const CHECKS_OVERDUE_DETAIL = "They have not finished in half an hour: open the pull request to see what they are waiting for.";

type StatusRow = Pick<ChatSessionSummary, "id" | "running" | "landed" | "pr"> & Partial<ChatSessionSummary>;

/** A paused task as it stands without automation: what its row would say if nothing were automatic for it. */
function atRest({ automationPaused: _pause, automation: _automation, automationStatus: _status, ...row }: StatusRow): StatusRow {
  return row;
}

export function taskStatus(row: StatusRow, opts?: { unread?: boolean }): TaskStatus {
  const { id, kind, running, merging, needsAttention, latestReview, landed, pr, done, draft, plan, cleanupError } = row;
  const commits = row.commits ?? 0;
  const open = pr?.state === "open" ? pr : null;
  // Meridian has the task's next step: the row says which, whatever the task's own state would name.
  const step = meridianStep(row);
  if (step) return { kind: "next", label: step.label, detail: step.says };
  if (merging) return { kind: "merging", label: pr && pr.state !== "closed" ? `Merging PR #${pr.number}…` : "Merging…" };
  if (needsAttention) return { kind: "waiting", label: "Needs approval" };
  // A copy that holds a test slot is testing, even while a second command of its own is in line.
  if (row.runningTests) return { kind: "working", label: "Running tests" };
  if (row.waitingForTests) {
    const usage = testSlotUsage(row.testSlots);
    return { kind: "working", label: `Waiting for a test slot${usage ? ` (${usage})` : ""}`, detail: waitingForTestsText(row.testSlots) };
  }
  if (running || (!draft && plan?.state === "running")) return { kind: "working", label: plan?.state === "running" ? "Running plan" : "Working" };
  if (isTaskReviewing(row)) return { kind: "reviewing", label: "Reviewing…" };
  if (draft) {
    const { who, label, says } = taskTurn(row);
    // Only a draft Meridian is starting, or could not start, is more than a draft.
    if (who) return { kind: who === "meridian" ? "next" : "waiting", label, detail: says };
    return { kind: "draft", label: "Draft" };
  }
  if (isTaskMerged({ landed, pr })) {
    if (cleanupError && !retainedFiles(cleanupError)) return { kind: "done", cleanupFailed: true, label: "Merged · cleanup failed" };
    return { kind: "done", label: pr?.revertedAt ? "Reverted" : "Merged" };
  }
  if (done) return { kind: "done", label: "Done" };
  if (isProjectChatSession({ id, kind })) return opts?.unread ? { kind: "replied", label: "Replied" } : { kind: "idle", label: "Idle" };
  // The task's last reply asked the person something: answering is the step, before anything else the task's
  // own state would name. The card in Details says the same (`answerBlock`), on every width.
  const asked = typeof row.waitingFor === "string" ? row.waitingFor.trim() : "";
  if (asked) return { kind: "waiting", label: WAITING_FOR_ANSWER, detail: asked };
  // Meridian could not go on and gave the task back: the reason comes first, short here and whole in the tooltip.
  const stalled = stalledReason(row);
  if (stalled) return { kind: "waiting", automation: "stopped", label: stalled.label, detail: answerLine(taskAnswer(row)) };
  const recovery = automationRecoveryText(row, open?.number);
  if (open?.conflicted) return { kind: "pr", label: `PR #${open.number} · conflict`, ...(recovery ? { detail: recovery } : {}) };
  if (row.hasLocalConflicts) return { kind: "failed", label: "Merge conflict" };
  if (open?.mergeError) {
    // A refused merge says why, or what to do, in the words Details uses (`explainMergeRefusal`). Checks
    // known to have failed come first: they are the likeliest reason and the first thing to put right.
    const why = explainMergeRefusal(open.mergeError, { pr: open.number, base: open.base });
    const failed = pullRequestChecksSaid(open);
    if (failed?.state === "failed") return { kind: "pr", label: `PR #${open.number} · checks failed`, detail: `${failed.text} ${why.text}` };
    // Nothing is wrong with the work when asking again is the whole step: amber, not red.
    const passing = why.kind === "base_modified" || why.kind === "behind" || why.kind === "head_moved" || why.kind === "checks_running";
    return { kind: "pr", label: `PR #${open.number} · ${why.row}`, detail: why.text, ...(passing ? { review: "check" as const } : {}) };
  }
  // Before the plan and review states: none of them can move while the work cannot reach the branch.
  // A commit that waits for the person's OK is a question (amber), not a refusal (red).
  // A plan step that waits for it is said the same way, and never as a failed step.
  const held = draft ? null : planCommitWait(plan);
  if (isCommitHold(row.commitFailure) || (held && !row.commitFailure)) {
    return { kind: "waiting", label: COMMIT_HOLD_LABEL, ...(held ? { detail: planCommitWaitSentence(held) } : {}) };
  }
  if (row.commitFailure) return { kind: "failed", label: COMMIT_BLOCKED_LABEL, detail: commitRefusedDetail({ ...row, commitFailure: row.commitFailure }) };
  // The copy is somewhere else: no review, pull request or plan step can act on the branch from there.
  if (row.offBranch) return { kind: "waiting", label: OFF_BRANCH_LABEL };
  const failedStep = plan?.steps.find((step) => step.status === "failed");
  // A step its own session declared blocked is worded as blocked, with the reason it gave.
  // The row has room for the two words only; the reason is its tooltip and is in the plan's own track.
  if (failedStep?.blocked) return { kind: "failed", label: blockedStepLabel(""), detail: blockedStepLabel(failedStep.error, 200) };
  if (plan?.state === "failed" || failedStep) return { kind: "failed", label: "Plan step failed" };
  if (plan?.state === "paused") return { kind: "waiting", label: "Plan paused · resume" };
  if (plan?.state === "idle") return { kind: "waiting", label: "Start plan" };
  // Automation stopped itself for this task. Explain what can lift the stop after the states
  // above, which name the same trouble more exactly (a conflict, a refused commit, a failed step).
  const stopped = automationStopReason(row);
  if (stopped) {
    // The row names what the card in Details names (`taskAnswer`). A reason that belongs to an older commit
    // is never the row's words: the row then says Resume automation when that is the step, and the task's
    // own state otherwise. A stop over failed checks or a conflict that still stands is the task's own
    // state already, in the row's usual words.
    const answer = taskAnswer(row);
    const said = answerLine(answer);
    const standing = rowStopStanding(row);
    const stale = Boolean(standing?.stale);
    // A stop that says something the task's own state does not (the review failed twice, a limit was
    // reached, no checks ran) leads the card's words, and stays the row's.
    const leads = Boolean(standing && !stale && (standing.kind === "no_checks" || (standing.kind === null && !standing.aboutChecks)));
    if (answer.step === "resume_automation" || leads) {
      if (stale) return { kind: "waiting", automation: "stopped", label: RESUME_AUTOMATION_LABEL, detail: said };
      return { kind: "waiting", automation: "stopped", label: automationStopRowLabel(stopped), detail: `Automation stopped for this task. ${stopped} ${recovery ?? "Resume it in Details when you have looked."}` };
    }
    const under = taskStatus(atRest(row), opts);
    return { ...under, automation: "stopped", detail: said };
  }
  // A person paused automation for this task (Stop, or Pause in Details): the row says so, with the reason,
  // because nothing else on it explains why a task automation was carrying is at rest. The task's own state
  // keeps its group and colour, and its words move to the tooltip.
  const paused = automationPauseWords(row);
  if (paused) {
    const under = taskStatus(atRest(row), opts);
    return { ...under, automation: "paused", label: paused.label, detail: `${paused.detail} The task: ${taskStatusText(under, commits)}.` };
  }
  if (open || commits > 0 || row.hasUncommitted) {
    const lane = row.reviewLaneOverride ?? row.suggestedLane;
    const recommendation = recommendForTask({
      commits, pr: open, review: latestReview, lane, workUnknown: Boolean(row.workUnknown),
      hasUncommitted: row.hasUncommitted, repliedAfterSendBack: latestReview?.repliedAfterSendBack,
      mergeWaiting: mergeAwaitsChecks(row),
    });
    const action = recommendation?.action;
    if (row.hasUncommitted && action === "check_work" && !row.workUnknown) return { kind: "waiting", label: UNCOMMITTED_EDITS_LABEL, detail: recommendation?.reason };
    // An open pull request over a branch with no commits of its own: the step is to look at the pull request.
    if (action === "check_work" && open && commits <= 0 && !row.workUnknown) {
      return { kind: "pr", label: `PR #${open.number} · check PR`, review: "check", detail: recommendation?.reason };
    }
    if (action === "check_work" || row.workUnknown) return { kind: "waiting", label: "Check task changes" };
    const review = taskReviewState(latestReview, recommendation);
    // Why the task stopped is the row's tooltip: the row has room for the state and the step only.
    const severity = {
      ...(review.severity ? { severity: review.severity } : {}),
      ...(review.state === "unworked" && recommendation?.reason ? { detail: recommendation.reason } : {}),
    };
    if (open) {
      // The work is ready and its checks are not: the row says so in place of "approved".
      if (action === "inspect_checks" || action === "send_failed_checks") return { kind: "pr", label: `PR #${open.number} · checks failed`, detail: recommendation?.reason };
      // Ready but for checks that have not finished: nothing to press, and not yet "approved".
      // A merge the person asked for is remembered: the row says what the task is doing about it.
      // Either way the next thing that happens is GitHub's, so the row waits on the checks, not on a person.
      // The checks failed for a reason the base branch has too, and Meridian is watching the base: the
      // next thing that happens is the base's, so the row waits, and is not a person's to look at.
      if (action === "wait_for_checks" && recommendation?.waits === "base") {
        return { kind: "pr", waitsOn: "checks", label: `PR #${open.number} · ${waitingOnBaseLabel(open.checksOnBase?.base)}`, review: "check", detail: recommendation.reason };
      }
      if (action === "wait_for_checks" && row.mergeWhenChecksPass) {
        return { kind: "pr", waitsOn: "checks", label: `PR #${open.number} · ${WAITING_FOR_CHECKS_LABEL.toLowerCase()}`, review: "check", detail: recommendation?.reason };
      }
      if (action === "wait_for_checks") {
        // Unfinished for so long that waiting is no longer the whole step: a person looks at them. Not
        // while automation is waiting for them itself, which has a limit of its own and says when it is up.
        if (open.checks?.overdue && row.automationStatus?.state !== "waiting_checks") {
          return { kind: "pr", label: `PR #${open.number} · ${CHECKS_OVERDUE_LABEL}`, review: "check", detail: `${recommendation?.reason ?? ""} ${CHECKS_OVERDUE_DETAIL}`.trim() };
        }
        return { kind: "pr", waitsOn: "checks", label: `PR #${open.number} · checks running`, review: "check", detail: recommendation?.reason };
      }
      const head = latestReview?.headSha ?? latestReview?.commitSha;
      if (review.state === "approved" && (!head || open.mergeableHead !== head)) {
        return { kind: "pr", label: `PR #${open.number} · approved · check PR`, review: "check" };
      }
      if (!latestReview && lane === "fast") return { kind: "pr", label: `PR #${open.number} · Fast · check PR`, review: "check" };
      return { kind: "pr", label: `PR #${open.number} · ${review.label.charAt(0).toLowerCase()}${review.label.slice(1)}`, review: review.state, ...severity };
    }
    if (!latestReview && action === "ship_merge") return { kind: "waiting", label: "Fast · ready to ship", review: "fast" };
    return { kind: "waiting", label: review.state === "approved" ? "Approved · ready to merge" : review.label, review: review.state, ...severity };
  }
  if (opts?.unread) return { kind: "replied", label: "Replied" };
  return { kind: "idle", label: "Idle" };
}

function commitLabel(commits: number) {
  return commits === 1 ? "1 commit" : `${commits} commits`;
}

export function taskStatusText(status: TaskStatus, commits: number): string {
  return status.kind === "waiting" && status.review === "none" && commits > 0 && !status.automation
    ? `${status.label} · ${commitLabel(commits)}` : status.label;
}

/** A refused task request. `ignored` is the full list of ignored files a close would delete, when the
 *  Bridge sent one; `ignoredCount` when there were too many to list. `commits` are the commits a close
 *  would delete (on no other branch, never pushed): how many, the newest ones' subjects, and the stamp
 *  of the whole set, which is what agreeing to lose them sends back. */
export interface IgnoredEntry { path: string; stamp: string }
const ignoredEntry = (value: unknown): value is IgnoredEntry => object(value) && string(value.path) && string(value.stamp);

export class ChatSessionError extends Error {
  constructor(
    message: string,
    readonly ignored?: IgnoredEntry[],
    readonly ignoredCount?: number,
    readonly commits?: { subjects: string[]; count: number; stamp: string },
    readonly processCheckBlocked?: boolean,
  ) { super(message); }
}

async function postSession(route: string, body: Record<string, unknown>, fallback: string): Promise<unknown> {
  try {
    const response = await requestBridge(meridianPath(`/project-chat/${route}`), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const reply: unknown = await response.json();
    if (!object(reply) || reply.ok !== true) throw new Error(fallback);
    return reply;
  } catch (error) {
    // A refused request carries the Bridge's own sentence (transport/http errorFromResponse).
    const said = error instanceof Error ? error.message : "";
    const envelope = error instanceof HttpTransportError ? error.body : {};
    throw new ChatSessionError(
      said && !said.startsWith("Daemon HTTP") ? said : fallback,
      Array.isArray(envelope.ignored) && envelope.ignored.every(ignoredEntry) ? envelope.ignored : undefined,
      typeof envelope.ignoredCount === "number" ? envelope.ignoredCount : undefined,
      Array.isArray(envelope.commits) && envelope.commits.every(string) && typeof envelope.commitCount === "number" && string(envelope.commitStamp)
        ? { subjects: envelope.commits, count: envelope.commitCount, stamp: envelope.commitStamp } : undefined,
      envelope.processCheckBlocked === true ? true : undefined,
    );
  }
}

/**
 * `next` with every row that reads the same as before replaced by its old object, and the old list itself when
 * nothing changed. A list that did not change keeps its identity, so a poll that found nothing new re-renders
 * nothing.
 */
export function keepUnchangedRows(prev: ChatSessionSummary[] | undefined, next: ChatSessionSummary[]): ChatSessionSummary[] {
  if (!prev || prev === next) return next;
  const before = new Map(prev.map((row) => [row.id, row]));
  let same = prev.length === next.length;
  const kept = next.map((row, index) => {
    const was = before.get(row.id);
    const keep = was !== undefined && (was === row || JSON.stringify(was) === JSON.stringify(row)) ? was : row;
    if (keep !== prev[index]) same = false;
    return keep;
  });
  return same ? prev : kept;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** The last task list each project answered with, and the validator the Bridge gave it. Kept for the life of
 *  the page: the list is asked for every few seconds and is the same nearly every time. */
const heldSessionLists = new Map<string, { etag: string; rows: ChatSessionSummary[] }>();

/** A project's rows. The same array comes back for as long as the Bridge says the list has not changed, and a
 *  changed list keeps the row objects that read the same: frozen so no caller can mutate a held answer. */
export async function listChatSessions(project: string, signal?: AbortSignal, options: { timeoutMs?: number } = {}): Promise<ChatSessionSummary[]> {
  const held = heldSessionLists.get(project);
  const response = await requestBridge(
    `${meridianPath("/project-chat/sessions")}?${new URLSearchParams({ project })}`,
    { ...(signal ? { signal } : {}), ...(held ? { headers: { "If-None-Match": held.etag } } : {}) },
    options,
  );
  if (response.status === 304 && held) return held.rows;
  const body: unknown = await response.json();
  if (!object(body) || !Array.isArray(body.sessions) || !body.sessions.every(sessionSummary)) {
    throw new Error("Invalid session list");
  }
  const rows = deepFreeze(keepUnchangedRows(held?.rows, body.sessions.map(normalizeSessionSummary)));
  const etag = response.headers?.get("ETag");
  if (etag) heldSessionLists.set(project, { etag, rows });
  else heldSessionLists.delete(project);
  return rows;
}

export async function createChatSession(
  project: string,
  title: string,
  model: string,
  /** `start` sends `prompt` as the opening turn in the same request; `context` adds the project context brief,
   *  which the Bridge builds, to a started task's opening message or to a draft. */
  opts?: { requestId?: string; attachments?: ProjectChatAttachment[]; effort?: string | undefined; projectChat?: boolean; draft?: boolean; prompt?: string; start?: boolean; context?: boolean; planSteps?: TaskPlanStepInput[] },
): Promise<ChatSessionSummary> {
  const fallback = opts?.projectChat
    ? "Couldn’t open a new project chat tab."
    : opts?.draft
      ? "Couldn’t save the draft task."
      : "Couldn’t start the task.";
  const reply = await postSession("session/create", {
    project,
    title,
    ...(model ? { model } : {}),
    effort: opts?.effort,
    ...(opts?.projectChat ? { projectChat: true } : {}),
    ...(opts?.draft ? { draft: true, prompt: opts.prompt ?? "" } : { prompt: opts?.prompt }),
    ...(opts?.start ? { start: true } : {}),
    ...(opts?.requestId ? { requestId: opts.requestId } : {}),
    ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
    ...(opts?.context ? { context: true } : {}),
    ...(opts?.planSteps ? { planSteps: opts.planSteps } : {}),
  }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

export async function updateDraftSession(
  project: string,
  session: string,
  patch: { hold?: boolean; removeAttachment?: number; title?: string; prompt?: string; model?: string; effort?: string | undefined },
): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t save the draft.";
  const reply = await postSession("session/draft", {
    project,
    session,
    ...(patch.hold !== undefined ? { hold: patch.hold } : {}),
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.removeAttachment !== undefined ? { removeAttachment: patch.removeAttachment } : {}),
    ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
    effort: patch.effort,
    ...(patch.model !== undefined ? { model: patch.model } : {}),
  }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

/** Says that the draft is open with changes that are not saved yet, so Meridian does not start it under them. */
export async function reportDraftEditing(project: string, session: string): Promise<void> {
  await postSession("session/draft", { project, session, editing: true }, "Couldn’t reach Meridian.");
}

export async function startDraftSession(
  project: string,
  session: string,
  opts: { title?: string; prompt?: string; model?: string; effort?: string | undefined } = {},
): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t start the task.";
  const reply = await postSession("session/start", {
    project,
    session,
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
    effort: opts.effort,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
  }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

export async function startPlanRun(project: string, session: string): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t start the plan.";
  const reply = await postSession("plan/start", { project, session }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

export async function pausePlanRun(project: string, session: string): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t pause the plan.";
  const reply = await postSession("plan/pause", { project, session }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

export async function retryPlanStep(project: string, session: string, stepIndex?: number): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t retry the plan step.";
  const reply = await postSession(
    "plan/retry",
    { project, session, ...(stepIndex !== undefined ? { stepIndex } : {}) },
    fallback,
  );
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

/** Marks a failed step done without running it again; with no index, the first failed step. */
export async function markPlanStepDone(project: string, session: string, stepIndex?: number): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t mark the plan step done.";
  const reply = await postSession(
    "plan/done",
    { project, session, ...(stepIndex !== undefined ? { stepIndex } : {}) },
    fallback,
  );
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

/** One step of a Grouped Plan Run in full: its brief and its latest attempt's output, tool calls and result. */
export async function fetchPlanStep(project: string, session: string, stepIndex: number, signal?: AbortSignal): Promise<TaskPlanStepLog> {
  const fallback = "Couldn’t load this step.";
  const query = new URLSearchParams({ project, session, step: String(stepIndex) });
  let reply: unknown;
  try {
    const response = await requestBridge(`${meridianPath("/project-chat/plan/step")}?${query}`, { ...(signal ? { signal } : {}) });
    reply = await response.json();
  } catch (error) {
    throw new Error(bridgeRefusal(error) || fallback);
  }
  if (!object(reply) || !planStepLog(reply.step, true)) throw new Error(fallback);
  return reply.step as TaskPlanStepLog;
}

/** The messages of one of a Project Chat's earlier sessions. */
export async function fetchEarlierSession(project: string, session: string, id: string, signal?: AbortSignal): Promise<ProjectChatMessage[]> {
  const fallback = "Couldn’t load this earlier session.";
  const query = new URLSearchParams(session === MAIN_SESSION ? { project, id } : { project, session, id });
  // As on the stream: images by reference, read one by one as the session is shown.
  query.set("images", "ref");
  let reply: unknown;
  try {
    const response = await requestBridge(`${meridianPath("/project-chat/earlier")}?${query}`, { ...(signal ? { signal } : {}) });
    reply = await response.json();
  } catch (error) {
    throw new Error(bridgeRefusal(error) || fallback);
  }
  if (!object(reply) || !Array.isArray(reply.messages) || !reply.messages.every(message)) throw new Error(fallback);
  return reply.messages;
}

export async function skipPlanStep(project: string, session: string): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t skip the plan step.";
  const reply = await postSession("plan/skip", { project, session }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

export async function sendChatMessage(
  project: string,
  session: string,
  text: string,
  attachments: ProjectChatAttachment[] = [],
): Promise<void> {
  await postSession("send", { project, session, text, attachments }, "Couldn’t send the message.");
}

/** Fetches read-only project & task details for the pop-out right-side drawer. */
export async function fetchChatStatus(project: string, session?: string, signal?: AbortSignal): Promise<ProjectChatStatus> {
  const params = new URLSearchParams({ project });
  if (session && session !== MAIN_SESSION) params.set("session", session);
  const response = await requestBridge(
    `${meridianPath("/project-chat/status")}?${params}`,
    signal ? { signal } : {},
    { timeoutMs: STATUS_READ_TIMEOUT_MS },
  );
  const body: unknown = await response.json();
  if (!object(body) || !object(body.project)) throw new Error("Invalid status response");
  return body as unknown as ProjectChatStatus;
}

/** Ships a task. With no pull request yet, one is opened and Meridian merges it once its checks have passed.
 *  An open pull request is merged directly, with no chat turn, unless its checks are still running: then that
 *  merge too is remembered and made when they pass. `overChecks` merges now whatever the checks say. */
export async function shipChatPullRequest(project: string, session: string, overChecks = false): Promise<void> {
  await postSession("pr", { project, session, merge: true, ...(overChecks ? { overChecks: true } : {}) }, "Couldn’t ship and merge the task.");
}

/** Forgets a merge that is waiting for the pull request's checks. */
export async function cancelChatMergeWhenChecksPass(project: string, session: string): Promise<void> {
  await postSession("pr/merge/cancel", { project, session }, "Couldn’t cancel the waiting merge.");
}

/** Opens the task's pull request through a turn, without merging it. */
export async function openChatPullRequest(project: string, session: string): Promise<void> {
  await postSession("pr", { project, session, merge: false }, "Couldn’t open the pull request.");
}

/** Checks the task's own branch out again in its copy. The Bridge refuses while that would lose work. */
export async function returnChatTaskBranch(project: string, session: string): Promise<void> {
  await postSession("branch/return", { project, session }, "Couldn’t return the copy to the task branch.");
}

/** Hands the failed checks of the task's open pull request to the task. The Bridge asks GitHub again and
 *  refuses, with the reason, anything short of checks that failed the commit the task is on. */
export async function sendChatFailedChecks(project: string, session: string): Promise<void> {
  await postSession("pr/checks/send", { project, session }, "Couldn’t send the failed checks to the task.");
}

/** Sends what refused the task's last commit to the task. `at` names the refusal on screen: the Bridge refuses,
 *  with the reason, when that is no longer the one that stands. */
export async function sendChatRefusedCommit(project: string, session: string, at: string): Promise<void> {
  await postSession("commit/send", { project, session, at }, "Couldn’t send the refused commit to the task.");
}

/** Allows the commit checks a task changed, exactly as `stamp` has them, and commits what waited for it. */
export async function allowChatChecks(project: string, session: string, stamp: string): Promise<void> {
  await postSession("checks/allow", { project, session, stamp }, "Couldn’t allow the changed checks.");
}

/** What a task changed in one of the scripts its commit waits with. */
export async function fetchChecksDiff(project: string, session: string, file: string, stamp: string): Promise<string> {
  const reply = await postSession("checks/diff", { project, session, file, stamp }, "Couldn’t read the changes.");
  return object(reply) && typeof reply.diff === "string" ? reply.diff : "";
}

/** Starts a turn in which the task's CLI merges its base into its branch and resolves the conflicts. */
export async function resolveChatPullRequestConflicts(project: string, session: string): Promise<void> {
  await postSession("pr", { project, session, resolveConflicts: true }, "Couldn’t start resolving the conflicts.");
}

/** Reverts a merged task's pull request via a new revert PR, or opens a conflict-resolution task if needed. */
export async function revertChatPullRequest(project: string, session: string): Promise<ProjectChatPrRevertResponse> {
  const fallback = "Couldn’t undo the shipped pull request.";
  const reply = await postSession("pr/revert", { project, session }, fallback);
  if (!object(reply) || (reply.status !== "reverted" && reply.status !== "conflict") || !string(reply.message)) {
    throw new Error(fallback);
  }
  return {
    ok: true,
    status: reply.status,
    ...(pullRequest(reply.revertPr) ? { revertPr: reply.revertPr } : {}),
    ...(sessionSummary(reply.conflictTask) ? { conflictTask: normalizeSessionSummary(reply.conflictTask) } : {}),
    message: reply.message,
  };
}

export async function renameChatSession(project: string, session: string, title: string): Promise<void> {
  await postSession("session/rename", { project, session, title }, "Couldn’t rename the task.");
}

export async function setChatSessionModel(project: string, session: string, model: string): Promise<void> {
  await postSession("model", { project, session, model }, "Couldn’t switch the task’s model.");
}

/** Changes a task's own automation settings: a key set to null goes back to the default. */
export async function setTaskAutomation(project: string, session: string, automation: AutomationPatch): Promise<TaskAutomationResponse> {
  return await postSession("automation", { project, session, automation }, "Couldn’t change automation for this task.") as TaskAutomationResponse;
}

/** Pauses automation for one task, or resumes it. */
export async function setTaskAutomationPaused(project: string, session: string, paused: boolean): Promise<TaskAutomationResponse> {
  return await postSession("automation/pause", { project, session, paused }, paused ? "Couldn’t pause automation." : "Couldn’t resume automation.") as TaskAutomationResponse;
}

export async function setChatSessionDone(project: string, session: string, done: boolean): Promise<void> {
  await postSession("session/done", { project, session, done }, done ? "Couldn’t mark the task done." : "Couldn’t reopen the task.");
}

/** Closes a task, which deletes its copy of the project and its branch. `agreed` is what the person was
 *  shown and agreed to lose: the exact ignored entries (with stamps), and the stamp of the commits no other
 *  branch has. The Bridge refuses if closing would lose anything else, or if either changed since. */
export async function closeChatSession(
  project: string,
  session: string,
  agreed: { ignored?: readonly IgnoredEntry[]; commits?: string; ignoreProcesses?: boolean } = {},
): Promise<void> {
  await postSession("session/close", {
    project, session,
    ...(agreed.ignored ? { discardIgnored: agreed.ignored } : {}),
    ...(agreed.commits ? { discardCommits: agreed.commits } : {}),
    ...(agreed.ignoreProcesses ? { ignoreProcesses: true } : {}),
  }, "Couldn’t close the task.");
}
