import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationMessage } from "../../../../shared/contracts/notifications.js";
import type { ProjectChatSessionSummary } from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewSummary } from "../../../../shared/contracts/review.js";
import { taskAnswer } from "../../../../shared/task-answer.js";
import { taskTurn } from "../../../../shared/task-turn.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import { createBridgeServer, type BridgeServer } from "../server.js";
import { UsageRosterService } from "../usage/roster.js";
import { Presence } from "./presence.js";
import { makePushKeys, pushOutcome, sendPush, type PushOutcome, type SendPush } from "./push.js";
import { NotificationService, type NotificationTiming } from "./service.js";
import { MAX_DEVICES, NotificationStore, readSubscription } from "./store.js";
import { needsPerson, notificationFor } from "./words.js";

const HEAD = "a".repeat(40);
type Row = ProjectChatSessionSummary;
const task = (id: string, over: Partial<Row> = {}): Row => ({
  id, title: `Task ${id}`, model: "claude:author", provider: "claude", kind: "task", branch: `task/${id}`, folder: `/copies/${id}`,
  running: false, commits: 1, pr: null, landed: false, createdAt: null, updatedAt: null, ...over,
} as Row);
const working = (id: string, over: Partial<Row> = {}) => task(id, { running: true, ...over });
const approved = { id: "r1", headSha: HEAD, commitSha: HEAD, model: "claude:reviewer", status: "completed", verdict: "approve",
  findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, stale: false, finishedAt: "2026-12-01T10:00:00.000Z" } as TaskReviewSummary;

/** A browser's subscription, with the private half a real one keeps to itself. */
function browser(name: string, host = "fcm.googleapis.com") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, subscription: { endpoint: `https://${host}/fcm/send/${name}`, keys: { p256dh: ecdh.getPublicKey("base64url"), auth: auth.toString("base64url") } } };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "notify-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const file = () => join(root, "push-notifications.json");
const fakeKeys = async () => ({ publicKey: Buffer.alloc(65, 4).toString("base64url"), privateKey: Buffer.alloc(32, 7).toString("base64url") });

interface Sent { endpoint: string; message: NotificationMessage }
const running: NotificationService[] = [];
afterEach(() => { for (const service of running.splice(0)) service.stop(); });

/** A service over a task list the test writes, with waits of milliseconds. */
function setup(over: {
  timing?: Partial<NotificationTiming>;
  answer?: (sent: Sent, count: number) => PushOutcome | Promise<PushOutcome>;
  presence?: Presence;
  listProjects?: () => Promise<{ key: string; name: string }[]>;
} = {}) {
  const lists = new Map<string, Row[]>([["shop", []], ["site", []]]);
  const sent: Sent[] = [];
  const logs: string[] = [];
  let reads = 0;
  const send: SendPush = async (to, message) => {
    sent.push({ endpoint: to.endpoint, message });
    return await over.answer?.(sent.at(-1)!, sent.length) ?? { result: "sent" };
  };
  const listTasks = vi.fn(async (project: string) => { reads += 1; return lists.get(project)!; });
  const store = new NotificationStore(root, fakeKeys);
  const service = new NotificationService({
    store, send, listTasks, log: (line) => logs.push(line), presence: over.presence,
    listProjects: over.listProjects ?? (async () => [{ key: "shop", name: "Web shop" }, { key: "site", name: "Site" }]),
    timing: { startMs: 0, lookMs: 0, groupMs: 40, heartbeatMs: 600_000, retryMs: [20, 20], newDeviceMs: 0, ...over.timing },
  });
  running.push(service);
  /** Waits for a whole look that began after this was called. */
  const looked = async () => {
    const before = reads;
    service.changed();
    await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(before + 2), { timeout: 3_000 });
    await sleep(10);
  };
  const shows = async (project: string, rows: Row[]) => { lists.set(project, rows); await looked(); };
  const begin = async () => {
    service.start();
    await vi.waitFor(async () => { service.changed(); expect(reads).toBeGreaterThan(1); }, { timeout: 3_000 });
    await sleep(10);
  };
  const one = (count = 1) => vi.waitFor(() => expect(sent).toHaveLength(count), { timeout: 3_000 });
  /** Long enough for anything that was going to be sent. */
  const quiet = () => sleep(150);
  return { lists, sent, logs, store, service, listTasks, looked, shows, begin, one, quiet };
}

