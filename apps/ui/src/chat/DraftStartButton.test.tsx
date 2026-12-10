import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as httpTransport from "../transport/http";
import * as chatClient from "./chatClient";
import { ProjectChat } from "./ProjectChat";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

/* The pencil on a draft task's sidebar row starts that draft through the same request as the draft editor's Start task. */

const PROJECT = { key: "project-a", name: "Project A", folder: "C:/Projects/A" };
const DRAFT_TITLE = "Queued follow-up";

function summary(overrides: Partial<chatClient.ChatSessionSummary>): chatClient.ChatSessionSummary {
  return {
    id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-01-05T10:00:00Z", updatedAt: "2026-01-05T10:00:00Z",
    ...overrides,
  };
}

const draft = summary({ id: "draft-1", title: DRAFT_TITLE, kind: "task", draft: true, draftPrompt: "Implement lightweight drafts." });
const started = summary({
  id: "draft-1", title: DRAFT_TITLE, kind: "task", branch: "task/queued-follow-up",
  folder: "C:/Tasks/project-a/queued-follow-up", running: true,
});

let container: TestNode;
let root: Root | null = null;
const storageMap = new Map<string, string>();
/** What the Bridge would list: a start that succeeds swaps the draft for the started task. */
let sessions: chatClient.ChatSessionSummary[];
let startSpy: MockInstance<typeof chatClient.startDraftSession>;
let settleStart: { resolve: (row: chatClient.ChatSessionSummary) => void; reject: (failure: Error) => void }[];

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(async () => {
  storageMap.clear();
  ({ container } = installTestDom(storageMap));
  sessions = [summary({}), draft];
  settleStart = [];
  vi.spyOn(chatClient, "listChatSessions").mockImplementation(async () => [...sessions]);
  startSpy = vi.spyOn(chatClient, "startDraftSession").mockImplementation(
    () => new Promise((resolve, reject) => { settleStart.push({ resolve, reject }); }),
  );
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url) => (
    String(url).endsWith("/projects")
      ? Response.json([PROJECT])
      // Every conversation stream stays open and silent: nothing here depends on a transcript.
      : new Response(new ReadableStream<Uint8Array>({ start: () => {} }))
  ));
  root = createRoot(container as unknown as Element);
  act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
  await flush();
});

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const labelled = (label: string) => (node: TestNode) => node.getAttribute("aria-label") === label;
const startButton = () => findOptional(container, labelled(`Start draft ${DRAFT_TITLE}`));
const startingButton = () => findOptional(container, labelled(`Starting ${DRAFT_TITLE}…`));
const draftRow = () => findOne(container, (node) => node.tagName === "LI" && node.textContent.includes(DRAFT_TITLE));
const rowButton = () => findOne(draftRow(), (node) => node.getAttribute("class") === "project-chat-session");
const editor = () => findOptional(container, labelled("Draft task editor"));
const clickEvent = () => new Event("click", { bubbles: true, cancelable: true });
const click = (node: TestNode) => act(() => { node.dispatchEvent(clickEvent()); });

async function succeed() {
  sessions = [summary({}), started];
  await act(async () => { settleStart.at(-1)!.resolve(started); });
  await flush();
}

