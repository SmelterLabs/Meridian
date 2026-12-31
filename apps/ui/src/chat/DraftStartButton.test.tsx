import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { DRAFT_EDIT_MS } from "../../../../shared/draft-start.js";
import * as httpTransport from "../transport/http";
import * as chatClient from "./chatClient";
import { SESSION_POLL_MS } from "./chatShared";
import { ProjectChat } from "./ProjectChat";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

/* The pencil on a draft task's sidebar row starts that draft through the same request as the draft editor's Start task. */

const PROJECT = { key: "project-a", name: "Project A", folder: "C:/Projects/A" };
const DRAFT_TITLE = "Queued follow-up";
const SECOND_DRAFT_TITLE = "Second follow-up";

function summary(overrides: Partial<chatClient.ChatSessionSummary>): chatClient.ChatSessionSummary {
  return {
    id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-01-05T10:00:00Z", updatedAt: "2026-01-05T10:00:00Z",
    ...overrides,
  };
}

const draft = summary({ id: "draft-1", title: DRAFT_TITLE, kind: "task", draft: true, draftPrompt: "Implement lightweight drafts." });
const draftTwo = summary({ id: "draft-2", title: SECOND_DRAFT_TITLE, kind: "task", draft: true, draftPrompt: "Second brief." });
const started = summary({
  id: "draft-1", title: DRAFT_TITLE, kind: "task", branch: "task/queued-follow-up",
  folder: "C:/Tasks/project-a/queued-follow-up", running: true,
});
const startedTwo = summary({
  id: "draft-2", title: SECOND_DRAFT_TITLE, kind: "task", branch: "task/second-follow-up",
  folder: "C:/Tasks/project-a/second-follow-up", running: true,
});

let container: TestNode;
let root: Root | null = null;
const storageMap = new Map<string, string>();
/** What the Bridge would list: a start that succeeds swaps the draft for the started task. */
let sessions: chatClient.ChatSessionSummary[];
let listSpy: MockInstance<typeof chatClient.listChatSessions>;
let startSpy: MockInstance<typeof chatClient.startDraftSession>;
let updateSpy: MockInstance<typeof chatClient.updateDraftSession>;
let settleStart: { resolve: (row: chatClient.ChatSessionSummary) => void; reject: (failure: Error) => void }[];
let settleUpdate: { resolve: (row: chatClient.ChatSessionSummary) => void; reject: (failure: Error) => void }[];

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

async function mountWorkspace(initialSessions: chatClient.ChatSessionSummary[] = [summary({}), draft]) {
  if (root) {
    act(() => root?.unmount());
    root = null;
    await flush(2);
  }
  sessions = [...initialSessions];
  settleStart = [];
  settleUpdate = [];
  listSpy.mockClear();
  startSpy.mockClear();
  updateSpy.mockClear();
  root = createRoot(container as unknown as Element);
  act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
  await flush();
}

