/** What decides whether this page can receive notifications, as the browser reports it. */
export interface NotificationHost {
  readonly secure: boolean;
  readonly origin: string;
  readonly userAgent: string;
  readonly touchPoints: number;
  /** Opened from its icon, not in a browser tab. */
  readonly installed: boolean;
  readonly serviceWorker: boolean;
  readonly push: boolean;
  /** The browser's permission, or null where it has none to give. */
  readonly permission: NotificationPermission | null;
  /** A built page: a development one registers no service worker. */
  readonly built: boolean;
}

export function notificationHost(): NotificationHost {
  const nav = globalThis.navigator as Navigator & { standalone?: boolean };
  return {
    secure: globalThis.isSecureContext === true,
    origin: globalThis.location?.origin ?? "",
    userAgent: nav?.userAgent ?? "",
    touchPoints: nav?.maxTouchPoints ?? 0,
    installed: nav?.standalone === true || globalThis.matchMedia?.("(display-mode: standalone)")?.matches === true,
    serviceWorker: Boolean(nav && "serviceWorker" in nav),
    push: "PushManager" in globalThis,
    permission: typeof Notification === "undefined" ? null : Notification.permission,
    built: import.meta.env.PROD,
  };
}

/** An iPad says it is a Mac; no Mac has a touch screen. */
const isApplePhone = ({ userAgent, touchPoints }: NotificationHost) =>
  /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);

const INSTALL_APPLE = "press Share, then Add to Home Screen, and open Meridian from its icon";

/** Why this page cannot receive notifications, in words that say what to do; null when it can. */
export function whyNoNotifications(host: NotificationHost): string | null {
  const apple = isApplePhone(host);
  if (!host.secure) {
    return `Notifications need a secure address, and this page was opened at ${host.origin}. Open Meridian at its https address${
      apple ? `, ${INSTALL_APPLE}, then turn them on there.` : ", or at localhost on the computer it runs on, and turn them on there."}`;
  }
  if (apple && !host.installed) {
    return `An iPhone or iPad gives notifications only to an installed app. In Safari, ${INSTALL_APPLE}. Then turn them on there. It needs iOS or iPadOS 16.4 or later.`;
  }
  if (apple && (!host.push || host.permission === null)) return "Notifications need iOS or iPadOS 16.4 or later. Update this device, then turn them on here.";
  if (!host.serviceWorker || !host.push || host.permission === null) {
    return "This browser cannot receive notifications. A current Chrome, Edge, Firefox or Safari can, but not in a private window.";
  }
  if (host.permission === "denied") {
    return host.installed
      ? "Notifications from Meridian are blocked on this device. Allow them for Meridian in the device's notification settings or the browser's site settings, then come back here."
      : "Notifications are blocked for this address. Allow them in the browser's site settings, beside the address, then come back here.";
  }
  if (!host.built) return "This is a development page, which has no service worker to receive notifications. The built page can.";
  return null;
}

/** What a person would call this device: "Chrome on Windows". */
export function deviceName({ userAgent, touchPoints }: Pick<NotificationHost, "userAgent" | "touchPoints">): string {
  const first = (pairs: readonly (readonly [RegExp, string])[], otherwise: string) => pairs.find(([test]) => test.test(userAgent))?.[1] ?? otherwise;
  const browser = first([
    [/Edg(?:e|A|iOS)?\//, "Edge"], [/OPR\//, "Opera"], [/SamsungBrowser\//, "Samsung Internet"], [/Firefox\/|FxiOS\//, "Firefox"],
    [/Chrome\/|CriOS\//, "Chrome"], [/Safari\//, "Safari"], [/iPhone|iPad|iPod/, "Meridian"],
  ], "A browser");
  const system = /Macintosh/.test(userAgent) && touchPoints > 1 ? "iPad" : first([
    [/iPhone|iPod/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Windows/, "Windows"], [/CrOS/, "ChromeOS"], [/Mac OS X|Macintosh/, "Mac"], [/Linux/, "Linux"],
  ], "");
  return system ? `${browser} on ${system}` : browser;
}
