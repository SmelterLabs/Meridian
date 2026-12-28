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
import { computeManagedPlan, groupEndpoints, isRefusal, managedLockKey, servedState, } from "./managed.js";
import { portInUse as defaultPortInUse, runCommand as defaultRunCommand } from "./processes.js";
import { parseLocalModelSettings } from "./settings.js";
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
    status;
    code;
    detail;
    constructor(status, code, message, detail) {
        super(message);
        this.status = status;
        this.code = code;
        this.detail = detail;
        this.name = "LocalModelLifecycleError";
    }
}
/** Many readers or one writer, first come first served, so a waiting swap is not starved by new turns. */
class ServerLock {
    readers = 0;
    writer = false;
    queue = [];
    get changing() {
        return this.writer;
    }
    acquire(exclusive, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(cancelled());
                return;
            }
            let released = false;
            const release = () => {
                if (released)
                    return;
                released = true;
                if (exclusive)
                    this.writer = false;
                else
                    this.readers -= 1;
                this.drain();
            };
            const entry = {
                exclusive,
                grant: () => {
                    signal?.removeEventListener("abort", onAbort);
                    if (exclusive)
                        this.writer = true;
                    else
                        this.readers += 1;
                    resolve(release);
                },
            };
            const onAbort = () => {
                const index = this.queue.indexOf(entry);
                if (index < 0)
                    return;
                this.queue.splice(index, 1);
                reject(cancelled());
                this.drain();
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            this.queue.push(entry);
            this.drain();
        });
    }
    drain() {
        for (let head = this.queue[0]; head; head = this.queue[0]) {
            if (this.writer || (head.exclusive && this.readers > 0))
                return;
            this.queue.shift();
            head.grant();
        }
    }
}
function cancelled() {
    return new LocalModelLifecycleError(409, "cancelled", "Cancelled.");
}
function loadedModels(runtime) {
    return runtime.models.filter((model) => model.state === "loaded").map((model) => model.id);
}
function list(names) {
    return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
function parsePlanRequest(body) {
    const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body : null;
    const clean = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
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
export function computePlan(runtime, request, settings, turns) {
    const { model } = request;
    const loaded = loadedModels(runtime);
    const listed = runtime.models.some((row) => row.id === model);
    const isLoaded = loaded.includes(model);
    const { canLoad, canUnload } = runtime.capabilities;
    const base = { endpointId: runtime.id, endpointName: runtime.name, model, loaded };
    const settled = (action, message) => ({
        ...base, token: null, action, unload: [], load: null, activeTurns: [], needsAllowActiveTurns: false, blocked: null, message,
    });
    let unload;
    let load;
    if (request.unload) {
        if (!canUnload)
            return settled("unavailable", `${model} is served by this server; it cannot be changed from Meridian.`);
        if (!isLoaded)
            return settled("none", `${model} is not loaded.`);
        unload = [model];
        load = null;
    }
    else {
        if (!canLoad) {
            return listed
                ? settled("none", `${model} is served by this server; it cannot be changed from Meridian.`)
                : settled("unavailable", `${runtime.name} is not serving ${model}. What it serves cannot be changed from Meridian.`);
        }
        if (!listed)
            return settled("unavailable", `${runtime.name} has no model named ${model}.`);
        unload = settings.oneModelPerServer && canUnload ? loaded.filter((id) => id !== model) : [];
        load = isLoaded ? null : model;
        if (load === null && unload.length === 0)
            return settled("none", `${model} is already loaded.`);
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
export class LocalModelLifecycle {
    service;
    settingsStore;
    now;
    budgetMs;
    pollMs;
    locks = new Map();
    operations = new Map();
    plans = new Map();
    turns = new Map();
    listeners = new Set();
    commands;
    runCommand;
    portInUse;
    /** The locks a change is running under, so a second change is refused at once instead of queued. */
    busy = new Set();
    constructor(options) {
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
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    settings() {
        return this.settingsStore.read();
    }
    /** Saves the settings. Throws `LocalModelSettingsInputError`. */
    saveSettings(body) {
        return this.settingsStore.write(parseLocalModelSettings(body));
    }
    async status() {
        return {
            operations: [...this.operations.values()].flatMap((operation) => operation.latest ? [operation.latest] : []),
            turns: [...this.turns.values()],
            settings: await this.settings(),
        };
    }
    /** What a request would do. Reads the server; changes nothing. */
    async plan(body) {
        const request = parsePlanRequest(body);
        const { plan } = await this.read(request);
        if (plan.token !== null)
            this.remember(plan.token, { request, activeTurns: plan.activeTurns.length, at: this.now() });
        return plan;
    }
    /** Carries out a plan, if the server is still as the plan saw it. Resolves when the model is ready. */
    async apply(body) {
        const input = body !== null && typeof body === "object" ? body : {};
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
                if (plan.token !== null)
                    this.remember(plan.token, { request: record.request, activeTurns: plan.activeTurns.length, at: this.now() });
                throw new LocalModelLifecycleError(409, "state_changed", "The server changed since this was planned. Check the new plan and confirm again.", { plan });
            }
            if (plan.blocked)
                throw new LocalModelLifecycleError(409, plan.blocked.code, plan.blocked.message, { plan });
            if (plan.needsAllowActiveTurns && input.allowActiveTurns !== true) {
                const count = plan.activeTurns.length;
                throw new LocalModelLifecycleError(409, "active_turns", `${count} ${count === 1 ? "turn is" : "turns are"} running on ${plan.model}. Unloading it stops ${count === 1 ? "it" : "them"}.`, { plan });
            }
            if (plan.conflictPort != null && input.allowConflict !== true) {
                throw new LocalModelLifecycleError(409, "conflict_port", `Port ${plan.conflictPort} is in use by another program. Starting ${plan.model} may compete with it.`, { plan });
            }
            this.plans.delete(input.token);
            const loaded = await this.carryOut(reading, key);
            return { endpointId, model: plan.model, action: plan.action, loaded };
        }
        finally {
            release();
        }
    }
    /** Stops the change running on a server. False when none is. */
    cancel(endpointId) {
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
    async admitTurn(admission) {
        const { endpointId, model, signal } = admission;
        const request = { endpointId, model };
        const key = await this.lockKey(endpointId, model);
        const lock = this.lock(key);
        const register = () => {
            const turn = { id: randomUUID(), endpointId, model, label: admission.label };
            this.turns.set(turn.id, turn);
            return () => void this.turns.delete(turn.id);
        };
        const read = async () => {
            const reading = await this.read(request);
            if (reading.plan.action === "unavailable")
                throw new LocalModelLifecycleError(409, "model_unavailable", reading.plan.message);
            return reading;
        };
        if (lock.changing)
            admission.onWait?.();
        const releaseShared = await lock.acquire(false, signal);
        try {
            if ((await read()).plan.action === "none")
                return register();
        }
        finally {
            releaseShared();
        }
        // The model has to be loaded: the same steps as `apply`, under the same lock.
        if (lock.changing)
            admission.onWait?.();
        const releaseExclusive = await lock.acquire(true, signal);
        try {
            const reading = await read();
            const { plan } = reading;
            if (plan.action === "none")
                return register();
            if (plan.blocked)
                throw new LocalModelLifecycleError(409, plan.blocked.code, plan.blocked.message);
            // A turn cannot ask whether to start a model beside another program's: that needs a person.
            if (plan.conflictPort != null) {
                throw new LocalModelLifecycleError(409, "conflict_port", `Port ${plan.conflictPort} is in use by another program, so ${model} was not started. ` +
                    "Pick the model again to confirm starting it anyway, or close the other program.");
            }
            await this.carryOut(reading, key, admission);
            return register();
        }
        finally {
            releaseExclusive();
        }
    }
    /** Stops every running change. The Bridge is closing. */
    dispose() {
        for (const operation of this.operations.values())
            operation.abort.abort();
        this.listeners.clear();
    }
    lock(endpointId) {
        let lock = this.locks.get(endpointId);
        if (!lock) {
            lock = new ServerLock();
            this.locks.set(endpointId, lock);
        }
        return lock;
    }
    remember(token, record) {
        this.plans.delete(token);
        this.plans.set(token, record);
        while (this.plans.size > MAX_PLANS)
            this.plans.delete(this.plans.keys().next().value);
    }
    recall(token) {
        const record = this.plans.get(token);
        if (record && this.now() - record.at > PLAN_TTL_MS) {
            this.plans.delete(token);
            return null;
        }
        return record ?? null;
    }
    /** The saved commands of a model, or null when it has none (its server is changed through its API). */
    async commandFor(endpointId, model) {
        const all = (await this.commands?.list()) ?? [];
        const target = all.find((entry) => entry.endpointId === endpointId && entry.model === model);
        return target ? { target, all } : null;
    }
    /** The lock a change to this model takes: its group's when it has commands, else its server's. */
    async lockKey(endpointId, model) {
        const managed = await this.commandFor(endpointId, model);
        return managed ? managedLockKey(managed.target) : endpointId;
    }
    /** Reads what is needed to plan `request`, and plans it. */
    async read(request) {
        const managed = await this.commandFor(request.endpointId, request.model);
        if (!managed) {
            const { handle, runtime } = await this.observe(request.endpointId);
            return { kind: "api", handle, plan: computePlan(runtime, request, await this.settings(), [...this.turns.values()]) };
        }
        const { target, all } = managed;
        const served = new Map();
        const names = new Map();
        await Promise.all(groupEndpoints(target, all).map(async (endpointId) => {
            const state = await this.served(endpointId);
            served.set(endpointId, state.state);
            names.set(endpointId, state.name);
        }));
        const conflictInUse = target.conflictPort !== null ? await this.portInUse(target.conflictPort) : undefined;
        const result = computeManagedPlan(request, target, all, { served, names, conflictInUse }, [...this.turns.values()]);
        if (isRefusal(result))
            throw new LocalModelLifecycleError(409, result.code, result.message);
        return { kind: "managed", plan: result.plan, managed: result };
    }
    /** What a one-model server is serving now, and its name. A row that no longer exists cannot be read. */
    async served(endpointId) {
        const handle = await this.service.open(endpointId);
        if (!handle)
            return { state: { kind: "unknown" }, name: endpointId };
        const runtime = await handle.inspect();
        return { state: servedState(runtime), name: runtime.name };
    }
    carryOut(reading, key, caller) {
        return reading.kind === "api"
            ? this.execute(reading.handle, reading.plan, key, caller)
            : this.executeManaged(reading.managed, key, caller);
    }
    async observe(endpointId) {
        const handle = await this.service.open(endpointId);
        if (!handle)
            throw new LocalModelLifecycleError(404, "unknown_endpoint", "There is no such model server.");
        const runtime = await handle.inspect();
        if (runtime.status !== "running") {
            throw new LocalModelLifecycleError(409, "server_unavailable", runtime.status === "not_running"
                ? `${runtime.name} is not running. Start it, then try again.`
                : `${runtime.name} cannot be used: ${runtime.error?.message ?? "it did not answer as a model server."}`);
        }
        return { handle, runtime };
    }
    /**
     * Runs one change: registers it, sends its phases, gives it a deadline and a
     * stop signal, and turns whatever ends it into a `failed` phase and an error.
     */
    async operate(plan, key, caller, body) {
        const operation = { id: randomUUID(), abort: new AbortController(), latest: null };
        const { signal } = operation.abort;
        const stop = () => operation.abort.abort();
        if (caller?.signal?.aborted)
            stop();
        caller?.signal?.addEventListener("abort", stop, { once: true });
        this.operations.set(plan.endpointId, operation);
        this.busy.add(key);
        const emit = (phase, model, message, wasCancelled = false) => {
            const progress = {
                operationId: operation.id, endpointId: plan.endpointId, endpointName: plan.endpointName,
                phase, model, message, ...(wasCancelled ? { cancelled: true } : {}),
                at: new Date(this.now()).toISOString(),
            };
            operation.latest = progress;
            for (const listener of [...this.listeners])
                listener(progress);
            caller?.onProgress?.(progress);
        };
        const deadline = this.now() + this.budgetMs;
        const options = () => ({ timeoutMs: Math.max(1, deadline - this.now()), signal });
        const fail = (message, status = 502, code = "failed") => {
            throw new LocalModelLifecycleError(status, code, message);
        };
        const context = {
            signal, deadline, emit, options, fail,
            wait: (ms, early) => this.wait(ms, signal, early),
        };
        try {
            return await body(context);
        }
        catch (error) {
            const aborted = signal.aborted;
            const reason = aborted ? "Cancelled." : error instanceof Error ? error.message : "The model server could not be changed.";
            emit("failed", plan.load ?? plan.unload[0] ?? plan.model, `Failed: ${reason}`, aborted);
            throw aborted ? cancelled() : error instanceof LocalModelLifecycleError ? error : new LocalModelLifecycleError(502, "failed", reason);
        }
        finally {
            // A request or a command still on its way is ended with the change that sent it.
            stop();
            caller?.signal?.removeEventListener("abort", stop);
            this.operations.delete(plan.endpointId);
            this.busy.delete(key);
            this.service.invalidate();
        }
    }
    /** Unloads, loads and waits for the server to say so. Resolves with the models in memory at the end. */
    execute(handle, plan, key, caller) {
        return this.operate(plan, key, caller, async ({ signal, deadline, emit, options, fail, wait }) => {
            const adapter = handle.adapter();
            const refused = (result) => {
                if (signal.aborted)
                    throw cancelled();
                if (!result.ok)
                    fail(result.message);
            };
            /** Asks the server until `done` says yes. `pending` ends a wait early when the server answers the load request. */
            const until = async (what, done, pending) => {
                for (;;) {
                    if (signal.aborted)
                        throw cancelled();
                    const runtime = await handle.inspect();
                    if (signal.aborted)
                        throw cancelled();
                    if (runtime.status === "not_running")
                        fail(`${plan.endpointName} stopped answering while ${what}.`);
                    if (runtime.status === "running" && done(runtime))
                        return;
                    if (this.now() >= deadline) {
                        fail(`${plan.endpointName} was still ${what} after ${Math.round(this.budgetMs / 60000) || 1} minutes.`, 504, "timeout");
                    }
                    await wait(Math.min(this.pollMs, Math.max(1, deadline - this.now())), pending?.() ?? null);
                }
            };
            {
                if (!adapter)
                    return fail(`${plan.endpointName} is no longer recognised as a model server.`);
                for (const model of plan.unload) {
                    emit("unloading", model, `Unloading ${model}`);
                    if (!adapter.unload)
                        return fail(`${model} is served by this server; it cannot be changed from Meridian.`);
                    refused(await adapter.unload(handle.io, model, options()));
                    await until(`unloading ${model}`, (runtime) => !loadedModels(runtime).includes(model));
                }
                const model = plan.load;
                if (model !== null) {
                    emit("loading", model, `Loading ${model}`);
                    if (!adapter.load)
                        return fail(`${model} is served by this server; it cannot be changed from Meridian.`);
                    let answer = null;
                    const sent = adapter.load(handle.io, model, options()).then((result) => { answer = result; });
                    const exact = (await this.settings()).oneModelPerServer && adapter.unload !== undefined;
                    try {
                        await until(`loading ${model}`, (runtime) => {
                            // Until the server has answered the load request, the reads only watch for a server that died:
                            // a model can be listed while it is still loading, and ending the request then could end the load.
                            const result = answer;
                            if (result === null)
                                return false;
                            refused(result);
                            if (result.ok && result.wakesOnRequest)
                                return true;
                            const loaded = loadedModels(runtime);
                            if (!loaded.includes(model))
                                return false;
                            const others = loaded.filter((id) => id !== model);
                            // One model per server was asked for, and another program put a second one in meanwhile.
                            if (exact && others.length > 0) {
                                fail(`${list(others)} was loaded on ${plan.endpointName} while ${model} was loading. Try again.`, 409, "state_changed");
                            }
                            return true;
                        }, () => (answer === null ? sent : null));
                    }
                    catch (error) {
                        // A server that failed the load itself explains more than the poll that noticed.
                        const result = answer;
                        if (!signal.aborted && result !== null && !result.ok)
                            fail(result.message);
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
    executeManaged(managed, key, caller) {
        const { plan, current, target } = managed;
        return this.operate(plan, key, caller, async ({ signal, deadline, emit, fail, wait }) => {
            const minutes = Math.round(this.budgetMs / 60000) || 1;
            /** Runs `program` and asks `settled` every few seconds until it says yes. */
            const run = async (program, what, model, settled) => {
                let child;
                try {
                    child = this.runCommand(program);
                }
                catch {
                    return fail(`The ${what} command for ${model} could not be run. Check its program path.`);
                }
                let exit = null;
                void child.exited.then((result) => { exit = result; });
                const ended = () => exit;
                let ok = false;
                try {
                    for (;;) {
                        if (signal.aborted)
                            throw cancelled();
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
                }
                finally {
                    // A command that has not settled is ended; a start that worked may be the server itself, and stays.
                    if (!ok && ended() === null)
                        await child.kill();
                }
            };
            if (current && plan.unload.length > 0) {
                emit("unloading", current.model, `Stopping ${current.model}`);
                await run(current.stop, "stop", current.model, async (exited) => exited && (await this.served(current.endpointId)).state.kind === "down");
            }
            if (plan.load !== null) {
                // Nothing may have come up on the target's port while the other model stopped.
                const before = (await this.served(target.endpointId)).state;
                if (before.kind !== "down") {
                    fail(`${plan.endpointName} is already answering, so ${plan.load} was not started. Check the plan again.`, 409, "state_changed");
                }
                emit("loading", plan.load, `Starting ${plan.load}`);
                await run(target.start, "start", plan.load, async () => {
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
    wait(ms, signal, early) {
        return new Promise((resolve) => {
            const done = () => {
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
//# sourceMappingURL=lifecycle.js.map