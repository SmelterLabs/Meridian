/**
 * Loads, swaps and unloads models on a local server.
 *
 * Every change goes the same way, whoever asked for it:
 *
 * 1. `plan` reads the server and says what would happen. It changes nothing
 *    and returns a token over the request and the state it saw.
 * 2. `apply` takes the server's exclusive lock, reads the server again and
 *    refuses if the answer is no longer the planned one. Then it unloads what
 *    the plan names, loads the model, and asks the server every few seconds
 *    until its model list says the model is in memory. The server's own answer
 *    to a load request is never taken as proof.
 *
 * A turn that starts on a local model goes through `admitTurn`, which runs the
 * same steps by itself when the model is not loaded. Admission holds the
 * server's shared lock, so a turn cannot start in the middle of a swap: it
 * waits until the swap is done. A swap is refused while one of Meridian's own
 * turns runs on a model it would unload. Turns of other programs that use the
 * same server are not known here.
 *
 * Each server has its own lock, so a slow load on one never holds up another.
 *
 * A model with saved start and stop commands (a server that runs one model per
 * process) goes through the same steps: its plan is made from what every
 * server of its group serves, "unloading" runs a stop command and "loading" a
 * start command. Its lock is its group's, since the group shares hardware.
 */
import { createHash, randomUUID } from "node:crypto";

import type {
  LocalModelApplyRequest,
  LocalModelApplyResult,
  LocalModelOperations,
  LocalModelPhase,
  LocalModelPlan,
  LocalModelPlanRequest,
  LocalModelProgress,
  LocalModelSettings,
  LocalModelTurn,
} from "../../../../shared/contracts/local-model-lifecycle.js";
import type { LocalModelCommand, LocalModelProgram, LocalRuntime } from "../../../../shared/contracts/local-models.js";
import type { OperationResult } from "./adapter.js";
import type { LocalModelCommandStore } from "./commands.js";
import {
  computeManagedPlan, groupEndpoints, isRefusal, managedLockKey, servedState,
  type ManagedPlan, type ServedState,
} from "./managed.js";
import { portInUse as defaultPortInUse, runCommand as defaultRunCommand, type CommandRunner, type PortProbe } from "./processes.js";
import type { LocalModelsService, RuntimeHandle } from "./service.js";
import { LocalModelSettingsStore, parseLocalModelSettings } from "./settings.js";

/** A cold load of a large model can take minutes, so the whole change gets ten. */
export const LIFECYCLE_BUDGET_MS = 10 * 60 * 1000;
/** How often the server is asked whether the model is ready. */
export const LIFECYCLE_POLL_MS = 3000;
/** A plan nobody applied is forgotten after this. */
const PLAN_TTL_MS = 10 * 60 * 1000;
const MAX_PLANS = 64;
const MAX_MODEL_ID_LENGTH = 512;

/** A refusal or a failure, with the HTTP status its route answers and words for the user. */
export class LocalModelLifecycleError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LocalModelLifecycleError";
  }
}

export interface LocalModelLifecycleOptions {
  readonly service: Pick<LocalModelsService, "open" | "invalidate">;
  readonly settings: LocalModelSettingsStore;
  readonly now?: () => number;
  readonly budgetMs?: number;
  readonly pollMs?: number;
  /** The start and stop commands saved for models. Absent: no model has any. */
  readonly commands?: Pick<LocalModelCommandStore, "list">;
  /** Runs a saved command; tests pass a fake. */
  readonly runCommand?: CommandRunner;
  /** Whether a port is in use on this computer; tests pass a fake. */
  readonly portInUse?: PortProbe;
}

export interface TurnAdmission {
  readonly endpointId: string;
  readonly model: string;
  /** What the turn belongs to, in words. Named to the user when it stands in the way of a swap. */
  readonly label: string;
  /** Stopping the turn ends the wait, and a swap this turn started. */
  readonly signal?: AbortSignal;
  /** Each phase of a swap this turn started. */
  readonly onProgress?: (progress: LocalModelProgress) => void;
  /** Called once when the turn has to wait for a change someone else started on the server. */
  readonly onWait?: () => void;
}

/** Many readers or one writer, first come first served, so a waiting swap is not starved by new turns. */
class ServerLock {
  private readers = 0;
  private writer = false;
  private readonly queue: { exclusive: boolean; grant: () => void }[] = [];

  get changing(): boolean {
    return this.writer;
  }

