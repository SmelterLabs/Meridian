import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationDevice } from "../../../../shared/contracts/notifications";
import * as chatClient from "../chat/chatClient";
import { ProjectChat } from "../chat/ProjectChat";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "../chat/testDom";
import { NotificationsSetting } from "../settings/NotificationsSetting";
import { PHONE_QUERY, TOUCH_QUERY } from "../smallScreen";
import * as httpTransport from "../transport/http";
import {
  PRESENCE_BEAT_MS, getDeviceNotifications, resetDeviceNotificationsForTests, sendTestNotification, settleNotifications, startDeviceNotifications,
  turnOffNotifications, turnOnNotifications,
} from "./deviceNotifications";
import { OPEN_MESSAGE, getOpenRequest, listenForOpenRequests, openRequestDone, requestOpen, takeOpenRequestFromAddress } from "./openTask";
import { deviceName, whyNoNotifications, type NotificationHost } from "./support";

const UA = {
  chrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0",
  android: "Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36",
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1",
  iphoneApp: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15",
};
const host = (over: Partial<NotificationHost> = {}): NotificationHost => ({
  secure: true, origin: "https://pc.example.test", userAgent: UA.chrome, touchPoints: 0, installed: false, serviceWorker: true, push: true, permission: "default", built: true, ...over,
});

describe("whether this page can receive notifications", () => {
  it("can in a current browser at a secure address", () => {
    for (const userAgent of [UA.chrome, UA.edge, UA.android, UA.firefox, UA.mac]) expect(whyNoNotifications(host({ userAgent })), userAgent).toBeNull();
    expect(whyNoNotifications(host({ userAgent: UA.iphoneApp, installed: true }))).toBeNull();
    expect(whyNoNotifications(host({ permission: "granted" }))).toBeNull();
  });

  it.each<[string, Partial<NotificationHost>, string[]]>([
    ["an address that is not secure", { secure: false, origin: "http://192.0.2.1:8740" }, ["secure address", "http://192.0.2.1:8740", "https", "localhost"]],
    ["a phone at one", { secure: false, origin: "http://192.0.2.1:8740", userAgent: UA.iphone }, ["https", "Add to Home Screen"]],
    ["an iPhone's browser tab", { userAgent: UA.iphone, push: false, permission: null }, ["installed app", "Share", "Add to Home Screen", "16.4"]],
    ["an iPad, which says it is a Mac", { userAgent: UA.mac, touchPoints: 5, push: false, permission: null }, ["Add to Home Screen"]],
    ["an old iPhone's installed app", { userAgent: UA.iphoneApp, installed: true, push: false, permission: null }, ["16.4 or later", "Update"]],
    ["a browser without push", { push: false }, ["cannot receive notifications", "private window"]],
    ["a blocked address", { permission: "denied" }, ["blocked", "site settings"]],
    ["a blocked app", { permission: "denied", installed: true, userAgent: UA.android }, ["blocked on this device"]],
    ["a development page", { built: false }, ["development page"]],
  ])("says why not, and what to do: %s", (_name, over, words) => {
    const why = whyNoNotifications(host(over));
    for (const word of words) expect(why).toContain(word);
  });

  it("names the device as a person would", () => {
    const names = (["chrome", "edge", "android", "firefox", "iphone", "iphoneApp", "mac"] as const).map((key) => deviceName({ userAgent: UA[key], touchPoints: 0 }));
    expect(names).toEqual(["Chrome on Windows", "Edge on Windows", "Chrome on Android", "Firefox on Linux", "Safari on iPhone", "Meridian on iPhone", "Safari on Mac"]);
    expect(deviceName({ userAgent: UA.mac, touchPoints: 5 })).toBe("Safari on iPad");
  });
});

// ---- A browser and a Bridge ---------------------------------------------------------------------------------

