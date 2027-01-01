/**
 * Notifications on this device: turning them on and off, and telling the Bridge while Meridian is on the screen.
 * When to notify is the Bridge's to decide; the service worker shows what it sends. The browser keeps the
 * subscription, and this page keeps which entry of the Bridge's list it is, so a device that was removed from
 * the list somewhere else finds out and lets its subscription go.
 */
import type { NotificationDevice, NotificationDeviceAdd, NotificationPresence, NotificationsState } from "../../../../shared/contracts/notifications";
import { browserEndpoints, requestBridge } from "../transport/http";
import { isDocumentVisible, onVisibilityChange } from "../visibility";
import { deviceName, notificationHost, whyNoNotifications } from "./support";

const STORAGE_KEY = "meridian.taskNotifications";
/** The Bridge takes a page that was silent for 40 seconds for gone (`PRESENCE_TTL_MS`). */
export const PRESENCE_BEAT_MS = 15_000;
const WORKER_TIMEOUT_MS = 10_000;

export interface DeviceNotifications {
  /** This device's entry in the list, when notifications are on here. */
  readonly id: string | null;
  /** Every device that gets them; null until the Bridge has answered. */
  readonly devices: readonly NotificationDevice[] | null;
}

interface Kept { readonly id: string; readonly endpoint: string }

function readKept(): Kept | null {
  try {
    const kept = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Kept> | null;
    return typeof kept?.id === "string" && typeof kept.endpoint === "string" ? { id: kept.id, endpoint: kept.endpoint } : null;
  } catch { return null; }
}

let state: DeviceNotifications | null = null;
let publicKey = "";
const listeners = new Set<() => void>();

/** First read when somebody asks, not when the file is loaded: a test or a server has no storage yet. */
export function getDeviceNotifications(): DeviceNotifications {
  return state ??= { id: readKept()?.id ?? null, devices: null };
}

function publish(next: Partial<DeviceNotifications>): void {
  state = { ...getDeviceNotifications(), ...next };
  for (const listener of [...listeners]) listener();
}

export function subscribeDeviceNotifications(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function keep(kept: Kept | null): void {
  try {
    if (kept) localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* A browser without storage: on until the page closes. */ }
  publish({ id: kept?.id ?? null });
  beat();
}

const url = (path = "") => `${browserEndpoints().httpBase}/notifications${path}`;

async function post<T>(path: string, body: unknown, init: RequestInit = {}): Promise<T> {
  const res = await requestBridge(url(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...init });
  return await res.json() as T;
}

function accept(answer: NotificationsState): NotificationsState {
  if (!Array.isArray(answer?.devices) || typeof answer.publicKey !== "string") throw new Error("The Bridge did not return the notification settings.");
  publicKey = answer.publicKey;
  publish({ devices: answer.devices });
  return answer;
}

export async function loadNotifications(): Promise<NotificationsState> {
  return accept(await (await requestBridge(url(), { method: "GET" }, { timeoutMs: 15_000 })).json() as NotificationsState);
}

/** The page's registered worker. `ready` alone would wait for ever where none could be registered. */
async function worker(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The part of this page that receives notifications did not start. Reload the page and try again.")), WORKER_TIMEOUT_MS);
  });
  try { return await Promise.race([navigator.serviceWorker.ready, late]); } finally { clearTimeout(timer); }
}

const keyBytes = (key: string) => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
const sameBytes = (a: ArrayBuffer | null | undefined, b: Uint8Array) => {
  if (!a || a.byteLength !== b.length) return false;
  const bytes = new Uint8Array(a);
  return b.every((value, at) => bytes[at] === value);
};

/** Subscribes this browser and puts it in the Bridge's list. The permission has been given. */
async function subscribe(replaces?: string): Promise<void> {
  const key = keyBytes(publicKey || (await loadNotifications()).publicKey);
  const { pushManager } = await worker();
  let subscription = await pushManager.getSubscription();
  // One made for other keys (Meridian was installed again) can never be sent to.
  if (subscription && !sameBytes(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  try {
    subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  } catch (error) {
    if ((error as Error | null)?.name === "NotAllowedError") throw new Error("The browser did not allow notifications. Allow them for this address in its site settings and try again.");
    throw new Error("This browser could not reach its maker's push service, which carries the notifications. Check the connection. Brave has it switched off: turn on \"Use Google services for push messaging\" in its privacy settings.");
  }
  try {
    const { endpoint, keys } = subscription.toJSON();
    const body: NotificationDeviceAdd = {
      name: deviceName(notificationHost()), ...(replaces ? { replaces } : {}),
      subscription: { endpoint: endpoint ?? "", keys: { p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "" } },
    };
    const answer = await post<NotificationsState & { id: string }>("/devices", body);
    accept(answer);
    keep({ id: answer.id, endpoint: subscription.endpoint });
  } catch (error) {
    // Not in the list, so nothing would ever be sent to it.
    await subscription.unsubscribe().catch(() => false);
    throw error;
  }
}

/** Turns notifications on here. Called from the press itself: a browser asks the person only then, and Safari
 *  refuses a question that comes after anything was waited for. */
export async function turnOnNotifications(): Promise<void> {
  const before = whyNoNotifications(notificationHost());
  if (before) throw new Error(before);
  const permission = await Notification.requestPermission();
  if (permission === "denied") throw new Error(whyNoNotifications({ ...notificationHost(), permission }) ?? "Notifications are blocked.");
  if (permission !== "granted") throw new Error("The browser's question was closed without an answer, so notifications are still off.");
  await subscribe();
}

/** Lets the browser's subscription go. True when nothing can arrive here any more. */
async function unsubscribe(): Promise<boolean> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const subscription = await registration?.pushManager?.getSubscription();
    return subscription ? await subscription.unsubscribe() : true;
  } catch { return false; }
}

