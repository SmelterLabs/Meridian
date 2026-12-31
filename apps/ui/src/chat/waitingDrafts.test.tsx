import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../../shared/automation-settings.js";
import type { ProjectChatDraftStart } from "../../../../shared/contracts/project-chat";
import { DRAFT_READY } from "../../../../shared/task-preview.js";
import { getSettingsState, settingsStoreForTests } from "../settings/settingsStore";
import * as httpTransport from "../transport/http";
import * as chatClient from "./chatClient";
import { SESSION_POLL_MS } from "./chatShared";
import { sidebarState } from "./needsYou";
import { ProjectChat } from "./ProjectChat";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

/** What a draft that waits for other tasks says of itself, and that its row, its menu, its editor and the
 *  Details of the task it waits for say the same. The words themselves are the shared rule's (`draftStart`). */

const PROJECT = { key: "shop", name: "Shop", folder: "C:/Projects/shop" };
const HEAD = "a".repeat(40);
const at = "2026-12-01T10:00:00.000Z";
type Row = chatClient.ChatSessionSummary;

const row = (over: Partial<Row>): Row => ({
  id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
  branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: at, updatedAt: at, ...over,
});
const automation = (autoStartDrafts: "on" | "off") => ({ values: { ...AUTOMATION_DEFAULTS, autoStartDrafts }, sources: {} as never });
const first = row({ id: "first", title: "Basket 1/3: Add the page", kind: "task", branch: "task/first", folder: "C:/Tasks/first", commits: 1 });
const after = [{ title: first.title, session: "first", merged: false }];
const merged = [{ ...after[0]!, merged: true }];

function draft(start: Partial<ProjectChatDraftStart> = {}, over: Partial<Row> = {}): Row {
  const summary: ProjectChatDraftStart = { able: true, hold: false, holdBy: "title", state: "waiting", after, ...start };
  return row({
    id: "next", title: "Basket 2/3: Take a payment", kind: "task", draft: true, draftPrompt: "Take a payment.", automation: automation("on"),
    draftDependency: summary.state === "waiting" ? "Waiting for 1/3 to merge" : DRAFT_READY, draftStart: summary, ...over,
  });
}

/** Every state a waiting draft can be in: its words, the colour of them, where the row stands, and whether the choice is offered. */
const STATES: [string, Row, { text: string; state: string; group: string; choice?: "start" | "hold" }][] = [
  ["starts by itself", draft(), { text: "Starts after 1/3 merges", state: "next", group: "Draft", choice: "start" }],
  ["starts after two", draft({ after: [...after, { title: "Add the prices", merged: false }] }), { text: "Starts after 2 tasks merge", state: "next", group: "Draft", choice: "start" }],
  ["is starting", draft({ state: "starting", after: merged }), { text: "Starting", state: "next", group: "Working" }],
  ["is ready", draft({ state: "ready", after: merged, stayed: { why: "off", at } }), { text: "Ready, waiting for you", state: "ready", group: "Draft" }],
  ["is ready and held", draft({ state: "ready", after: merged, hold: true, stayed: { why: "held", at } }), { text: "Ready, waiting for you", state: "ready", group: "Draft" }],
  ["is held", draft({ hold: true, holdBy: "choice" }), { text: "Waiting for 1/3, then for you", state: "waiting", group: "Draft", choice: "hold" }],
  ["is a release", draft({ hold: true }, { title: "Release v1.2" }), { text: "Waiting for Basket 1/3: Add the page, then for you", state: "waiting", group: "Draft", choice: "hold" }],
  ["waits with the setting off", draft({}, { automation: automation("off") }), { text: "Waiting for 1/3, then for you", state: "waiting", group: "Draft", choice: "start" }],
  ["needs a check", draft({ able: false, check: true }, { draftDependency: "Check: Look at the server" }), { text: "You start it · Check: Look at the server", state: "waiting", group: "Draft" }],
  ["could not start", draft({ state: "ready", after: merged, stayed: { why: "failed", at, reason: "No account is left." } }), { text: "Could not start", state: "failed", group: "Needs you" }],
];

