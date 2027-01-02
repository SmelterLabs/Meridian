/**
 * Tells the devices that asked when a task comes to **Needs you**. It watches the task list the way a page that
 * is open in the background does, with the same rule for what needs the person (`needsPerson`) and for what is an
 * arrival (`needsYouArrivals`), and nothing here is ever waited for by a task: a change in the list only sets a
 * timer, and a push service that is slow or down holds up its own message and nothing else.
 */
import { needsYouArrivals } from "../../../../shared/needs-you.js";
import type { NotificationMessage, NotificationsState } from "../../../../shared/contracts/notifications.js";
import type { ProjectChatSessionSummary } from "../../../../shared/contracts/project-chat.js";
import { Presence } from "./presence.js";
import type { PushOutcome, SendPush } from "./push.js";
import { NotificationError, type NotificationStore, type PendingNotifications } from "./store.js";
import { needsPerson, notificationFor, TEST_MESSAGE, type WaitingTask } from "./words.js";

export interface NotificationTiming {
  /** After a start: tasks the last stop cut off are resumed, and automation looks at every task, first. */
  readonly startMs: number;
  /** From a change in the list to reading it, so a burst of changes is one read. */
  readonly lookMs: number;
  /** From an arrival to telling anyone: what else arrives meanwhile shares the notification, and a task that
   *  has left again sends none. */
  readonly groupMs: number;
  /** How often the list is read when nothing said that it changed: a check that ended on GitHub or a commit made
   *  by hand is seen only by looking. The interval of a hidden page (`HIDDEN_DING_HEARTBEAT_MS`). */
  readonly heartbeatMs: number;
  /** The waits before a message that could not be delivered is tried again. */
  readonly retryMs: readonly number[];
  /** How long after a device was added its push service may not know it yet. Chrome's answers "gone" for a
   *  moment to one address in a few that it has just given out. */
  readonly newDeviceMs: number;
  /** The wait before a test is tried again for that reason. */
  readonly newDeviceRetryMs: number;
}

const NOT_KNOWN_YET = "The browser's push service does not know this device yet. Try again in a minute.";

export const NOTIFICATION_TIMING: NotificationTiming = {
  startMs: 20_000, lookMs: 1_000, groupMs: 3_000, heartbeatMs: 60_000, retryMs: [15_000, 60_000, 300_000],
  newDeviceMs: 60_000, newDeviceRetryMs: 1_000,
};

export interface NotificationDeps {
  readonly store: NotificationStore;
  readonly send: SendPush;
  readonly listProjects: () => Promise<readonly { readonly key: string; readonly name: string }[]>;
  /** A project's rows as the task list answers them. */
  readonly listTasks: (project: string) => Promise<readonly ProjectChatSessionSummary[]>;
  readonly log: (message: string) => void;
  readonly timing?: Partial<NotificationTiming> | undefined;
  readonly presence?: Presence | undefined;
}

const taskKey = (project: string, id: string): string => `${project}\u0000${id}`;
const splitTaskKey = (key: string): [string, string] => {
  const sep = key.indexOf("\u0000");
  return [key.slice(0, sep), key.slice(sep + 1)];
};

interface DeliveryItem { readonly key: string; readonly gen: number }

export class NotificationService {
  private readonly timing: NotificationTiming;
  readonly presence: Presence;
  /** Each project's tasks at the last look, and whether each needed the person. */
  private readonly seen = new Map<string, Map<string, boolean>>();
  /** Latest row of every task currently needing the person, so retries re-word from live state. */
  private readonly currentRows = new Map<string, WaitingTask>();
  /** Tasks that arrived and have not been told of yet. */
  private arrived = new Map<string, WaitingTask>();
  /** Per device, tasks whose delivery has begun and not settled yet, tagged with their arrival generation. */
  private readonly pending = new Map<string, Map<string, number>>();
  /** Loaded from disk on start and not yet handed to `deliver()` for the project they belong to. */
  private readonly undispatched = new Map<string, Set<string>>();
  /** Incremented whenever a task leaves or enters **Needs you**, so an older delivery never clears a newer arrival. */
  private readonly taskGen = new Map<string, number>();
  private gen = 0;
  /** What has to be read: some projects, or all of them. */
  private due: Set<string> | "all" = new Set();
  private started = false;
  private stopped = false;
  private looking: Promise<void> | null = null;
  private readonly timers = new Map<"start" | "look" | "group" | "heartbeat", ReturnType<typeof setTimeout>>();
  private readonly retries = new Set<() => void>();