describe("draft row start button", () => {
  it("is a labelled button on the draft row, apart from the row's own button", () => {
    const button = startButton()!;
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("title")).toBe("Start this draft");
    expect(button.disabled).toBe(false);
    // A button inside the row's button would be invalid and would select the row with every click.
    expect(rowButton().contains(button)).toBe(false);
    expect(draftRow().contains(button)).toBe(true);
  });

  it("starts the draft once with what was saved for it, showing it as busy until the task exists", async () => {
    click(startButton()!);
    expect(startSpy).toHaveBeenCalledTimes(1);
    // No title, prompt or model is sent: the Bridge starts the draft from its own saved copy.
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, "draft-1", {});

    const busy = startingButton()!;
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.getAttribute("title")).toBe("Starting task…");
    expect(findOptional(busy, (node) => node.getAttribute("class") === "project-chat-task-spinner")).toBeDefined();

    await succeed();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startButton()).toBeUndefined();
    expect(startingButton()).toBeUndefined();
    expect(draftRow().getAttribute("data-draft")).toBeNull();
    expect(draftRow().getAttribute("data-status")).toBe("working");
  });

  it("starts the draft only once on a double click", async () => {
    const button = startButton()!;
    // Both clicks land before React has rendered the button as disabled.
    act(() => {
      button.dispatchEvent(clickEvent());
      button.dispatchEvent(clickEvent());
    });
    expect(startSpy).toHaveBeenCalledTimes(1);

    // And a click after it has: the disabled button takes none.
    click(startingButton()!);
    expect(startSpy).toHaveBeenCalledTimes(1);

    await succeed();
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("does not select or open the row, while a click elsewhere on the row still opens the draft editor", async () => {
    const selectedBefore = findAll(container, (node) => node.getAttribute("aria-current") === "true");
    expect(selectedBefore).toHaveLength(1);
    expect(selectedBefore[0]!.textContent).not.toContain(DRAFT_TITLE);

    click(startButton()!);
    expect(editor()).toBeUndefined();
    expect(rowButton().getAttribute("aria-current")).toBeNull();
    await succeed();
    // The started task runs in the background: the view stays where it was.
    expect(rowButton().getAttribute("aria-current")).toBeNull();
    expect(findAll(container, (node) => node.getAttribute("aria-current") === "true")).toEqual(selectedBefore);
    expect(storageMap.get("meridian.selectedTask") ?? "").not.toContain("draft-1");
  });

  it("opens the draft editor from the rest of the row, as before", () => {
    click(rowButton());
    expect(editor()).toBeDefined();
    expect(rowButton().getAttribute("aria-current")).toBe("true");
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("shows the error and leaves the draft in place when the start fails, and can be tried again", async () => {
    click(startButton()!);
    await act(async () => { settleStart[0]!.reject(new Error("Could not name the task.")); });
    await flush();

    const alert = findOne(container, (node) => node.getAttribute("role") === "alert");
    expect(alert.textContent).toBe("Could not name the task.");
    expect(draftRow().getAttribute("data-draft")).toBe("true");
    expect(startingButton()).toBeUndefined();
    const button = startButton()!;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(editor()).toBeUndefined();

    click(button);
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(findOptional(container, (node) => node.getAttribute("role") === "alert")).toBeUndefined();
    await succeed();
    expect(draftRow().getAttribute("data-draft")).toBeNull();
  });

  it("is activated from the keyboard as a native button", async () => {
    // Enter and Space reach a focusable native button as a click, which the browser makes; this test environment has
    // no browser, so it checks what that depends on: a focusable, enabled <button> whose keys nothing swallows.
    const button = startButton()!;
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("tabindex")).toBeNull();
    expect(button.disabled).toBe(false);
    for (const key of ["Enter", " "]) {
      const keydown = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key });
      act(() => { button.dispatchEvent(keydown); });
      expect(keydown.defaultPrevented).toBe(false);
    }
    expect(startSpy).not.toHaveBeenCalled();

    click(button); // the click the browser sends for Enter or Space
    expect(startSpy).toHaveBeenCalledTimes(1);
    await succeed();
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("shares one guard with the draft editor's Start task, in both directions", async () => {
    click(rowButton());
    const editorStart = () => findOne(editor()!, (node) => node.getAttribute("class")?.includes("project-chat-draft-start-btn") ?? false);
    expect(editorStart().textContent).toBe("Start task");

    // From the row: the open editor shows the start and cannot send a second one.
    click(startButton()!);
    expect(editorStart().textContent).toBe("Starting task…");
    expect(editorStart().disabled).toBe(true);
    click(editorStart());
    expect(startSpy).toHaveBeenCalledTimes(1);
    await act(async () => { settleStart[0]!.reject(new Error("Could not name the task.")); });
    await flush();
    expect(editorStart().disabled).toBe(false);

    // From the editor: the row's pencil is busy and takes no click.
    click(editorStart());
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(startSpy).toHaveBeenLastCalledWith(PROJECT.key, "draft-1", {
      title: DRAFT_TITLE, prompt: "Implement lightweight drafts.", model: "codex:gpt",
    });
    expect(startingButton()!.disabled).toBe(true);
    click(startingButton()!);
    expect(startSpy).toHaveBeenCalledTimes(2);

    await succeed();
    expect(editor()).toBeUndefined();
    expect(startButton()).toBeUndefined();
  });
});