let container: TestNode;
let root: Root | null = null;
let sessions: Row[];
let update: MockInstance<typeof chatClient.updateDraftSession>;
let start: MockInstance<typeof chatClient.startDraftSession>;

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
async function show(...rows: Row[]) {
  if (root) act(() => root!.unmount());
  sessions = [row({}), ...rows];
  root = createRoot(container as unknown as Element);
  act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
  await flush();
}

beforeEach(() => {
  ({ container } = installTestDom(new Map([["meridian.taskDetailsOpen", "1"]])));
  settingsStoreForTests.reset();
  vi.spyOn(chatClient, "listChatSessions").mockImplementation(async () => [...sessions]);
  update = vi.spyOn(chatClient, "updateDraftSession");
  start = vi.spyOn(chatClient, "startDraftSession");
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith("/projects")) return Response.json([PROJECT]);
    if (path.includes("/project-chat/status")) {
      return Response.json({
        project: { key: "shop", folder: PROJECT.folder, branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
        task: { id: "first", title: first.title, branch: first.branch, folder: first.folder, landed: false, pr: null, headSha: HEAD,
          commits: [{ sha: HEAD, subject: "Add the page" }], changedFiles: [], uncommitted: [] },
      });
    }
    return new Response(new ReadableStream<Uint8Array>({ start: () => {} }));
  });
});

afterEach(async () => {
  vi.useRealTimers();
  if (root) act(() => root!.unmount());
  root = null;
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const body = () => container.ownerDocument.body;
const byClass = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(" ").includes(name);
const byTestId = (id: string) => findOptional(body(), (node) => node.getAttribute("data-testid") === id);
/** A step of a numbered series is listed by its name and description, with its number beside them. */
const rowOf = (title: string) => findOne(container, (node) => node.tagName === "LI" && Boolean(findOptional(node, byClass("project-chat-session"))) &&
  findOne(node, byClass("project-chat-session-title")).textContent.includes(title.replace(/^.*: /, "")));
const openRow = (title: string) => click(findOne(rowOf(title), byClass("project-chat-session")));
const fire = (node: TestNode, type: string, props: object = {}) =>
  act(() => { node.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), props)); });
const click = (node: TestNode) => fire(node, "click");
const button = (text: string) => findOne(body(), (node) => node.tagName === "BUTTON" && node.textContent === text);
const rowWords = (title: string) => findOne(rowOf(title), byClass("project-chat-draft-dependency"));
const banner = () => findOne(body(), byClass("project-chat-draft-banner"));
/** The editor's choice: which one is chosen, or nothing when it is not offered. */
function chosen() {
  const choice = byTestId("draft-hold");
  if (!choice) return undefined;
  const labels = findAll(choice, (node) => node.tagName === "LABEL");
  expect(labels.map((node) => node.textContent)).toEqual(["Start by itself", "Wait for me"]);
  return labels.find((node) => node.getAttribute("data-chosen") === "true")!.textContent;
}
function choose(label: string) {
  const input = findOne(findOne(byTestId("draft-hold")!, (node) => node.tagName === "LABEL" && node.textContent === label), (node) => node.tagName === "INPUT");
  const key = Object.keys(input).find((name) => name.startsWith("__reactProps$"))!;
  act(() => (input as unknown as Record<string, { onChange: () => void }>)[key]!.onChange());
}
function menu(title: string) {
  fire(findOne(rowOf(title), byClass("project-chat-session")), "contextmenu", { clientX: 40, clientY: 60, button: 2 });
  const items = findAll(body(), (node) => (node.getAttribute("role") ?? "").startsWith("menuitem"));
  return items.map((node) => ({ node, label: findOne(node, byClass("ctx-menu-label")).textContent, role: node.getAttribute("role"), checked: node.getAttribute("aria-checked") }));
}