  constructor(private readonly deps: NotificationDeps) {
    this.timing = { ...NOTIFICATION_TIMING, ...deps.timing };
    this.presence = deps.presence ?? new Presence();
  }

  /** Begins watching, when somebody asked for notifications before this start. */
  start(): void {
    this.after("start", this.timing.startMs, async () => {
      try { await this.deps.store.load(); } catch (error) {
        // The file is held by another program: asked again, or nobody would be told until the next start.
        this.start();
        throw error;
      }
      for (const [project, tasks] of Object.entries(this.deps.store.tasks())) this.seen.set(project, new Map(Object.entries(tasks)));
      for (const [deviceId, byProject] of Object.entries(this.deps.store.pending())) {
        if (!this.deps.store.device(deviceId)) continue;
        const devicePending = this.pending.get(deviceId) ?? new Map<string, number>();
        const deviceUndispatched = this.undispatched.get(deviceId) ?? new Set<string>();
        for (const [project, ids] of Object.entries(byProject)) {
          for (const id of ids) {
            const key = taskKey(project, id);
            const gen = this.taskGen.get(key) ?? ++this.gen;
            this.taskGen.set(key, gen);
            devicePending.set(key, gen);
            deviceUndispatched.add(key);
          }
        }
        if (devicePending.size) this.pending.set(deviceId, devicePending);
        if (deviceUndispatched.size) this.undispatched.set(deviceId, deviceUndispatched);
      }
      this.started = true;
      if (this.watching) this.lookSoon("all", 0);
    });
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const end of [...this.retries]) end();
  }

  /** The task list changed. Called where the change is made, so it does no more than note it. */
  changed(project?: string): void {
    if (this.watching) this.lookSoon(project ?? "all", this.timing.lookMs);
  }

  state(): Promise<NotificationsState> {
    return this.deps.store.state();
  }

  async knows(id: string): Promise<boolean> {
    await this.deps.store.load();
    return this.deps.store.device(id) !== undefined;
  }

  async add(input: { name?: unknown; subscription?: unknown; replaces?: unknown }): Promise<string> {
    await this.deps.store.load();
    const first = this.deps.store.devices.length === 0;
    const id = await this.deps.store.add(input);
    if (first) {
      // Nobody was told of anything until now, so what waits already is where it starts from.
      this.seen.clear();
      this.currentRows.clear();
      this.arrived.clear();
      this.pending.clear();
      this.undispatched.clear();
      if (this.started) this.lookSoon("all", 0);
    } else if (typeof input.replaces === "string" && input.replaces !== id) {
      this.pending.delete(input.replaces);
      this.undispatched.delete(input.replaces);
    }
    return id;
  }

  async remove(id: string): Promise<void> {
    this.pending.delete(id);
    this.undispatched.delete(id);
    await this.deps.store.remove(id);
    if (this.deps.store.devices.length) return;
    // Nobody is left to tell: the list is not read for it, and what was seen is not kept.
    for (const name of ["look", "group", "heartbeat"] as const) this.cancel(name);
    this.seen.clear();
    this.currentRows.clear();
    this.arrived.clear();
    this.pending.clear();
    this.undispatched.clear();
    await this.deps.store.saveTasks({}, {});
  }

  /** Sends a real notification and answers how it went. A device the person is looking at gets it as well. */
  async test(id: string): Promise<void> {
    await this.deps.store.load();
    if (!this.deps.store.device(id)) throw new NotificationError(404, "This device is no longer in the list. Turn notifications on again.");
    let outcome = await this.attempt(id, TEST_MESSAGE);
    // The test is pressed right after turning notifications on, which is when this happens.
    for (let again = 0; again < 4 && outcome?.result === "later" && outcome.problem === NOT_KNOWN_YET; again++) {
      await this.pause(this.timing.newDeviceRetryMs);
      outcome = await this.attempt(id, TEST_MESSAGE);
    }
    if (outcome?.result === "gone") throw new NotificationError(410, "The browser no longer accepts notifications for this device, so it was removed. Turn them on again.");
    if (outcome && "problem" in outcome) throw new NotificationError(502, outcome.problem);
  }

  private get watching(): boolean {
    return this.started && !this.stopped && this.deps.store.devices.length > 0;
  }

  private cancel(name: "start" | "look" | "group" | "heartbeat"): void {
    clearTimeout(this.timers.get(name));
    this.timers.delete(name);
  }

  /** One timer of each name: asked for again while it runs, it keeps its time. */
  private after(name: "start" | "look" | "group" | "heartbeat", ms: number, run: () => Promise<void>): void {
    if (this.stopped || this.timers.has(name)) return;
    const timer = setTimeout(() => {
      this.timers.delete(name);
      run().catch((error: unknown) => this.deps.log(`[notifications] ${name} failed: ${error instanceof Error ? error.message : String(error)}`));
    }, ms);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  private lookSoon(project: string, ms: number): void {
    if (project === "all") this.due = "all";
    else if (this.due !== "all") this.due.add(project);
    this.after("look", ms, () => this.look());
  }

  /** One look at a time. What changed during one is read by the next. */
  private look(): Promise<void> {
    if (this.looking) return this.looking.then(() => this.look());
    const done = this.readDue().finally(() => {
      this.looking = null;
      if (this.watching) this.after("heartbeat", this.timing.heartbeatMs, async () => this.lookSoon("all", 0));
    });
    return this.looking = done;
  }

  private forgetTask(key: string): void {
    const hadRow = this.currentRows.delete(key);
    let hadPending = false;
    for (const [deviceId, entries] of this.pending) {
      if (entries.delete(key)) hadPending = true;
      if (!entries.size) this.pending.delete(deviceId);
    }
    for (const [deviceId, keys] of this.undispatched) {
      keys.delete(key);
      if (!keys.size) this.undispatched.delete(deviceId);
    }
    if (hadRow || hadPending) this.taskGen.set(key, ++this.gen);
  }

  private async readDue(): Promise<void> {
    if (!this.watching) return;
    const due = this.due;
    this.due = new Set();
    const projects = await this.deps.listProjects();
    const projectKeys = new Set(projects.map((project) => project.key));
    for (const key of this.seen.keys()) if (!projectKeys.has(key)) this.seen.delete(key);
    for (const key of [...this.currentRows.keys()]) if (!projectKeys.has(splitTaskKey(key)[0])) this.forgetTask(key);
    for (const entries of this.pending.values()) {
      for (const key of [...entries.keys()]) if (!projectKeys.has(splitTaskKey(key)[0])) this.forgetTask(key);
    }
    for (const [key, task] of this.arrived) if (!projectKeys.has(task.project)) this.arrived.delete(key);

    const readProjects = new Set<string>();
    for (const project of projects) {
      if (due !== "all" && !due.has(project.key)) continue;
      let rows: readonly ProjectChatSessionSummary[];
      // A list that cannot be read says nothing about its tasks: they are as they were, until the next look.
      try { rows = await this.deps.listTasks(project.key); } catch { continue; }
      // The last device may have gone while the list was being read.
      if (!this.watching) return;
      readProjects.add(project.key);
      const tasks = new Map(rows.filter((row) => row.kind === "task").map((row) => [row.id, row]));
      const states = new Map([...tasks].map(([id, row]) => [id, needsPerson(row)]));
      const seen = this.seen.get(project.key) ?? new Map<string, boolean>();
      this.seen.set(project.key, seen);
      const arrivals = needsYouArrivals(seen, states);
      for (const [id, waiting] of states) {
        const key = taskKey(project.key, id);
        if (waiting) this.currentRows.set(key, { project: project.key, projectName: project.name, row: tasks.get(id)! });
        else this.forgetTask(key);
      }
      // Tasks removed from this project's list no longer need the person.
      for (const key of [...this.currentRows.keys()]) {
        const [proj, id] = splitTaskKey(key);
        if (proj === project.key && !tasks.has(id)) this.forgetTask(key);
      }
      for (const entries of this.pending.values()) {
        for (const key of [...entries.keys()]) {
          const [proj, id] = splitTaskKey(key);
          if (proj === project.key && !states.get(id)) this.forgetTask(key);
        }
      }
      for (const [key, task] of this.arrived) {
        if (task.project !== project.key) continue;
        // Said as it is now, and not at all when it has left again.
        if (states.get(task.row.id)) this.arrived.set(key, { ...task, row: tasks.get(task.row.id)! });
        else this.arrived.delete(key);
      }
      for (const id of arrivals) {
        const key = taskKey(project.key, id);
        this.taskGen.set(key, ++this.gen);
        this.arrived.set(key, { project: project.key, projectName: project.name, row: tasks.get(id)! });
      }
    }

    const toResume = new Map<string, DeliveryItem[]>();
    for (const [deviceId, keys] of [...this.undispatched]) {
      if (!this.deps.store.device(deviceId)) {
        this.undispatched.delete(deviceId);
        this.pending.delete(deviceId);
        continue;
      }
      for (const key of [...keys]) {
        if (!readProjects.has(splitTaskKey(key)[0])) continue;
        keys.delete(key);
        const gen = this.pending.get(deviceId)?.get(key);
        if (gen !== undefined && this.currentRows.has(key)) {
          const list = toResume.get(deviceId) ?? [];
          list.push({ key, gen });
          toResume.set(deviceId, list);
        }
      }
      if (!keys.size) this.undispatched.delete(deviceId);
    }

    await this.saveSeen();
    for (const [deviceId, items] of toResume) void this.deliver(deviceId, items).catch(() => undefined);
    if (this.arrived.size) this.after("group", this.timing.groupMs, () => this.tell());
  }

  /** Serializes per-device pending tasks into the shape `NotificationStore` saves. */
  private serializePending(): PendingNotifications {
    const out: PendingNotifications = {};
    for (const [deviceId, entries] of this.pending) {
      if (!this.deps.store.device(deviceId)) continue;
      const byProject: Record<string, string[]> = {};
      for (const key of entries.keys()) {
        const [project, id] = splitTaskKey(key);
        (byProject[project] ??= []).push(id);
      }
      if (Object.keys(byProject).length) out[deviceId] = byProject;
    }
    return out;
  }

  /** A task nobody was told of yet is saved as not waiting, and tasks still being delivered are saved per device:
   *  a restart then retries only the devices that did not get the message yet, without repeating it to others. */
  private saveSeen(): Promise<void> {
    const tasks = Object.fromEntries([...this.seen].map(([project, rows]) => [project,
      Object.fromEntries([...rows].map(([id, waiting]) => [id, waiting && !this.arrived.has(taskKey(project, id))]))]));
    return this.deps.store.saveTasks(tasks, this.serializePending());
  }

  private async tell(): Promise<void> {
    // Read once more: a task may have been taken up in the meantime.
    for (const { project } of this.arrived.values()) if (this.due !== "all") this.due.add(project);
    try {
      await this.look();
    } catch (error) {
      this.deps.log(`[notifications] could not refresh tasks before sending: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.cancel("group");
    const arrivedEntries = [...this.arrived.entries()];
    this.arrived = new Map();
    if (!arrivedEntries.length || !this.watching) return;
    const items: DeliveryItem[] = arrivedEntries.map(([key]) => {
      const gen = this.taskGen.get(key) ?? ++this.gen;
      this.taskGen.set(key, gen);
      return { key, gen };
    });
    const devices = [...this.deps.store.devices];
    for (const { id } of devices) {
      const entries = this.pending.get(id) ?? new Map<string, number>();
      for (const { key, gen } of items) entries.set(key, gen);
      this.pending.set(id, entries);
    }
    await this.saveSeen().catch((error: unknown) => this.deps.log(`[notifications] could not be saved: ${String(error)}`));
    for (const { id } of devices) void this.deliver(id, items).catch(() => undefined);
  }

  private clearPending(deviceId: string, items: readonly DeliveryItem[]): Promise<void> {
    const entries = this.pending.get(deviceId);
    if (!entries) return Promise.resolve();
    let changed = false;
    for (const { key, gen } of items) {
      if (entries.get(key) === gen) {
        entries.delete(key);
        changed = true;
      }
    }
    if (!entries.size) this.pending.delete(deviceId);
    if (!changed) return Promise.resolve();
    return this.saveSeen().catch((error: unknown) => this.deps.log(`[notifications] could not be saved: ${String(error)}`));
  }

  private stillWaitingFor(deviceId: string, items: readonly DeliveryItem[]): WaitingTask[] {
    const entries = this.pending.get(deviceId);
    if (!entries) return [];
    const active: WaitingTask[] = [];
    for (const { key, gen } of items) {
      if (entries.get(key) !== gen) continue;
      const row = this.currentRows.get(key);
      if (row) active.push(row);
    }
    return active;
  }

  private async deliver(id: string, items: readonly DeliveryItem[]): Promise<void> {
    for (const wait of [0, ...this.timing.retryMs]) {
      if (wait) await this.pause(wait);
      if (this.stopped || !this.deps.store.device(id)) return;
      let active = this.stillWaitingFor(id, items);
      if (!active.length) return;
      if (wait) {
        // Refresh the projects of these tasks before retrying so tasks dealt with in the meantime are dropped.
        for (const { project } of active) if (this.due !== "all") this.due.add(project);
        try {
          await this.look();
        } catch (error) {
          this.deps.log(`[notifications] could not refresh tasks before retry: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (this.stopped || !this.deps.store.device(id)) return;
        active = this.stillWaitingFor(id, items);
        if (!active.length) return;
      }
      if (await this.isLooking(id)) {
        if (this.stopped || !this.deps.store.device(id)) return;
        await this.clearPending(id, items);
        return;
      }
      if (this.stopped || !this.deps.store.device(id)) return;
      active = this.stillWaitingFor(id, items);
      if (!active.length) return;
      const outcome = await this.attempt(id, notificationFor(active));
      if (outcome?.result !== "later") {
        await this.clearPending(id, items);
        return;
      }
    }
  }

  /** Checks whether `id` is showing Meridian, waking early if the service stops so shutdown does not wait. */
  private isLooking(id: string): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (looking: boolean) => {
        if (settled) return;
        settled = true;
        this.retries.delete(stop);
        resolve(looking);
      };
      const stop = () => finish(false);
      this.retries.add(stop);
      void this.presence.stillLooking(id).then(finish);
    });
  }

  /** One try at one device, with what came of it noted. Undefined: the device is not in the list any more. */
  private async attempt(id: string, message: NotificationMessage): Promise<PushOutcome | undefined> {
    const { store, send, log } = this.deps;
    const keys = await store.keys();
    const device = store.device(id);
    if (!device) return undefined;
    let outcome = await send(device, message, keys);
    if (outcome.result === "gone" && Date.now() - Date.parse(device.addedAt) < this.timing.newDeviceMs) outcome = { result: "later", problem: NOT_KNOWN_YET };
    try {
      if (outcome.result === "gone") {
        await this.remove(id);
        log("[notifications] removed a device whose browser no longer accepts notifications");
      } else await store.note(id, "problem" in outcome ? outcome : { sent: true });
    } catch (error) {
      log(`[notifications] the result could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
    return outcome;
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = () => { clearTimeout(timer); this.retries.delete(end); resolve(); };
      const timer = setTimeout(end, ms);
      timer.unref?.();
      this.retries.add(end);
    });
  }
}
