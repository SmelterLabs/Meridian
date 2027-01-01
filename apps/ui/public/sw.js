/*
 * Meridian's service worker. It keeps no cache.
 *
 * It exists so a browser treats the page as a properly installable app, so the
 * page itself is always loaded fresh, and so a notification arrives while no page
 * is open. It answers one kind of request: a GET navigation (the page).
 * Everything else (scripts, styles, API calls, NDJSON streams, WebSockets) is
 * left to the browser by returning without a response. Never widen that: a
 * worker that sits in front of a live stream or an API call can stall or replay
 * it. The notification handlers make no request of their own either.
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/** The page, revalidated with the server; the browser's own request when that fails or redirects. */
async function freshPage(request) {
  try {
    const response = await fetch(request, { cache: "no-cache" });
    if (response.redirected || response.type === "opaqueredirect") return fetch(request);
    return response;
  } catch {
    return fetch(request);
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.mode !== "navigate") return;
  event.respondWith(freshPage(request));
});

/*
 * A push message from the Bridge (`NotificationMessage`), decrypted by the browser. Every one is shown: a
 * browser takes the permission back from a worker that receives a message and shows nothing. Whether the
 * person is already looking at Meridian is therefore the Bridge's to decide, before it sends.
 */
self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data.json() || {};
  } catch {
    // Shown without its words.
  }
  event.waitUntil(self.registration.showNotification(message.title || "Meridian", {
    body: message.body || "A task needs you.",
    icon: new URL("meridian-192.png", self.registration.scope).href,
    // The same task again takes the place of its older notification, and is heard again.
    tag: message.tag || "tasks",
    renotify: true,
    data: { open: message.open },
  }));
});

/** Brings Meridian forward on what the notification was about, or opens it there. */
async function showTask(open) {
  const { scope } = self.registration;
  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const page = pages.find((each) => each.url.startsWith(scope));
  if (page) {
    try {
      await page.focus();
      page.postMessage({ type: "meridian:open-task", ...open });
      return;
    } catch {
      // A page that cannot be brought forward: a new one is opened.
    }
  }
  const query = new URLSearchParams(open ? { open: "task", project: open.project, task: open.session } : { open: "list" });
  await self.clients.openWindow(`${scope}?${query}`);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  event.waitUntil(showTask(data && data.open));
});
