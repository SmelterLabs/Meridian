import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as httpTransport from "../transport/http";
import { PROJECTS_CHANGED_EVENT } from "../mc/workspaceStorage";
import * as chatClient from "./chatClient";
import { SELECTED_TASK_KEY, TASK_SIDEBAR_GROUP_BY_KEY, type RegisteredProject } from "./chatShared";
import { ProjectChat } from "./ProjectChat";
import { clearQuickTask, isQuickTaskShortcut, quickComposerKeyAction, quickTaskTarget } from "./QuickTaskPopover";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

/* The Quick Task composer: which keys do what, which project it targets, and that it creates a task or a
   draft through the one create call without moving the view. */

describe("Quick Task shortcut", () => {
  it("is Ctrl+Q and nothing else", () => {
    expect(isQuickTaskShortcut({ key: "q", ctrlKey: true })).toBe(true);
    expect(isQuickTaskShortcut({ key: "Q", ctrlKey: true })).toBe(true);
    // Plain typing, and the chords a browser, a terminal, dictation or an input method may own.
    expect(isQuickTaskShortcut({ key: "q" })).toBe(false);
    expect(isQuickTaskShortcut({ key: "q", altKey: true })).toBe(false);
    expect(isQuickTaskShortcut({ key: "q", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isQuickTaskShortcut({ key: "q", ctrlKey: true, metaKey: true })).toBe(false);
    expect(isQuickTaskShortcut({ key: "w", ctrlKey: true })).toBe(false);
    expect(isQuickTaskShortcut({ key: "q", ctrlKey: true, repeat: true })).toBe(false);
  });

  it("leaves alone AltGr and macOS Command chords", () => {
    // AltGr reports Ctrl and Alt together; Cmd+Q on a Mac quits the browser.
    expect(isQuickTaskShortcut({ key: "@", altKey: true, ctrlKey: true })).toBe(false);
    expect(isQuickTaskShortcut({ key: "q", altKey: true, ctrlKey: true })).toBe(false);
    expect(isQuickTaskShortcut({ key: "q", metaKey: true })).toBe(false);
  });
});

describe("Quick Task composer keys", () => {
  it("Enter is Go and Shift+Enter is Save as Draft", () => {
    expect(quickComposerKeyAction({ key: "Enter" })).toBe("go");
    expect(quickComposerKeyAction({ key: "Enter", shiftKey: true })).toBe("draft");
  });

  it("Ctrl+Enter, Alt+Enter and Command+Enter break the line", () => {
    expect(quickComposerKeyAction({ key: "Enter", ctrlKey: true })).toBe("newline");
    expect(quickComposerKeyAction({ key: "Enter", altKey: true })).toBe("newline");
    expect(quickComposerKeyAction({ key: "Enter", metaKey: true })).toBe("newline");
    expect(quickComposerKeyAction({ key: "Enter", ctrlKey: true, shiftKey: true })).toBe("newline");
  });

  it("Escape closes, and other keys are typing", () => {
    expect(quickComposerKeyAction({ key: "Escape" })).toBe("close");
    expect(quickComposerKeyAction({ key: "a" })).toBeNull();
    expect(quickComposerKeyAction({ key: "Tab" })).toBeNull();
  });

  it("leaves a key that confirms an input method's composition to it", () => {
    expect(quickComposerKeyAction({ key: "Enter", isComposing: true })).toBeNull();
    expect(quickComposerKeyAction({ key: "Escape", isComposing: true })).toBeNull();
  });
});

describe("Quick Task target", () => {
  it("is the row's project from a row button and the active project from the shortcut", () => {
    expect(quickTaskTarget({ kind: "row", projectKey: "project-b" }, "project-a")).toBe("project-b");
    expect(quickTaskTarget({ kind: "shortcut" }, "project-a")).toBe("project-a");
    expect(quickTaskTarget({ kind: "shortcut" }, null)).toBeNull();
  });
});

const PROJECT_A = { key: "project-a", name: "Project A", folder: "C:/Projects/A" };
const PROJECT_B = { key: "project-b", name: "Project B", folder: "C:/Projects/B" };
const MODEL = "codex:gpt";

function summary(overrides: Partial<chatClient.ChatSessionSummary>): chatClient.ChatSessionSummary {
  return {
    id: "main", title: "Project chat", model: MODEL, provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-01-05T10:00:00Z", updatedAt: "2026-01-05T10:00:00Z",
    ...overrides,
  };
}

const openTask = summary({ id: "task-open", title: "Existing work", kind: "task", branch: "task/existing-work", folder: "C:/Tasks/a/existing-work" });
const quickTask = summary({
  id: "task-quick", title: "Tighten the header", kind: "task", branch: "task/tighten-the-header",
  folder: "C:/Tasks/b/tighten-the-header", running: true,
});
const quickDraft = summary({ id: "draft-quick", title: "Tighten the header", kind: "task", draft: true, draftPrompt: "Tighten the header" });

let container: TestNode;
let registry: RegisteredProject[];
let root: Root | null = null;
const storageMap = new Map<string, string>();
let sessions: Record<string, chatClient.ChatSessionSummary[]>;
let createSpy: MockInstance<typeof chatClient.createChatSession>;
let settleCreate: { resolve: (row: chatClient.ChatSessionSummary) => void; reject: (failure: Error) => void }[];

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

async function mount(groupBy?: string, defaultTaskModel?: string, defaultTaskEffort?: string) {
  storageMap.clear();
  registry = [PROJECT_A, PROJECT_B];
  if (groupBy) storageMap.set(TASK_SIDEBAR_GROUP_BY_KEY, groupBy);
  // The page opens on a task in Project A: the composer must work from inside a task's tab.
  storageMap.set(SELECTED_TASK_KEY, JSON.stringify({ projectKey: PROJECT_A.key, sessionId: openTask.id }));
  ({ container } = installTestDom(storageMap));
  sessions = { [PROJECT_A.key]: [summary({}), openTask], [PROJECT_B.key]: [summary({ defaultTaskModel, defaultTaskEffort })] };
  settleCreate = [];
  vi.spyOn(chatClient, "listChatSessions").mockImplementation(async (project) => [...(sessions[project] ?? [])]);
  createSpy = vi.spyOn(chatClient, "createChatSession").mockImplementation(
    () => new Promise((resolve, reject) => { settleCreate.push({ resolve, reject }); }),
  );
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url) => (
    String(url).endsWith("/projects")
      ? Response.json(registry)
      // Each conversation stream says which models exist and then stays silent.
      : new Response(new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            type: "snapshot", messages: [], models: [{ id: MODEL, label: "Codex · GPT", efforts: ["low", "high"] }], model: MODEL,
            turnId: null, interrupting: false, permission: null,
          })}\n`)),
        }))
  ));
  root = createRoot(container as unknown as Element);
  act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
  await flush(12);
}

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  await flush(2);
  clearQuickTask(PROJECT_A.key);
  clearQuickTask(PROJECT_B.key);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const labelled = (label: string) => (node: TestNode) => node.getAttribute("aria-label") === label;
const quickButton = (name: string) => findOne(container, labelled(`Quick Task for ${name}`));
const composer = (name: string) => findOptional(container, (node) =>
  node.getAttribute("role") === "dialog" && node.getAttribute("aria-label") === `Quick Task for ${name}`);
const anyComposer = () => findOptional(container, (node) => node.getAttribute("class")?.split(" ").includes("quick-task-popover") ?? false);
const promptBox = () => findOne(container, (node) => node.getAttribute("class") === "quick-task-input");
const selectedRows = () => findAll(container, (node) => node.getAttribute("aria-current") === "true").map((node) => node.textContent);
const click = (node: TestNode) => act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });

type ReactProps = { value?: string } & Record<"onChange" | "onKeyDown" | "onPaste" | "onDrop", (event: Record<string, unknown>) => void>;
function reactProps(node: TestNode): ReactProps {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, ReactProps>)[key]!;
}

function type(text: string) {
  const box = promptBox();
  box.value = text;
  box.selectionStart = box.selectionEnd = text.length;
  act(() => reactProps(box).onChange({ target: box, currentTarget: box }));
}

/** Presses a key in the prompt box; answers whether the composer kept the key from the browser. */
function press(key: string, modifiers: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}): boolean {
  const box = promptBox();
  let prevented = false;
  act(() => reactProps(box).onKeyDown({
    key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...modifiers,
    nativeEvent: { isComposing: false }, target: box, currentTarget: box,
    preventDefault: () => { prevented = true; }, stopPropagation: () => {},
  }));
  return prevented;
}

function shortcut(target: TestNode = container, init: Record<string, unknown> = { key: "q", ctrlKey: true }) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), init);
  act(() => { target.dispatchEvent(event); });
  return event;
}

it("starts a quick task with the target project's default instead of the open conversation model", async () => {
  const projectModel = "claude:claude-opus-5-5";
  await mount("status", projectModel, "high");
  click(quickButton("Project B"));
  type("Check the cart");
  press("Enter");
  expect(createSpy).toHaveBeenCalledWith(PROJECT_B.key, "", projectModel, { effort: "high", prompt: "Check the cart", start: true, context: true, requestId: expect.any(String) });
});

it.each(["start", "draft"])("keeps the model on failure and restores project defaults after a successful %s", async (kind) => {
  const key = "meridian.composerModel.quick";
  const saved = JSON.stringify({ project: PROJECT_B.key, model: MODEL, effort: "low" });
  const tab = new Map([[key, saved]]);
  vi.stubGlobal("sessionStorage", {
    getItem: (name: string) => tab.get(name) ?? null,
    removeItem: (name: string) => tab.delete(name),
  });
  const projectModel = "claude:claude-opus-5-5";
  await mount("status", projectModel, "high");
  click(quickButton("Project B"));
  if (kind === "start") click(findOne(container, labelled("Dock Quick Task")));
  type("First task");
  const submit = () => press("Enter", { shiftKey: kind === "draft" });
  submit();
  await act(async () => settleCreate[0]!.reject(new Error("Try again")));
  expect(tab.get(key)).toBe(saved);
  submit();
  expect(createSpy.mock.calls[1]).toMatchObject([PROJECT_B.key, "", MODEL, { effort: "low", [kind]: true }]);
  await act(async () => settleCreate[1]!.resolve(kind === "draft" ? quickDraft : quickTask));
  type("Next task");
  press("Enter");
  expect(createSpy.mock.calls[2]).toMatchObject([PROJECT_B.key, "", projectModel, { effort: "high", prompt: "Next task" }]);
  expect(tab.has(key)).toBe(false);
});

describe("Quick Task in the workspace", () => {
  // Grouped by status, each project is a row under Project Chats.
  beforeEach(() => mount("status"));

  function pointer(node: TestNode, name: string, x: number, y: number, pointerId = 1) {
    const event = Object.assign(new Event(name, { bubbles: true, cancelable: true }), {
      clientX: x, clientY: y, pointerId, isPrimary: true, button: 0,
    });
    act(() => { node.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  function openMovablePrompt() {
    click(quickButton("Project B"));
    const card = composer("Project B")!;
    const head = findOne(card, (node) => node.getAttribute("class") === "quick-task-head");
    Object.assign(head, { hasPointerCapture: () => true });
    return { card, head };
  }

  it.each(["pointerup", "pointercancel", "lostpointercapture"])("moves only the captured pointer until %s", (end) => {
    const { card, head } = openMovablePrompt();
    const capture = vi.spyOn(head, "setPointerCapture");
    const release = vi.spyOn(head, "releasePointerCapture");
    type("Keep this");
    expect(pointer(head, "pointerdown", 20, 10)).toBe(true);
    expect(capture).toHaveBeenCalledWith(1);
    pointer(head, "pointermove", 320, 210);
    expect(card.style).toMatchObject({ left: "300px", top: "200px" });
    pointer(head, "pointermove", 90, 80, 2);
    pointer(head, end, 320, 210);
    expect(release).toHaveBeenCalledWith(1);
    pointer(head, "pointermove", 560, 330);
    expect(card.style).toMatchObject({ left: "300px", top: "200px" });
    expect(promptBox().value).toBe("Keep this");
  });

  it("keeps the whole card reachable at edges, on resize and after growth", () => {
    const { card, head } = openMovablePrompt();
    pointer(head, "pointerdown", 20, 10);
    pointer(head, "pointermove", -30, -20);
    expect(card.style).toMatchObject({ left: "0px", top: "0px" });
    pointer(head, "pointermove", 2000, 2000);
    pointer(head, "pointerup", 2000, 2000);
    expect(card.style).toMatchObject({ left: "1100px", top: "660px" });
    Object.assign(window, { innerWidth: 600, innerHeight: 500 });
    window.dispatchEvent(new Event("resize"));
    expect(card.style).toMatchObject({ left: "300px", top: "260px" });
    card.rectHeight = 380;
    window.dispatchEvent(new Event("meridian:zoom"));
    expect(card.style.top).toBe("120px");
    Object.assign(window, { innerWidth: 1400, innerHeight: 900 });
    card.rectHeight = 240;
    window.dispatchEvent(new Event("resize"));
    expect(card.style).toMatchObject({ left: "1100px", top: "660px" });
  });

  it("is a sheet along the bottom of a phone, where it cannot be dragged away", () => {
    Object.assign(window, { innerWidth: 384, innerHeight: 832, matchMedia: () => ({ matches: true }) });
    const { card, head } = openMovablePrompt();
    const bottom = `${832 - card.rectHeight}px`;
    expect(card.style).toMatchObject({ left: "0px", top: bottom });
    pointer(head, "pointerdown", 20, 10);
    pointer(head, "pointermove", 200, 100);
    pointer(head, "pointerup", 200, 100);
    expect(card.style).toMatchObject({ left: "0px", top: bottom });
    // The keyboard takes the lower half of what is visible: the sheet rests on it.
    Object.assign(window, { innerHeight: 500 });
    window.dispatchEvent(new Event("resize"));
    expect(card.style.top).toBe(`${500 - card.rectHeight}px`);
  });

  it("leaves the project picker, close button and input alone", () => {
    const { card, head } = openMovablePrompt();
    const capture = vi.spyOn(head, "setPointerCapture");
    for (const node of [findOne(card, labelled("Target project")), findOne(card, labelled("Close Quick Task")), promptBox()]) {
      expect(pointer(node, "pointerdown", 10, 10)).toBe(false);
    }
    expect(capture).not.toHaveBeenCalled();
    click(findOne(card, labelled("Close Quick Task")));
    expect(anyComposer()).toBeUndefined();
  });

  function paste(files: File[]) {
    const preventDefault = vi.fn();
    act(() => reactProps(promptBox()).onPaste({ clipboardData: { files }, preventDefault }));
    return preventDefault.mock.calls.length > 0;
  }

  function pick(files: File[]) {
    const input = findOne(anyComposer() ?? findOne(container, labelled("Quick Task")), node => node.tagName === "INPUT");
    const currentTarget = { files, value: "chosen" };
    act(() => reactProps(input).onChange({ currentTarget }));
    expect(currentTarget.value).toBe("");
  }

  const png = new File(["png"], "shot.png", { type: "image/png" });
  const note = new File(["note"], "note.txt", { type: "text/plain" });

  const foldButton = () => findOne(container, node => node.getAttribute("class") === "quick-task-toggle");
  const target = () => findOne(container, labelled("Target project"));
  const chooseB = () => act(() => reactProps(target()).onChange({ target: { value: PROJECT_B.key } }));

  it("starts expanded without stealing focus and remembers its fold independently of Project Chats", async () => {
    const chats = findOne(findOne(container, labelled("Project Chats")), node => node.hasAttribute("aria-expanded"));
    expect(foldButton().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).not.toBe(promptBox());
    click(chats);
    expect(chats.getAttribute("aria-expanded")).toBe("false");
    expect(foldButton().getAttribute("aria-expanded")).toBe("true");
    click(foldButton());
    expect(storageMap.get("meridian.quickTaskCollapsed")).toBe("1");
    expect(chats.getAttribute("aria-expanded")).toBe("false");
    click(chats);
    expect(foldButton().getAttribute("aria-expanded")).toBe("false");
    act(() => root!.render(null));
    act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
    await flush();
    expect(foldButton().getAttribute("aria-expanded")).toBe("false");
    shortcut();
    expect(document.activeElement).toBe(promptBox());
    press("Escape");
    expect(foldButton().getAttribute("aria-expanded")).toBe("false");
    click(foldButton());
    expect(document.activeElement).toBe(promptBox());
    expect(press("Escape")).toBe(true);
    expect(document.activeElement).toBe(foldButton());
  });

  it("moves one targeted prompt and its files through collapse, pop-out and docking", () => {
    chooseB();
    type("Check the order");
    pick([note]);
    click(foldButton());
    expect(foldButton().textContent).toContain("Unsent");
    click(findOne(container, labelled("Pop out Quick Task")));
    expect(composer("Project B")).toBeDefined();
    expect(shortcut().defaultPrevented).toBe(false);
    const verify = () => {
      expect(findAll(container, labelled("Target project"))).toHaveLength(1);
      expect(reactProps(target()).value).toBe(PROJECT_B.key);
      expect(document.activeElement).toBe(promptBox());
      expect(reactProps(promptBox()).value).toBe("Check the order");
      expect(findOne(container, labelled("Remove note.txt"))).toBeDefined();
    };
    verify();
    click(findOne(container, labelled("Dock Quick Task")));
    expect(anyComposer()).toBeUndefined();
    verify();
    click(foldButton());
    click(foldButton());
    verify();
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
  });

  it("keeps unfinished dock work on its own project when a shortcut opens another target", () => {
    chooseB();
    type("Only B");
    pick([note]);
    shortcut();
    expect(composer("Project A")).toBeDefined();
    expect(promptBox().value).toBe("");
    expect(target().textContent).toContain("Project B (unsent)");
    type("Only A");
    chooseB();
    expect(promptBox().value).toBe("Only A");
    expect(reactProps(target()).value).toBe(PROJECT_A.key);
    press("Escape");
    click(quickButton("Project B"));
    expect(reactProps(promptBox()).value).toBe("Only B");
    expect(findOne(container, labelled("Remove note.txt"))).toBeDefined();
  });

  it("starts and saves consecutive docked tasks for the same target, clearing only successful work", async () => {
    chooseB();
    type("First");
    pick([note]);
    const action = (key: string) => findOne(container, node => node.getAttribute("aria-keyshortcuts") === key);
    expect(action("Enter").textContent).toContain("Start");
    expect(action("Shift+Enter").textContent).toContain("Save Draft");
    click(action("Enter"));
    press("Enter");
    await flush();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(promptBox().value).toBe("First");
    await act(async () => settleCreate[0]!.reject(new Error("Busy project")));
    expect(container.textContent).toContain("Busy project");
    expect(findOne(container, labelled("Remove note.txt"))).toBeDefined();
    type("First edited");
    press("Enter");
    await flush();
    expect(createSpy.mock.calls[1]).toMatchObject([PROJECT_B.key, "", MODEL,
      { start: true, prompt: "First edited", attachments: [{ name: "note.txt" }] }]);
    await act(async () => settleCreate[1]!.resolve(quickTask));
    expect(promptBox().value).toBe("");
    expect(document.activeElement).toBe(promptBox());
    expect(findOptional(container, labelled("Remove note.txt"))).toBeUndefined();
    type("Second");
    press("Enter", { shiftKey: true });
    expect(createSpy.mock.calls[2]).toEqual([PROJECT_B.key, "", MODEL,
      { draft: true, prompt: "Second", context: true, requestId: expect.any(String) }]);
    await act(async () => settleCreate[2]!.resolve(quickDraft));
    expect(promptBox().value).toBe("");
    expect(reactProps(target()).value).toBe(PROJECT_B.key);
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
  });

  it("keeps ordinary paste native and sends pasted, picked and dropped files only to the chosen project", async () => {
    shortcut();
    expect(paste([])).toBe(false);
    expect(paste([png])).toBe(true);
    pick([note, new File(["remove"], "remove.txt")]);
    const card = anyComposer()!;
    act(() => reactProps(card).onDrop({ preventDefault() {}, dataTransfer: { files: [new File(["data"], "data.bin")] } }));
    click(findOne(card, labelled("Remove remove.txt")));
    const picker = findOne(card, labelled("Target project"));
    picker.value = PROJECT_B.key;
    act(() => reactProps(picker).onChange({ target: picker }));
    press("Escape");
    shortcut();
    expect(findOptional(anyComposer()!, labelled("Remove shot.png"))).toBeUndefined();
    press("Escape");
    click(quickButton("Project B"));
    press("Enter");
    press("Enter");
    await flush();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(PROJECT_B.key, "", MODEL, {
      start: true, context: true, prompt: "", requestId: expect.any(String), attachments: [
        { name: "shot.png", mediaType: "image/png", base64: btoa("png") },
        { name: "note.txt", mediaType: "text/plain", base64: btoa("note") },
        { name: "data.bin", mediaType: "application/octet-stream", base64: btoa("data") },
      ],
    });
  });

  it("rejects oversized, excess and unsupported files without replacing the current selection", () => {
    shortcut();
    pick([note]);
    pick(Array(6).fill(png));
    expect(anyComposer()!.textContent).toContain("up to 6");
    pick([new File([new Uint8Array(4 * 1024 * 1024)], "large.bin")]);
    expect(anyComposer()!.textContent).toContain("4 MB");
    paste([new File(["no"], "photo.bmp", { type: "image/bmp" })]);
    expect(anyComposer()!.textContent).toContain("photo.bmp");
    expect(findAll(anyComposer()!, node => node.getAttribute("aria-label")?.startsWith("Remove ") ?? false)).toHaveLength(1);
    expect(findOne(anyComposer()!, labelled("Remove note.txt"))).toBeDefined();
  });

  it("retains verbatim text and the retry ID on a planning failure", async () => {
    shortcut();
    type("  First line\nSecond line  ");
    press("Enter");
    await act(async () => settleCreate[0]!.reject(new Error("Planning timed out. Retry Quick Task.")));
    expect(anyComposer()!.textContent).toContain("Planning timed out");
    expect(promptBox().value).toBe("  First line\nSecond line  ");
    press("Enter");
    expect(createSpy.mock.calls[1]).toEqual(createSpy.mock.calls[0]);
    expect(createSpy.mock.calls[1]![3]).toMatchObject({ requestId: expect.any(String), prompt: "  First line\nSecond line  " });
    await act(async () => settleCreate[1]!.resolve(quickDraft));
  });

  it("retains a failed read and a refused draft, retries once and clears only after success", async () => {
    shortcut();
    type("Inspect");
    const file = new File(["image"], "retry.png", { type: "image/png" });
    vi.spyOn(file, "arrayBuffer").mockRejectedValueOnce(new Error("offline"));
    paste([file]);
    press("Enter", { shiftKey: true });
    await flush();
    expect(createSpy).not.toHaveBeenCalled();
    expect(anyComposer()!.textContent).toContain("Couldn’t read");
    press("Enter", { shiftKey: true });
    await flush();
    await act(async () => settleCreate[0]!.reject(new Error("No space")));
    expect(anyComposer()!.textContent).toContain("No space");
    expect(findOne(anyComposer()!, labelled("Remove retry.png"))).toBeDefined();
    press("Enter", { shiftKey: true });
    await flush();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy.mock.calls[1]).toEqual(createSpy.mock.calls[0]);
    expect(createSpy.mock.calls[1]![3]).toMatchObject({ draft: true, prompt: "Inspect",
      attachments: [{ name: "retry.png", base64: btoa("image") }] });
    await act(async () => settleCreate[1]!.resolve(quickDraft));
    shortcut();
    expect(findOptional(anyComposer()!, labelled("Remove retry.png"))).toBeUndefined();
  });

  it("opens for the row's project from the row button, without leaving the open task", () => {
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
    click(quickButton("Project B"));
    expect(composer("Project B")).toBeDefined();
    expect(composer("Project A")).toBeUndefined();
    const picker = findOne(composer("Project B")!, (node) => (node.getAttribute("class") ?? "").includes("quick-task-project"));
    expect(reactProps(picker).value).toBe(PROJECT_B.key);
    expect(document.activeElement).toBe(promptBox());
    // The task that was open is still the one on screen.
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
  });

  it("lets the user switch target project in the dropdown while keeping typed text", async () => {
    shortcut();
    expect(composer("Project A")).toBeDefined();
    type("Switch me to B");
    const picker = findOne(composer("Project A")!, labelled("Target project"));
    picker.value = PROJECT_B.key;
    act(() => reactProps(picker).onChange({ target: picker, currentTarget: picker }));
    await flush(2);
    expect(composer("Project B")).toBeDefined();
    expect(reactProps(promptBox()).value).toBe("Switch me to B");
    press("Enter");
    expect(createSpy).toHaveBeenCalledWith(PROJECT_B.key, "", MODEL, { prompt: "Switch me to B", start: true, context: true, requestId: expect.any(String) });
  });

  it("opens for the active project from the shortcut, and takes the key", () => {
    expect(quickButton("Project A").getAttribute("title")).toBe("Quick Task for Project A (Ctrl+Q)");
    const event = shortcut();
    expect(event.defaultPrevented).toBe(true);
    const card = composer("Project A")!;
    expect(findOne(card, node => node.getAttribute("class") === "quick-task-label").textContent.trim()).toBe("Quick Task");
    expect(findOne(card, node => node.getAttribute("class") === "quick-task-head").getAttribute("title")).toBe("Drag to move Quick Task");
    expect(composer("Project B")).toBeUndefined();
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
  });

  it("tracks sidebar pins and their custom order without retargeting an open Quick Task", async () => {
    click(quickButton("Project B"));
    type("Keep this text");
    pick([note]);
    const picker = findOne(composer("Project B")!, labelled("Target project"));
    const a = { ...PROJECT_A, order: 1 };
    const b = { ...PROJECT_B, order: 0 };
    const c = { key: "c", name: "C", folder: "/projects/c", pinned: true, order: 3 };
    const d = { key: "d", name: "D", folder: "/projects/d", pinned: true, order: 2 };
    async function refresh(rows: RegisteredProject[], expected: string[]) {
      registry = rows;
      act(() => { window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT)); });
      await flush();
      const card = composer("Project B")!;
      expect(findOne(card, labelled("Target project"))).toBe(picker);
      expect(findAll(picker, node => node.tagName === "OPTION").map(node => node.textContent)).toEqual(expected);
      expect(reactProps(picker).value).toBe(PROJECT_B.key);
      expect(promptBox().value).toBe("Keep this text");
      expect(findOptional(card, labelled("Remove note.txt"))).toBeDefined();
    }
    await refresh([a, b, c, d], ["D", "C", b.name, a.name]);
    await refresh([a, { ...b, pinned: true }, c, d], [b.name, "D", "C", a.name]);
    await refresh([a, { ...b, pinned: true, order: 4 }, c, d], ["D", "C", b.name, a.name]);
    await refresh([a, b, { ...c, pinned: false }, d], ["D", b.name, a.name, "C"]);
  });

  it("does not open on plain typing, nor take the chord from a terminal", () => {
    expect(shortcut(container, { key: "q" }).defaultPrevented).toBe(false);
    expect(anyComposer()).toBeUndefined();

    const terminal = document.createElement("div") as unknown as TestNode & { closest: (selector: string) => unknown };
    terminal.closest = (selector) => selector === ".xterm" ? terminal : null;
    container.appendChild(terminal);
    expect(shortcut(terminal).defaultPrevented).toBe(false);
    expect(anyComposer()).toBeUndefined();
    container.removeChild(terminal);
  });

  it("shows both actions as labelled buttons with their keys, and says how to break a line", () => {
    click(quickButton("Project B"));
    const dialog = composer("Project B")!;
    const bar = findOne(dialog, (node) => node.getAttribute("class") === "project-chat-composer-bar");
    expect(findOne(bar, (node) => node.getAttribute("class") === "chat-model-trigger")).toBeDefined();
    const buttons = findAll(bar, (node) => node.tagName === "BUTTON").map((node) => node.textContent);
    expect(buttons).toContain("GoEnter");
    expect(buttons).toContain("Save as DraftShift+Enter");
    expect(findOne(dialog, (node) => node.getAttribute("class") === "quick-task-hint").textContent)
      .toContain("Ctrl+Enter or Alt+Enter for a new line · Esc to close");
  });

  it("Enter creates and starts the task with the project brief, adds its row and stays on the open tab", async () => {
    click(quickButton("Project B"));
    type("  Tighten the header  ");
    expect(press("Enter")).toBe(true);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(PROJECT_B.key, "", MODEL, { prompt: "  Tighten the header  ", start: true, context: true, requestId: expect.any(String) });
    // One request per press: a second Enter while it is being created sends nothing.
    press("Enter");
    expect(createSpy).toHaveBeenCalledTimes(1);

    sessions[PROJECT_B.key] = [summary({}), quickTask];
    await act(async () => { settleCreate[0]!.resolve(quickTask); });
    await flush();
    expect(anyComposer()).toBeUndefined();
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);

    const row = findOne(container, (node) => node.tagName === "LI" && node.textContent.includes("Tighten the header"));
    expect(row.getAttribute("data-status")).toBe("working");
    // Clicking the new row opens its tab.
    click(findOne(row, (node) => node.getAttribute("class") === "project-chat-session"));
    await flush();
    expect(selectedRows()).toEqual([expect.stringContaining("Tighten the header")]);
  });

  it("Shift+Enter parks a draft with the project brief and starts nothing", async () => {
    shortcut();
    type("Tighten the header");
    expect(press("Enter", { shiftKey: true })).toBe(true);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(PROJECT_A.key, "", MODEL, { draft: true, prompt: "Tighten the header", context: true, requestId: expect.any(String) });

    sessions[PROJECT_A.key] = [summary({}), quickDraft, openTask];
    await act(async () => { settleCreate[0]!.resolve(quickDraft); });
    await flush();
    expect(anyComposer()).toBeUndefined();
    const row = findOne(container, (node) => node.tagName === "LI" && node.textContent.includes("Tighten the header"));
    expect(row.getAttribute("data-draft")).toBe("true");
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
  });

  it("Ctrl+Enter and Alt+Enter break the line and create nothing", () => {
    click(quickButton("Project B"));
    type("First line");
    expect(press("Enter", { ctrlKey: true })).toBe(true);
    expect(promptBox().value).toBe("First line\n");
    type("First line\nSecond");
    expect(press("Enter", { altKey: true })).toBe(true);
    expect(promptBox().value).toBe("First line\nSecond\n");
    expect(createSpy).not.toHaveBeenCalled();
    expect(composer("Project B")).toBeDefined();
  });

  it("does nothing on Enter with an empty prompt", () => {
    click(quickButton("Project B"));
    type("   ");
    press("Enter");
    press("Enter", { shiftKey: true });
    expect(createSpy).not.toHaveBeenCalled();
    expect(composer("Project B")).toBeDefined();
  });

  it("Escape closes without creating anything, and what was typed is there on reopening", () => {
    click(quickButton("Project B"));
    type("Half a thought");
    expect(press("Escape")).toBe(true);
    expect(anyComposer()).toBeUndefined();
    expect(createSpy).not.toHaveBeenCalled();

    click(quickButton("Project B"));
    expect(reactProps(promptBox()).value).toBe("Half a thought");
    // Another project's composer starts empty.
    press("Escape");
    click(quickButton("Project A"));
    expect(reactProps(promptBox()).value).toBe("");
  });

  it("keeps the composer and the prompt when the create call fails", async () => {
    click(quickButton("Project B"));
    type("Tighten the header");
    press("Enter");
    await act(async () => { settleCreate[0]!.reject(new Error("Task copies could not be created.")); });
    await flush();
    const dialog = composer("Project B")!;
    expect(findOne(dialog, (node) => node.getAttribute("role") === "alert").textContent).toBe("Task copies could not be created.");
    expect(reactProps(promptBox()).value).toBe("Tighten the header");
  });

  it("browses another project without retargeting dock work or stealing focus on completion", async () => {
    type("Stay on A");
    press("Enter");
    const quick = quickButton("Project B");
    const row = findOne(container, (node) => node.tagName === "LI" && node.contains(quick));
    const name = findOne(row, (node) => node.getAttribute("class") === "project-chat-session");
    // The button sits beside the name's button, not inside it.
    expect(name.contains(quick)).toBe(false);
    click(name);
    await flush();
    name.focus();
    expect(reactProps(target()).value).toBe(PROJECT_A.key);
    expect(reactProps(promptBox()).value).toBe("Stay on A");
    await act(async () => settleCreate[0]!.resolve(quickTask));
    expect(document.activeElement).toBe(name);
    expect(reactProps(target()).value).toBe(PROJECT_A.key);
    expect(anyComposer()).toBeUndefined();
    expect(selectedRows()).toEqual([expect.stringContaining("Project B")]);
  });
});

describe("Quick Task with tasks grouped by project", () => {
  beforeEach(() => mount());

  it("has a button on every project's heading, apart from the name, which still folds the project", () => {
    for (const project of [PROJECT_A, PROJECT_B]) {
      const section = findOne(container, (node) => node.tagName === "SECTION" && node.getAttribute("aria-label") === project.name);
      const name = findOne(section, (node) => node.getAttribute("class") === "project-chat-group-toggle");
      expect(name.contains(findOne(section, labelled(`Quick Task for ${project.name}`)))).toBe(false);
    }
    const section = findOne(container, (node) => node.tagName === "SECTION" && node.getAttribute("aria-label") === "Project B");
    const name = findOne(section, (node) => node.getAttribute("class") === "project-chat-group-toggle");
    expect(name.getAttribute("aria-expanded")).toBe("true");
    click(name);
    expect(name.getAttribute("aria-expanded")).toBe("false");
    expect(anyComposer()).toBeUndefined();

    click(quickButton("Project B"));
    expect(composer("Project B")).toBeDefined();
    // Opening the composer neither unfolds nor selects the project.
    expect(name.getAttribute("aria-expanded")).toBe("false");
    expect(selectedRows()).toEqual([expect.stringContaining("Existing work")]);
  });

  it("explains in the Save Draft tooltip that titles are suggested at Start, not when saving a draft", () => {
    click(quickButton("Project B"));
    const draftBtn = findOne(composer("Project B")!, (node) => node.tagName === "BUTTON" && node.textContent.includes("Save as Draft"));
    const tip = draftBtn.getAttribute("title") ?? "";
    expect(tip.toLowerCase()).not.toContain("supported models suggest a title");
    expect(tip.toLowerCase()).toContain("when you start");
  });
});