describe("what needs the person, and what it is called", () => {
  const rows: [string, Row][] = [
    ["no review", task("a")],
    ["approved", task("a", { latestReview: approved })],
    ["stopped", task("a", { automationStatus: { state: "stopped", reason: "The pull request was closed." } as never })],
    ["plan step failed", task("a", { plan: { state: "failed", currentStepIndex: 0, steps: [{ title: "One", prompt: "p", status: "failed" }] } as never })],
  ];
  it.each(rows)("says what the task's own card says: %s", (_name, row) => {
    expect(needsPerson(row)).toBe(true);
    const answer = taskAnswer(row);
    expect(answer.needed).not.toBe("");
    expect(notificationFor([{ project: "shop", projectName: "Web shop", row }])).toEqual({
      title: "Task a", body: `Web shop: ${answer.happened} ${answer.needed}`, tag: "task:shop:a", open: { project: "shop", session: "a" },
    });
  });

  it("is the same rule as the list's, so work that only waits is not the person's", () => {
    for (const row of [
      working("a"), task("a", { automationStatus: { state: "waiting_checks" } as never }), task("a", { automationStatus: { state: "review_queue" } as never }),
      task("a", { landed: true }), task("a", { commits: 0 }),
    ]) {
      expect(needsPerson(row)).toBe(taskTurn(row, { unread: false }).who === "person");
      expect(needsPerson(row)).toBe(false);
    }
  });

  it("keeps a long title and a long reason within what a push message can carry", () => {
    const message = notificationFor([{ project: "shop", projectName: "名".repeat(200), row: task("a", { title: "😀".repeat(400) }) }]);
    expect(message.title.endsWith("…")).toBe(true);
    expect(message.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    const many = notificationFor(Array.from({ length: 30 }, (_, n) => ({ project: "shop", projectName: "名".repeat(200), row: task(`t${n}`, { title: "😀".repeat(400) }) })));
    for (const each of [message, many]) expect(Buffer.byteLength(JSON.stringify(each))).toBeLessThan(3_900);
  });
});

describe("when a device is told", () => {
  it("sends each device one message when a task comes to the person, and no more while it stays", async () => {
    const t = setup();
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await t.service.add({ name: "Laptop", subscription: browser("laptop").subscription });
    t.lists.set("shop", [working("a")]);
    await t.begin();
    await t.shows("shop", [task("a")]);
    await t.one(2);
    expect(t.sent.map(({ endpoint }) => endpoint.split("/").pop()).sort()).toEqual(["laptop", "phone"]);
    expect(t.sent[0]!.message.open).toEqual({ project: "shop", session: "a" });
    await t.looked();
    await t.quiet();
    expect(t.sent).toHaveLength(2);
    // Taken up and finished again is a new arrival.
    await t.shows("shop", [working("a")]);
    await t.shows("shop", [task("a")]);
    await t.one(4);
  });

  it("sends nothing for work that only waits, or for a task seen for the first time", async () => {
    const t = setup();
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a"), task("old")]);
    await t.begin();
    await t.shows("shop", [task("a", { automationStatus: { state: "review_queue" } as never }), task("old")]);
    await t.shows("shop", [task("a", { automationStatus: { state: "waiting_checks" } as never }), task("old"), task("new")]);
    await t.quiet();
    expect(t.sent).toEqual([]);
  });

  it("puts tasks that arrive together in one message, across projects", async () => {
    const t = setup({ timing: { groupMs: 300 } });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a"), working("b")]);
    t.lists.set("site", [working("c")]);
    await t.begin();
    await t.shows("shop", [task("a"), task("b")]);
    await t.shows("site", [task("c")]);
    await t.one();
    await sleep(350);
    expect(t.sent).toHaveLength(1);
    const { message } = t.sent[0]!;
    expect(message.title).toBe("3 tasks need you");
    expect(message.body.split("\n")).toHaveLength(3);
    expect(message.body).toContain("Task a (Web shop): ");
    expect(message.body).toContain("Task c (Site): ");
    expect(message.open).toBeUndefined();
  });

  it("says nothing of a task that was taken up again before the message went out", async () => {
    const t = setup({ timing: { groupMs: 150 } });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a")]);
    await t.begin();
    await t.shows("shop", [task("a")]);
    // No look is asked for: the last reading before the message goes out sees it.
    t.lists.set("shop", [working("a")]);
    await sleep(300);
    expect(t.sent).toEqual([]);
  });

  it("does not read a task list at all while no device asked, and starts from what waits when one does", async () => {
    const t = setup();
    t.lists.set("shop", [task("waiting"), working("a")]);
    t.service.start();
    await sleep(40);
    t.service.changed("shop");
    await t.quiet();
    expect(t.listTasks).not.toHaveBeenCalled();
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await t.looked();
    await t.quiet();
    expect(t.sent).toEqual([]);
    await t.shows("shop", [task("waiting"), task("a")]);
    await t.one();
    expect(t.sent[0]!.message.title).toBe("Task a");
  });

  it("carries on when a project's list cannot be read, and takes no task for gone", async () => {
    const t = setup();
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a")]);
    t.lists.set("site", [working("c")]);
    await t.begin();
    t.listTasks.mockImplementationOnce(async () => { throw new Error("locked"); });
    t.lists.set("shop", [task("a")]);
    t.lists.set("site", [task("c")]);
    t.service.changed();
    await t.one();
    await t.looked();
    await t.quiet();
    const told = t.sent.map(({ message }) => message.title).join();
    expect(told === "2 tasks need you" || (told.includes("Task a") && told.includes("Task c"))).toBe(true);
  });
});

describe("a restart", () => {
  it("does not repeat a task that was waiting, and tells of one that came while Meridian was off", async () => {
    const first = setup();
    await first.service.add({ name: "Phone", subscription: browser("phone").subscription });
    first.lists.set("shop", [working("a"), working("b")]);
    await first.begin();
    await first.shows("shop", [task("a"), working("b")]);
    await first.one();
    await first.quiet();
    first.service.stop();

    const second = setup();
    second.lists.set("shop", [task("a"), task("b")]);
    await second.begin();
    await second.one();
    await second.quiet();
    expect(second.sent.map(({ message }) => message.title)).toEqual(["Task b"]);
  });

  it("tells later, not never, when it stopped before the message went out", async () => {
    const first = setup({ timing: { groupMs: 60_000 } });
    await first.service.add({ name: "Phone", subscription: browser("phone").subscription });
    first.lists.set("shop", [working("a")]);
    await first.begin();
    await first.shows("shop", [task("a")]);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(file(), "utf8")).tasks.shop).toEqual({ a: false }));
    first.service.stop();
    expect(first.sent).toEqual([]);

    const second = setup();
    second.lists.set("shop", [task("a")]);
    await second.begin();
    await second.one();
  });

  it("sends after a restart when a device did not get the message yet, and never repeats to one that did", async () => {
    const first = setup({
      timing: { retryMs: [60_000] },
      answer: ({ endpoint }) => endpoint.endsWith("phone") ? pushOutcome(503) : { result: "sent" },
    });
    await first.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await first.service.add({ name: "Laptop", subscription: browser("laptop").subscription });
    first.lists.set("shop", [working("a")]);
    await first.begin();
    await first.shows("shop", [task("a")]);
    await first.one(2);
    // Let Laptop's delivery settle before restarting while Phone waits to retry.
    await sleep(40);
    first.service.stop();

    const second = setup();
    second.lists.set("shop", [task("a")]);
    await second.begin();
    await second.one(1);
    await second.quiet();
    expect(second.sent.map(({ endpoint }) => endpoint.split("/").pop())).toEqual(["phone"]);
    second.service.stop();

    // Once delivered, a further restart sends nothing to either device.
    const third = setup();
    third.lists.set("shop", [task("a")]);
    await third.begin();
    await third.quiet();
    expect(third.sent).toEqual([]);
  });

  it("sends after a restart when stopped while waiting on presence, unless the task was dealt with", async () => {
    const presence = new Presence(60_000);
    const first = setup({ presence });
    const phone = await first.service.add({ name: "Phone", subscription: browser("phone").subscription });
    first.lists.set("shop", [working("a"), working("b")]);
    await first.begin();
    presence.says(phone, "page", true);
    await first.shows("shop", [task("a"), task("b")]);
    await sleep(80);
    expect(first.sent).toEqual([]);
    first.service.stop();

    // Task a was dealt with while Meridian was off; only task b still needs the person.
    const second = setup();
    second.lists.set("shop", [working("a"), task("b")]);
    await second.begin();
    await second.one(1);
    await second.quiet();
    expect(second.sent[0]!.message).toMatchObject({ title: "Task b", open: { project: "shop", session: "b" } });
    expect(second.sent[0]!.message.body).not.toContain("Task a");
  });
});