const KEY = new Uint8Array(65).fill(4);
const publicKey = btoa(String.fromCharCode(...KEY)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
let storage: Map<string, string>;
let container: TestNode;
let root: Root | null = null;
let devices: NotificationDevice[];
let calls: [string, unknown][];
let down: Set<string>;
let order: string[];
let permission: NotificationPermission;
let answers: NotificationPermission;
let subscription: any;
let made: number;
let visibility: "visible" | "hidden";

const kept = () => JSON.parse(storage.get("meridian.taskNotifications") ?? "null");
const posts = (path: string) => calls.filter(([each]) => each === path).map(([, body]) => body as any);

function subscribed(name: string, key = KEY) {
  const mine = {
    endpoint: `https://push.example.test/${name}`, options: { applicationServerKey: key.slice().buffer },
    toJSON: () => ({ endpoint: mine.endpoint, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => { order.push("unsubscribe"); if (subscription === mine) subscription = null; return true; }),
  };
  return mine;
}

beforeEach(() => {
  storage = new Map();
  ({ container } = installTestDom(storage));
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  devices = [];
  calls = [];
  down = new Set();
  order = [];
  permission = "default";
  answers = "granted";
  subscription = null;
  made = 0;
  vi.stubEnv("PROD", true);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { get permission() { return permission; }, requestPermission: vi.fn(async () => { order.push("ask"); return permission = answers; }) });
  const registration = { pushManager: {
    getSubscription: async () => subscription,
    subscribe: vi.fn(async (_options: unknown) => { order.push("subscribe"); return subscription = subscribed(`s${++made}`); }),
  } };
  vi.stubGlobal("navigator", { userAgent: UA.chrome, maxTouchPoints: 0, serviceWorker: { ready: Promise.resolve(registration), getRegistration: async () => registration } });
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url, init) => {
    const path = String(url).replace(/^.*\/notifications/, "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push([path, body]);
    order.push(path || "read");
    if (down.has(path)) throw new Error("The Bridge is away.");
    if (path === "/devices") {
      const id = `id:${body.subscription.endpoint.split("/").pop()}`;
      devices = [...devices.filter((device) => device.id !== id && device.id !== body.replaces), { id, name: body.name, addedAt: "2026-12-01T10:00:00.000Z" }];
      return Response.json({ publicKey, devices, id });
    }
    if (path === "/devices/remove") devices = devices.filter((device) => device.id !== body.id);
    if (path === "/presence") return Response.json({ known: devices.some((device) => device.id === body.id) });
    return Response.json(path === "/test" ? { ok: true } : { publicKey, devices });
  });
  resetDeviceNotificationsForTests();
});
afterEach(async () => {
  if (root) act(() => root!.unmount());
  root = null;
  resetDeviceNotificationsForTests();
  const left = getOpenRequest();
  if (left) openRequestDone(left);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const settle = async (ticks = 30) => { for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); }); };

describe("turning notifications on and off", () => {
  it("asks the browser first, and only when it is turned on", async () => {
    startDeviceNotifications();
    await settle();
    expect([order, kept()]).toEqual([[], null]);
    await turnOnNotifications();
    // Safari refuses a question that comes after a wait.
    expect(order[0]).toBe("ask");
    expect(posts("/devices")).toEqual([{ name: "Chrome on Windows", subscription: { endpoint: "https://push.example.test/s1", keys: { p256dh: "p", auth: "a" } } }]);
    const options = ((await navigator.serviceWorker.ready).pushManager.subscribe as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(options.userVisibleOnly).toBe(true);
    expect([...options.applicationServerKey]).toEqual([...KEY]);
    expect(kept()).toEqual({ id: "id:s1", endpoint: "https://push.example.test/s1" });
    expect(getDeviceNotifications()).toMatchObject({ id: "id:s1", devices: [{ name: "Chrome on Windows" }] });
  });

  it("stays off when the person says no, or the Bridge cannot keep it", async () => {
    answers = "denied";
    await expect(turnOnNotifications()).rejects.toThrow("blocked");
    permission = "default";
    answers = "default";
    await expect(turnOnNotifications()).rejects.toThrow("still off");
    expect(made).toBe(0);
    permission = "default";
    answers = "granted";
    down.add("/devices");
    await expect(turnOnNotifications()).rejects.toThrow("away");
    expect([subscription, kept(), getDeviceNotifications().id]).toEqual([null, null, null]);
  });

  it("says when the browser's own push service is the trouble", async () => {
    const { pushManager } = await navigator.serviceWorker.ready;
    (pushManager.subscribe as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error("Registration failed - push service error"), { name: "AbortError" }));
    await expect(turnOnNotifications()).rejects.toThrow("push service");
    expect(kept()).toBeNull();
  });

  it("gives up the browser's address and leaves the list, and either one is enough", async () => {
    await turnOnNotifications();
    await turnOffNotifications();
    expect([devices, subscription, kept()]).toEqual([[], null, null]);

    await turnOnNotifications();
    down.add("/devices/remove");
    await turnOffNotifications();
    expect([subscription, kept()]).toEqual([null, null]);

    down.clear();
    await turnOnNotifications();
    down.add("/devices/remove");
    subscription.unsubscribe = async () => { throw new Error("no"); };
    await expect(turnOffNotifications()).rejects.toThrow("away");
    expect(getDeviceNotifications().id).not.toBeNull();
  });
});

