/**
 * One push message to one device. The encryption for the device (RFC 8291) and the signature that proves who
 * sends it (RFC 8292) are the `web-push` library's; why a library is in TECHNICAL-GUIDE.md, "Notifications".
 *
 * The library is loaded at the first use, not when the Bridge starts: an install whose dependencies are not
 * complete then has no notifications, and everything else.
 */
import type { NotificationMessage } from "../../../../shared/contracts/notifications.js";
import type { PushKeys, PushSubscriptionKeys } from "./store.js";

/** The contact a push service is given with every message. It names the product, never the person or the computer. */
const CONTACT = "https://github.com/SmelterLabs/Meridian";
/** How long the push service keeps a message for a device that cannot be reached. */
const KEEP_SECONDS = 12 * 60 * 60;
const TIMEOUT_MS = 10_000;

/** `gone`: the browser no longer has this subscription. `later`: worth trying again. `refused`: it is not. */
export type PushOutcome = { result: "sent" | "gone" } | { result: "later" | "refused"; problem: string };
export type SendPush = (to: PushSubscriptionKeys, message: NotificationMessage, keys: PushKeys) => Promise<PushOutcome>;

interface WebPush {
  generateVAPIDKeys(): { publicKey: string; privateKey: string };
  sendNotification(subscription: PushSubscriptionKeys, payload: string, options: {
    vapidDetails: { subject: string; publicKey: string; privateKey: string }; TTL: number; urgency: "high"; timeout: number;
  }): Promise<{ statusCode: number }>;
}

// The name is not a literal because the library ships no types; the interface above is all that is used of it.
const LIBRARY: string = "web-push";
const library = (): Promise<WebPush> => import(LIBRARY) as Promise<WebPush>;

export async function makePushKeys(): Promise<PushKeys> {
  return (await library()).generateVAPIDKeys();
}

/** What a push service's answer means. */
export function pushOutcome(status: number | undefined): PushOutcome {
  if (status === 404 || status === 410) return { result: "gone" };
  if (status === undefined) return { result: "later", problem: "The browser's push service could not be reached." };
  if (status === 429 || status >= 500) return { result: "later", problem: `The browser's push service is not taking messages right now (it answered ${status}).` };
  return { result: "refused", problem: `The browser's push service refused the message (it answered ${status}).` };
}

/** Never throws, and answers within a bounded time. An error of the library carries the device's address, so
 *  only its status is used. */
export const sendPush: SendPush = async (to, message, keys) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { sendNotification } = await library();
    const sending = sendNotification(to, JSON.stringify(message), {
      vapidDetails: { subject: CONTACT, ...keys }, TTL: KEEP_SECONDS, urgency: "high", timeout: TIMEOUT_MS,
    });
    // The library's own limit is on silence: a service that trickles its answer would never reach it.
    await Promise.race([sending, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS * 1.5); })]);
    return { result: "sent" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
      return { result: "refused", problem: "A part of Meridian that sends notifications is not installed. Run pnpm install in its folder and restart it." };
    }
    return pushOutcome((error as { statusCode?: number } | null)?.statusCode);
  } finally {
    clearTimeout(timer);
  }
};