describe("a device that is gone, slow or turned off", () => {
  const arrives = async (t: ReturnType<typeof setup>) => {
    t.lists.set("shop", [working("a")]);
    await t.begin();
    await t.shows("shop", [task("a")]);
  };

  it("removes a device whose browser dropped it, and still tells the others", async () => {
    const t = setup({ answer: ({ endpoint }) => endpoint.endsWith("old") ? pushOutcome(410) : { result: "sent" } });
    await t.service.add({ name: "Old phone", subscription: browser("old").subscription });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await arrives(t);
    await t.one(2);
    await vi.waitFor(async () => expect((await t.service.state()).devices.map(({ name }) => name)).toEqual(["Phone"]));
    await vi.waitFor(() => expect(readFileSync(file(), "utf8")).not.toContain("send/old"));
    expect(t.logs.join("\n")).not.toContain("googleapis");
  });

  it("keeps a device its push service does not know yet, and tries again until it does", async () => {
    const t = setup({ timing: { newDeviceMs: 60_000, newDeviceRetryMs: 5 }, answer: (_sent, count) => count % 3 ? pushOutcome(410) : { result: "sent" } });
    const id = await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await t.service.test(id);
    expect(t.sent).toHaveLength(3);
    await arrives(t);
    await t.one(6);
    expect((await t.service.state()).devices).toMatchObject([{ id, lastSentAt: expect.any(String) }]);

    const never = setup({ timing: { newDeviceMs: 60_000, newDeviceRetryMs: 1 }, answer: () => pushOutcome(410) });
    await expect(never.service.test(id)).rejects.toThrow("does not know this device yet");
    expect((await never.service.state()).devices).toHaveLength(1);
  });

  it("tries again when the push service is down, and says so in the list until it works", async () => {
    const t = setup({ timing: { retryMs: [60, 60] }, answer: (_sent, count) => count < 3 ? pushOutcome(503) : { result: "sent" } });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await arrives(t);
    await vi.waitFor(async () => expect((await t.service.state()).devices[0]!.problem).toContain("503"));
    await t.one(3);
    await vi.waitFor(async () => {
      const [device] = (await t.service.state()).devices;
      expect(device!.problem).toBeUndefined();
      expect(device!.lastSentAt).toEqual(expect.any(String));
    });
    await t.quiet();
    expect(t.sent).toHaveLength(3);
  });

  it("does not try a refused message again, and drops a retry when the task is dealt with or the device is removed", async () => {
    const refused = setup({ answer: () => pushOutcome(413) });
    await refused.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await arrives(refused);
    await refused.one();
    await refused.quiet();
    expect(refused.sent).toHaveLength(1);
    refused.service.stop();
    rmSync(file());

    const t = setup({ timing: { retryMs: [200, 200] }, answer: () => pushOutcome(undefined) });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await arrives(t);
    await t.one();
    await t.shows("shop", [working("a")]);
    await sleep(300);
    expect(t.sent).toHaveLength(1);

    await t.shows("shop", [task("a")]);
    await t.one(2);
    await t.service.remove((await t.service.state()).devices[0]!.id);
    await sleep(300);
    expect(t.sent).toHaveLength(2);
  });

  it("re-words a grouped message on retry so dealt-with tasks are no longer named", async () => {
    const t = setup({
      timing: { groupMs: 80, retryMs: [150] },
      answer: (_sent, count) => count === 1 ? pushOutcome(503) : { result: "sent" },
    });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a"), working("b")]);
    await t.begin();
    await t.shows("shop", [task("a"), task("b")]);
    await t.one(1);
    expect(t.sent[0]!.message.title).toBe("2 tasks need you");

    // Task a is dealt with before the retry fires.
    await t.shows("shop", [working("a"), task("b")]);
    await t.one(2);
    expect(t.sent[1]!.message).toMatchObject({ title: "Task b", open: { project: "shop", session: "b" } });
    expect(t.sent[1]!.message.body).not.toContain("Task a");
  });

  it("skips a retry when the device is now showing Meridian", async () => {
    const presence = new Presence(5_000);
    const t = setup({
      presence,
      timing: { retryMs: [120] },
      answer: (_sent, count) => count === 1 ? pushOutcome(503) : { result: "sent" },
    });
    const phone = await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a")]);
    await t.begin();
    await t.shows("shop", [task("a")]);
    await t.one(1);

    // Person opens Meridian on that device while the retry waits.
    presence.says(phone, "page", true);
    await sleep(160);
    // Page keeps beating while visible so stillLooking confirms it is on screen.
    presence.says(phone, "page", true);
    await t.quiet();
    expect(t.sent).toHaveLength(1);
    t.service.stop();

    // Skipped because the person was looking, so a restart does not send it either.
    const after = setup();
    after.lists.set("shop", [task("a")]);
    await after.begin();
    await after.quiet();
    expect(after.sent).toEqual([]);
  });

  it("keeps retrying when refreshing the project list fails during a retry", async () => {
    let failProjects = false;
    const t = setup({
      timing: { retryMs: [50, 50] },
      answer: (_sent, count) => count < 3 ? pushOutcome(503) : { result: "sent" },
      listProjects: async () => {
        if (failProjects) throw new Error("projects.json locked");
        return [{ key: "shop", name: "Web shop" }, { key: "site", name: "Site" }];
      },
    });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a")]);
    await t.begin();
    await t.shows("shop", [task("a")]);
    await t.one(1);

    // Lock the project list before the 1st retry fires; the 1st retry logs the refresh error,
    // still attempts delivery with the last known row, and the 2nd retry succeeds.
    failProjects = true;
    await t.one(2);
    expect(t.logs.some((line) => line.includes("could not refresh tasks before retry") && line.includes("projects.json locked"))).toBe(true);
    failProjects = false;
    await t.one(3);
    expect(t.sent).toHaveLength(3);
  });

  it("is never waited for: the next look and the other devices go on while one hangs", async () => {
    const t = setup({ answer: ({ endpoint }) => endpoint.endsWith("hangs") ? new Promise(() => undefined) : { result: "sent" } });
    await t.service.add({ name: "Hangs", subscription: browser("hangs").subscription });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    await arrives(t);
    await t.one(2);
    await t.shows("shop", [task("a"), working("b")]);
    await t.shows("shop", [task("a"), task("b")]);
    await t.one(4);
    // What a change in the list costs the code that made it: a timer.
    expect(t.service.changed("shop")).toBeUndefined();
  });

  it("sends nothing more once the last device is turned off, and forgets what it saw", async () => {
    const t = setup();
    const id = await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a")]);
    await t.begin();
    await t.service.remove(id);
    t.listTasks.mockClear();
    t.lists.set("shop", [task("a")]);
    t.service.changed("shop");
    await t.quiet();
    expect(t.sent).toEqual([]);
    expect(t.listTasks).not.toHaveBeenCalled();
    const saved = JSON.parse(readFileSync(file(), "utf8"));
    expect([saved.devices, saved.tasks]).toEqual([[], {}]);
  });
});

