import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { OPEN_MESSAGE } from "./notifications/openTask";
import { registerServiceWorker } from "./serviceWorker";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "public", "sw.js"), "utf8");

type Handler = (event: any) => void;

/** Runs the shipped worker file against a stand-in worker scope and network. */
function loadWorker(fetchImpl: (...args: any[]) => Promise<any>) {
  const handlers = new Map<string, Handler>();
  const scope = {
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(() => Promise.resolve()), matchAll: vi.fn(async (): Promise<any[]> => []), openWindow: vi.fn(async (_url: string) => null) },
    registration: { scope: "https://meridian.test/chat/", showNotification: vi.fn(async (_title: string, _options: any) => undefined) },
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
  };
  const fetchMock = vi.fn(fetchImpl);
  new Function("self", "fetch", source)(scope, fetchMock);
  const dispatchFetch = (request: Record<string, unknown>) => {
    const event = { request, respondWith: vi.fn() };
    handlers.get("fetch")!(event);
    return event;
  };
  return { scope, handlers, fetchMock, dispatchFetch };
}

const page = { method: "GET", mode: "navigate", url: "https://meridian.test/chat/" };
const ok = { type: "basic", redirected: false, status: 200 };

describe("service worker", () => {
  it("takes over at once and holds no cache", async () => {
    const { scope, handlers } = loadWorker(async () => ok);
    handlers.get("install")!({});
    expect(scope.skipWaiting).toHaveBeenCalledOnce();
    const waitUntil = vi.fn();
    handlers.get("activate")!({ waitUntil });
    expect(scope.clients.claim).toHaveBeenCalledOnce();
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(source).not.toMatch(/caches\s*\./);
    expect([...handlers.keys()].sort()).toEqual(["activate", "fetch", "install", "notificationclick", "push"]);
  });

  it("refetches the page fresh on a navigation", async () => {
    const { fetchMock, dispatchFetch } = loadWorker(async () => ok);
    const event = dispatchFetch(page);
    expect(event.respondWith).toHaveBeenCalledOnce();
    await expect(event.respondWith.mock.calls[0][0]).resolves.toBe(ok);
    expect(fetchMock.mock.calls).toEqual([[page, { cache: "no-cache" }]]);
  });

  it("does not touch anything that is not a GET navigation", () => {
    const { fetchMock, dispatchFetch } = loadWorker(async () => ok);
    const untouched = [
      { method: "GET", mode: "no-cors", url: "https://meridian.test/assets/index.js" },
      { method: "GET", mode: "cors", url: "https://meridian.test/project-chat/stream?project=a" },
      { method: "GET", mode: "same-origin", url: "https://meridian.test/projects" },
      { method: "GET", mode: "websocket", url: "wss://meridian.test/termhost-ws" },
      { method: "POST", mode: "cors", url: "https://meridian.test/project-chat/send" },
      { method: "POST", mode: "navigate", url: "https://meridian.test/" },
    ];
    for (const request of untouched) {
      expect(dispatchFetch(request).respondWith, request.url).not.toHaveBeenCalled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an unfollowed redirect", { type: "opaqueredirect", redirected: false, status: 0 }],
    ["a followed redirect", { type: "basic", redirected: true, status: 200 }],
  ])("hands %s back to the browser's own request", async (_name, redirect) => {
    const plain = { ...ok };
    const { fetchMock, dispatchFetch } = loadWorker(async (_request, init) => (init ? redirect : plain));
    const event = dispatchFetch(page);
    await expect(event.respondWith.mock.calls[0][0]).resolves.toBe(plain);
    expect(fetchMock.mock.calls).toEqual([[page, { cache: "no-cache" }], [page]]);
  });

  it("falls through to the browser's own request when offline", async () => {
    const offline = new TypeError("Failed to fetch");
    const { fetchMock, dispatchFetch } = loadWorker(async () => { throw offline; });
    const event = dispatchFetch(page);
    await expect(event.respondWith.mock.calls[0][0]).rejects.toBe(offline);
    expect(fetchMock.mock.calls).toEqual([[page, { cache: "no-cache" }], [page]]);
  });
});

describe("a notification", () => {
  const open = { project: "shop", session: "task-1" };
  async function push(json: () => unknown) {
    const worker = loadWorker(async () => ok);
    const waitUntil = vi.fn();
    worker.handlers.get("push")!({ data: { json }, waitUntil });
    await waitUntil.mock.calls[0]![0];
    expect(worker.scope.registration.showNotification).toHaveBeenCalledOnce();
    expect(worker.fetchMock).not.toHaveBeenCalled();
    return worker.scope.registration.showNotification.mock.calls[0]!;
  }
  async function press(data: unknown, pages: any[] = []) {
    const worker = loadWorker(async () => ok);
    worker.scope.clients.matchAll.mockResolvedValue(pages);
    const waitUntil = vi.fn();
    const close = vi.fn();
    worker.handlers.get("notificationclick")!({ notification: { data, close }, waitUntil });
    await waitUntil.mock.calls[0]![0];
    expect(close).toHaveBeenCalledOnce();
    expect(worker.fetchMock).not.toHaveBeenCalled();
    return worker.scope.clients.openWindow.mock.calls.map(([url]) => url);
  }
  const page = (url = "https://meridian.test/chat/", focus = vi.fn(async () => undefined)) => ({ url, focus, postMessage: vi.fn() });

  it("shows what the Bridge sent, in place of an older one about the same task", async () => {
    const [title, options] = await push(() => ({ title: "Cart totals", body: "Shop: It is reviewed. Press Merge.", tag: "task:shop:task-1", open }));
    expect(title).toBe("Cart totals");
    expect(options).toEqual({
      body: "Shop: It is reviewed. Press Merge.", icon: "https://meridian.test/chat/meridian-192.png",
      tag: "task:shop:task-1", renotify: true, data: { open },
    });
  });

  it("shows something even when the message cannot be read, so the browser keeps the permission", async () => {
    for (const json of [() => { throw new Error("not JSON"); }, () => null]) {
      const [title, options] = await push(json);
      expect([title, options.body]).toEqual(["Meridian", "A task needs you."]);
    }
  });

  it("brings an open Meridian forward on the task", async () => {
    const other = page("https://meridian.test/other/");
    const meridian = page("https://meridian.test/chat/?x=1");
    expect(await press({ open }, [other, meridian])).toEqual([]);
    expect(meridian.focus).toHaveBeenCalledOnce();
    expect(meridian.postMessage.mock.calls).toEqual([[{ type: OPEN_MESSAGE, ...open }]]);
    expect(other.postMessage).not.toHaveBeenCalled();
  });

  it("opens Meridian on the task when it is closed, or when its page cannot be brought forward", async () => {
    const address = "https://meridian.test/chat/?open=task&project=shop&task=task-1";
    expect(await press({ open })).toEqual([address]);
    expect(await press({ open }, [page("https://meridian.test/other/")])).toEqual([address]);
    const stuck = page(undefined, vi.fn(async () => { throw new Error("no"); }));
    expect(await press({ open }, [stuck])).toEqual([address]);
    expect(stuck.postMessage).not.toHaveBeenCalled();
  });

  it("opens the list for a notification about several tasks", async () => {
    expect(await press({})).toEqual(["https://meridian.test/chat/?open=list"]);
    const meridian = page();
    expect(await press(null, [meridian])).toEqual([]);
    expect(meridian.postMessage.mock.calls).toEqual([[{ type: OPEN_MESSAGE }]]);
  });
});

describe("registering the service worker", () => {
  const container = () => ({ register: vi.fn(() => Promise.resolve()) });

  it.each([
    ["/", "/sw.js", "/"],
    ["/chat/", "/chat/sw.js", "/chat/"],
    ["/chat", "/chat/sw.js", "/chat/"],
  ])("registers from the page's own mount (%s)", (pathname, script, scope) => {
    const serviceWorker = container();
    expect(registerServiceWorker({ navigator: { serviceWorker }, pathname, enabled: true })).toBe(true);
    expect(serviceWorker.register).toHaveBeenCalledWith(script, { scope, updateViaCache: "none" });
  });

  it("does nothing in a browser without service workers, or when switched off", () => {
    expect(registerServiceWorker({ navigator: {}, pathname: "/", enabled: true })).toBe(false);
    const serviceWorker = container();
    expect(registerServiceWorker({ navigator: { serviceWorker }, pathname: "/", enabled: false })).toBe(false);
    expect(serviceWorker.register).not.toHaveBeenCalled();
  });

  it("survives a refused registration", async () => {
    const serviceWorker = { register: vi.fn(() => Promise.reject(new Error("insecure"))) };
    expect(registerServiceWorker({ navigator: { serviceWorker }, pathname: "/", enabled: true })).toBe(true);
    await Promise.resolve();
  });
});
