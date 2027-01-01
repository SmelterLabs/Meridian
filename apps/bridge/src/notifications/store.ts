/**
 * The devices that asked for notifications, this install's push keys, and which tasks were waiting when the
 * Bridge last looked. One private file, `push-notifications.json`, in the Bridge's data folder: a push address
 * with these keys is all it takes to put a message on somebody's phone, so neither is ever logged or answered.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { NotificationDevice, NotificationsState } from "../../../../shared/contracts/notifications.js";
import { replaceFileAtomic } from "../atomic-file.js";

const FILE_NAME = "push-notifications.json";
/** More devices than one person has. It bounds what one arrival can send. */
export const MAX_DEVICES = 20;
const MAX_NAME = 80;
const MAX_ENDPOINT = 2048;

/** The browser makers' own push services. A subscription names the address the Bridge will call, so nothing else
 *  is accepted: a device could otherwise point the Bridge at any computer it can reach. */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Opera, Samsung Internet
  /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/, // Firefox
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/, // Safari and every browser on an iPhone or iPad
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/, // Edge on Windows
];

export interface PushKeys { readonly publicKey: string; readonly privateKey: string }
export interface PushSubscriptionKeys { readonly endpoint: string; readonly keys: { readonly p256dh: string; readonly auth: string } }
export interface StoredDevice extends NotificationDevice, PushSubscriptionKeys {}

interface Saved {
  keys: PushKeys | null;
  devices: StoredDevice[];
  /** Per project, each task and whether it needed the person. A task whose notification has not gone out is not
   *  saved as waiting, so a stop in between does not lose it. */
  tasks: Record<string, Record<string, boolean>>;
}

/** A request that cannot be accepted, with the sentence to answer. */
export class NotificationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function bytes(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length <= 200 && /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, "base64url").length === length;
}

/** The subscription a browser sent, or the reason it is refused. */
export function readSubscription(raw: unknown): PushSubscriptionKeys {
  const keys = record(raw) ? raw.keys : undefined;
  if (!record(raw) || typeof raw.endpoint !== "string" || raw.endpoint.length > MAX_ENDPOINT || !record(keys) ||
      !bytes(keys.p256dh, 65) || !bytes(keys.auth, 16)) {
    throw new NotificationError(400, "The browser's push subscription could not be read.");
  }
  let url: URL | null = null;
  try { url = new URL(raw.endpoint); } catch { /* refused below */ }
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || !PUSH_HOSTS.some((host) => host.test(url.hostname))) {
    throw new NotificationError(400, "This browser uses a push service Meridian does not know, so it cannot receive notifications. Chrome, Edge, Firefox and Safari can.");
  }
  return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** The same browser keeps its id for as long as it keeps its push address. */
function deviceId(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, 32);
}

function deviceName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, MAX_NAME) : "";
  return name || "A browser";
}

function readSaved(raw: unknown): Saved {
  const saved: Saved = { keys: null, devices: [], tasks: {} };
  if (!record(raw)) return saved;
  // Without the keys they were made for, the subscriptions are of no use to anyone.
  if (!record(raw.keys) || !bytes(raw.keys.publicKey, 65) || !bytes(raw.keys.privateKey, 32)) return saved;
  saved.keys = { publicKey: raw.keys.publicKey, privateKey: raw.keys.privateKey };
  for (const row of Array.isArray(raw.devices) ? raw.devices : []) {
    try {
      const subscription = readSubscription(row);
      saved.devices.push({
        id: deviceId(subscription.endpoint), name: deviceName(row.name), addedAt: String(row.addedAt ?? ""), ...subscription,
        ...(typeof row.lastSentAt === "string" ? { lastSentAt: row.lastSentAt } : {}),
        ...(typeof row.problem === "string" ? { problem: row.problem } : {}),
      });
    } catch { /* A row that cannot be used is dropped. */ }
  }
  if (record(raw.tasks)) {
    for (const [project, rows] of Object.entries(raw.tasks)) {
      if (record(rows)) saved.tasks[project] = Object.fromEntries(Object.entries(rows).map(([id, waiting]) => [id, waiting === true]));
    }
  }
  return saved;
}

export class NotificationStore {
  private readonly path: string;
  private loading: Promise<Saved> | null = null;
  private saved: Saved | null = null;
  private writing: Promise<void> = Promise.resolve();
  /** The file does not say what is true yet: a write is under way, or the last one failed. */
  private unsaved = false;