describe("a device with Meridian on its screen", () => {
  it("gets nothing, while another device does", async () => {
    const t = setup({ presence: new Presence(2_000) });
    const laptop = await t.service.add({ name: "Laptop", subscription: browser("laptop").subscription });
    await t.service.add({ name: "Phone", subscription: browser("phone").subscription });
    t.lists.set("shop", [working("a")]);
    await t.begin();
    t.service.presence.says(laptop, "page", true);
    await t.shows("shop", [task("a")]);
    await t.one();
    t.service.presence.says(laptop, "page", true);
    await t.quiet();
    expect(t.sent.map(({ endpoint }) => endpoint.split("/").pop())).toEqual(["phone"]);
  });

  it("is told when its page goes away while the message is held, by saying so or by falling silent", async () => {
    for (const [name, leaves] of [["says so", true], ["falls silent", false]] as const) {
      const t = setup({ presence: new Presence(leaves ? 5_000 : 400) });
      const id = await t.service.add({ name, subscription: browser("laptop").subscription });
      t.lists.set("shop", [working("a")]);
      await t.begin();
      t.service.presence.says(id, "page", true);
      await t.shows("shop", [task("a")]);
      await sleep(80);
      expect(t.sent, name).toEqual([]);
      if (leaves) t.service.presence.says(id, "page", false);
      await t.one();
      t.service.stop();
      rmSync(file());
    }
  });

  it("is looked at for as long as one of its pages is", async () => {
    let now = 0;
    const presence = new Presence(1_000, () => now);
    presence.says("d", "one", true);
    presence.says("d", "two", true);
    presence.says("d", "one", false);
    const held = presence.stillLooking("d");
    presence.says("d", "two", true);
    expect(await held).toBe(true);
    now = 1_000;
    expect(await presence.stillLooking("d")).toBe(false);
    expect(await presence.stillLooking("nobody")).toBe(false);
  });
});

