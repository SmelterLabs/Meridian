import type {
  ProjectChatAttachment, ProjectChatConflictResolution, ProjectChatFileRef, ProjectChatInterrupt,
  ProjectChatMessage, ProjectChatModel, ProjectChatModelChoice, ProjectChatPermission, ProjectChatPermissionChoice,
  ProjectChatPrRevertResponse, ProjectChatPullRequest, ProjectChatSend, ProjectChatSessionSummary, ProjectChatStatus,
  ProjectChatStreamEvent, TaskPlanRun, TaskPlanStep, TaskPlanStepInput, TaskPlanStepLog,
} from "../../../../shared/contracts/project-chat";
import type { TaskReviewLane, TaskReviewSummary } from "../../../../shared/contracts/review";
export type { ProjectChatConflictResolution, ProjectChatStatus };
import { meridianPath } from "../appPath";
import { describeReviewStatus } from "./reviewStatus";
import { isDocumentVisible } from "../visibility";
import { requestBridge } from "../transport/http";
import { LiveStream, bridgeRefusal, type LiveStreamAttempt, type LiveStreamEnv } from "../transport/liveStream";
import { HttpTransportError } from "../transport/types";

/** The pre-sessions chat of each project, in the project folder itself. */
export const MAIN_SESSION = "main";

const string = (value: unknown): value is string => typeof value === "string";
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const image = (value: unknown): value is ProjectChatAttachment =>
  object(value) && string(value.name) && string(value.mediaType) && value.mediaType.startsWith("image/") &&
  string(value.base64);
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
const model = (value: unknown): value is ProjectChatModel =>
  object(value) && string(value.id) && string(value.label) &&
  (value.efforts === undefined || (Array.isArray(value.efforts) && value.efforts.every(string))) &&
  (value.variantEffort === undefined || string(value.variantEffort));