beforeEach(async () => {
  storageMap.clear();
  ({ container } = installTestDom(storageMap));
  sessions = [summary({}), draft];
  settleStart = [];
  settleUpdate = [];
  listSpy = vi.spyOn(chatClient, "listChatSessions").mockImplementation(async () => [...sessions]);
  startSpy = vi.spyOn(chatClient, "startDraftSession").mockImplementation(
    () => new Promise((resolve, reject) => { settleStart.push({ resolve, reject }); }),
  );
  updateSpy = vi.spyOn(chatClient, "updateDraftSession").mockImplementation(
    () => new Promise((resolve, reject) => { settleUpdate.push({ resolve, reject }); }),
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
  vi.useRealTimers();
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const labelled = (label: string) => (node: TestNode) => node.getAttribute("aria-label") === label;
const startButton = (title = DRAFT_TITLE) => findOptional(container, labelled(`Start draft ${title}`));
const startingButton = (title = DRAFT_TITLE) => findOptional(container, labelled(`Starting ${title}…`));
const draftRow = (title = DRAFT_TITLE) => findOne(container, (node) => node.tagName === "LI" && node.textContent.includes(title));
const rowButton = (title = DRAFT_TITLE) => findOne(draftRow(title), (node) => node.getAttribute("class") === "project-chat-session");
const editor = () => findOptional(container, labelled("Draft task editor"));
const editorStart = () => findOne(editor()!, (node) => node.getAttribute("class")?.includes("project-chat-draft-start-btn") ?? false);
const confirmation = () => findOptional(container.ownerDocument.body, (node) => node.getAttribute("role") === "alertdialog");
const answer = (text: string) => click(findOne(confirmation()!, (node) => node.tagName === "BUTTON" && node.textContent === text));
const clickEvent = () => new Event("click", { bubbles: true, cancelable: true });
const click = (node: TestNode) => act(() => { node.dispatchEvent(clickEvent()); });
const keyEvent = (type: "keydown" | "keyup", key: string) =>
  Object.assign(new Event(type, { bubbles: true, cancelable: true }), { key });

function pressKey(node: TestNode, key: string) {
  act(() => {
    node.focus();
    node.dispatchEvent(keyEvent("keydown", key));
    node.dispatchEvent(keyEvent("keyup", key));
  });
}

function fireReactProp(node: TestNode, propName: string, event: Record<string, unknown>) {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  const props = key ? (node as unknown as Record<string, Record<string, unknown>>)[key] : undefined;
  const handler = props?.[propName];
  if (typeof handler !== "function") throw new Error(`Missing React prop ${propName} on ${node.tagName}`);
  act(() => {
    (handler as (ev: Record<string, unknown>) => void)(event);
  });
}

function setTextareaValue(node: TestNode, next: string) {
  node.value = next;
  fireReactProp(node, "onChange", { target: node, currentTarget: node });
}

function blurNode(node: TestNode) {
  node.blur();
  fireReactProp(node, "onBlur", { target: node, currentTarget: node });
}

async function succeed() {
  sessions = [summary({}), started];
  await act(async () => { settleStart.at(-1)!.resolve(started); });
  await flush();
}

describe("unsaved changes to a draft that can start by itself", () => {
  const promptBox = () => findOne(editor()!, labelled("Task prompt"));
  const able = { able: true, hold: false, holdBy: "title" as const, state: "waiting" as const };

  it("are reported at the first keystroke, again while they stay unsaved, and never for another draft", async () => {
    vi.useFakeTimers();
    const report = vi.spyOn(chatClient, "reportDraftEditing").mockResolvedValue();
    await mountWorkspace([summary({}), { ...draft, draftStart: able }]);
    click(rowButton());
    expect(report).not.toHaveBeenCalled();
    setTextareaValue(promptBox(), "New words");
    expect(report.mock.calls).toEqual([[PROJECT.key, draft.id]]);
    // Before the save was even sent, and not for every keystroke.
    expect(updateSpy).not.toHaveBeenCalled();
    setTextareaValue(promptBox(), "New words, more");
    expect(report).toHaveBeenCalledTimes(1);
    // The save hangs: the change is still unsaved, so it is said again before the first word on it lapses.
    await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_EDIT_MS); });
    expect(report.mock.calls.length).toBeGreaterThanOrEqual(2);
    report.mockClear();
    await act(async () => { settleUpdate.at(-1)!.resolve({ ...draft, draftStart: able, draftPrompt: "New words, more" }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_EDIT_MS * 2); });
    expect(report).not.toHaveBeenCalled();

    await mountWorkspace([summary({}), draft]);
    click(rowButton());
    setTextareaValue(promptBox(), "Plain words");
    expect(report).not.toHaveBeenCalled();
  });
});