describe("the devices file", () => {
  it("accepts only the browser makers' push services, over https, and a subscription it can encrypt for", () => {
    for (const host of ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "wns2-par02p.notify.windows.com"]) {
      const { subscription } = browser("x", host);
      expect(readSubscription(subscription).endpoint).toBe(subscription.endpoint);
    }
    const { subscription } = browser("x");
    for (const endpoint of ["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://fcm.googleapis.com.example.test/x", "https://fcm.googleapis.com:8443/x",
      "https://user@fcm.googleapis.com/x", "https://examplenotify.windows.com/x", "file:///etc/passwd", "", `https://fcm.googleapis.com/${"x".repeat(3000)}`]) {
      expect(() => readSubscription({ ...subscription, endpoint }), endpoint.slice(0, 60)).toThrow();
    }
    for (const bad of [null, [], {}, { ...subscription, keys: {} }, { ...subscription, keys: { ...subscription.keys, auth: "short" } }]) expect(() => readSubscription(bad)).toThrow();
  });

  it("answers no address and no key, keeps one entry per browser, and follows a renewed subscription", async () => {
    const store = new NotificationStore(root, fakeKeys);
    const { subscription } = browser("one");
    const id = await store.add({ name: "  Chrome on\n Windows ", subscription });
    expect(await store.add({ name: "Chrome on Windows", subscription })).toBe(id);
    const state = await store.state();
    expect(Object.keys(state).sort()).toEqual(["devices", "publicKey"]);
    expect(state.devices).toEqual([{ id, name: "Chrome on Windows", addedAt: expect.any(String) }]);
    const renewed = await store.add({ name: "Chrome on Windows", subscription: browser("two").subscription, replaces: id });
    expect((await new NotificationStore(root, fakeKeys).state()).devices.map((device) => device.id)).toEqual([renewed]);
    for (let n = 1; n < MAX_DEVICES; n++) await store.add({ name: `D${n}`, subscription: browser(`d${n}`).subscription });
    await expect(store.add({ name: "one more", subscription: browser("more").subscription })).rejects.toThrow("at most");
  });

  it("starts empty from a damaged file, and never overwrites one it could not open", async () => {
    writeFileSync(file(), "{ not json");
    expect((await new NotificationStore(root, fakeKeys).state()).devices).toEqual([]);
    const folder = join(root, "held");
    const held = new NotificationStore(folder, fakeKeys);
    // A folder where the file should be: reading it fails, and not because it is missing.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(folder, "push-notifications.json"), { recursive: true });
    await expect(held.add({ name: "x", subscription: browser("x").subscription })).rejects.toThrow();
  });
});