describe("a page that opens later", () => {
  const reopened = async () => { resetDeviceNotificationsForTests(); order = []; calls = []; await settleNotifications(); };

  it("lets go when the device was removed somewhere else, and does not come back by itself", async () => {
    await turnOnNotifications();
    devices = [];
    await reopened();
    expect([subscription, kept(), posts("/devices")]).toEqual([null, null, []]);
  });

  it("follows an address the browser renewed, in the same place of the list", async () => {
    await turnOnNotifications();
    subscription = subscribed("renewed");
    await reopened();
    expect(posts("/devices")).toMatchObject([{ replaces: "id:s1" }]);
    expect(devices.map(({ id }) => id)).toEqual(["id:renewed"]);
    expect(kept().id).toBe("id:renewed");
    await reopened();
    expect(posts("/devices")).toEqual([]);
  });

  it("leaves the list when the browser's permission was taken back", async () => {
    await turnOnNotifications();
    permission = "denied";
    await reopened();
    expect([devices, kept()]).toEqual([[], null]);
  });

  it("learns from a test that the browser had dropped it", async () => {
    await turnOnNotifications();
    down.add("/test");
    devices = [];
    await expect(sendTestNotification()).rejects.toThrow();
    expect(getDeviceNotifications().id).toBeNull();
  });
});

describe("saying that Meridian is on the screen", () => {
  it("says so while it is, says when it is not, and is quiet with notifications off", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    startDeviceNotifications();
    vi.advanceTimersByTime(PRESENCE_BEAT_MS * 3);
    await settle();
    expect(calls).toEqual([]);
    await turnOnNotifications();
    vi.advanceTimersByTime(PRESENCE_BEAT_MS * 2);
    expect(posts("/presence").map(({ visible }) => visible)).toEqual([true, true, true]);
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(PRESENCE_BEAT_MS * 4);
    expect(posts("/presence").map(({ visible }) => visible)).toEqual([true, true, true, false]);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(posts("/presence").at(-1)).toMatchObject({ id: "id:s1", visible: true });
    await settle();
    // Removed on another device: the next word it says is answered with that.
    devices = [];
    vi.advanceTimersByTime(PRESENCE_BEAT_MS);
    await settle();
    expect([subscription, getDeviceNotifications().id]).toEqual([null, null]);
  });
});

describe("Settings", () => {
  const mount = async () => {
    root = createRoot(container as unknown as Element);
    await act(async () => { root!.render(<NotificationsSetting />); });
    await settle();
  };
  const body = () => container.ownerDocument.body;
  const toggle = () => findOne(body(), (node) => node.getAttribute("data-testid") === "settings-notifications-switch") as TestNode & { disabled: boolean; checked: boolean };
  const button = (name: string) => findOptional(body(), (node) => node.tagName === "BUTTON" && (node.getAttribute("aria-label") ?? node.textContent) === name);
  const press = async (node: TestNode) => { act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); }); await settle(); };
  const flip = async (checked: boolean) => {
    const props = (toggle() as unknown as Record<string, any>)[Object.keys(toggle()).find((name) => name.startsWith("__reactProps$"))!];
    await act(async () => props.onChange({ currentTarget: { checked } }));
    await settle();
  };

  it("is off at first, asks nothing by being looked at, and offers a test once on", async () => {
    await mount();
    expect(toggle().checked).toBe(false);
    expect(button("Send a test")).toBeUndefined();
    expect(order).not.toContain("ask");
    await flip(true);
    expect(toggle().checked).toBe(true);
    expect(body().textContent).toContain("Chrome on Windows (this device)");
    await press(button("Send a test")!);
    expect(posts("/test")).toEqual([{ id: "id:s1" }]);
    expect(body().textContent).toContain("Sent.");
    await flip(false);
    expect([toggle().checked, devices]).toEqual([false, []]);
  });

  it("says why this page cannot, and still removes another device", async () => {
    vi.stubGlobal("isSecureContext", false);
    devices = [{ id: "phone", name: "Safari on iPhone", addedAt: "2026-12-01T10:00:00.000Z", problem: "The push service could not be reached." }];
    await mount();
    expect(toggle().disabled).toBe(true);
    expect(body().textContent).toContain("Notifications need a secure address");
    expect(body().textContent).toContain("Last one not delivered. The push service could not be reached.");
    await press(button("Remove Safari on iPhone")!);
    expect(devices).toEqual([]);
  });

  it("shows the reason when turning them on or the test fails", async () => {
    await mount();
    answers = "denied";
    await flip(true);
    expect(toggle().checked).toBe(false);
    expect(findAll(body(), (node) => node.getAttribute("role") === "alert").map((node) => node.textContent).join()).toContain("blocked");
  });
});