const permission = (value: unknown): value is ProjectChatPermission | null =>
  value === null || (object(value) && string(value.id) && string(value.title) &&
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

function isChatEvent(value: unknown): value is ProjectChatStreamEvent {
  if (!object(value)) return false;
  switch (value.type) {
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
        typeof value.interrupting === "boolean" && permission(value.permission);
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
): Promise<void> {
  // Only a task can hold a Grouped Plan Run: its stream also asks for each running step's own output.
  const query = new URLSearchParams(session === MAIN_SESSION ? { project } : { project, session, planSteps: "1" });
  // Reconnect asks the Bridge to start a failed chat's CLI again, not only to send the stream again.
  if (recover) query.set("recover", "1");
  const response = await requestBridge(
    `${meridianPath("/project-chat/stream")}?${query}`,
    { signal, headers: { Accept: "application/x-ndjson" } },
  );
  if (!response.body) throw new Error("Missing chat stream");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder();
  let tail = "";
  let hasSnapshot = false;
  signal.addEventListener("abort", cancel);
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      tail += decoder.decode(value, { stream: !done });
      const lines = tail.split("\n");
      tail = done ? "" : lines.pop()!;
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
  new: "Couldn’t start a new conversation. Try again.",
  permission: "Couldn’t submit the choice. Try again.",
  cancel: "Couldn’t stop this turn. Try again.",
};

type Pending = { route: "send" | "new" | "model" };
const initialState = {
  // `reconnecting`: the stream dropped and is being reopened; the transcript stays as it was.
  connection: "loading" as "loading" | "connected" | "reconnecting" | "disconnected",
  messages: [] as ProjectChatMessage[],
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
  ) {
    this.stream = new LiveStream({
      open: (signal, beat) => {
        const recover = this.recoverNext;
        this.recoverNext = false;
        return readChat(this.project, this.session, signal, (events) => {
          if (signal.aborted || !this.isSelected()) return;
          let state = this.state;
          for (const event of events) {
            const patch = this.apply(event, state);
            if (patch) state = { ...state, ...patch };
          }
          if (state !== this.state) this.publish(state);
        }, recover, beat);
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
          models: event.models, model: event.model, effort: event.effort, turnId: event.turnId, streaming: null,
          interrupting: event.interrupting, permission: event.permission, pendingPermission: null,
          pending: null,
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
      if (route === "send") {
        if (pending && this.state.pending === pending) this.update({ pending: null, error: actionError.send });
        return false;
      }
      if (signal.aborted || !this.isSelected()) return true;
      const error = route === "model" && failure instanceof HttpTransportError && !failure.message.startsWith("Daemon HTTP")
        ? failure.message : actionError[route];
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
  (value.draftPrompt === undefined || string(value.draftPrompt)) &&
  (value.messageCount === undefined || typeof value.messageCount === "number") &&
  (value.lastAssistantMessageId === undefined || value.lastAssistantMessageId === null || string(value.lastAssistantMessageId)) &&
  (value.lastCommitModel === undefined || value.lastCommitModel === null || string(value.lastCommitModel)) &&
  (value.cleanupError === undefined || string(value.cleanupError));

const taskPlanStep = (value: unknown): value is TaskPlanStep =>
  object(value) && string(value.id) && string(value.title) && string(value.prompt) &&
  (value.status === "pending" || value.status === "running" || value.status === "done" || value.status === "failed" || value.status === "skipped") &&
  (value.commitSha === undefined || string(value.commitSha)) &&
  (value.error === undefined || string(value.error));

const taskPlanRun = (value: unknown): value is TaskPlanRun =>
  object(value) &&
  (value.state === "idle" || value.state === "running" || value.state === "paused" || value.state === "completed" || value.state === "failed") &&
  typeof value.currentStepIndex === "number" && Number.isInteger(value.currentStepIndex) &&
  Array.isArray(value.steps) && value.steps.every(taskPlanStep);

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
  return next;
}

/** Compact step progress label for a Grouped Plan Run (e.g. `2/4`, or `4∥ · 0/7` during a parallel wave). */
export function planProgressLabel(plan: TaskPlanRun): string {
  const total = plan.steps.length;
  if (!total) return "0/0";
  if (plan.state === "completed") return `${total}/${total}`;
  const completed = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const runningCount = plan.steps.filter((s) => s.status === "running").length;
  if (plan.state === "running") {
    if (runningCount > 1) return `${runningCount}∥ · ${completed}/${total}`;
    const active = Math.min(total, Math.max(1, plan.currentStepIndex + 1));
    return `${active}/${total}`;
  }
  return `${completed}/${total}`;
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
  const count = commits === 1 ? "1 commit" : `${commits} commits`;
  if (latestReview?.status === "running") {
    return { label: count, sentence: `${count} — review in progress.`, action: "ship" };
  }
  if (latestReview !== undefined || lane !== undefined) {
    const review = taskReviewState(latestReview ?? null);
    if (review.state === "changes") {
      return { label: count, sentence: `${count} — changes requested in review.`, action: "ship" };
    }
    if (review.state === "stale") {
      return { label: count, sentence: `${count} — new commits since last review.`, action: "ship" };
    }
    if (review.state === "failed") {
      return { label: count, sentence: `${count} — last review failed.`, action: "ship" };
    }
    if (review.state === "approved") {
      return { label: count, sentence: `${count} approved and ready to ship.`, action: "ship" };
    }
    if (review.state === "warnings" || review.state === "reviewed") {
      return { label: count, sentence: `${count} reviewed and ready to ship.`, action: "ship" };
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

export type TaskStatusKind = "merging" | "working" | "reviewing" | "waiting" | "pr" | "replied" | "draft" | "done" | "idle";

/** Where the review of a task's current commits stands, for a task waiting on the person to ship or merge:
 *  `none` (never reviewed, or the last run was canceled), `approved`, `changes` (changes requested, blockers,
 *  or findings sent back and not yet answered with commits), `stale` (commits newer than the last review),
 *  `warnings` and `reviewed` (a finished review that neither approved nor asked for changes) and `failed`. */
export type TaskReviewState = "none" | "approved" | "changes" | "stale" | "warnings" | "reviewed" | "failed";

/** The review state and its words for a task's row. The decision is `describeReviewStatus`, the same one
 *  the Details pane's review chip uses, so a review of older commits is `stale` and never `approved`. */
export function taskReviewState(
  latestReview: ChatSessionSummary["latestReview"],
): { state: TaskReviewState; label: string } {
  const badge = describeReviewStatus(latestReview);
  switch (badge?.kind) {
    case "approved": return { state: "approved", label: "Approved" };
    case "stale":
    case "fixes_ready": return { state: "stale", label: "Review out of date" };
    case "issues":
    case "sent_back": return { state: "changes", label: "Changes requested" };
    case "failed": return { state: "failed", label: "Review failed" };
    case "warnings":
      return latestReview?.verdict === "changes_requested"
        ? { state: "changes", label: "Changes requested" }
        : { state: "warnings", label: badge.shortLabel };
    case "comment":
      return latestReview?.verdict === "changes_requested"
        ? { state: "changes", label: "Changes requested" }
        : { state: "reviewed", label: "Reviewed" };
    default: return { state: "none", label: "Not reviewed" };
  }
}

/** The one status a task's row shows as an icon and a word. Merging takes precedence over a regular turn;
 *  pending approval beats a running turn; a turn in flight wins over an automated review and resting states;
 *  an in-flight automated review shows `Reviewing…` over resting states; a saved draft shows `Draft`; a merged
 *  or checked-off task is done; open PRs and unshipped commits stay actionable and say where their review
 *  stands (`review`; a conflicted PR says `conflict` instead); plain idle tasks show `Replied` while unread
 *  and calm to `Idle` once viewed. The project's own chat is idle when no turn is running. */
export function taskStatus(
  {
    id, kind, running, merging, needsAttention, latestReview, commits, landed, pr, done, draft,
  }: Pick<ChatSessionSummary, "id" | "running" | "landed" | "pr"> &
    Partial<Pick<ChatSessionSummary, "done" | "draft" | "kind" | "merging" | "needsAttention" | "latestReview" | "commits">>,
  opts?: { unread?: boolean },
): { kind: TaskStatusKind; label: string; review?: TaskReviewState } {
  if (merging) {
    const label = pr && pr.state !== "closed" ? `Merging PR #${pr.number}…` : "Merging…";
    return { kind: "merging", label };
  }
  if (needsAttention) return { kind: "waiting", label: "Needs approval" };
  if (running) return { kind: "working", label: "Working" };
  if (latestReview?.status === "running") return { kind: "reviewing", label: "Reviewing…" };
  if (draft) return { kind: "draft", label: "Draft" };
  if (isTaskMerged({ landed, pr })) return { kind: "done", label: "Merged" };
  if (done) return { kind: "done", label: "Done" };
  if (pr?.state === "open") {
    if (pr.conflicted) return { kind: "pr", label: `PR #${pr.number} · conflict` };
    const review = taskReviewState(latestReview);
    return { kind: "pr", label: `PR #${pr.number} · ${review.label.charAt(0).toLowerCase()}${review.label.slice(1)}`, review: review.state };
  }
  if (isProjectChatSession({ id, kind })) return { kind: "idle", label: "Idle" };
  if ((commits ?? 0) > 0) {
    const review = taskReviewState(latestReview);
    return { kind: "waiting", label: review.state === "approved" ? "Approved · ready to merge" : review.label, review: review.state };
  }
  if (opts?.unread) return { kind: "replied", label: "Replied" };
  return { kind: "idle", label: "Idle" };
}

/** The words on a task's row: its status, with the commit count after it where that adds something. An open
 *  pull request, an approved task and the settled states already say all there is to say. */
export function taskStatusText(status: ReturnType<typeof taskStatus>, progress: string): string {
  if (status.kind === "pr" || status.kind === "done" || status.kind === "replied" || status.kind === "idle" || status.kind === "draft") return status.label;
  if (status.review === "approved") return status.label;
  return progress ? `${status.label} · ${progress}` : status.label;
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

export async function listChatSessions(project: string, signal?: AbortSignal): Promise<ChatSessionSummary[]> {
  const response = await requestBridge(
    `${meridianPath("/project-chat/sessions")}?${new URLSearchParams({ project })}`,
    signal ? { signal } : {},
  );
  const body: unknown = await response.json();
  if (!object(body) || !Array.isArray(body.sessions) || !body.sessions.every(sessionSummary)) {
    throw new Error("Invalid session list");
  }
  return body.sessions.map(normalizeSessionSummary);
}

export async function createChatSession(
  project: string,
  title: string,
  model: string,
  /** `start` sends `prompt` as the opening turn in the same request; `context` adds the project context brief,
   *  which the Bridge builds, to a started task's opening message or to a draft. */
  opts?: { effort?: string | undefined; projectChat?: boolean; draft?: boolean; prompt?: string; start?: boolean; context?: boolean; planSteps?: TaskPlanStepInput[] },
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
    ...(opts?.context ? { context: true } : {}),
    ...(opts?.planSteps ? { planSteps: opts.planSteps } : {}),
  }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
}

export async function updateDraftSession(
  project: string,
  session: string,
  patch: { title?: string; prompt?: string; model?: string; effort?: string | undefined },
): Promise<ChatSessionSummary> {
  const fallback = "Couldn’t save the draft.";
  const reply = await postSession("session/draft", {
    project,
    session,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
    effort: patch.effort,
    ...(patch.model !== undefined ? { model: patch.model } : {}),
  }, fallback);
  if (!object(reply) || !sessionSummary(reply.session)) throw new Error(fallback);
  return normalizeSessionSummary(reply.session);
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
  );
  const body: unknown = await response.json();
  if (!object(body) || !object(body.project)) throw new Error("Invalid status response");
  return body as unknown as ProjectChatStatus;
}

/** Ships a task: opens a pull request if needed, merges it, and cleans up its copy and branches. An already
 *  open pull request is merged directly, with no chat turn. */
export async function shipChatPullRequest(project: string, session: string): Promise<void> {
  await postSession("pr", { project, session, merge: true }, "Couldn’t ship and merge the task.");
}

/** Opens the task's pull request through a turn, without merging it. */
export async function openChatPullRequest(project: string, session: string): Promise<void> {
  await postSession("pr", { project, session, merge: false }, "Couldn’t open the pull request.");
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