describe("draft row start button", () => {
  const waiting = { ...draft, draftDependency: "Waiting for 1/4 and 2/4 to merge" };
  const pencil = () => findOne(draftRow(), (node) => node.getAttribute("class")?.endsWith("project-chat-draft-start") ?? false);
  const banner = () => findOne(editor()!, (node) => node.getAttribute("class") === "project-chat-draft-banner");
  const dependency = () => findOne(draftRow(), (node) => node.getAttribute("class") === "project-chat-draft-dependency");

  it.each(["sidebar", "editor"])("asks before starting from the %s and allows a deliberate override", async (source) => {
    await mountWorkspace([summary({}), waiting]);
    if (source === "editor") click(rowButton());
    const trigger = source === "editor" ? editorStart : pencil;
    expect(pencil().disabled).toBe(false);
    expect(pencil().getAttribute("data-state")).toBe("waiting");
    expect(pencil().getAttribute("title")).toContain(waiting.draftDependency);
    expect(pencil().getAttribute("aria-label")).toContain(waiting.draftDependency);
    expect(pencil().getAttribute("title")).toContain("start anyway");

    click(trigger());
    expect(confirmation()!.textContent).toContain(waiting.draftDependency);
    expect(startSpy).not.toHaveBeenCalled();
    answer("Cancel");
    await flush();
    expect(startSpy).not.toHaveBeenCalled();
    expect(trigger().disabled).toBe(false);

    click(trigger());
    expect(startSpy).not.toHaveBeenCalled();
    answer("Start anyway");
    await flush();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, draft.id, expect.objectContaining({ model: draft.model }));
    await succeed();
  });

  it.each([false, true])("follows a draft title poll unless locally edited (edited %s)", async (edited) => {
    vi.useFakeTimers();
    await mountWorkspace([summary({}), draft]);
    click(rowButton());
    const input = findOne(editor()!, labelled("Task title"));
    if (edited) setTextareaValue(input, "Manual title");
    sessions = [summary({}), { ...draft, title: "Add CSV export" }];
    await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_POLL_MS); });
    await flush();
    const expected = edited ? "Manual title" : "Add CSV export";
    expect(rowButton("Add CSV export")).toBeTruthy();
    expect(input.value).toBe(expected);
    expect(findOne(container, node => node.tagName === "H2" && node.textContent === expected)).toBeTruthy();
    if (edited) expect(updateSpy.mock.calls[0]?.[2]).toMatchObject({ title: expected });
    else expect(updateSpy).not.toHaveBeenCalled();
  });

  it("updates both views on a merge poll without starting or prompting for a ready draft", async () => {
    vi.useFakeTimers();
    await mountWorkspace([summary({}), waiting]);
    click(rowButton());
    for (const node of [dependency(), banner()]) {
      expect(node.getAttribute("data-state")).toBe("waiting");
      expect(node.textContent).toBe(waiting.draftDependency);
    }
    sessions = [summary({}), { ...draft, draftDependency: "Ready to start" }];
    await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_POLL_MS); });
    await flush();
    for (const node of [dependency(), banner()]) {
      expect(node.getAttribute("data-state")).toBe("ready");
      expect(node.textContent).toBe("Ready to start");
    }
    expect(startButton()!.getAttribute("title")).toBe("Start this draft");
    expect(startSpy).not.toHaveBeenCalled();
    click(editorStart());
    expect(confirmation()).toBeUndefined();
    expect(startSpy).toHaveBeenCalledTimes(1);
    await succeed();
  });

  it("keeps manual checks and pending edits intact when a keyboard start is cancelled", async () => {
    vi.useFakeTimers();
    const check = "Cannot find 1/4 · Check: Confirm rollout";
    await mountWorkspace([summary({}), { ...draft, draftDependency: check }]);
    click(rowButton());
    const input = findOne(editor()!, labelled("Task prompt"));
    setTextareaValue(input, "Updated brief");
    fireReactProp(input, "onKeyDown", { key: "Enter", ctrlKey: true, preventDefault: vi.fn() });
    expect(confirmation()!.textContent).toContain(check);
    answer("Cancel");
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(startSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledWith(PROJECT.key, draft.id, expect.objectContaining({ prompt: "Updated brief" }));
  });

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

  it("starts the draft once with its saved model, showing it as busy until the task exists", async () => {
    click(startButton()!);
    expect(startSpy).toHaveBeenCalledTimes(1);
    // The saved model is sent explicitly so the Bridge enforces it instead of silently falling back.
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, "draft-1", { model: "codex:gpt" });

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

  it.each(["sidebar", "open sidebar", "editor"])("lets the Bridge resolve an untouched Quick Task model from the %s", async source => {
    await mountWorkspace([summary({}), { ...draft, quickContext: true, model: "codex:retired", effort: "high" }]);
    if (source !== "sidebar") click(rowButton());
    if (source === "open sidebar") {
      const input = findOne(editor()!, labelled("Task prompt"));
      setTextareaValue(input, "Updated request");
      blurNode(input);
      expect(updateSpy).toHaveBeenCalledWith(PROJECT.key, draft.id, { prompt: "Updated request" });
      await act(async () => settleUpdate[0]!.resolve({ ...sessions[1]!, draftPrompt: "Updated request" }));
    }
    click(source === "editor" ? editorStart() : startButton()!);
    await flush();
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, draft.id, source === "sidebar" ? {} : {
      prompt: source === "editor" ? draft.draftPrompt : "Updated request",
    });
    await succeed();
  });

  it("honors the saved model and leaves the draft intact when that model is unavailable", async () => {
    const removedModelDraft = summary({
      id: "draft-1", title: DRAFT_TITLE, kind: "task", draft: true,
      draftPrompt: "Use the retired model.", model: "codex:retired-model",
    });
    await mountWorkspace([summary({}), removedModelDraft]);

    click(startButton()!);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, "draft-1", { model: "codex:retired-model" });

    await act(async () => { settleStart[0]!.reject(new Error("Unknown model.")); });
    await flush();

    const alert = findOne(container, (node) => node.getAttribute("role") === "alert");
    expect(alert.textContent).toBe("Unknown model.");
    expect(draftRow().getAttribute("data-draft")).toBe("true");
    expect(startButton()!.disabled).toBe(false);
  });

  it("activates the focused pencil with Enter without selecting the row", async () => {
    const button = startButton()!;
    pressKey(button, "Enter");

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, "draft-1", { model: "codex:gpt" });
    expect(editor()).toBeUndefined();
    expect(rowButton().getAttribute("aria-current")).toBeNull();
    await succeed();
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("activates the focused pencil with Space on keyup without selecting the row", async () => {
    const button = startButton()!;
    act(() => {
      button.focus();
      button.dispatchEvent(keyEvent("keydown", " "));
    });
    // Native Space activates on keyup, not keydown.
    expect(startSpy).not.toHaveBeenCalled();

    act(() => {
      button.dispatchEvent(keyEvent("keyup", " "));
    });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, "draft-1", { model: "codex:gpt" });
    expect(editor()).toBeUndefined();
    expect(rowButton().getAttribute("aria-current")).toBeNull();
    await succeed();
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("waits for an in-flight blur save and starts an open draft with the edited brief", async () => {
    click(rowButton());
    const promptInput = findOne(editor()!, labelled("Task prompt"));
    setTextareaValue(promptInput, "Updated brief before clicking pencil.");
    blurNode(promptInput);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Click the pencil while the blur save is still pending.
    click(startButton()!);
    expect(startSpy).not.toHaveBeenCalled();
    expect(startingButton()!.disabled).toBe(true);

    // Once the save completes, the start fires with the edited brief.
    const savedDraft = { ...draft, draftPrompt: "Updated brief before clicking pencil." };
    await act(async () => { settleUpdate[0]!.resolve(savedDraft); });
    await flush();

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(PROJECT.key, "draft-1", {
      prompt: "Updated brief before clicking pencil.",
      model: "codex:gpt",
    });

    await succeed();
    expect(editor()).toBeUndefined();
  });

  it("aborts starting an open draft and preserves edits when an in-flight blur save fails", async () => {
    click(rowButton());
    const promptInput = findOne(editor()!, labelled("Task prompt"));
    setTextareaValue(promptInput, "Edits that failed to save.");
    blurNode(promptInput);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    click(startButton()!);
    expect(startSpy).not.toHaveBeenCalled();

    await act(async () => { settleUpdate[0]!.reject(new Error("Could not save draft.")); });
    await flush();

    expect(startSpy).not.toHaveBeenCalled();
    expect(editor()).toBeDefined();
    expect(findOne(editor()!, labelled("Task prompt")).value).toBe("Edits that failed to save.");
    expect(startButton()!.disabled).toBe(false);
    expect(findAll(container, (node) => node.getAttribute("role") === "alert").some((n) => n.textContent.includes("Could not save draft."))).toBe(true);
  });

  it("retains a pending draft row, spinner, and open selection across session polls while worktree creation runs", async () => {
    vi.useFakeTimers();
    await mountWorkspace([summary({}), draft]);

    click(rowButton());
    expect(editor()).toBeDefined();

    // Start the draft; Bridge hides `creating` rows from listSessions while the worktree is being created.
    click(startButton()!);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startingButton()!.disabled).toBe(true);

    sessions = [summary({})];
    const pollsBefore = listSpy.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_POLL_MS);
    });
    await flush();

    expect(listSpy.mock.calls.length).toBeGreaterThan(pollsBefore);
    // The pending draft row and spinner remain visible and the open editor stays selected.
    expect(draftRow().getAttribute("data-draft")).toBe("true");
    expect(startingButton()!.disabled).toBe(true);
    expect(editor()).toBeDefined();
    expect(rowButton().getAttribute("aria-current")).toBe("true");

    // If the start fails, the draft remains visible and retryable even before the next poll.
    await act(async () => { settleStart[0]!.reject(new Error("Worktree creation failed.")); });
    await flush();
    expect(draftRow().getAttribute("data-draft")).toBe("true");
    expect(startButton()!.disabled).toBe(false);
    expect(editor()).toBeDefined();

    // Retrying succeeds and replaces the pending draft with the started task.
    click(startButton()!);
    expect(startSpy).toHaveBeenCalledTimes(2);
    sessions = [summary({}), started];
    await act(async () => { settleStart[1]!.resolve(started); });
    await flush();
    expect(draftRow().getAttribute("data-draft")).toBeNull();
    expect(draftRow().getAttribute("data-status")).toBe("working");
    expect(editor()).toBeUndefined();
  });

  it("tracks pending starts per draft so finishing one does not clear another draft's double-click guard", async () => {
    await mountWorkspace([summary({}), draft, draftTwo]);

    // Leave draft B open, click draft A's pencil, then start draft B from its editor.
    click(rowButton(SECOND_DRAFT_TITLE));

    click(startButton(DRAFT_TITLE)!);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenNthCalledWith(1, PROJECT.key, "draft-1", { model: "codex:gpt" });
    expect(startingButton(DRAFT_TITLE)!.disabled).toBe(true);

    click(editorStart());
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(startSpy).toHaveBeenNthCalledWith(2, PROJECT.key, "draft-2", {
      prompt: "Second brief.", model: "codex:gpt",
    });
    expect(startingButton(SECOND_DRAFT_TITLE)!.disabled).toBe(true);

    // Draft B finishes first: draft A must remain guarded and disabled until its own start settles.
    sessions = [summary({}), draft, startedTwo];
    await act(async () => { settleStart[1]!.resolve(startedTwo); });
    await flush();

    expect(startingButton(DRAFT_TITLE)!.disabled).toBe(true);
    click(startingButton(DRAFT_TITLE)!);
    expect(startSpy).toHaveBeenCalledTimes(2);

    // Draft A finishes cleanly with no duplicate request.
    sessions = [summary({}), started, startedTwo];
    await act(async () => { settleStart[0]!.resolve(started); });
    await flush();
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(draftRow(DRAFT_TITLE).getAttribute("data-draft")).toBeNull();
    expect(draftRow(SECOND_DRAFT_TITLE).getAttribute("data-draft")).toBeNull();
  });

  it("shares one guard with the draft editor's Start task, in both directions", async () => {
    click(rowButton());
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
      prompt: "Implement lightweight drafts.", model: "codex:gpt",
    });
    expect(startingButton()!.disabled).toBe(true);
    click(startingButton()!);
    expect(startSpy).toHaveBeenCalledTimes(2);

    await succeed();
    expect(editor()).toBeUndefined();
    expect(startButton()).toBeUndefined();
  });
});
