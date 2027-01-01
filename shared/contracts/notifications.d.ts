/** One browser that asked for notifications. Its push address and keys never leave the Bridge. */
export interface NotificationDevice {
  readonly id: string;
  /** "Chrome on Windows": what the device called itself when it was added. */
  readonly name: string;
  readonly addedAt: string;
  /** When its push service last accepted a notification. */
  readonly lastSentAt?: string;
  /** Why the latest notification could not be delivered, as a sentence. Gone with the next one that is. */
  readonly problem?: string;
}

/** `GET /notifications`, and the answer to adding or removing a device. */
export interface NotificationsState {
  /** The public half of this install's key: a browser subscribes for it, and then accepts nobody else. */
  readonly publicKey: string;
  readonly devices: readonly NotificationDevice[];
}

/** `POST /notifications/devices`: what the browser's push subscription holds, as `toJSON()` gives it. */
export interface NotificationDeviceAdd {
  readonly name: string;
  readonly subscription: { readonly endpoint: string; readonly keys: { readonly p256dh: string; readonly auth: string } };
  /** The id this browser had before it was given a new push address. */
  readonly replaces?: string;
}

/** `POST /notifications/presence`: a page of the device is, or is no longer, on the screen. */
export interface NotificationPresence {
  readonly id: string;
  readonly page: string;
  readonly visible: boolean;
}

/** What one push message holds, encrypted for the device. `apps/ui/public/sw.js` shows it. */
export interface NotificationMessage {
  readonly title: string;
  readonly body: string;
  /** A later notification with the same tag takes the place of this one on the device. */
  readonly tag: string;
  /** The task that pressing it opens. Absent: Meridian itself. */
  readonly open?: { readonly project: string; readonly session: string };
}