describe("a pressed notification", () => {
  it("is read from the address once, which keeps the rest of it", () => {
    const replaceState = vi.fn();
    const at = (href: string) => ({ location: { href }, history: { state: 1, replaceState } });
    takeOpenRequestFromAddress(at("https://pc.example.test/chat/?keep=1&open=task&project=shop&task=first#x"));
    expect(getOpenRequest()).toEqual({ project: "shop", session: "first" });
    expect(replaceState).toHaveBeenCalledWith(1, "", "/chat/?keep=1#x");
    takeOpenRequestFromAddress(at("https://pc.example.test/chat/?open=list"));
    expect(getOpenRequest()).toEqual({ list: true });
    openRequestDone(getOpenRequest()!);
    takeOpenRequestFromAddress(at("https://pc.example.test/chat/?project=shop&task=first"));
    expect(getOpenRequest()).toBeNull();
    // Read before the page is drawn, so it must not be able to stop it.
    expect(() => takeOpenRequestFromAddress(at("not an address"))).not.toThrow();
    expect(getOpenRequest()).toBeNull();
  });

  it("is heard from the worker, and nothing else is", () => {
    const worker = new EventTarget();
    listenForOpenRequests(worker as never);
    worker.dispatchEvent(Object.assign(new Event("message"), { data: { type: "other", project: "shop", session: "first" } }));
    expect(getOpenRequest()).toBeNull();
    worker.dispatchEvent(Object.assign(new Event("message"), { data: { type: OPEN_MESSAGE, project: "shop", session: "first" } }));
    expect(getOpenRequest()).toEqual({ project: "shop", session: "first" });
  });

  describe("on the task screen", () => {
    type Row = chatClient.ChatSessionSummary;
    const row = (id: string, over: Partial<Row> = {}): Row => ({
      id, title: `Task ${id}`, model: "codex:gpt", provider: "codex", kind: id === "main" ? "project-chat" : "task", branch: id === "main" ? null : `task/${id}`,
      folder: null, running: false, commits: id === "main" ? 0 : 1, pr: null, landed: false, createdAt: null, updatedAt: null, ...over,
    } as Row);
    let lists: Record<string, Row[]>;
    const workspace = () => findOne(container, (node) => (node.getAttribute("class") ?? "").split(" ").includes("project-chat-workspace"));
    const pane = () => workspace().getAttribute("data-phone-pane");
    const chosen = () => JSON.parse(storage.get("meridian.projectChat.selectedTask") ?? [...storage].find(([, value]) => value.includes("sessionId"))?.[1] ?? "null");
    const show = async () => {
      root = createRoot(container as unknown as Element);
      act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
      await settle();
    };
    beforeEach(() => {
      lists = { shop: [row("main"), row("first")], site: [row("main"), row("second")] };
      vi.spyOn(chatClient, "listChatSessions").mockImplementation(async (project) => [...lists[project]!]);
      vi.mocked(httpTransport.requestBridge).mockImplementation(async (url) => String(url).endsWith("/projects")
        ? Response.json([{ key: "shop", name: "Shop", folder: "/shop" }, { key: "site", name: "Site", folder: "/site" }])
        : new Response(new ReadableStream<Uint8Array>({ start: () => {} })));
    });

    it("opens the task, whichever project it is in, from a closed Meridian and from an open one", async () => {
      requestOpen({ project: "site", session: "second" });
      await show();
      expect(chosen()).toEqual({ projectKey: "site", sessionId: "second" });
      expect(getOpenRequest()).toBeNull();
      act(() => requestOpen({ project: "shop", session: "first" }));
      await settle();
      expect(chosen()).toEqual({ projectKey: "shop", sessionId: "first" });
    });

    it("opens one that the page's own list does not have yet, and says when it is gone", async () => {
      await show();
      lists.shop = [...lists.shop!, row("new")];
      act(() => requestOpen({ project: "shop", session: "new" }));
      await settle();
      expect(chosen()).toEqual({ projectKey: "shop", sessionId: "new" });
      act(() => requestOpen({ project: "shop", session: "gone" }));
      await settle();
      expect(chosen()).toEqual({ projectKey: "shop", sessionId: "new" });
      expect(container.textContent).toContain("no longer in the list");
      expect(getOpenRequest()).toBeNull();
    });

    it("opens where the next step is on a phone, by what the task needs now", async () => {
      (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({ matches: query === PHONE_QUERY || query === TOUCH_QUERY, addEventListener() {}, removeEventListener() {} });
      lists.shop = [row("main"), row("first", { running: true })];
      await show();
      expect(pane()).toBe("chat");
      lists.shop = [row("main"), row("first")];
      act(() => requestOpen({ project: "shop", session: "first" }));
      await settle();
      expect(pane()).toBe("details");
      act(() => requestOpen({ list: true }));
      await settle();
      expect(pane()).toBe("tasks");
    });
  });
});