describe("one push message", () => {
  /** What the library would put on the wire, answered with `status`. */
  function wire(status: number | "silent" | "refused") {
    const seen: { options?: https.RequestOptions; body?: Buffer } = {};
    vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, answer: (res: unknown) => void) => {
      seen.options = options;
      const req = Object.assign(new EventEmitter(), {
        write: (body: Buffer) => { seen.body = body; },
        destroy: () => undefined,
        end: () => queueMicrotask(() => {
          if (status === "refused") req.emit("error", new Error("connect ECONNREFUSED"));
          if (typeof status !== "number") return;
          const res = Object.assign(new EventEmitter(), { statusCode: status, headers: {} });
          answer(res);
          res.emit("end");
        }),
      });
      return req;
    }) as never);
    return seen;
  }

  it("is readable only with the device's own keys, and is signed by this install", async () => {
    const seen = wire(201);
    const phone = browser("phone");
    const keys = await makePushKeys();
    const message = notificationFor([{ project: "shop", projectName: "Web shop", row: task("a") }]);
    expect(await sendPush(phone.subscription, message, keys)).toEqual({ result: "sent" });
    const body = seen.body!;
    expect(body.toString("latin1")).not.toContain("Web shop");

    // RFC 8188 and RFC 8291, worked out here from the standard and not with the library that wrote it.
    const salt = body.subarray(0, 16);
    const sender = body.subarray(21, 21 + body[20]!);
    const sealed = body.subarray(21 + body[20]!);
    const shared = phone.ecdh.computeSecret(sender);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), phone.ecdh.getPublicKey(), sender]);
    const ikm = Buffer.from(hkdfSync("sha256", shared, phone.auth, info, 32));
    const key = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const open = createDecipheriv("aes-128-gcm", key, nonce, { authTagLength: 16 });
    open.setAuthTag(sealed.subarray(-16));
    const clear = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
    expect(JSON.parse(clear.subarray(0, clear.lastIndexOf(2)).toString("utf8"))).toEqual(message);

    const headers = seen.options!.headers as Record<string, string>;
    const [, token, sent] = /^vapid t=([^,]+), ?k=(.+)$/.exec(headers.Authorization!)!;
    expect(sent).toBe(keys.publicKey);
    const [head, claims, signature] = token!.split(".");
    const point = Buffer.from(keys.publicKey, "base64url");
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
    // The contact names the product and nobody who uses it.
    const said = JSON.parse(Buffer.from(claims!, "base64url").toString("utf8"));
    expect(said).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "https://github.com/SmelterLabs/Meridian" });
    expect(Object.keys(said).sort()).toEqual(["aud", "exp", "sub"]);
  });

  it("says what the push service's answer means, and never throws", async () => {
    const keys = await makePushKeys();
    const { subscription } = browser("phone");
    const message = { title: "t", body: "b", tag: "test" };
    for (const [status, result] of [[201, "sent"], [404, "gone"], [410, "gone"], [429, "later"], [503, "later"], [400, "refused"], [403, "refused"], ["refused", "later"]] as const) {
      wire(status);
      const outcome = await sendPush(subscription, message, keys);
      expect(outcome.result, String(status)).toBe(result);
      expect(JSON.stringify(outcome)).not.toContain("googleapis");
      vi.restoreAllMocks();
    }
  });

  it("gives up on a push service that never answers", async () => {
    wire("silent");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const keys = await makePushKeys();
      const sending = sendPush(browser("phone").subscription, { title: "t", body: "b", tag: "test" }, keys);
      for (let n = 0; n < 4; n++) await vi.advanceTimersByTimeAsync(5_000);
      expect(await sending).toMatchObject({ result: "later" });
    } finally { vi.useRealTimers(); }
  });
});