  acquire(exclusive: boolean, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(cancelled());
        return;
      }
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        if (exclusive) this.writer = false;
        else this.readers -= 1;
        this.drain();
      };
      const entry = {
        exclusive,
        grant: (): void => {
          signal?.removeEventListener("abort", onAbort);
          if (exclusive) this.writer = true;
          else this.readers += 1;
          resolve(release);
        },
      };
      const onAbort = (): void => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(cancelled());
        this.drain();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
      this.drain();
    });
  }

  private drain(): void {
    for (let head = this.queue[0]; head; head = this.queue[0]) {
      if (this.writer || (head.exclusive && this.readers > 0)) return;
      this.queue.shift();
      head.grant();
    }
  }
}

function cancelled(): LocalModelLifecycleError {
  return new LocalModelLifecycleError(409, "cancelled", "Cancelled.");
}

function loadedModels(runtime: LocalRuntime): string[] {
  return runtime.models.filter((model) => model.state === "loaded").map((model) => model.id);
}

function list(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function parsePlanRequest(body: unknown): LocalModelPlanRequest {
  const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const clean = (value: unknown, max: number): string | null =>
    typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
  const endpointId = clean(record?.endpointId, 128);
  const model = clean(record?.model, MAX_MODEL_ID_LENGTH);
  if (endpointId === null || model === null) {
    throw new LocalModelLifecycleError(400, "bad_request", "A plan needs an endpointId and a model.");
  }
  if (record?.unload !== undefined && typeof record.unload !== "boolean") {
    throw new LocalModelLifecycleError(400, "bad_request", "unload must be true or false.");
  }
  return { endpointId, model, ...(record?.unload === true ? { unload: true } : {}) };
}

/**
 * What a request would do to a server in the state `runtime` describes. Pure:
 * the same answers give the same plan and the same token.
 */
export function computePlan(
  runtime: LocalRuntime,
  request: LocalModelPlanRequest,
  settings: LocalModelSettings,
  turns: readonly LocalModelTurn[],
): LocalModelPlan {
  const { model } = request;
  const loaded = loadedModels(runtime);
  const listed = runtime.models.some((row) => row.id === model);
  const isLoaded = loaded.includes(model);
  const { canLoad, canUnload } = runtime.capabilities;
  const base = { endpointId: runtime.id, endpointName: runtime.name, model, loaded };
  const settled = (action: "none" | "unavailable", message: string): LocalModelPlan => ({
    ...base, token: null, action, unload: [], load: null, activeTurns: [], needsAllowActiveTurns: false, blocked: null, message,
  });

  let unload: string[];
  let load: string | null;
  if (request.unload) {
    if (!canUnload) return settled("unavailable", `${model} is served by this server; it cannot be changed from Meridian.`);
    if (!isLoaded) return settled("none", `${model} is not loaded.`);
    unload = [model];
    load = null;
  } else {
    if (!canLoad) {
      return listed
        ? settled("none", `${model} is served by this server; it cannot be changed from Meridian.`)
        : settled("unavailable", `${runtime.name} is not serving ${model}. What it serves cannot be changed from Meridian.`);
    }
    if (!listed) return settled("unavailable", `${runtime.name} has no model named ${model}.`);
    unload = settings.oneModelPerServer && canUnload ? loaded.filter((id) => id !== model) : [];
    load = isLoaded ? null : model;
    if (load === null && unload.length === 0) return settled("none", `${model} is already loaded.`);
  }

  const activeTurns = turns.filter((turn) => turn.endpointId === runtime.id && unload.includes(turn.model));
  const action = request.unload ? "unload" : unload.length > 0 ? "swap" : "load";
  const busy = list(activeTurns.map((turn) => `"${turn.label}"`));
  const blocked = action !== "unload" && activeTurns.length > 0
    ? {
      code: "turn_running",
      message: `${runtime.name} cannot switch to ${model}: ${busy} ${activeTurns.length === 1 ? "is" : "are"} running on ` +
        `${list([...new Set(activeTurns.map((turn) => turn.model))])}, which would be unloaded. ` +
        "Wait for it to finish or stop it, then try again.",
    }
    : null;
  const steps = [
    ...(unload.length > 0 ? [`unload ${list(unload)}`] : []),
    ...(load !== null ? [`load ${load}`] : []),
  ].join(", then ");
  const token = createHash("sha256").update(JSON.stringify([
    runtime.id, runtime.kind, canLoad, canUnload, model, request.unload === true,
    [...loaded].sort(), unload, load, settings.oneModelPerServer,
  ])).digest("hex");
  return {
    ...base, token, action, unload, load, activeTurns,
    needsAllowActiveTurns: action === "unload" && activeTurns.length > 0,
    blocked,
    message: `${runtime.name} will ${steps}.`,
  };
}

interface Operation {
  readonly id: string;
  readonly abort: AbortController;
  latest: LocalModelProgress | null;
}

interface PlanRecord {
  readonly request: LocalModelPlanRequest;
  readonly activeTurns: number;
  readonly at: number;
}

/** What `read` found: a plan over the server's API, or one over a group's saved commands. */
type Reading =
  | { readonly kind: "api"; readonly plan: LocalModelPlan; readonly handle: RuntimeHandle }
  | { readonly kind: "managed"; readonly plan: LocalModelPlan; readonly managed: ManagedPlan };

/** What a running change has to work with: its phases, its deadline and its stop signal. */
interface OperationContext {
  readonly signal: AbortSignal;
  readonly deadline: number;
  emit(phase: LocalModelPhase, model: string | null, message: string): void;
  options(): { timeoutMs: number; signal: AbortSignal };
  fail(message: string, status?: number, code?: string): never;
  wait(ms: number, early: Promise<unknown> | null): Promise<void>;
}

export class LocalModelLifecycle {
  private readonly service: LocalModelLifecycleOptions["service"];
  private readonly settingsStore: LocalModelSettingsStore;
  private readonly now: () => number;
  private readonly budgetMs: number;
  private readonly pollMs: number;
  private readonly locks = new Map<string, ServerLock>();
  private readonly operations = new Map<string, Operation>();
  private readonly plans = new Map<string, PlanRecord>();
  private readonly turns = new Map<string, LocalModelTurn>();
  private readonly listeners = new Set<(progress: LocalModelProgress) => void>();
  private readonly commands: Pick<LocalModelCommandStore, "list"> | undefined;
  private readonly runCommand: CommandRunner;
  private readonly portInUse: PortProbe;
  /** The locks a change is running under, so a second change is refused at once instead of queued. */
  private readonly busy = new Set<string>();

  constructor(options: LocalModelLifecycleOptions) {
    this.service = options.service;
    this.settingsStore = options.settings;
    this.now = options.now ?? Date.now;
    this.budgetMs = options.budgetMs ?? LIFECYCLE_BUDGET_MS;
    this.pollMs = options.pollMs ?? LIFECYCLE_POLL_MS;
    this.commands = options.commands;
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.portInUse = options.portInUse ?? defaultPortInUse;
  }

  /** Every phase of every change, for the event stream. Returns the function that stops listening. */
  subscribe(listener: (progress: LocalModelProgress) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  settings(): Promise<LocalModelSettings> {
    return this.settingsStore.read();
  }

  /** Saved settings for Settings reads: refuses an unreadable or damaged file instead of returning defaults. */
  savedSettings(): Promise<LocalModelSettings> {
    return this.settingsStore.readSaved();
  }

  /** Saves the settings. Throws `LocalModelSettingsInputError` or `LocalModelSettingsUnreadableError`. */
  saveSettings(body: unknown): Promise<LocalModelSettings> {
    return this.settingsStore.write(parseLocalModelSettings(body));
  }

  async status(): Promise<LocalModelOperations> {
    return {
      operations: [...this.operations.values()].flatMap((operation) => operation.latest ? [operation.latest] : []),
      turns: [...this.turns.values()],
      settings: await this.settings(),
    };
  }

  /** What a request would do. Reads the server; changes nothing. */
  async plan(body: unknown): Promise<LocalModelPlan> {
    const request = parsePlanRequest(body);
    const { plan } = await this.read(request);
    if (plan.token !== null) this.remember(plan.token, { request, activeTurns: plan.activeTurns.length, at: this.now() });
    return plan;
  }

  /** Carries out a plan, if the server is still as the plan saw it. Resolves when the model is ready. */
  async apply(body: unknown): Promise<LocalModelApplyResult> {
    const input = body !== null && typeof body === "object" ? body as Partial<LocalModelApplyRequest> : {};
    if (typeof input.token !== "string" || (input.allowActiveTurns !== undefined && typeof input.allowActiveTurns !== "boolean") ||
      (input.allowConflict !== undefined && typeof input.allowConflict !== "boolean")) {
      throw new LocalModelLifecycleError(400, "bad_request", "Apply needs the token of a plan.");
    }
    const record = this.recall(input.token);
    if (!record) {
      throw new LocalModelLifecycleError(409, "plan_expired", "This plan is no longer current. Plan again.");
    }
    const { endpointId } = record.request;
    const key = await this.lockKey(endpointId, record.request.model);
    if (this.busy.has(key)) {
      throw new LocalModelLifecycleError(409, "operation_running", "Another model change is running on this server.");
    }
    const release = await this.lock(key).acquire(true);
    try {
      const reading = await this.read(record.request);
      const { plan } = reading;
      if (plan.token !== input.token || plan.activeTurns.length > record.activeTurns) {
        if (plan.token !== null) this.remember(plan.token, { request: record.request, activeTurns: plan.activeTurns.length, at: this.now() });
        throw new LocalModelLifecycleError(409, "state_changed",
          "The server changed since this was planned. Check the new plan and confirm again.", { plan });
      }
      if (plan.blocked) throw new LocalModelLifecycleError(409, plan.blocked.code, plan.blocked.message, { plan });
      if (plan.needsAllowActiveTurns && input.allowActiveTurns !== true) {
        const count = plan.activeTurns.length;
        throw new LocalModelLifecycleError(409, "active_turns",
          `${count} ${count === 1 ? "turn is" : "turns are"} running on ${plan.model}. Unloading it stops ${count === 1 ? "it" : "them"}.`,
          { plan });
      }
      if (plan.conflictPort != null && input.allowConflict !== true) {
        throw new LocalModelLifecycleError(409, "conflict_port",
          `Port ${plan.conflictPort} is in use by another program. Starting ${plan.model} may compete with it.`, { plan });
      }
      this.plans.delete(input.token);
      const loaded = await this.carryOut(reading, key);
      return { endpointId, model: plan.model, action: plan.action, loaded };
    } finally {
      release();
    }
  }

  /** Stops the change running on a server. False when none is. */
  cancel(endpointId: string): boolean {
    const operation = this.operations.get(endpointId);
    operation?.abort.abort();
    return operation !== undefined;
  }

  /**
   * Lets a turn start on a local model, loading the model first when it is not
   * in memory. Resolves with the function to call when the turn has ended.
   * Throws `LocalModelLifecycleError` with words for the chat when the model
   * cannot be made ready.
   */
  async admitTurn(admission: TurnAdmission): Promise<() => void> {
    const { endpointId, model, signal } = admission;
    const request: LocalModelPlanRequest = { endpointId, model };
    const key = await this.lockKey(endpointId, model);
    const lock = this.lock(key);
    const register = (): (() => void) => {
      const turn: LocalModelTurn = { id: randomUUID(), endpointId, model, label: admission.label };
      this.turns.set(turn.id, turn);
      return () => void this.turns.delete(turn.id);
    };
    const read = async (): Promise<Reading> => {
      const reading = await this.read(request);
      if (reading.plan.action === "unavailable") throw new LocalModelLifecycleError(409, "model_unavailable", reading.plan.message);
      return reading;
    };

    if (lock.changing) admission.onWait?.();
    const releaseShared = await lock.acquire(false, signal);
    try {
      if ((await read()).plan.action === "none") return register();
    } finally {
      releaseShared();
    }

    // The model has to be loaded: the same steps as `apply`, under the same lock.
    if (lock.changing) admission.onWait?.();
    const releaseExclusive = await lock.acquire(true, signal);
    try {
      const reading = await read();
      const { plan } = reading;
      if (plan.action === "none") return register();
      if (plan.blocked) throw new LocalModelLifecycleError(409, plan.blocked.code, plan.blocked.message);
      // A turn cannot ask whether to start a model beside another program's: that needs a person.
      if (plan.conflictPort != null) {
        throw new LocalModelLifecycleError(409, "conflict_port",
          `Port ${plan.conflictPort} is in use by another program, so ${model} was not started. ` +
          "Pick the model again to confirm starting it anyway, or close the other program.");
      }
      await this.carryOut(reading, key, admission);
      return register();
    } finally {
      releaseExclusive();
    }
  }

  /** Stops every running change. The Bridge is closing. */
  dispose(): void {
    for (const operation of this.operations.values()) operation.abort.abort();
    this.listeners.clear();
  }

  private lock(endpointId: string): ServerLock {
    let lock = this.locks.get(endpointId);
    if (!lock) {
      lock = new ServerLock();
      this.locks.set(endpointId, lock);
    }
    return lock;
  }

  private remember(token: string, record: PlanRecord): void {
    this.plans.delete(token);
    this.plans.set(token, record);
    while (this.plans.size > MAX_PLANS) this.plans.delete(this.plans.keys().next().value!);
  }

  private recall(token: string): PlanRecord | null {
    const record = this.plans.get(token);
    if (record && this.now() - record.at > PLAN_TTL_MS) {
      this.plans.delete(token);
      return null;
    }
    return record ?? null;
  }

  /** The saved commands of a model, or null when it has none (its server is changed through its API). */
  private async commandFor(endpointId: string, model: string): Promise<{ target: LocalModelCommand; all: LocalModelCommand[] } | null> {
    const all = (await this.commands?.list()) ?? [];
    const target = all.find((entry) => entry.endpointId === endpointId && entry.model === model);
    return target ? { target, all } : null;
  }

  /** The lock a change to this model takes: its group's when it has commands, else its server's. */
  private async lockKey(endpointId: string, model: string): Promise<string> {
    const managed = await this.commandFor(endpointId, model);
    return managed ? managedLockKey(managed.target) : endpointId;
  }

  /** Reads what is needed to plan `request`, and plans it. */
  private async read(request: LocalModelPlanRequest): Promise<Reading> {
    const managed = await this.commandFor(request.endpointId, request.model);
    if (!managed) {
      const { handle, runtime } = await this.observe(request.endpointId);
      return { kind: "api", handle, plan: computePlan(runtime, request, await this.settings(), [...this.turns.values()]) };
    }
    const { target, all } = managed;
    const served = new Map<string, ServedState>();
    const names = new Map<string, string>();
    await Promise.all(groupEndpoints(target, all).map(async (endpointId) => {
      const state = await this.served(endpointId);
      served.set(endpointId, state.state);
      names.set(endpointId, state.name);
    }));
    const conflictInUse = target.conflictPort !== null ? await this.portInUse(target.conflictPort) : undefined;
    const result = computeManagedPlan(request, target, all, { served, names, conflictInUse }, [...this.turns.values()]);
    if (isRefusal(result)) throw new LocalModelLifecycleError(409, result.code, result.message);
    return { kind: "managed", plan: result.plan, managed: result };
  }

  /** What a one-model server is serving now, and its name. A row that no longer exists cannot be read. */
  private async served(endpointId: string): Promise<{ state: ServedState; name: string }> {
    const handle = await this.service.open(endpointId);
    if (!handle) return { state: { kind: "unknown" }, name: endpointId };
    const runtime = await handle.inspect();
    return { state: servedState(runtime), name: runtime.name };
  }

  private carryOut(reading: Reading, key: string, caller?: Pick<TurnAdmission, "signal" | "onProgress">): Promise<string[]> {
    return reading.kind === "api"
      ? this.execute(reading.handle, reading.plan, key, caller)
      : this.executeManaged(reading.managed, key, caller);
  }

  private async observe(endpointId: string): Promise<{ handle: RuntimeHandle; runtime: LocalRuntime }> {
    const handle = await this.service.open(endpointId);
    if (!handle) throw new LocalModelLifecycleError(404, "unknown_endpoint", "There is no such model server.");
    const runtime = await handle.inspect();
    if (runtime.status !== "running") {
      throw new LocalModelLifecycleError(409, "server_unavailable",
        runtime.status === "not_running"
          ? `${runtime.name} is not running. Start it, then try again.`
          : `${runtime.name} cannot be used: ${runtime.error?.message ?? "it did not answer as a model server."}`);
    }
    return { handle, runtime };
  }

  /**
   * Runs one change: registers it, sends its phases, gives it a deadline and a
   * stop signal, and turns whatever ends it into a `failed` phase and an error.
   */
  private async operate(
    plan: LocalModelPlan,
    key: string,
    caller: Pick<TurnAdmission, "signal" | "onProgress"> | undefined,
    body: (context: OperationContext) => Promise<string[]>,
  ): Promise<string[]> {
    const operation: Operation = { id: randomUUID(), abort: new AbortController(), latest: null };
    const { signal } = operation.abort;
    const stop = (): void => operation.abort.abort();
    if (caller?.signal?.aborted) stop();
    caller?.signal?.addEventListener("abort", stop, { once: true });
    this.operations.set(plan.endpointId, operation);
    this.busy.add(key);

    const emit = (phase: LocalModelPhase, model: string | null, message: string, wasCancelled = false): void => {
      const progress: LocalModelProgress = {
        operationId: operation.id, endpointId: plan.endpointId, endpointName: plan.endpointName,
        phase, model, message, ...(wasCancelled ? { cancelled: true } : {}),
        at: new Date(this.now()).toISOString(),
      };
      operation.latest = progress;
      for (const listener of [...this.listeners]) listener(progress);
      caller?.onProgress?.(progress);
    };
    const deadline = this.now() + this.budgetMs;
    const options = () => ({ timeoutMs: Math.max(1, deadline - this.now()), signal });
    const fail = (message: string, status = 502, code = "failed"): never => {
      throw new LocalModelLifecycleError(status, code, message);
    };
    const context: OperationContext = {
      signal, deadline, emit, options, fail,
      wait: (ms, early) => this.wait(ms, signal, early),
    };
    try {
      return await body(context);
    } catch (error) {
      const aborted = signal.aborted;
      const reason = aborted ? "Cancelled." : error instanceof Error ? error.message : "The model server could not be changed.";
      emit("failed", plan.load ?? plan.unload[0] ?? plan.model, `Failed: ${reason}`, aborted);
      throw aborted ? cancelled() : error instanceof LocalModelLifecycleError ? error : new LocalModelLifecycleError(502, "failed", reason);
    } finally {
      // A request or a command still on its way is ended with the change that sent it.
      stop();
      caller?.signal?.removeEventListener("abort", stop);
      this.operations.delete(plan.endpointId);
      this.busy.delete(key);
      this.service.invalidate();
    }
  }

  /** Unloads, loads and waits for the server to say so. Resolves with the models in memory at the end. */
  private execute(handle: RuntimeHandle, plan: LocalModelPlan, key: string, caller?: Pick<TurnAdmission, "signal" | "onProgress">): Promise<string[]> {
    return this.operate(plan, key, caller, async ({ signal, deadline, emit, options, fail, wait }) => {
    const adapter = handle.adapter();
    const refused = (result: OperationResult): void => {
      if (signal.aborted) throw cancelled();
      if (!result.ok) fail(result.message);
    };
    /** Asks the server until `done` says yes. `pending` ends a wait early when the server answers the load request. */
    const until = async (
      what: string,
      done: (runtime: LocalRuntime) => boolean,
      pending?: () => Promise<unknown> | null,
    ): Promise<void> => {
      for (;;) {
        if (signal.aborted) throw cancelled();
        const runtime = await handle.inspect();
        if (signal.aborted) throw cancelled();
        if (runtime.status === "not_running") fail(`${plan.endpointName} stopped answering while ${what}.`);
        if (runtime.status === "running" && done(runtime)) return;
        if (this.now() >= deadline) {
          fail(`${plan.endpointName} was still ${what} after ${Math.round(this.budgetMs / 60000) || 1} minutes.`, 504, "timeout");
        }
        await wait(Math.min(this.pollMs, Math.max(1, deadline - this.now())), pending?.() ?? null);
      }
    };

    {
      if (!adapter) return fail(`${plan.endpointName} is no longer recognised as a model server.`);
      for (const model of plan.unload) {
        emit("unloading", model, `Unloading ${model}`);
        if (!adapter.unload) return fail(`${model} is served by this server; it cannot be changed from Meridian.`);
        refused(await adapter.unload(handle.io, model, options()));
        await until(`unloading ${model}`, (runtime) => !loadedModels(runtime).includes(model));
      }
      const model = plan.load;
      if (model !== null) {
        emit("loading", model, `Loading ${model}`);
        if (!adapter.load) return fail(`${model} is served by this server; it cannot be changed from Meridian.`);
        let answer: OperationResult | null = null;
        const sent = adapter.load(handle.io, model, options()).then((result) => { answer = result; });
        const exact = (await this.settings()).oneModelPerServer && adapter.unload !== undefined;
        try {
          await until(`loading ${model}`, (runtime) => {
            // Until the server has answered the load request, the reads only watch for a server that died:
            // a model can be listed while it is still loading, and ending the request then could end the load.
            const result = answer as OperationResult | null;
            if (result === null) return false;
            refused(result);
            if (result.ok && result.wakesOnRequest) return true;
            const loaded = loadedModels(runtime);
            if (!loaded.includes(model)) return false;
            const others = loaded.filter((id) => id !== model);
            // One model per server was asked for, and another program put a second one in meanwhile.
            if (exact && others.length > 0) {
              fail(`${list(others)} was loaded on ${plan.endpointName} while ${model} was loading. Try again.`, 409, "state_changed");
            }
            return true;
          }, () => (answer === null ? sent : null));
        } catch (error) {
          // A server that failed the load itself explains more than the poll that noticed.
          const result = answer as OperationResult | null;
          if (!signal.aborted && result !== null && !result.ok) fail(result.message);
          throw error;
        }
      }
      const runtime = await handle.inspect();
      emit("ready", model, "Ready");
      return runtime.status === "running" ? loadedModels(runtime) : [];
    }
    });
  }

  /**
   * Stops the group's running model with its stop command and starts the
   * target with its start command. A stop counts only once the command has
   * exited successfully and the model's port has closed; a start only once the
   * server lists exactly the target model.
   */
  private executeManaged(managed: ManagedPlan, key: string, caller?: Pick<TurnAdmission, "signal" | "onProgress">): Promise<string[]> {
    const { plan, current, target } = managed;
    return this.operate(plan, key, caller, async ({ signal, deadline, emit, fail, wait }) => {
      const minutes = Math.round(this.budgetMs / 60000) || 1;
      /** Runs `program` and asks `settled` every few seconds until it says yes. */
      const run = async (
        program: LocalModelProgram,
        what: "start" | "stop",
        model: string,
        settled: (exited: boolean) => Promise<boolean>,
      ): Promise<void> => {
        let child;
        try {
          child = this.runCommand(program);
        } catch {
          return fail(`The ${what} command for ${model} could not be run. Check its program path.`);
        }
        let exit: { code: number | null } | null = null;
        void child.exited.then((result) => { exit = result; });
        const ended = (): { code: number | null } | null => exit;
        let ok = false;
        try {
          for (;;) {
            if (signal.aborted) throw cancelled();
            const result = ended();
            if (result !== null && result.code !== 0) {
              fail(`The ${what} command for ${model} ended with ${result.code === null ? "a signal" : `exit code ${result.code}`}.`);
            }
            if (await settled(result !== null)) {
              ok = true;
              return;
            }
            if (this.now() >= deadline) {
              fail(what === "start"
                ? `${plan.endpointName} did not serve ${model} within ${minutes} minutes of its start command.`
                : result === null
                  ? `The stop command for ${model} did not finish within ${minutes} minutes.`
                  : `${model} still answers after its stop command finished.`, 504, "timeout");
            }
            await wait(Math.min(this.pollMs, Math.max(1, deadline - this.now())), result === null ? child.exited : null);
          }
        } finally {
          // A command that has not settled is ended; a start that worked may be the server itself, and stays.
          if (!ok && ended() === null) await child.kill();
        }
      };

      if (current && plan.unload.length > 0) {
        emit("unloading", current.model, `Stopping ${current.model}`);
        await run(current.stop!, "stop", current.model,
          async (exited) => exited && (await this.served(current.endpointId)).state.kind === "down");
      }
      if (plan.load !== null) {
        // Nothing may have come up on the target's port while the other model stopped.
        const before = (await this.served(target.endpointId)).state;
        if (before.kind !== "down") {
          fail(`${plan.endpointName} is already answering, so ${plan.load} was not started. Check the plan again.`, 409, "state_changed");
        }
        emit("loading", plan.load, `Starting ${plan.load}`);
        await run(target.start!, "start", plan.load, async () => {
          const now = (await this.served(target.endpointId)).state;
          if (now.kind === "serving" && now.model !== target.model) {
            fail(`${plan.endpointName} started serving ${now.model}, not ${target.model}. Check the start command.`, 502, "wrong_model");
          }
          return now.kind === "serving";
        });
      }
      emit("ready", plan.load, "Ready");
      return plan.load !== null ? [plan.load] : [];
    });
  }

  /** Waits `ms`, or until `early` settles, or until the change is cancelled. */
  private wait(ms: number, signal: AbortSignal, early: Promise<unknown> | null): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      void early?.then(done, done);
    });
  }
}