describe("a waiting draft in every state", () => {
  it.each(STATES)("%s", async (_name, waiting, expected) => {
    const says = (await import("../../../../shared/draft-start.js")).draftStart(waiting)!.says;
    await show(first, waiting);
    // The row: the short words, coloured by whose they are, every name and the reason in the tooltip and to a screen reader.
    const words = rowWords(waiting.title);
    const [seen, read] = [findOne(words, (node) => node.getAttribute("aria-hidden") === "true"), findOne(words, byClass("phone-visually-hidden"))];
    expect(seen.textContent).toBe(expected.state === "failed" ? `${expected.text}: ${says}` : expected.text);
    expect(read.textContent).toBe(`${expected.text}. ${says}`);
    expect([words.getAttribute("data-state"), words.getAttribute("title")]).toEqual([expected.state, says]);
    expect(findOne(rowOf(waiting.title), byClass("project-chat-session")).getAttribute("title")).toContain(says);
    expect(sidebarState(waiting)).toBe(expected.group);
    expect(Boolean(findOptional(rowOf(waiting.title), byClass("project-chat-draft-next")))).toBe(expected.state === "next");

    // The menu: the same choice, or none.
    const choice = expected.choice && { start: "Start by itself", hold: "Wait for me" }[expected.choice];
    const radios = menu(waiting.title).filter((item) => item.role === "menuitemradio");
    expect(radios.map((item) => item.label)).toEqual(choice ? ["Start by itself", "Wait for me"] : []);
    expect(radios.find((item) => item.checked === "true")?.label).toBe(choice);
    fire(body(), "keydown", { key: "Escape" });

    // The editor: the same words and the same choice.
    openRow(waiting.title);
    expect(banner().getAttribute("data-state")).toBe(expected.state);
    expect(banner().textContent).toContain(`${expected.text} ${says}`);
    expect(chosen()).toBe(choice);
    expect(Boolean(byTestId("draft-hold-off"))).toBe(waiting.automation!.values.autoStartDrafts === "off");
  });

  it("is started by nobody here: every control rests while Meridian starts it", async () => {
    const starting = draft({ state: "starting", after: merged });
    await show(first, starting);
    expect(findOne(rowOf(starting.title), byClass("project-chat-draft-start")).getAttribute("aria-label")).toBe(`Meridian is starting ${starting.title}…`);
    expect(findOne(rowOf(starting.title), byClass("project-chat-draft-start")).disabled).toBe(true);
    openRow(starting.title);
    expect(button("Starting task…").disabled).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("the choice", () => {
  it("is saved from the editor, shown on the row at once, and still there after the next poll", async () => {
    vi.useFakeTimers();
    const [free, held] = [draft(), draft({ hold: true, holdBy: "choice" })];
    update.mockImplementation(async () => { sessions = [row({}), first, held]; return held; });
    await show(first, free);
    openRow(free.title);
    choose("Wait for me");
    expect(chosen()).toBe("Wait for me");
    await flush();
    expect(update.mock.calls).toEqual([["shop", "next", { hold: true }]]);
    for (let polls = 0; polls < 2; polls++) {
      expect(chosen()).toBe("Wait for me");
      expect(rowWords(free.title).textContent).toContain("Waiting for 1/3, then for you");
      expect(banner().textContent).toContain("it is held for you");
      await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_POLL_MS); });
      await flush();
    }
  });

  it("goes back, with the reason, when it could not be saved", async () => {
    update.mockRejectedValue(new Error("This draft has started."));
    const free = draft();
    await show(first, free);
    openRow(free.title);
    choose("Wait for me");
    await flush();
    expect(chosen()).toBe("Start by itself");
    expect(body().textContent).toContain("This draft has started.");
  });

  it("is saved from the row's menu, without opening the draft", async () => {
    const held = draft({ hold: true, holdBy: "choice" });
    update.mockResolvedValue(draft());
    await show(first, held);
    click(menu(held.title).find((item) => item.label === "Start by itself")!.node);
    await flush();
    expect(update.mock.calls).toEqual([["shop", "next", { hold: false }]]);
    expect(rowWords(held.title).getAttribute("data-state")).toBe("next");
    expect(findOptional(body(), byClass("project-chat-draft-banner"))).toBeUndefined();
  });

  it("keeps saying that it starts by itself when the answer to a save says nothing of automation", async () => {
    const held = draft({ hold: true, holdBy: "choice" });
    const { automation: _left, ...answer } = draft();
    update.mockResolvedValue(answer);
    await show(first, held);
    openRow(held.title);
    choose("Start by itself");
    await flush();
    expect(update).toHaveBeenCalledWith("shop", "next", { hold: false });
    expect(chosen()).toBe("Start by itself");
    expect(byTestId("draft-hold-off")).toBeUndefined();
    expect(rowWords(held.title).textContent).toContain("Starts after 1/3 merges");
    expect(rowWords(held.title).getAttribute("data-state")).toBe("next");
  });

  it("says that the setting is off, and leads to this project's Automation from both places", async () => {
    const off = draft({}, { automation: automation("off") });
    await show(first, off);
    click(menu(off.title).find((item) => item.label === "Starting by itself is off: settings…")!.node);
    expect(getSettingsState()).toEqual({ open: true, section: "projects", project: "shop" });
    settingsStoreForTests.reset();
    openRow(off.title);
    expect(byTestId("draft-hold-off")!.textContent).toContain("Starting by itself is off for this project");
    click(button("Open the setting"));
    expect(getSettingsState()).toEqual({ open: true, section: "projects", project: "shop" });
  });

  it("answers a start that failed: kept as a draft, it leaves Needs you", async () => {
    const failed = draft({ state: "ready", after: merged, stayed: { why: "failed", at, reason: "No account is left." } });
    update.mockResolvedValue(draft({ state: "ready", after: merged, hold: true, holdBy: "choice", stayed: { why: "held", at } }));
    await show(first, failed);
    expect(menu(failed.title).map((item) => item.label)).toContain("Wait for me");
    fire(body(), "keydown", { key: "Escape" });
    openRow(failed.title);
    click(button("Keep it as a draft"));
    await flush();
    expect(update).toHaveBeenCalledWith("shop", "next", { hold: true });
    expect(rowWords(failed.title).getAttribute("data-state")).toBe("ready");
  });
});

describe("what follows a task, in its Details", () => {
  const then = () => byTestId("task-answer-then");

  it("is one line that agrees with the draft's row, and counts the rest", async () => {
    await show(first, draft());
    openRow(first.title);
    await flush();
    expect(then()!.textContent).toBe("Then: Basket 2/3: Take a payment\u00a0· starts by itself");
    expect(then()!.getAttribute("title")).toContain("Then it starts by itself.");

    await show(first, draft({ hold: true, holdBy: "choice" }));
    openRow(first.title);
    await flush();
    expect(then()!.textContent).toBe("Then: Basket 2/3: Take a payment\u00a0· waits for you");

    await show(first, draft(), draft({}, { id: "last", title: "Basket 3/3: Send a receipt" }));
    openRow(first.title);
    await flush();
    expect(then()!.textContent).toBe("Then: Basket 2/3: Take a payment\u00a0· and 1 more");
  });

  it("is not there for a task nothing waits for", async () => {
    await show(first, draft({ after: [{ title: "Add the prices", session: "other", merged: false }] }));
    openRow(first.title);
    await flush();
    expect(byTestId("task-answer")).toBeDefined();
    expect(then()).toBeUndefined();
  });
});

describe("a row from another version of the Bridge", () => {
  it("is kept without a draftStart this page cannot read", async () => {
    vi.mocked(chatClient.listChatSessions).mockRestore();
    const strange = { ...draft(), draftStart: { able: true, hold: false, state: "later" } };
    vi.mocked(httpTransport.requestBridge).mockResolvedValue(Response.json({ ok: true, sessions: [draft(), strange] }));
    const rows = await chatClient.listChatSessions("shop");
    expect(rows.map((item) => item.draftStart?.state)).toEqual(["waiting", undefined]);
  });
});