  constructor(appDataDir: string, private readonly makeKeys: () => Promise<PushKeys>, private readonly now: () => number = Date.now) {
    this.path = join(appDataDir, FILE_NAME);
  }

  /** Reads the file once. A missing or damaged one is an install with no devices; one that cannot be opened is an
   *  error, so that devices are never written over because a virus scanner held the file for a moment. */
  load(): Promise<Saved> {
    return this.loading ??= readFile(this.path, "utf8").then(
      (text) => { try { return readSaved(JSON.parse(text)); } catch { return readSaved(null); } },
      (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return readSaved(null); throw error; },
    ).then(
      (saved) => this.saved = saved,
      (error) => { this.loading = null; throw error; },
    );
  }

  /** Whether anybody asked for notifications, as far as the file has been read. */
  get devices(): readonly StoredDevice[] {
    return this.saved?.devices ?? [];
  }

  device(id: string): StoredDevice | undefined {
    return this.devices.find((device) => device.id === id);
  }

  tasks(): Readonly<Record<string, Record<string, boolean>>> {
    return this.saved?.tasks ?? {};
  }

  /** The keys, made the first time somebody opens the setting. */
  async keys(): Promise<PushKeys> {
    const saved = await this.load();
    if (!saved.keys) {
      const made = await this.makeKeys();
      if (!saved.keys) {
        saved.keys = made;
        await this.write();
      }
    }
    return saved.keys;
  }

  async state(): Promise<NotificationsState> {
    const { publicKey } = await this.keys();
    return {
      publicKey,
      devices: this.devices.map(({ id, name, addedAt, lastSentAt, problem }) => ({
        id, name, addedAt, ...(lastSentAt ? { lastSentAt } : {}), ...(problem ? { problem } : {}),
      })),
    };
  }

  async add(input: { name?: unknown; subscription?: unknown; replaces?: unknown }): Promise<string> {
    const subscription = readSubscription(input.subscription);
    await this.keys();
    const saved = this.saved!;
    const id = deviceId(subscription.endpoint);
    const others = saved.devices.filter((device) => device.id !== id && device.id !== input.replaces);
    if (others.length >= MAX_DEVICES) throw new NotificationError(409, `Meridian notifies at most ${MAX_DEVICES} devices. Remove one first.`);
    const before = saved.devices;
    saved.devices = [...others, { id, name: deviceName(input.name), addedAt: new Date(this.now()).toISOString(), ...subscription }];
    try { await this.write(); } catch (error) { saved.devices = before; throw error; }
    return id;
  }

  /** From the moment this is called nothing more is sent to the device, whether or not the file can be written. */
  async remove(id: string): Promise<boolean> {
    const saved = await this.load();
    const left = saved.devices.filter((device) => device.id !== id);
    // Asked again after a failed write, it is the file that still has to be put right.
    if (left.length === saved.devices.length && !this.unsaved) return false;
    saved.devices = left;
    await this.write();
    return true;
  }

  /** How the latest notification to a device went. */
  async note(id: string, outcome: { sent: true } | { problem: string }): Promise<void> {
    const saved = await this.load();
    const at = saved.devices.findIndex((device) => device.id === id);
    if (at < 0) return;
    const { problem: _problem, ...device } = saved.devices[at]!;
    saved.devices[at] = "sent" in outcome ? { ...device, lastSentAt: new Date(this.now()).toISOString() } : { ...device, problem: outcome.problem };
    await this.write();
  }

  async saveTasks(tasks: Record<string, Record<string, boolean>>): Promise<void> {
    const saved = await this.load();
    if (JSON.stringify(saved.tasks) === JSON.stringify(tasks)) return;
    saved.tasks = tasks;
    await this.write();
  }

  /** One write at a time, each of what is true when it runs. */
  private write(): Promise<void> {
    this.unsaved = true;
    const next = this.writing.catch(() => undefined).then(async () => {
      await replaceFileAtomic(this.path, JSON.stringify({ version: 1, ...this.saved }, null, 2), { ensureDir: true, mode: 0o600, description: "The notification settings file" });
      if (this.writing === next) this.unsaved = false;
    });
    this.writing = next;
    return next;
  }
}