/** Turns them off here. Either half is enough to stop them: with the Bridge away the browser's address is given
 *  up, and the Bridge removes the device when a message to it is refused. */
export async function turnOffNotifications(): Promise<void> {
  const { id } = getDeviceNotifications();
  if (!id) return;
  const [left, removed] = await Promise.allSettled([unsubscribe(), post<NotificationsState>("/devices/remove", { id })]);
  if (removed.status === "fulfilled") accept(removed.value);
  else if (left.status === "rejected" || !left.value) throw removed.reason;
  keep(null);
}

/** Removes a device from any other one. */
export async function removeNotificationDevice(id: string): Promise<void> {
  if (id === getDeviceNotifications().id) return turnOffNotifications();
  accept(await post<NotificationsState>("/devices/remove", { id }));
}

export async function sendTestNotification(): Promise<void> {
  const { id } = getDeviceNotifications();
  if (!id) return;
  try { await post("/test", { id }); } finally { await settleNotifications().catch(() => undefined); }
}

/**
 * Makes this device and the Bridge's list agree. Not in the list: it was removed, from another device or because
 * the browser had dropped it, and it stays off. In the list with an address the browser has renewed or lost: it
 * is subscribed again in the same place. The permission taken back: it leaves the list.
 */
export async function settleNotifications(): Promise<void> {
  const answer = await loadNotifications();
  const kept = readKept();
  if (!kept) return;
  if (!answer.devices.some((device) => device.id === kept.id)) {
    await unsubscribe();
    keep(null);
    return;
  }
  const { permission } = notificationHost();
  if (permission !== "granted") {
    await turnOffNotifications();
    return;
  }
  const subscription = await (await worker()).pushManager.getSubscription();
  if (subscription?.endpoint !== kept.endpoint || !sameBytes(subscription.options.applicationServerKey, keyBytes(publicKey))) await subscribe(kept.id);
}

// ---- Whether Meridian is on this device's screen ------------------------------------------------------------

const PAGE = Math.random().toString(36).slice(2);
let beats: ReturnType<typeof setInterval> | undefined;
let watching = false;

function say(visible: boolean): void {
  const { id } = getDeviceNotifications();
  if (!id) return;
  const body: NotificationPresence = { id, page: PAGE, visible };
  // `keepalive`: the last word of a page that is closing still leaves.
  void post<{ known: boolean }>("/presence", body, { keepalive: !visible }).then(async ({ known }) => {
    if (known !== false || readKept()?.id !== id) return;
    await unsubscribe();
    keep(null);
  }).catch(() => undefined);
}

/** Says at once what is true now, and goes on saying it while the page is on the screen. */
function beat(): void {
  if (!watching) return;
  clearInterval(beats);
  beats = undefined;
  if (!getDeviceNotifications().id) return;
  say(isDocumentVisible());
  if (isDocumentVisible()) beats = setInterval(() => say(true), PRESENCE_BEAT_MS);
}

/** Once, when the page is signed in. */
export function startDeviceNotifications(): void {
  if (watching) return;
  watching = true;
  onVisibilityChange(beat);
  window.addEventListener("pagehide", () => say(false));
  // A page the browser kept and shows again was told of nothing in between.
  window.addEventListener("pageshow", (event) => { if (event.persisted) beat(); });
  // Turned on or off in another tab of this browser.
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    publish({ id: readKept()?.id ?? null });
    beat();
  });
  if (!readKept()) return;
  beat();
  void settleNotifications().catch(() => undefined);
}

/** Test seam: a page that has just been opened. */
export function resetDeviceNotificationsForTests(): void {
  clearInterval(beats);
  beats = undefined;
  watching = false;
  state = null;
  publicKey = "";
  listeners.clear();
}
