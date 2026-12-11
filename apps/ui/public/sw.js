/*
 * Meridian's service worker. It keeps no cache.
 *
 * It exists so a browser treats the page as a properly installable app, and so
 * the page itself is always loaded fresh. It answers one kind of request: a GET
 * navigation (the page). Everything else (scripts, styles, API calls, NDJSON
 * streams, WebSockets) is left to the browser by returning without a response.
 * Never widen that: a worker that sits in front of a live stream or an API call
 * can stall or replay it.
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