describe("/notifications", () => {
  const headers = { Authorization: "Bearer notify-token", "Content-Type": "application/json" };
  let bridge: BridgeServer | undefined;
  let base = "";
  const sent: Sent[] = [];
  let answer: PushOutcome;
  const logs: string[] = [];

  beforeEach(async () => {
    sent.length = 0;
    logs.length = 0;
    answer = { result: "sent" };
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: "notify-token",
      accountManager: new DurableAccountManager(new AccountStore(root)),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      registryPath: join(root, "projects.json"),
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
      sendPush: async (to, message) => { sent.push({ endpoint: to.endpoint, message }); return answer; },
      log: (line: string) => logs.push(line),
      notificationTiming: { newDeviceMs: 0 },
    } as Parameters<typeof createBridgeServer>[0]);
    await new Promise<void>((done) => bridge!.server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  });
  afterEach(async () => { await bridge?.close(); bridge = undefined; });

  const post = (path: string, body: unknown, given: Record<string, string> = headers) =>
    fetch(`${base}/notifications${path}`, { method: "POST", headers: given, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("is for a signed-in device only", async () => {
    const { subscription } = browser("phone");
    expect((await fetch(`${base}/notifications`)).status).toBe(401);
    for (const path of ["/devices", "/devices/remove", "/test", "/presence"]) {
      expect((await post(path, { name: "x", subscription, id: "x" }, { "Content-Type": "application/json" })).status, path).toBe(401);
      expect((await fetch(`${base}/notifications${path}`, { headers })).status, path).toBe(405);
    }
    expect((await (await fetch(`${base}/notifications`, { headers })).json()).devices).toEqual([]);
  });

  it("adds a device, tests it, and removes it from anywhere", async () => {
    const { publicKey } = await (await fetch(`${base}/notifications`, { headers })).json();
    expect(Buffer.from(publicKey, "base64url")).toHaveLength(65);
    const { subscription } = browser("phone");
    const added = await (await post("/devices", { name: "Safari on iPhone", subscription })).json();
    expect(added).toMatchObject({ publicKey, devices: [{ id: added.id, name: "Safari on iPhone" }] });
    expect(JSON.stringify(added)).not.toMatch(/googleapis|p256dh|auth|private/i);

    expect((await post("/test", { id: added.id })).status).toBe(200);
    expect(sent).toMatchObject([{ endpoint: subscription.endpoint, message: { tag: "test" } }]);
    answer = pushOutcome(503);
    const failed = await post("/test", { id: added.id });
    expect([failed.status, (await failed.json()).error]).toEqual([502, expect.stringContaining("503")]);

    expect(await (await post("/presence", { id: added.id, page: "p", visible: true })).json()).toEqual({ known: true });
    expect(await (await post("/devices/remove", { id: added.id })).json()).toEqual({ publicKey, devices: [] });
    // Its page learns of it at the next word it says.
    expect(await (await post("/presence", { id: added.id, page: "p", visible: true })).json()).toEqual({ known: false });
    expect((await post("/test", { id: added.id })).status).toBe(404);
    expect(sent).toHaveLength(2);
    expect(logs.join("\n")).not.toMatch(/googleapis|notify-token/);
  });

  it("removes a device the browser dropped when its test finds out", async () => {
    const { id } = await (await post("/devices", { name: "Phone", subscription: browser("phone").subscription })).json();
    answer = pushOutcome(410);
    expect((await post("/test", { id })).status).toBe(410);
    expect((await (await fetch(`${base}/notifications`, { headers })).json()).devices).toEqual([]);
  });

  it("refuses what it does not understand", async () => {
    for (const [path, body] of [["/devices", "{ not json"], ["/devices", "null"], ["/devices", {}], ["/devices", { subscription: { ...browser("x").subscription, endpoint: "https://10.0.0.1/x" } }],
      ["/test", {}], ["/devices/remove", { id: 4 }], ["/presence", { id: "x" }]] as const) {
      const res = await post(path, body);
      expect(res.status, `${path} ${JSON.stringify(body).slice(0, 40)}`).toBe(400);
      expect(typeof (await res.json()).error).toBe("string");
    }
  });
});
